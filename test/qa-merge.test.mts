/**
 * Merge effector (#5785): guard -> merge|arm pinned to the judged head SHA.
 * Fake adapter + fake guard fetcher; no network.
 */

import test, { describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  buildMergeArgs,
  createGhQaMergeAdapter,
  isQaMergeMode,
  QA_MERGE_MODES,
  runQaMerge,
  type QaMergeAdapter,
  type QaMergeGuardFetcher,
  type QaMergePrState,
  type QaMergeWriteResult,
} from "../scripts/ci/qa-merge.ts";
import { renderQaVerdictTrailer } from "../scripts/ci/qa-verdict.ts";
import { writeTargetRegistry } from "./_helpers/target-registry.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const PR = 77;

function passBody(sha: string): string {
  return renderQaVerdictTrailer({ verdict: "PASS", pr: PR, round: 1, sha, blockers: 0, maxSeverity: "none" });
}
function failBody(sha: string): string {
  return renderQaVerdictTrailer({ verdict: "FAIL", pr: PR, round: 1, sha, blockers: 1, maxSeverity: "high" });
}
const fetcherFor = (body: string, headSha = HEAD): QaMergeGuardFetcher => () => ({
  headSha,
  changedFiles: ["src/x.ts"],
  entries: [{ body, at: "2026-01-01T00:00:00Z" }],
});

function fakeAdapter(opts: {
  reads: Array<QaMergePrState | null | "throw">;
  write?: QaMergeWriteResult;
}) {
  const mergeCalls: string[][] = [];
  let i = 0;
  const adapter: QaMergeAdapter = {
    readPr() {
      const r = opts.reads[Math.min(i++, opts.reads.length - 1)];
      if (r === "throw") throw new Error("boom");
      return r ?? null;
    },
    merge(_pr, args) {
      mergeCalls.push([...args]);
      return opts.write ?? { ok: true, stderr: "" };
    },
  };
  return { adapter, mergeCalls };
}

const state = (mergeableState: string, headSha = HEAD): QaMergePrState => ({ headSha, mergeableState });

describe("qa-merge effector (#5785)", () => {
  test("clean -> merged, argv pinned to judged sha, squash, no delete-branch", () => {
    const { adapter, mergeCalls } = fakeAdapter({ reads: [state("clean")] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.equal(r.outcome, "merged");
    assert.deepEqual(mergeCalls, [["--squash", "--match-head-commit", HEAD]]);
    assert.ok(!mergeCalls[0]!.includes("--delete-branch"));
  });

  test("blocked -> armed with --auto and the pin", () => {
    const { adapter, mergeCalls } = fakeAdapter({ reads: [state("blocked")] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.equal(r.outcome, "armed");
    assert.deepEqual(mergeCalls, [["--squash", "--match-head-commit", HEAD, "--auto"]]);
  });

  test("isQaMergeMode accepts every declared mode and rejects an unknown one", () => {
    for (const m of QA_MERGE_MODES) assert.equal(isQaMergeMode(m), true, m);
    assert.equal(isQaMergeMode("squash"), false);
    assert.equal(isQaMergeMode(""), false);
  });

  test("mode overrides policy but keeps the pin", () => {
    const a = fakeAdapter({ reads: [state("blocked")] });
    assert.equal(runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter: a.adapter, mode: "merge" }).outcome, "merged");
    assert.ok(a.mergeCalls[0]!.includes(HEAD));
    const b = fakeAdapter({ reads: [state("clean")] });
    assert.equal(runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter: b.adapter, mode: "arm" }).outcome, "armed");
  });

  test("failing guard -> refused guard-denied, no merge call", () => {
    const { adapter, mergeCalls } = fakeAdapter({ reads: [state("clean")] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(failBody(HEAD)), adapter });
    assert.equal(r.outcome === "refused" && r.reason, "guard-denied");
    assert.equal(r.outcome === "refused" && r.guard?.reason, "verdict-fail");
    assert.equal(mergeCalls.length, 0);
  });

  test("head moved after judgement -> refused head-moved with both SHAs, no merge", () => {
    const { adapter, mergeCalls } = fakeAdapter({ reads: [state("clean", MOVED)] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.deepEqual(
      r.outcome === "refused" ? [r.reason, r.judgedSha, r.currentSha] : null,
      ["head-moved", HEAD, MOVED],
    );
    assert.equal(mergeCalls.length, 0);
  });

  test("gh refuses and head moved meanwhile -> head-moved; unchanged -> gh-refused", () => {
    const moved = fakeAdapter({ reads: [state("clean"), state("clean", MOVED)], write: { ok: false, stderr: "head mismatch" } });
    const r1 = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter: moved.adapter });
    assert.equal(r1.outcome === "refused" && r1.reason, "head-moved");
    assert.equal(r1.outcome === "refused" && r1.currentSha, MOVED);
    const same = fakeAdapter({ reads: [state("clean")], write: { ok: false, stderr: "nope" } });
    const r2 = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter: same.adapter });
    assert.equal(r2.outcome === "refused" && r2.reason, "gh-refused");
    assert.equal(r2.outcome === "refused" && r2.detail, "nope");
  });

  test("dirty / draft -> not-mergeable with state carried", () => {
    for (const s of ["dirty", "draft"]) {
      const { adapter, mergeCalls } = fakeAdapter({ reads: [state(s)] });
      const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
      assert.equal(r.outcome === "refused" && r.reason, "not-mergeable");
      assert.equal(r.outcome === "refused" && r.mergeableState, s);
      assert.equal(mergeCalls.length, 0);
    }
  });

  test("never throws: throwing adapter -> adapter-threw", () => {
    const { adapter } = fakeAdapter({ reads: ["throw"] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.equal(r.outcome === "refused" && r.reason, "adapter-threw");
  });

  test("unreadable PR state -> refused head-unknown", () => {
    const { adapter } = fakeAdapter({ reads: [null] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.equal(r.outcome === "refused" && r.reason, "head-unknown");
  });

  test("buildMergeArgs always carries the pin", () => {
    assert.ok(buildMergeArgs(HEAD, false).join(" ").includes(`--match-head-commit ${HEAD}`));
    assert.ok(buildMergeArgs(HEAD, true).join(" ").includes(`--match-head-commit ${HEAD}`));
  });

  test("orchestrator success carries judge qa-guard", () => {
    const { adapter } = fakeAdapter({ reads: [state("clean")] });
    const r = runQaMerge(PR, { fetcher: fetcherFor(passBody(HEAD)), adapter });
    assert.equal(r.outcome === "merged" && r.judge, "qa-guard");
  });

  describe("caller-judged Target path", () => {
    const TARGET = "Owner/Target-Repo";
    const target = { repo: "owner/target-repo", targetRepo: TARGET, judgedSha: HEAD.toUpperCase() };

    test("target repo + judged sha merges pinned, never consulting the guard", () => {
      const { adapter, mergeCalls } = fakeAdapter({ reads: [state("blocked")] });
      const r = runQaMerge(PR, { ...target, adapter, mode: "merge" });
      assert.equal(r.outcome, "merged");
      assert.equal(r.outcome === "merged" && r.judge, "caller");
      assert.equal(r.outcome === "merged" && r.guard, null);
      assert.deepEqual(mergeCalls, [["--squash", "--match-head-commit", HEAD]]);
    });

    test("moved head -> head-moved with both SHAs, no merge", () => {
      const { adapter, mergeCalls } = fakeAdapter({ reads: [state("clean", MOVED)] });
      const r = runQaMerge(PR, { ...target, adapter, mode: "merge" });
      assert.deepEqual(
        r.outcome === "refused" ? [r.reason, r.judgedSha, r.currentSha] : null,
        ["head-moved", HEAD, MOVED],
      );
      assert.equal(mergeCalls.length, 0);
    });

    test("gh refusal re-reads the head: moved -> head-moved, unchanged -> gh-refused", () => {
      const moved = fakeAdapter({ reads: [state("clean"), state("clean", MOVED)], write: { ok: false, stderr: "x" } });
      const r1 = runQaMerge(PR, { ...target, adapter: moved.adapter, mode: "merge" });
      assert.equal(r1.outcome === "refused" && r1.reason, "head-moved");
      const same = fakeAdapter({ reads: [state("clean")], write: { ok: false, stderr: "x" } });
      const r2 = runQaMerge(PR, { ...target, adapter: same.adapter, mode: "merge" });
      assert.equal(r2.outcome === "refused" && r2.reason, "gh-refused");
    });

    test("orchestrator repo with a judged sha -> judge-not-allowed before any gh call", () => {
      const { adapter, mergeCalls } = fakeAdapter({ reads: ["throw"] });
      for (const repo of [undefined, "GABEROO322/Hydra"]) {
        const r = runQaMerge(PR, { repo, judgedSha: HEAD, adapter, targetRepo: TARGET, fetcher: fetcherFor(passBody(HEAD)) });
        assert.equal(r.outcome === "refused" && r.reason, "judge-not-allowed");
      }
      assert.equal(mergeCalls.length, 0);
    });

    test("unknown repo -> unknown-repo; target without judged sha -> judged-sha-required", () => {
      const { adapter, mergeCalls } = fakeAdapter({ reads: ["throw"] });
      const a = runQaMerge(PR, { repo: "someone/else", judgedSha: HEAD, adapter, targetRepo: TARGET });
      assert.equal(a.outcome === "refused" && a.reason, "unknown-repo");
      const b = runQaMerge(PR, { repo: TARGET, adapter, targetRepo: TARGET });
      assert.equal(b.outcome === "refused" && b.reason, "judged-sha-required");
      assert.equal(mergeCalls.length, 0);
    });

    test("never throws: throwing adapter -> adapter-threw", () => {
      const { adapter } = fakeAdapter({ reads: ["throw"] });
      const r = runQaMerge(PR, { ...target, adapter, mode: "merge" });
      assert.equal(r.outcome === "refused" && r.reason, "adapter-threw");
    });
  });

  test("CLI: malformed --judged-sha exits 2 before any gh call", () => {
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/ci/qa-merge.ts", "--pr", "1", "--judged-sha", "abc"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(r.status, 2);
  });

  test("CLI: bad --pr exits 2 before any gh call", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/ci/qa-merge.ts", "--pr", "x"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(r.status, 2);
  });
  const twoTargets = writeTargetRegistry([{ id: "target" }, { id: "beta" }]);
  const cli = (args: string[], registry = twoTargets) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "scripts/ci/qa-merge.ts", ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      // A PATH with no gh: a refusal must come back before any gh call.
      env: { ...process.env, PATH: dirname(process.execPath), HYDRA_TARGET_REGISTRY_PATH: registry },
    });
  const refusalOf = (r: ReturnType<typeof cli>): string => (JSON.parse(r.stdout.trim().split("\n").pop() as string) as { reason: string }).reason;

  test("CLI: --judged-sha on the Orchestrator repo is refused judge-not-allowed (exit 1)", () => {
    const r = cli(["--pr", "1", "--repo", "gaberoo322/hydra", "--judged-sha", HEAD]);
    assert.equal(r.status, 1);
    assert.equal(refusalOf(r), "judge-not-allowed");
  });

  test("CLI: an unknown repo is refused unknown-repo (exit 1)", () => {
    const r = cli(["--pr", "1", "--repo", "someone/else", "--judged-sha", HEAD]);
    assert.equal(r.status, 1);
    assert.equal(refusalOf(r), "unknown-repo");
  });

  test("CLI: any active Target's repo is a known repo; without --judged-sha it is refused judged-sha-required (exit 1)", () => {
    for (const repo of ["acme/target", "acme/beta"]) {
      const r = cli(["--pr", "1", "--repo", repo]);
      assert.equal(r.status, 1);
      assert.equal(refusalOf(r), "judged-sha-required", repo);
    }
  });

  test("CLI: a registry that does not load knows no Target repo, so the merge is refused", () => {
    const r = cli(["--pr", "1", "--repo", "acme/target", "--judged-sha", HEAD], "/nonexistent/targets.yaml");
    assert.equal(r.status, 1);
    assert.equal(refusalOf(r), "unknown-repo");
  });
});

describe("qa-merge — createGhQaMergeAdapter over the sync gh seam (#6042)", () => {
  const FAKE = `#!/usr/bin/env bash
case "$*" in
  "api "*) [ -n "$FAKE_READ_FAIL" ] && { echo "read boom" >&2; exit 1; }; printf '%s' "$FAKE_READ_OUT" ;;
  "pr merge "*) [ -n "$FAKE_MERGE_FAIL" ] && { echo "merge boom" >&2; exit 1; }; exit 0 ;;
esac
`;
  let dir = "";
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["HYDRA_GH_BIN", "FAKE_READ_FAIL", "FAKE_READ_OUT", "FAKE_MERGE_FAIL"];
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "qm-gh-"));
    const bin = join(dir, "gh");
    writeFileSync(bin, FAKE);
    chmodSync(bin, 0o755);
    for (const k of KEYS) saved[k] = process.env[k];
  });
  beforeEach(() => {
    for (const k of KEYS) delete process.env[k];
    process.env.HYDRA_GH_BIN = join(dir, "gh");
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("readPr yields null when the gh read fails", () => {
    process.env.FAKE_READ_FAIL = "1";
    assert.equal(createGhQaMergeAdapter("o/r").readPr(5), null);
  });

  test("readPr yields null when gh prints no row", () => {
    process.env.FAKE_READ_OUT = "";
    assert.equal(createGhQaMergeAdapter("o/r").readPr(5), null);
  });

  test("readPr yields null when gh prints a non-JSON line", () => {
    process.env.FAKE_READ_OUT = "not json {";
    assert.equal(createGhQaMergeAdapter("o/r").readPr(5), null);
  });

  test("sibling: readPr maps a healthy row to head sha and mergeable state", () => {
    process.env.FAKE_READ_OUT = JSON.stringify({ headSha: HEAD, mergeableState: "clean" });
    assert.deepEqual(createGhQaMergeAdapter("o/r").readPr(5), { headSha: HEAD, mergeableState: "clean" });
  });

  test("merge reports ok:false with the gh stderr when gh pr merge fails", () => {
    process.env.FAKE_MERGE_FAIL = "1";
    const r = createGhQaMergeAdapter("o/r").merge(5, ["--squash"]);
    assert.equal(r.ok, false);
    assert.match(r.stderr, /merge boom/);
  });

  test("sibling: merge reports ok:true with empty stderr when gh pr merge succeeds", () => {
    assert.deepEqual(createGhQaMergeAdapter("o/r").merge(5, ["--squash"]), { ok: true, stderr: "" });
  });
});
