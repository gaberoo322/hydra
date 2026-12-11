/**
 * Turn Snapshot — the Target-board family collectors (ADR-0043 slice 4, #4932).
 *
 * Two suites, both at the TS interface with NO `gh` / `hydra` on PATH:
 *
 * 1. GOLDEN (ADR-0043 Decision 4): every file under
 *    test/fixtures/turn-snapshot/target-board/ was captured by running the
 *    OLD bash collectors (`collect_target_board`, `collect_target_scan_boards`,
 *    `collect_target_risk_surface`, at the slice's base SHA) over each fixture
 *    the pre-slice tests used — read-failure fixtures included — with a fake
 *    `gh` + `hydra` on PATH. Each replays through the real CLI `main`, the
 *    production `TurnSnapshotGithub` port over a recording transport and the
 *    production unified hydra client over a fake transport (`--format values`):
 *    the TYPED value (`expected.values`, lane flag included — captured while
 *    the retired kv wire still matched the bash byte for byte, #4934), the
 *    `target…` stderr-note set, and the same `gh` calls in the same order.
 *    The target-board fallback goldens were re-authored in #4946 (the fallback
 *    now reads number,labels,body and buckets through deriveBoardState — D4
 *    lifted for the fallback arm); their `capturedFrom` records the change.
 *
 * 2. PORTED behavioural cases from test/autopilot-target-board-signals.test.mts,
 *    test/collect-state-inflight-exclusion.test.mts (#4474 / #4653),
 *    test/autopilot-decide-dev-target-resume.test.mts (the collect-state half)
 *    and test/collect-state-target-risk-surface-pipefail.test.mts — same
 *    fixtures and assertions, now calling the typed collectors / pure
 *    classifiers instead of regex-extracting python heredocs.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { main, parseArgs, productionTargetDeps } from "../scripts/autopilot/turn-snapshot.ts";
import { createTurnSnapshotGithub, type GhJsonRead, type GhTransport, type TurnSnapshotGithub } from "../src/autopilot/turn-snapshot/github-port.ts";
import { createTurnSnapshotHydra, type HydraRead, type HydraTransport, type TurnSnapshotHydra } from "../src/autopilot/turn-snapshot/hydra-http.ts";
import { pickDevResume } from "../src/autopilot/turn-snapshot/dev-resume.ts";
import type { PrRefsAvailability } from "../src/autopilot/turn-snapshot/pr-gate-inputs.ts";
import { targetRiskSurfaceBlob } from "../src/autopilot/turn-snapshot/json-snapshot.ts";
import {
  adjustedReadyForAgent,
  collectTargetBoard,
  healthyCounts,
  parseQaTrailers,
  passAtHead,
  projectPrRefs,
  resolveNeedsQaPr,
  staleInProgressItems,
  TARGET_STALE_IN_PROGRESS_SECONDS,
  TARGET_WIP_LIMIT,
  type TargetBoardSnapshot,
} from "../src/autopilot/turn-snapshot/target-board.ts";
import {
  classifyTargetScan,
  collectTargetScanBoards,
  DESIGN_QA_ADR_GLOB,
  designLanguageAdrPresent,
  type TargetScanSnapshot,
} from "../src/autopilot/turn-snapshot/target-scan-boards.ts";
import { collectTargetRiskSurface } from "../src/autopilot/turn-snapshot/target-risk-surface.ts";
import { referencedIssues } from "../src/github/pr-refs.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GOLDEN_DIR = join(REPO_ROOT, "test", "fixtures", "turn-snapshot", "target-board");

// ---------------------------------------------------------------------------
// 1. Golden files
// ---------------------------------------------------------------------------

interface GoldenRead {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface Golden {
  name: string;
  collector: "target-board" | "target-scan-boards" | "target-risk-surface";
  repo: string;
  limit: number;
  prRefsUnavailable?: string | null;
  laneDegraded?: string;
  adr?: "present" | "absent" | "founding-only" | "missing";
  http?: Record<string, { body: string; status?: number }>;
  gh?: Record<string, GoldenRead>;
  facts?: unknown;
  expected: {
    /** `--format values` output: `{ <collector>: <typed value> }`. */
    values: Record<string, unknown>;
    stderrNotes: string[];
    ghCalls?: string[][];
    httpCalls?: string[][];
  };
}

/** Route an argv to the golden read the fake `gh` served for it (fake-gh.py's routing). */
function goldenKey(args: string[]): string | null {
  const joined = args.join(" ");
  if (args[0] === "issue" && args[1] === "list") {
    // #4946: the fallback's batched blocker-openness read — checked BEFORE --jq (it has --json number, no --jq)
    if (args.includes("--search")) return "blockerSearch";
    return args.includes("--jq") ? "scanIssues" : "issuesFallback";
  }
  if (args[0] === "api") {
    if (joined.includes("/pulls?")) return "pulls";
    const labels: [string, string][] = [
      ["ready-for-agent", "rfa"],
      ["in-progress", "inProgress"],
      ["needs-qa", "needsQa"],
      ["needs-dev-resume", "needsDevResume"],
    ];
    for (const [label, key] of labels) if (joined.includes(`labels=${label}&`)) return key;
  }
  return null;
}

/** A transport serving the golden board-state reads with bin/hydra's status/HTML semantics. */
function goldenTransport(g: Golden, calls: string[][]): HydraTransport {
  return async (url) => {
    const path = url.replace(/^http:\/\/golden\.invalid\/api/, "");
    calls.push(["raw", "GET", path]);
    const r = g.http?.[path];
    if (r === undefined) return { status: 404, body: "not found" };
    return { status: r.status ?? 200, body: r.body + "\n" };
  };
}

const unusedOrchGithub = new Proxy({} as TurnSnapshotGithub, {
  get: () => () => Promise.reject(new Error("the orchestrator port must not be read by a Target collector")),
});

function makeWorkspace(adr: Golden["adr"]): string {
  if (adr === "missing") return "";
  const ws = mkdtempSync(join(tmpdir(), "ts-target-ws-"));
  if (adr === "present" || adr === "founding-only") {
    mkdirSync(join(ws, "docs", "adr"), { recursive: true });
    writeFileSync(join(ws, "docs", "adr", "0001-founding-scaffold.md"), "# founding\n");
    if (adr === "present") writeFileSync(join(ws, "docs", "adr", "0005-design-language.md"), "# design\n");
  }
  return ws;
}

const goldenFiles = readdirSync(GOLDEN_DIR).filter((f) => f.endsWith(".json")).sort();

describe("Turn Snapshot Target board family — golden files from the bash collectors (ADR-0043 D4)", () => {
  test("the golden corpus is present (guards a vacuous pass)", () => {
    assert.ok(goldenFiles.length >= 100, `expected the captured corpus, found ${goldenFiles.length} files`);
  });

  for (const file of goldenFiles) {
    const g = JSON.parse(readFileSync(join(GOLDEN_DIR, file), "utf-8")) as Golden;
    test(`golden: ${g.name}`, async () => {
      const ghCalls: string[][] = [];
      const httpCalls: string[][] = [];
      const transport: GhTransport = async (args) => {
        // #4796: the QA-Verdict comments read postdates the bash-captured goldens — serve a healthy [] and keep it out of the parity record.
        if (args[0] === "api" && args.join(" ").includes("/issues/comments?")) return { ok: true, stdout: "[]", stderr: "" };
        ghCalls.push([...args]);
        const key = goldenKey(args);
        const r = key === null ? undefined : g.gh?.[key];
        if (r === undefined) return { ok: false, stderr: `unscripted call: ${args.join(" ")}` };
        return r.exitCode === 0 ? { ok: true, stdout: r.stdout, stderr: r.stderr } : { ok: false, stderr: r.stderr };
      };
      const workspace = g.collector === "target-scan-boards" ? makeWorkspace(g.adr) : "";
      const argv = ["--collectors", g.collector, "--format", "values", "--gh-list-limit", String(g.limit ?? 100)];
      if (g.collector === "target-scan-boards") {
        argv.push("--target-lane-degraded", g.laneDegraded ?? "0");
      }
      let stdout = "";
      let stderr = "";
      try {
        const code = await main(
          argv,
          {
            github: unusedOrchGithub,
            now: () => 0,
            sleep: async () => {},
            target: () => ({
              github: createTurnSnapshotGithub({ transport, repo: g.repo ?? "acme/target-app" }),
              hydra: createTurnSnapshotHydra({ baseUrl: "http://golden.invalid", transport: goldenTransport(g, httpCalls) }),
              workspace: () => workspace,
              facts: () => g.facts,
              now: () => 0,
              ...(g.prRefsUnavailable ? { prRefs: { ok: false, error: g.prRefsUnavailable } as PrRefsAvailability } : {}),
            }),
          },
          {
            stdout: (t) => (stdout += t),
            stderr: (t) => (stderr += t),
          },
        );
        assert.equal(code, 0);
      } finally {
        if (workspace !== "") rmSync(workspace, { recursive: true, force: true });
      }
      assert.deepEqual(JSON.parse(stdout), g.expected.values, "the typed value must match the golden");
      const notes = stderr.split("\n").filter((l) => l.startsWith("target"));
      assert.deepEqual([...notes].sort(), [...g.expected.stderrNotes].sort(), "the stderr-note set must match");
      if (g.collector === "target-board") {
        assert.deepEqual(httpCalls, g.expected.httpCalls, "the same board-state read");
      }
      if (g.expected.ghCalls !== undefined) assert.deepEqual(ghCalls, g.expected.ghCalls, "the same gh calls, in the same order");
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Ported behavioural cases — shared fakes
// ---------------------------------------------------------------------------

const ok = (data: unknown): GhJsonRead => ({ kind: "ok", data });
const EMPTY: GhJsonRead = { kind: "empty" };

interface TargetFake {
  board?: unknown;
  issuesFallback?: GhJsonRead;
  /** The fallback's batched blocker-openness read (#4946); defaults to "no blockers open". */
  blockerSearch?: GhJsonRead;
  pulls?: GhJsonRead;
  rfa?: GhJsonRead;
  inProgress?: GhJsonRead;
  needsQa?: GhJsonRead;
  needsDevResume?: GhJsonRead;
  verdicts?: GhJsonRead;
  scanIssues?: GhJsonRead;
}

/** The unified client's failed read — what a down / empty board-state endpoint returns. */
const FAILED_READ: HydraRead = { kind: "failed", reason: "empty-body" };
const failedHydra = { targetBoardState: async () => FAILED_READ };

/** A fake Target port + hydra client returning typed fixtures and recording reads. */
function fakeTarget(o: TargetFake) {
  const calls: string[] = [];
  const github = {
    async listOpenIssueBlockerRows() {
      calls.push("issuesFallback");
      return o.issuesFallback ?? EMPTY;
    },
    async searchOpenIssueNumbers() {
      calls.push("blockerSearch");
      return o.blockerSearch ?? ok([]);
    },
    async listOpenIssueLabelNames() {
      calls.push("scanIssues");
      return o.scanIssues ?? EMPTY;
    },
    async listOpenPullsRest() {
      calls.push("pulls");
      return o.pulls ?? ok([]);
    },
    async listQaVerdictCommentsRest() {
      calls.push("qa-verdicts");
      return o.verdicts ?? ok([]);
    },
    async listOpenIssuesByLabelRest(label: string) {
      calls.push(label);
      const byLabel: Record<string, GhJsonRead | undefined> = {
        "ready-for-agent": o.rfa,
        "in-progress": o.inProgress,
        "needs-qa": o.needsQa,
        "needs-dev-resume": o.needsDevResume,
      };
      return byLabel[label] ?? ok([]);
    },
  };
  const hydra: Pick<TurnSnapshotHydra, "targetBoardState"> = {
    async targetBoardState() {
      calls.push("targetBoardState");
      return o.board === undefined ? FAILED_READ : { kind: "ok", body: JSON.stringify(o.board) };
    },
  };
  return { github, hydra, calls };
}

const pr = (number: number, ref: string, body: string | null, extra: Record<string, unknown> = {}) => ({
  number,
  draft: false,
  head: { ref },
  body,
  html_url: `https://example/pull/${number}`,
  ...extra,
});
const issues = (...nums: number[]) => nums.map((number) => ({ number }));

const bool = (b: boolean) => (b ? "true" : "false");

/**
 * The target-board typed value projected onto the signal names the ported
 * cases were written against, each spelled the way they assert it (`"3"`,
 * `"true"`, the `issue-N:PR:branch` pin notation signal events carry / `none`).
 * A degraded field reads as its fail-closed default.
 */
function boardView(s: TargetBoardSnapshot): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s.counts.ok) {
    for (const k of ["target_ready_for_agent", "target_ready_blocker_excluded", "target_needs_qa", "target_needs_triage", "target_needs_research"]) out[k] = "0";
  } else {
    for (const [k, v] of s.counts.value) out[k] = v;
  }
  const wip = s.wip.ok ? s.wip.value : { limit: TARGET_WIP_LIMIT, inProgress: 0, live: 0, saturated: false };
  Object.assign(out, {
    target_wip_limit: String(wip.limit),
    target_in_progress: String(wip.inProgress),
    target_wip_live: String(wip.live),
    target_wip_saturated: bool(wip.saturated),
    target_needs_qa_pr_ref: s.needsQaPr.ref,
    target_needs_qa_pr_head: s.needsQaPr.head,
  });
  const p = s.devResumePick.ok ? s.devResumePick.value : null;
  out.target_dev_resume_pick = p === null ? "none" : `issue-${p.issue}:${p.pr}:${p.headRefName}`;
  return out;
}

/** The target-scan-boards typed value projected the same way (fail-closed defaults on a degraded read). */
function scanView(s: TargetScanSnapshot): Record<string, string> {
  const out: Record<string, string> = { target_board_signals_degraded: bool(s.signalsDegraded) };
  if (s.signals.ok) {
    const v = s.signals.value;
    Object.assign(out, {
      target_board_signals_truncated: bool(v.truncated),
      target_needs_triage_items: v.needsTriageItems.join(" "),
      target_backfill_idle: bool(v.backfillIdle),
      target_cleanup_board_open_scan: String(v.cleanupOpenScan),
      target_cleanup_board_saturated: bool(v.cleanupSaturated),
      wire_or_retire_target_triage: String(v.wireOrRetireTriage),
      wire_or_retire_target_available: bool(v.wireOrRetireTriage > 0),
      wire_or_retire_target_unlabelled: String(v.wireOrRetireUnlabelled),
      design_qa_target_open: String(v.designQaOpen),
      design_qa_target_saturated: bool(v.designQaSaturated),
      design_qa_target_adr_present: bool(s.adrPresent),
      design_qa_target_due: bool(!v.designQaSaturated && s.adrPresent),
    });
  } else {
    Object.assign(out, {
      target_board_signals_truncated: "false",
      target_needs_triage_items: "",
      target_backfill_idle: "false",
      target_cleanup_board_open_scan: "0",
      target_cleanup_board_saturated: "true",
      wire_or_retire_target_triage: "0",
      wire_or_retire_target_available: "false",
      wire_or_retire_target_unlabelled: "0",
      design_qa_target_open: "0",
      design_qa_target_saturated: "true",
      design_qa_target_adr_present: bool(s.adrPresent),
      design_qa_target_due: "false",
    });
  }
  return out;
}

/** Run the target-board collector; returns {@link boardView} plus the raw outcome. */
async function runBoard(o: TargetFake, prRefs?: PrRefsAvailability) {
  const fake = fakeTarget(o);
  const outcome = await collectTargetBoard({ github: fake.github, hydra: fake.hydra, now: () => 0, ghListLimit: 100, prRefs });
  return { out: boardView(outcome.value), notes: outcome.notes, value: outcome.value, calls: fake.calls, degraded: outcome.degraded };
}

const countsOf = (d: Record<string, unknown>) => Object.fromEntries(healthyCounts(d));

// ---------------------------------------------------------------------------
// #3435 / #3709 — Target board-state emission + seam wiring
// ---------------------------------------------------------------------------

describe("target-board — board-state emission (issue #3435, ADR-0031)", () => {
  test("emits the four target_-prefixed counts decide.py's Target branch reads", () => {
    const out = countsOf({
      ready_for_agent: 3,
      needs_qa: 2,
      needs_triage: 5,
      needs_research: 1,
      in_progress: 4,
      blocked: 7,
      stale_in_progress: [10, 11],
      stale_blocked: [12],
    });
    assert.equal(out.target_ready_for_agent, "3");
    assert.equal(out.target_needs_qa, "2");
    assert.equal(out.target_needs_research, "1");
    assert.equal(out.target_needs_triage, "5", "issue #3709: without this count sweep_target is a dead arm");
    assert.equal(out.ready_for_agent, undefined);
    assert.equal(out.needs_qa, undefined);
    assert.equal(out.needs_triage, undefined);
  });

  test("a triage-only board still emits target_needs_triage (the sweep_target trigger)", () => {
    const out = countsOf({ ready_for_agent: 0, needs_qa: 0, needs_triage: 9, needs_research: 0 });
    assert.equal(out.target_needs_triage, "9");
    assert.equal(out.target_ready_for_agent, "0");
  });

  test("an empty target board emits zero ready_for_agent (drives research, not dev)", () => {
    assert.equal(countsOf({ ready_for_agent: 0, needs_qa: 0, needs_research: 0 }).target_ready_for_agent, "0");
  });

  test("missing count fields default to 0 (never a crash / never a bare key)", () => {
    const out = countsOf({ ready_for_agent: 5 });
    assert.equal(out.target_ready_for_agent, "5");
    assert.equal(out.target_needs_qa, "0");
    assert.equal(out.target_needs_triage, "0");
    assert.equal(out.target_needs_research, "0");
  });

  test("reads the scope=target board-state endpoint (ADR-0031 Decision 3 one-seam reuse)", async () => {
    const r = await runBoard({ board: { ready_for_agent: 0 } });
    assert.equal(r.calls[0], "targetBoardState");
    // …which the unified client sends to /api/autopilot/board-state?scope=target.
    const urls: string[] = [];
    const client = createTurnSnapshotHydra({
      baseUrl: "http://x.invalid",
      transport: async (url) => {
        urls.push(url);
        return { status: 200, body: "{}" };
      },
    });
    await collectTargetBoard({ github: fakeTarget({}).github, hydra: client, now: () => 0, ghListLimit: 100 });
    assert.deepEqual(urls, ["http://x.invalid/api/autopilot/board-state?scope=target"]);
  });

  test("the fallback reads the Target repo through gh, never GraphQL-by-hand (ADR-0031 Decision 6)", async () => {
    const calls: string[][] = [];
    const port = createTurnSnapshotGithub({
      repo: "acme/target-app",
      transport: async (args) => {
        calls.push(args);
        return { ok: true, stdout: "[]", stderr: "" };
      },
    });
    await collectTargetBoard({ github: port, hydra: failedHydra, now: () => 0, ghListLimit: 100 });
    assert.deepEqual(calls[0], ["issue", "list", "--repo", "acme/target-app", "--state", "open", "--limit", "100", "--json", "number,labels,body"]);
    for (const c of calls) assert.ok(!c.join(" ").includes("graphql"), "the Target board reads never reach for gh api graphql");
  });

  test("resolves the Target repo from HYDRA_TARGET_GITHUB_REPO through the target seam (no literal)", async () => {
    const prev = process.env.HYDRA_TARGET_GITHUB_REPO;
    process.env.HYDRA_TARGET_GITHUB_REPO = "acme/seam-resolved";
    try {
      const calls: string[][] = [];
      const deps = productionTargetDeps({
        transport: async (args) => {
          calls.push(args);
          return { ok: true, stdout: "[]", stderr: "" };
        },
      });
      await deps.github.listOpenPullsRest(100);
      assert.deepEqual(calls[0], ["api", "repos/acme/seam-resolved/pulls?state=open&per_page=100"]);
    } finally {
      if (prev === undefined) delete process.env.HYDRA_TARGET_GITHUB_REPO;
      else process.env.HYDRA_TARGET_GITHUB_REPO = prev;
    }
  });
});

describe("target-board — gh fallback derive (issues #3709, #4946)", () => {
  /** An issue-list row as the fallback read now sees it: number, labels, body (issue #4946). */
  const row = (n: number, labels: string[], body = "") => ({ number: n, labels: labels.map((name) => ({ name })), body });

  test("counts open needs-triage issues", async () => {
    const r = await runBoard({ issuesFallback: ok([row(1, ["needs-triage"]), row(2, ["needs-triage", "enhancement"]), row(3, ["ready-for-agent"]), row(4, [])]) });
    assert.equal(r.out.target_needs_triage, "2");
  });

  test("does NOT exclude blocked items — triage is how a blocked lane gets re-examined", async () => {
    const r = await runBoard({ issuesFallback: ok([row(1, ["needs-triage"]), row(2, ["needs-triage", "blocked"]), row(3, ["needs-triage", "target-backlog"])]) });
    assert.equal(r.out.target_needs_triage, "3", "every open needs-triage issue counts, blocked ones included");
  });

  test("no needs-triage labels → 0 (never a phantom sweep_target dispatch)", async () => {
    const r = await runBoard({ issuesFallback: ok([row(1, ["ready-for-agent"]), row(2, ["needs-qa"])]) });
    assert.equal(r.out.target_needs_triage, "0");
  });

  test("total failure of the fallback emits zeros for all five counts and latches the lane flag (#4130)", async () => {
    const r = await runBoard({ issuesFallback: EMPTY });
    assert.equal(r.value.laneDegraded, true);
    for (const k of ["target_ready_for_agent", "target_ready_blocker_excluded", "target_needs_qa", "target_needs_triage", "target_needs_research"]) {
      assert.equal(r.out[k], "0", k);
    }
  });

  test("an unparseable fallback payload fails the read (fallback-read-failed + lane flag, the slice-2 rule #4930)", async () => {
    const r = await runBoard({ issuesFallback: { kind: "unparseable" } });
    assert.equal(r.value.laneDegraded, true);
    assert.deepEqual(r.value.counts, { ok: false, reason: "fallback-read-failed" });
  });

  test("a non-array fallback payload fails the read too (an ok read of the wrong shape)", async () => {
    const r = await runBoard({ issuesFallback: ok({ degraded: true }) });
    assert.equal(r.value.laneDegraded, true);
    assert.deepEqual(r.value.counts, { ok: false, reason: "fallback-read-failed" });
  });

  test("rows without labels parse leniently — all-zero counts, lane stays healthy (INV-7)", async () => {
    const r = await runBoard({ issuesFallback: ok([{ number: 1 }]) });
    assert.equal(r.value.laneDegraded, false);
    for (const k of ["target_ready_for_agent", "target_ready_blocker_excluded", "target_needs_qa", "target_needs_triage", "target_needs_research"]) {
      assert.equal(r.out[k], "0", k);
    }
  });

  test("the fallback read carries the shared limit (never gh's silent 30 default)", async () => {
    const calls: string[][] = [];
    const port = createTurnSnapshotGithub({
      repo: "acme/target-app",
      transport: async (args) => {
        calls.push(args);
        return { ok: true, stdout: "[]", stderr: "" };
      },
    });
    await collectTargetBoard({ github: port, hydra: failedHydra, now: () => 0, ghListLimit: 37 });
    for (const c of calls) {
      const joined = c.join(" ");
      assert.ok(joined.includes("--limit 37") || joined.includes("per_page=37"), `every Target read pages via the shared limit: ${joined}`);
      assert.ok(!joined.includes("--paginate"));
    }
  });
});

// ---------------------------------------------------------------------------
// #4823 — blocker-excluded advisory count + starvation note
// ---------------------------------------------------------------------------

describe("target-board — blocker-excluded advisory count (issue #4823)", () => {
  test("the healthy emitter surfaces the length of the endpoint's blocker_excluded list", () => {
    const out = countsOf({ ready_for_agent: 2, blocker_excluded: [11, 12, 13], needs_qa: 0, needs_triage: 0, needs_research: 0 });
    assert.equal(out.target_ready_blocker_excluded, "3");
    assert.equal(out.target_ready_for_agent, "2");
  });

  test("a board response omitting the field degrades to 0 (shape-drift safe)", () => {
    assert.equal(countsOf({ ready_for_agent: 1, needs_qa: 0, needs_triage: 0, needs_research: 0 }).target_ready_blocker_excluded, "0");
  });

  test("a labels-only fallback payload (no blocker refs) emits the key as a literal 0, by construction", async () => {
    const r = await runBoard({ issuesFallback: ok([{ number: 1, labels: [{ name: "ready-for-agent" }] }]) });
    assert.equal(r.out.target_ready_for_agent, "1");
    assert.equal(r.out.target_ready_blocker_excluded, "0");
  });

  describe("the fallback derives exclusion through deriveBoardState (issue #4946)", () => {
    /** A fallback row set: #100 ready-for-agent with body `Blocked by #900`, #101 clean ready-for-agent. */
    const row = (n: number, labels: string[], body = "") => ({ number: n, labels: labels.map((name) => ({ name })), body });

    test("an OPEN strict blocker excludes the ready row and reports it in target_ready_blocker_excluded", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900"), row(101, ["ready-for-agent"])]),
        blockerSearch: ok([{ number: 900 }]),
      });
      assert.equal(r.out.target_ready_for_agent, "1", "the blocked row no longer counts toward ready");
      assert.equal(r.out.target_ready_blocker_excluded, "1");
    });

    test("a blocked-only fallback board emits the STARVED note naming the held issue (INV-8 on the fallback arm)", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900")]),
        blockerSearch: ok([{ number: 900 }]),
      });
      assert.equal(r.out.target_ready_for_agent, "0");
      const starved = r.notes.filter((n) => n.includes("target board STARVED, not empty"));
      assert.equal(starved.length, 1);
      assert.match(starved[0]!, /100/);
    });

    test("a CLOSED blocker counts the row — exclusion only applies to open blockers", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900")]),
        blockerSearch: ok([]),
      });
      assert.equal(r.out.target_ready_for_agent, "1");
      assert.equal(r.out.target_ready_blocker_excluded, "0");
      assert.deepEqual(r.notes.filter((n) => n.includes("STARVED")), []);
    });

    test("a FAILED blocker search fails safe all-open (excluded + degraded marker, lane flag untouched)", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900")]),
        blockerSearch: EMPTY,
      });
      assert.equal(r.out.target_ready_for_agent, "0", "fail-safe all-open means the row is excluded");
      assert.equal(r.out.target_ready_blocker_excluded, "1");
      assert.ok(r.degraded.some((d) => d.field === "openBlockers" && d.reason === "fail-safe-all-open"), "the fail-safe is a degraded marker");
      assert.equal(r.value.laneDegraded, false, "#4130: only a failed counts read latches the lane flag");
    });

    test("an ok-but-non-array blocker search payload also fails safe all-open (QA finding, #4958)", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900")]),
        blockerSearch: ok({ not: "an array" }),
      });
      assert.equal(r.out.target_ready_for_agent, "0");
      assert.equal(r.out.target_ready_blocker_excluded, "1");
      assert.ok(r.degraded.some((d) => d.field === "openBlockers" && d.reason === "fail-safe-all-open"));
    });

    test("no candidate bodies → no blocker search is issued at all (INV-5: the search rides the fallback read)", async () => {
      const r = await runBoard({ issuesFallback: ok([row(100, ["ready-for-agent"]), row(101, ["needs-triage"])]) });
      assert.ok(!r.calls.includes("blockerSearch"), `unexpected search: ${r.calls.join(",")}`);
    });

    test("a needs-triage row's blocker body does not trigger the search (only ready-counting rows are candidates)", async () => {
      const r = await runBoard({ issuesFallback: ok([row(100, ["needs-triage"], "Blocked by #900")]) });
      assert.ok(!r.calls.includes("blockerSearch"));
    });

    test("a glm-eligible row COUNTS on the fallback arm (#3754 fail-open: the partition heartbeat is exactly what's unreachable)", async () => {
      const r = await runBoard({ issuesFallback: ok([row(100, ["ready-for-agent", "glm-eligible"])]) });
      assert.equal(r.out.target_ready_for_agent, "1");
    });

    test("a blocker-excluded row is not double-subtracted by the in-flight algebra (INV-3)", async () => {
      const r = await runBoard({
        issuesFallback: ok([row(100, ["ready-for-agent"], "Blocked by #900"), row(101, ["ready-for-agent"]), row(102, ["ready-for-agent"])]),
        blockerSearch: ok([{ number: 900 }]),
        pulls: ok([pr(7, "f", "Closes #100"), pr(8, "g", "Closes #101")]),
      });
      // base 2 (101, 102 — 100 is blocker-excluded); R∩P − B = {100,101} − {100} = {101}; adjusted = 2 − 1 = 1
      assert.equal(r.out.target_ready_for_agent, "1");
    });
  });

  describe("INV-8 starvation note (behavioural, issue #4880)", () => {
    const starved = (notes: readonly string[]) => notes.filter((n) => n.includes("target board STARVED, not empty"));

    test("effective 0 + non-empty excluded set -> stderr STARVED note naming the issues", async () => {
      const r = await runBoard({ board: { ready_for_agent: 0, blocker_excluded: [11, 12] } });
      assert.equal(starved(r.notes).length, 1);
      assert.match(starved(r.notes)[0], /11 12/);
      assert.ok(!JSON.stringify(r.value).includes("STARVED"), "the note is stderr only");
    });

    test("effective 0 + empty excluded set -> no note", async () => {
      assert.deepEqual(starved((await runBoard({ board: { ready_for_agent: 0, blocker_excluded: [] } })).notes), []);
    });

    test("effective > 0 + non-empty excluded set -> no note", async () => {
      const r = await runBoard({ board: { ready_for_agent: 2, blocker_excluded: [11, 12] }, rfa: ok(issues(1, 2)) });
      assert.deepEqual(starved(r.notes), []);
    });

    test("the in-flight-adjusted count (not the base) decides starvation", async () => {
      const zero = await runBoard({ board: { ready_for_agent: 1, blocker_excluded: [11, 12] }, rfa: ok(issues(100)), pulls: ok([pr(5, "f", "Closes #100")]) });
      assert.equal(starved(zero.notes).length, 1);
      const healthy = await runBoard({ board: { ready_for_agent: 3, blocker_excluded: [11, 12] }, rfa: ok(issues(100)) });
      assert.deepEqual(starved(healthy.notes), []);
    });
  });
});

// ---------------------------------------------------------------------------
// #4474 — target_ready_for_agent in-flight PR exclusion
// ---------------------------------------------------------------------------

describe("target-board — target_ready_for_agent in-flight PR exclusion (issue #4474)", () => {
  const adjust = (o: { base: number; rfa: unknown[] | null; inflight: number[]; glm?: number[]; blocker?: number[] }) =>
    adjustedReadyForAgent({
      base: String(o.base),
      ready: o.rfa,
      inflight: new Set(o.inflight),
      glmWithheld: o.glm ?? [],
      blockerExcluded: o.blocker ?? [],
    });

  test("an in-flight ready-for-agent issue is subtracted from the base count", () => {
    assert.equal(adjust({ base: 3, rfa: [100, 101, 102], inflight: [101] }), 2);
  });

  test("an in-flight issue that is NOT labelled ready-for-agent does not affect the count", () => {
    assert.equal(adjust({ base: 3, rfa: [100, 101], inflight: [999] }), 3);
  });

  test("multiple in-flight ready-for-agent issues each subtract one", () => {
    assert.equal(adjust({ base: 3, rfa: [100, 101, 102], inflight: [100, 101] }), 1);
  });

  test("the exclusion never drives the count negative (clamped at 0)", () => {
    assert.equal(adjust({ base: 1, rfa: [1, 2, 3], inflight: [1, 2, 3] }), 0);
  });

  test("an empty in-flight set (failed PR-list read, or genuinely none open) excludes nothing", () => {
    assert.equal(adjust({ base: 3, rfa: [100, 101], inflight: [] }), 3);
  });

  test("an unreadable ready-for-agent read (failed REST read) excludes nothing rather than crashing", async () => {
    assert.equal(adjust({ base: 3, rfa: null, inflight: [101] }), 3);
    const r = await runBoard({ board: { ready_for_agent: 3 }, rfa: EMPTY, pulls: ok([pr(1, "f", "Closes #101")]) });
    assert.equal(r.out.target_ready_for_agent, "3");
  });

  test("a non-list rfa-numbers payload excludes nothing rather than crashing", async () => {
    const r = await runBoard({ board: { ready_for_agent: 3 }, rfa: ok({ degraded: true }), pulls: ok([pr(1, "f", "Closes #101")]) });
    assert.equal(r.out.target_ready_for_agent, "3");
  });

  test("an issue already withheld by the GLM partition is not double-subtracted", () => {
    assert.equal(adjust({ base: 2, rfa: [100, 101], inflight: [100, 101], glm: [101] }), 1);
  });

  test("an issue already blocker-excluded by the endpoint (B) is not double-subtracted (issue #4823)", () => {
    assert.equal(adjust({ base: 1, rfa: [100, 101, 102], inflight: [100, 101], blocker: [101] }), 0);
    assert.equal(adjust({ base: 3, rfa: [100, 101, 102], inflight: [100, 101] }), 1);
    assert.equal(adjust({ base: 3, rfa: [100, 101, 102], inflight: [100, 101], blocker: [101] }), 2);
  });

  test("an empty glm_withheld set (fallback path) subtracts the full R ∩ P intersection", () => {
    assert.equal(adjust({ base: 3, rfa: [100, 101, 102], inflight: [100, 101], glm: [] }), 1);
  });

  test("the open-PR and ready-for-agent reads are REST gh api calls against the Target repo, never gh pr list", async () => {
    const calls: string[][] = [];
    const port = createTurnSnapshotGithub({
      repo: "acme/target-app",
      transport: async (args) => {
        calls.push(args);
        return { ok: true, stdout: "[]", stderr: "" };
      },
    });
    await collectTargetBoard({ github: port, hydra: { targetBoardState: async () => ({ kind: "ok", body: JSON.stringify({ ready_for_agent: 1 }) }) }, now: () => 0, ghListLimit: 100 });
    assert.deepEqual(calls[0], ["api", "repos/acme/target-app/pulls?state=open&per_page=100"]);
    assert.deepEqual(calls[1], ["api", "repos/acme/target-app/issues?labels=ready-for-agent&state=open&per_page=100"]);
    assert.ok(!calls.some((c) => c[0] === "pr"), "the Target lane never uses gh pr list --json (GraphQL)");
  });

  test("the REST issues payload is filtered for pull requests before counting as R", async () => {
    const r = await runBoard({
      board: { ready_for_agent: 2 },
      rfa: ok([{ number: 100 }, { number: 101, pull_request: { url: "x" } }]),
      pulls: ok([pr(1, "f", "Closes #101")]),
    });
    assert.equal(r.out.target_ready_for_agent, "2", "a PR-shaped entry never counts as a ready-for-agent issue");
  });

  test("the degraded path derives R from its own already-fetched issue-list payload (zero extra REST calls)", async () => {
    const lab = (n: number, ...labels: string[]) => ({ number: n, labels: labels.map((name) => ({ name })) });
    const r = await runBoard({
      issuesFallback: ok([lab(100, "ready-for-agent"), lab(101, "ready-for-agent"), lab(102, "needs-triage")]),
      pulls: ok([pr(7, "f", "Closes #101"), pr(8, "g", "Closes #102")]),
    });
    assert.equal(r.out.target_ready_for_agent, "1");
    assert.ok(!r.calls.includes("ready-for-agent"), "no ready-for-agent REST read on the fallback arm");
  });

  test("the REST pulls payload is projected to the pr-refs {headRefName, body} shape", () => {
    const rows = projectPrRefs(
      ok([
        { number: 1, head: { ref: "issue-4474-fix" }, body: "some notes" },
        { number: 2, head: { ref: "worktree-agent-abc" }, body: "Closes #55\n" },
      ]),
    );
    assert.ok(rows !== null);
    assert.deepEqual([...referencedIssues(rows)].sort((a, b) => a - b), [55, 4474]);
  });

  test("a failed Target open-PR REST read logs a stderr note naming issue #4474 (fail-CLOSED, not silent)", async () => {
    const r = await runBoard({ board: { ready_for_agent: 3 }, pulls: EMPTY, rfa: ok(issues(100)) });
    assert.ok(r.notes.includes("target open-PR REST read FAILED (empty payload) — target_ready_for_agent in-flight exclusion fails CLOSED to 'exclude nothing' (issue #4474)"));
    assert.equal(r.out.target_ready_for_agent, "3");
  });

  test("a failed Target ready-for-agent REST read logs a stderr note naming issue #4474 (fail-CLOSED, not silent)", async () => {
    const r = await runBoard({ board: { ready_for_agent: 3 }, rfa: EMPTY });
    assert.ok(r.notes.includes("target ready-for-agent REST read FAILED (empty payload) — target_ready_for_agent in-flight exclusion fails CLOSED to 'exclude nothing' (issue #4474)"));
  });

  test("the exclusion never flips the lane-degraded flag (reserved for a failed counts read, issue #4130)", async () => {
    const r = await runBoard({ board: { ready_for_agent: 3 }, pulls: EMPTY, rfa: EMPTY });
    assert.equal(r.value.laneDegraded, false);
  });

  test("needs-dev-resume issues are not subtracted into the in-flight exclusion (#4739 INV-6)", () => {
    assert.equal(adjust({ base: 1, rfa: [42], inflight: [12] }), 1, "a needs-dev-resume issue in P but not in R subtracts nothing");
  });
});

// ---------------------------------------------------------------------------
// #4475 — WIP liveness (target-wip.py stays the build playbook's leaf)
// ---------------------------------------------------------------------------

describe("target-board — WIP liveness (issue #4475)", () => {
  test("TARGET_WIP_LIMIT matches target-wip.py --limit (the build playbook's gate)", () => {
    const r = spawnSync("python3", [join(REPO_ROOT, "scripts", "autopilot", "target-wip.py"), "--limit"], { encoding: "utf-8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(Number(r.stdout.trim()), TARGET_WIP_LIMIT);
  });

  test("only PR-backed in-progress claims count; saturated at the limit", async () => {
    const live = await runBoard({ inProgress: ok(issues(1, 2, 3)), pulls: ok([pr(10, "a", "Closes #1"), pr(11, "issue-2-b", "x"), pr(12, "c", "Refs #3")]) });
    assert.equal(live.out.target_wip_live, "3");
    assert.equal(live.out.target_wip_saturated, "true");
    const orphaned = await runBoard({ inProgress: ok(issues(1, 2, 3)) });
    assert.equal(orphaned.out.target_in_progress, "3");
    assert.equal(orphaned.out.target_wip_live, "0");
    assert.equal(orphaned.out.target_wip_saturated, "false");
  });

  test("an unreadable in-progress or open-PR payload fails OPEN with a note", async () => {
    const r = await runBoard({ inProgress: EMPTY });
    assert.equal(r.out.target_wip_saturated, "false");
    assert.ok(r.notes.some((n) => n.startsWith("target WIP read FAILED")));
  });
});

// ---------------------------------------------------------------------------
// #5167 — stranded in-progress items (sweep_target's second arm)
// ---------------------------------------------------------------------------

describe("target-board — stranded in-progress items (issue #5167)", () => {
  const NOW_MS = Date.parse("2026-10-22T12:00:00Z");
  const ago = (sec: number) => new Date(NOW_MS - sec * 1000).toISOString();
  const STALE = ago(TARGET_STALE_IN_PROGRESS_SECONDS + 60);
  const FRESH = ago(TARGET_STALE_IN_PROGRESS_SECONDS - 60);
  const row = (number: number, updated_at: unknown, extra: Record<string, unknown> = {}) => ({ number, updated_at, ...extra });

  test("stale = older than the 90 min clock AND referenced by no open PR, sorted", () => {
    const rows = [row(298, STALE), row(297, STALE), row(5, FRESH), row(66, STALE)];
    assert.deepEqual(staleInProgressItems(rows, new Set([66]), NOW_MS), [297, 298]);
  });

  test("a PR row, an unparseable clock, or a non-integer number is never stale", () => {
    const rows = [row(1, STALE, { pull_request: { url: "x" } }), row(2, "not-a-date"), row(3, null), { number: "4", updated_at: STALE }, null];
    assert.deepEqual(staleInProgressItems(rows, new Set(), NOW_MS), []);
  });

  test("the collector sets staleInProgress only when non-empty (absent keeps the value shape)", async () => {
    const run = async (o: TargetFake) => {
      const fake = fakeTarget(o);
      return (await collectTargetBoard({ github: fake.github, hydra: fake.hydra, now: () => NOW_MS, ghListLimit: 100 })).value;
    };
    const stranded = await run({ inProgress: ok([row(297, STALE), row(298, STALE)]), pulls: ok([pr(12, "feature/x-dev_target", "Closes #298")]) });
    assert.deepEqual(stranded.staleInProgress, [297], "the PR-referenced #298 is progressing, not stranded");
    const none = await run({ inProgress: ok([row(5, FRESH)]) });
    assert.equal("staleInProgress" in none, false, "nothing stale → the key is absent");
  });

  test("a failed in-progress or open-PR read fails closed (absent), never fires a sweep", async () => {
    for (const o of [{ inProgress: EMPTY }, { inProgress: ok([row(297, STALE)]), pulls: EMPTY }] as TargetFake[]) {
      const fake = fakeTarget(o);
      const v = (await collectTargetBoard({ github: fake.github, hydra: fake.hydra, now: () => NOW_MS, ghListLimit: 100 })).value;
      assert.equal(v.staleInProgress, undefined);
    }
  });
});

describe("target-scan-boards — blocked items (issue #5167)", () => {
  test("blockedItems lists the open blocked issues, sorted, and is absent when there are none", () => {
    const rows = [
      { number: 305, labels: ["blocked", "enhancement"] },
      { number: 187, labels: ["blocked"] },
      { number: 9, labels: ["ready-for-agent"] },
      { number: "12", labels: ["blocked"] },
    ];
    assert.deepEqual(classifyTargetScan(rows, { limit: 100 }).blockedItems, [187, 305]);
    const none = classifyTargetScan([{ number: 9, labels: ["ready-for-agent"] }], { limit: 100 });
    assert.equal("blockedItems" in none, false, "no blocked row → the key is absent (value shape unchanged)");
  });
});

// ---------------------------------------------------------------------------
// #4576 / #4653 — needs-qa PR pre-resolution
// ---------------------------------------------------------------------------

describe("target-board — target_needs_qa_pr_ref / _head (issues #4576, #4653)", () => {
  test("a matching needs-qa issue + closing PR emits url then head.ref", async () => {
    const r = await runBoard({
      board: { ready_for_agent: 0, needs_qa: 1 },
      needsQa: ok([{ number: 55, labels: [{ name: "needs-qa" }] }]),
      pulls: ok([{ html_url: "https://github.com/example/target/pull/9", body: "Closes #55", head: { ref: "feature/deadbeef1-t2-dev_target" } }]),
    });
    assert.equal(r.out.target_needs_qa_pr_ref, "https://github.com/example/target/pull/9");
    assert.equal(r.out.target_needs_qa_pr_head, "feature/deadbeef1-t2-dev_target");
  });

  test("a matching PR with a missing/malformed head still emits the url with an empty head", async () => {
    const r = await runBoard({
      board: { ready_for_agent: 0, needs_qa: 1 },
      needsQa: ok([{ number: 55 }]),
      pulls: ok([{ html_url: "https://github.com/example/target/pull/9", body: "Closes #55", head: null }]),
    });
    assert.equal(r.out.target_needs_qa_pr_ref, "https://github.com/example/target/pull/9");
    assert.equal(r.out.target_needs_qa_pr_head, "");
  });

  test("no closing PR for any needs-qa issue leaves both facts empty", async () => {
    const r = await runBoard({
      board: { ready_for_agent: 0, needs_qa: 1 },
      needsQa: ok([{ number: 55 }]),
      pulls: ok([{ html_url: "https://github.com/example/target/pull/9", body: "Refs #55", head: { ref: "f" } }]),
    });
    assert.equal(r.out.target_needs_qa_pr_ref, "");
    assert.equal(r.out.target_needs_qa_pr_head, "");
  });

  describe("PASS-at-head skip (issue #4796)", () => {
    const SHA = "abcdef0123456789abcdef0123456789abcdef01";
    const trailer = (v: string, prNo: number, sha: string) => `body\nQA-Verdict: ${v} pr=${prNo} round=1 sha=${sha} blockers=0 max_severity=none\n`;
    const prs = [
      { number: 9, html_url: "https://github.com/example/target/pull/9", body: "Closes #55", head: { ref: "a", sha: SHA } },
      { number: 10, html_url: "https://github.com/example/target/pull/10", body: "Closes #55", head: { ref: "b", sha: "1111111222222233333334444444555555566666" } },
    ];
    const run = (verdicts: GhJsonRead) =>
      runBoard({ board: { ready_for_agent: 0, needs_qa: 1 }, needsQa: ok([{ number: 55 }]), pulls: ok(prs), verdicts });

    test("a latest PASS at the current head skips to the next closing PR", async () => {
      const r = await run(ok([{ body: trailer("PASS", 9, SHA.slice(0, 12)), created_at: "2026-01-01T00:00:00Z", author_association: "OWNER" }]));
      assert.equal(r.out.target_needs_qa_pr_ref, "https://github.com/example/target/pull/10");
    });

    test("fail-open: older-head PASS, latest FAIL, mid-line mention, other PR, failed read are never skipped", async () => {
      const nine = "https://github.com/example/target/pull/9";
      assert.equal((await run(ok([{ body: trailer("PASS", 9, "deadbeef0000"), created_at: "1", author_association: "OWNER" }]))).out.target_needs_qa_pr_ref, nine);
      assert.equal(
        (await run(ok([{ body: trailer("PASS", 9, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" }, { body: trailer("FAIL", 9, SHA.slice(0, 12)), created_at: "2", author_association: "OWNER" }]))).out.target_needs_qa_pr_ref,
        nine,
      );
      assert.equal((await run(ok([{ body: `see QA-Verdict: PASS pr=9 round=1 sha=${SHA.slice(0, 12)} blockers=0 max_severity=none`, created_at: "1", author_association: "OWNER" }]))).out.target_needs_qa_pr_ref, nine);
      assert.equal((await run(ok([{ body: trailer("PASS", 77, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" }]))).out.target_needs_qa_pr_ref, nine);
      assert.equal((await run(ok([{ body: trailer("PASS-pending-CI", 9, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" }]))).out.target_needs_qa_pr_ref, nine);
      const failed = await run(EMPTY);
      assert.equal(failed.out.target_needs_qa_pr_ref, nine);
      assert.ok(failed.notes.some((n) => n.includes("(issue #4796)")));
    });

    test("every closing PR already PASSed leaves both keys empty", async () => {
      const r = await run(ok([
        { body: trailer("PASS", 9, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" },
        { body: trailer("PASS", 10, "1111111222222"), created_at: "2", author_association: "OWNER" },
      ]));
      assert.equal(r.out.target_needs_qa_pr_ref, "");
      assert.equal(r.out.target_needs_qa_pr_head, "");
    });

    test("all-skipped is flagged so needs_qa_target can be suppressed; a partial skip is not", () => {
      const closing = () => new Set([55]);
      const trailers = parseQaTrailers([
        { body: trailer("PASS", 9, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" },
        { body: trailer("PASS", 10, "1111111222222"), created_at: "2", author_association: "MEMBER" },
      ]);
      assert.equal(resolveNeedsQaPr([{ number: 55 }], prs, closing, trailers).allSkipped, true);
      assert.equal(resolveNeedsQaPr([{ number: 55 }], prs, closing, trailers.slice(0, 1)).allSkipped, undefined);
      // a second needs-qa issue with NO closing PR in the window is UNKNOWN (its real PR may be
      // Refs-only or beyond the page limit) — it keeps the signal alive (#4871 QA FAIL)
      const only55 = (rows: readonly { body: string | null }[]) => new Set(rows.some((r) => r.body === "Closes #55") ? [55] : []);
      assert.equal(resolveNeedsQaPr([{ number: 55 }, { number: 56 }], prs, only55, trailers).allSkipped, undefined);
      // ...but a second issue whose closing PR is NOT PASSed keeps the signal alive
      assert.equal(resolveNeedsQaPr([{ number: 55 }, { number: 56 }], prs, closing, trailers.slice(0, 1)).allSkipped, undefined);
    });

    test("mixed case: one issue PASSed-at-head + another whose PR is outside the window keeps needs_qa_target (#4871)", () => {
      const trailers = parseQaTrailers([
        { body: trailer("PASS", 9, SHA.slice(0, 12)), created_at: "1", author_association: "OWNER" },
        { body: trailer("PASS", 10, "1111111222222"), created_at: "2", author_association: "OWNER" },
      ]);
      // #56's real PR is Refs-only (not closing) — invisible to the closing predicate
      const refsOnly = (rows: readonly { body: string | null }[]) => new Set(rows.some((r) => r.body === "Closes #55") ? [55] : []);
      const r = resolveNeedsQaPr([{ number: 55 }, { number: 56 }], prs, refsOnly, trailers);
      assert.equal(r.allSkipped, undefined, "an issue with zero closing PRs must not be ignored");
      assert.equal(r.ref, "");
      // every issue fully PASSed, but the PR read was truncated at the page limit: no suppression
      const closing = () => new Set([55]);
      assert.equal(resolveNeedsQaPr([{ number: 55 }], prs, closing, trailers).allSkipped, true);
      assert.equal(resolveNeedsQaPr([{ number: 55 }], prs, closing, trailers, { prWindowTruncated: true }).allSkipped, undefined);
    });

    test("a trailer from an untrusted author association is ignored", async () => {
      const nine = "https://github.com/example/target/pull/9";
      const body = trailer("PASS", 9, SHA.slice(0, 12));
      assert.equal((await run(ok([{ body, created_at: "1", author_association: "NONE" }]))).out.target_needs_qa_pr_ref, nine);
      assert.equal((await run(ok([{ body, created_at: "1" }]))).out.target_needs_qa_pr_ref, nine);
    });

    test("same-timestamp ties resolve to the newest-first feed's first entry", () => {
      const sha = SHA.slice(0, 12);
      const feed = [
        { body: trailer("FAIL", 9, sha), created_at: "T", author_association: "OWNER" }, // newer
        { body: trailer("PASS", 9, sha), created_at: "T", author_association: "OWNER" }, // older
      ];
      assert.equal(passAtHead(prs[0], parseQaTrailers(feed)), false);
    });
  });

  test("the zero-count and failed-read branches each emit both keys empty", async () => {
    const zero = await runBoard({ board: { ready_for_agent: 0, needs_qa: 0 }, needsQa: ok([{ number: 55 }]), pulls: ok([pr(9, "f", "Closes #55")]) });
    assert.ok(!zero.calls.includes("needs-qa"), "a zero count skips the read");
    assert.equal(zero.out.target_needs_qa_pr_ref, "");
    assert.equal(zero.out.target_needs_qa_pr_head, "");
    const failed = await runBoard({ board: { ready_for_agent: 0, needs_qa: 2 }, needsQa: EMPTY });
    assert.equal(failed.out.target_needs_qa_pr_ref, "");
    assert.equal(failed.out.target_needs_qa_pr_head, "");
    assert.ok(failed.notes.some((n) => n.includes("(issue #4576)")));
  });
});

// ---------------------------------------------------------------------------
// #4739 — Target dev resume pick (the shared dev-resume pick, Target policy)
// ---------------------------------------------------------------------------

describe("target-board — target_dev_resume_pick (issue #4739)", () => {
  const PR_57 = pr(57, "feature/resume-176", "Closes #176");
  const resume = async (ndr: GhJsonRead, pulls: GhJsonRead, prRefs?: PrRefsAvailability) => {
    const r = await runBoard({ needsDevResume: ndr, pulls }, prRefs);
    return { pick: r.out.target_dev_resume_pick, notes: r.notes };
  };

  test("needs-dev-resume issue + referencing open PR yields the pick (lowest issue number wins)", async () => {
    const r = await resume(ok(issues(4452, 176)), ok([pr(901, "feature/resume-4452", "Closes #4452"), PR_57]));
    assert.equal(r.pick, "issue-176:57:feature/resume-176");
  });

  test("needs-dev-resume issue with no PR yields none", async () => {
    assert.equal((await resume(ok(issues(176)), ok([]))).pick, "none");
  });

  test("a PR that REFERENCES but does not CLOSE the issue never qualifies", async () => {
    assert.equal((await resume(ok(issues(176)), ok([pr(57, "feature/resume-176", "Refs #176")]))).pick, "none");
  });

  test("a PR closing TWO issues never qualifies (the pin must be unambiguous)", async () => {
    assert.equal((await resume(ok(issues(176, 177)), ok([pr(57, "feature/resume-176", "Closes #176\n\nCloses #177")]))).pick, "none");
  });

  test("empty or unreadable payload yields none", async () => {
    assert.equal((await resume(ok([]), ok([]))).pick, "none");
    const degraded = await resume(EMPTY, ok([PR_57]));
    assert.equal(degraded.pick, "none");
    assert.ok(degraded.notes.some((n) => n.includes("#4739")));
    const garbage = await resume({ kind: "unparseable" }, ok([PR_57]));
    assert.equal(garbage.pick, "none");
    assert.ok(garbage.notes.some((n) => n.includes("#4739")));
    const noRefs = await resume(ok(issues(176)), ok([PR_57]), { ok: false, error: "predicate unavailable" });
    assert.equal(noRefs.pick, "none");
    assert.ok(noRefs.notes.some((n) => n.includes("#4739")));
  });

  test("draft PR yields none", async () => {
    assert.equal((await resume(ok(issues(176)), ok([pr(57, "feature/resume-176", "Closes #176", { draft: true })]))).pick, "none");
  });

  test("two PRs closing one issue yield none (ambiguous pin)", async () => {
    const r = await resume(ok(issues(176)), ok([pr(57, "feature/resume-176", "Closes #176"), pr(58, "feature/other-176", "Closes #176")]));
    assert.equal(r.pick, "none");
  });

  test("PR-shaped entries in the issues payload are filtered out (.pull_request)", async () => {
    assert.equal((await resume(ok([{ number: 176, pull_request: { url: "https://example/issue/176" } }]), ok([PR_57]))).pick, "none");
  });

  test("a head.ref containing ':' never qualifies (wire-shape poison)", async () => {
    assert.equal((await resume(ok(issues(176)), ok([pr(57, "we:ird", "Closes #176")]))).pick, "none");
  });

  test("a failed resume read is a null pick (the none fallback)", async () => {
    const r = await runBoard({ needsDevResume: EMPTY });
    assert.equal(r.out.target_dev_resume_pick, "none");
  });

  test("a failed resume read never flips the lane-degraded flag (INV-4), and reuses the one pulls read (INV-3)", async () => {
    const r = await runBoard({ board: { ready_for_agent: 0 }, needsDevResume: EMPTY });
    assert.equal(r.value.laneDegraded, false);
    assert.equal(r.calls.filter((c) => c === "pulls").length, 1, "exactly one open-PR read feeds every Target consumer");
  });

  test("ONE dev-resume pick serves both realms: the policies differ only in selection", () => {
    const candidates = [
      { pr: 57, headRefName: "a" },
      { pr: 58, headRefName: "b" },
      { pr: 40, headRefName: "c" },
    ];
    const closes: Record<number, number> = { 57: 176, 58: 176, 40: 300 };
    const base = { candidates, resumeIssues: new Set([176, 300]), closing: (c: { pr: number }) => new Set([closes[c.pr]]) };
    assert.deepEqual(pickDevResume({ ...base, policy: "lowest-pr" }), { issue: 300, pr: 40, headRefName: "c" });
    assert.deepEqual(pickDevResume({ ...base, policy: "lowest-unambiguous-issue" }), { issue: 300, pr: 40, headRefName: "c" });
    assert.deepEqual(pickDevResume({ ...base, resumeIssues: new Set([176]), policy: "lowest-pr" }), { issue: 176, pr: 57, headRefName: "a" });
    assert.equal(pickDevResume({ ...base, resumeIssues: new Set([176]), policy: "lowest-unambiguous-issue" }), null);
  });
});

// ---------------------------------------------------------------------------
// #3710 / #3973 / #4130 / #4528 — scan-board signals
// ---------------------------------------------------------------------------

const rows = (n: number, labels: string[] = ["needs-triage"]) => Array.from({ length: n }, (_, i) => ({ number: i + 1, labels }));

async function runScan(o: { rows?: unknown; read?: GhJsonRead; limit?: number; laneDegraded?: boolean; adr?: boolean }) {
  const fake = fakeTarget({ scanIssues: o.read ?? ok(o.rows ?? []) });
  const outcome = await collectTargetScanBoards({
    github: fake.github,
    ghListLimit: o.limit ?? 100,
    laneDegraded: o.laneDegraded ?? false,
    workspace: "/ws",
    adrPresent: () => o.adr ?? false,
  });
  return { out: scanView(outcome.value), value: outcome.value };
}

describe("target-scan-boards — truncation signal (issue #3710)", () => {
  test("a board under the page size reports truncated=false", async () => {
    assert.equal((await runScan({ rows: rows(35) })).out.target_board_signals_truncated, "false");
  });

  test("a row count exactly at the page size reports truncated=true", async () => {
    assert.equal((await runScan({ rows: rows(100) })).out.target_board_signals_truncated, "true");
  });

  test("truncation is ADVISORY — it never flips a dispatch-gating signal", async () => {
    const out = (await runScan({ rows: [...rows(60), ...rows(40, ["wire-or-retire", "needs-triage"])], adr: true })).out;
    assert.equal(out.target_board_signals_truncated, "true");
    assert.equal(out.wire_or_retire_target_available, "true");
    assert.equal(out.target_cleanup_board_saturated, "false");
    assert.equal(out.design_qa_target_due, "true");
  });

  test("truncation and degradation stay separate keys with opposite meanings", async () => {
    const out = (await runScan({ rows: rows(100) })).out;
    assert.equal(out.target_board_signals_degraded, "false");
    assert.equal(out.target_board_signals_truncated, "true");
  });

  test("the classifier honours the shared limit rather than hardcoding 100", async () => {
    assert.equal((await runScan({ rows: rows(30), limit: 30 })).out.target_board_signals_truncated, "true");
  });

  test("the key is emitted on the degraded branch too, so decide.py never sees it missing", async () => {
    const out = (await runScan({ read: EMPTY })).out;
    assert.equal(out.target_board_signals_degraded, "true");
    assert.equal(out.target_board_signals_truncated, "false");
  });
});

describe("target-scan-boards — wire-or-retire unlabelled advisory count (issue #3973)", () => {
  const scan = (r: { labels: string[] }[]) => classifyTargetScan(r, { limit: 100 });

  test("wire-or-retire + bug only is counted (the live #760 case)", () => {
    const s = scan([{ labels: ["wire-or-retire", "bug"] }]);
    assert.equal(s.wireOrRetireUnlabelled, 1);
    assert.equal(s.wireOrRetireTriage, 0);
  });

  test("a bare wire-or-retire label (no other label) is counted", () => {
    assert.equal(scan([{ labels: ["wire-or-retire"] }]).wireOrRetireUnlabelled, 1);
  });

  test("wire-or-retire + needs-triage is NOT counted (already resolver-visible)", () => {
    const s = scan([{ labels: ["wire-or-retire", "needs-triage"] }]);
    assert.equal(s.wireOrRetireUnlabelled, 0);
    assert.equal(s.wireOrRetireTriage, 1);
  });

  test("wire-or-retire + ready-for-human is NOT counted (resolver's UNCLEAR verdict)", () => {
    assert.equal(scan([{ labels: ["wire-or-retire", "ready-for-human"] }]).wireOrRetireUnlabelled, 0);
  });

  test("wire-or-retire + ready-for-agent is NOT counted (WIRE/RETIRE verdict)", () => {
    assert.equal(scan([{ labels: ["wire-or-retire", "ready-for-agent"] }]).wireOrRetireUnlabelled, 0);
  });

  test("wire-or-retire + blocked is NOT counted (blocked is a lifecycle label)", () => {
    assert.equal(scan([{ labels: ["wire-or-retire", "blocked"] }]).wireOrRetireUnlabelled, 0);
  });

  test("a non-wire-or-retire issue is never counted", () => {
    assert.equal(scan([{ labels: ["bug", "enhancement"] }]).wireOrRetireUnlabelled, 0);
  });

  test("the AND predicate is unchanged: wire-or-retire + ready-for-agent stays out of wire_or_retire_target_triage", async () => {
    const out = (await runScan({ rows: [{ labels: ["wire-or-retire", "ready-for-agent"] }] })).out;
    assert.equal(out.wire_or_retire_target_triage, "0");
    assert.equal(out.wire_or_retire_target_available, "false");
  });

  test("a mixed board counts only the lifecycle-less wire-or-retire items", async () => {
    const out = (
      await runScan({
        rows: [
          { number: 760, labels: ["wire-or-retire", "bug"] },
          { labels: ["wire-or-retire", "needs-triage"] },
          { labels: ["wire-or-retire", "ready-for-agent"] },
          { labels: ["wire-or-retire", "ready-for-human"] },
          { labels: ["wire-or-retire", "blocked"] },
          { labels: ["wire-or-retire"] },
          { labels: ["bug"] },
        ],
      })
    ).out;
    assert.equal(out.wire_or_retire_target_unlabelled, "2");
    assert.equal(out.wire_or_retire_target_triage, "1");
    assert.equal(out.wire_or_retire_target_available, "true");
  });

  test("the key is emitted on every branch so decide.py never sees it missing", async () => {
    for (const read of [ok([]), EMPTY, { kind: "unparseable" } as GhJsonRead]) {
      assert.ok("wire_or_retire_target_unlabelled" in (await runScan({ read })).out);
    }
  });

  test("a degraded/unreachable board read emits 0, never a spurious non-zero", async () => {
    assert.equal((await runScan({ read: EMPTY })).out.wire_or_retire_target_unlabelled, "0");
  });
});

describe("target-scan-boards — lane degraded accumulator (issue #4130)", () => {
  test("a failed counts read latches the lane flag the scan collector receives", async () => {
    const r = await runBoard({ issuesFallback: EMPTY });
    assert.equal(r.value.laneDegraded, true);
  });

  test("the healthy per-item branch emits the ACCUMULATED verdict, not a hard false", async () => {
    assert.equal((await runScan({ rows: rows(1), laneDegraded: true })).out.target_board_signals_degraded, "true");
    assert.equal((await runScan({ rows: rows(1), laneDegraded: false })).out.target_board_signals_degraded, "false");
  });

  test("the fail-closed per-item branch also latches the accumulator", async () => {
    const r = await runScan({ read: EMPTY, laneDegraded: false });
    assert.equal(r.value.signalsDegraded, true);
    assert.equal(r.out.target_board_signals_degraded, "true");
  });

  test("a failed counts read is distinguishable from a genuinely zero board", async () => {
    const zero = await runBoard({ issuesFallback: ok([]) });
    assert.equal(zero.value.laneDegraded, false);
    assert.equal(zero.out.target_ready_for_agent, "0");
    const failed = await runBoard({ issuesFallback: EMPTY });
    assert.equal(failed.value.laneDegraded, true);
  });
});

describe("target-scan-boards — design_qa_target ADR-presence gate (issue #4528)", () => {
  test("due defaults to false when no design ADR is present (fail closed)", async () => {
    const out = (await runScan({ rows: [{ labels: ["needs-triage"] }] })).out;
    assert.equal(out.design_qa_target_adr_present, "false");
    assert.equal(out.design_qa_target_saturated, "false");
    assert.equal(out.design_qa_target_due, "false");
  });

  test("ADR present + reachable unsaturated board emits due=true", async () => {
    const out = (await runScan({ rows: [{ labels: ["needs-triage"] }], adr: true })).out;
    assert.equal(out.design_qa_target_adr_present, "true");
    assert.equal(out.design_qa_target_due, "true");
  });

  test("the CSB shape — board reachable, no design ADR — stays dormant without saturating", async () => {
    const out = (await runScan({ rows: [{ labels: ["bug"] }] })).out;
    assert.equal(out.design_qa_target_saturated, "false");
    assert.equal(out.design_qa_target_due, "false");
  });

  test("ADR presence never rescues a saturated board (the anti-flood cap stays FIRST)", async () => {
    const out = (await runScan({ rows: rows(6, ["design-qa"]), adr: true })).out;
    assert.equal(out.design_qa_target_saturated, "true");
    assert.equal(out.design_qa_target_due, "false");
  });

  test("saturated depends only on the design-qa count vs the cap of 5, never on ADR presence", async () => {
    assert.equal((await runScan({ rows: rows(6, ["design-qa"]), adr: true })).out.design_qa_target_saturated, "true");
    assert.equal((await runScan({ rows: rows(6, ["design-qa"]) })).out.design_qa_target_saturated, "true");
    assert.equal((await runScan({ rows: rows(2, ["design-qa"]), adr: true })).out.design_qa_target_saturated, "false");
    assert.equal((await runScan({ rows: rows(2, ["design-qa"]) })).out.design_qa_target_saturated, "false");
  });

  test("the advisory adr_present key is emitted on every branch (no schema signal, so decide.py cannot read it — the #5085 replay contract)", async () => {
    assert.equal((await runScan({ read: EMPTY, adr: true })).out.design_qa_target_adr_present, "true");
    assert.equal((await runScan({ read: { kind: "unparseable" }, adr: true })).out.design_qa_target_adr_present, "true");
  });

  test("the glob matches only design-language ADRs under the workspace", () => {
    const ws = mkdtempSync(join(tmpdir(), "dqa-ws-"));
    try {
      assert.equal(designLanguageAdrPresent(ws), false);
      mkdirSync(join(ws, "docs", "adr"), { recursive: true });
      writeFileSync(join(ws, "docs", "adr", "0001-founding-scaffold.md"), "# founding\n");
      assert.equal(designLanguageAdrPresent(ws), false);
      writeFileSync(join(ws, "docs", "adr", "0005-design-language.md"), "# design\n");
      assert.equal(designLanguageAdrPresent(ws), true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("the glob fails closed on an unresolved workspace", () => {
    assert.equal(designLanguageAdrPresent(""), false);
  });

  test("the ADR glob is identical in the collector and the playbook (drift pin)", () => {
    assert.equal(DESIGN_QA_ADR_GLOB, "docs/adr/*design-language*.md");
    const playbook = readFileSync(join(REPO_ROOT, "docs", "operator-playbooks", "hydra-design-qa.md"), "utf-8");
    assert.ok(playbook.includes(DESIGN_QA_ADR_GLOB), "hydra-design-qa.md must re-check the SAME glob literal");
  });

  test("hydra-design-qa.md resolves the Target seam and carries no Target literal", () => {
    const playbook = readFileSync(join(REPO_ROOT, "docs", "operator-playbooks", "hydra-design-qa.md"), "utf-8");
    assert.match(playbook, /@include _fragments\/target-seam-preamble\.md/);
    assert.ok(!playbook.includes("hydra-betting"));
  });
});

// ---------------------------------------------------------------------------
// #4411 — target_risk_surface_json (ported from the pipefail suite)
// ---------------------------------------------------------------------------

describe("target-risk-surface — one well-formed blob, fail-closed (issue #4411)", () => {
  const run = async (facts: () => unknown) => JSON.stringify(targetRiskSurfaceBlob((await collectTargetRiskSurface({ facts })).value));
  const payload = (text: string) => JSON.parse(text);

  test("a manifest ok:false (the documented failure signal) is carried as-is", async () => {
    const text = await run(() => ({ manifest: { ok: false, errors: ["no resolvable Target Manifest"] } }));
    const p = payload(text);
    assert.equal(p.ok, false);
    assert.deepEqual(p.errors, ["no resolvable Target Manifest"]);
    assert.ok(!text.includes("unreachable"));
  });

  test("a healthy manifest is carried as-is", async () => {
    const p = payload(await run(() => ({ manifest: { ok: true, appSubdir: "web", surfaceRepoRelative: ["web/src/risk/"] } })));
    assert.equal(p.ok, true);
    assert.equal(p.appSubdir, "web");
  });

  test("the production facts read stays quiet on a missing manifest (bash parity: print-target-facts 2>/dev/null)", async () => {
    const prevRoot = process.env.TARGET_MANIFEST_ROOT;
    process.env.TARGET_MANIFEST_ROOT = join(tmpdir(), "ts-no-such-manifest-root");
    const captured: string[] = [];
    const origError = console.error;
    const origWarn = console.warn;
    const origWrite = process.stderr.write.bind(process.stderr);
    console.error = (...a: unknown[]) => void captured.push(a.map(String).join(" "));
    console.warn = (...a: unknown[]) => void captured.push(a.map(String).join(" "));
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let stdout: string;
    try {
      stdout = await run(productionTargetDeps().facts);
    } finally {
      console.error = origError;
      console.warn = origWarn;
      process.stderr.write = origWrite;
      if (prevRoot === undefined) delete process.env.TARGET_MANIFEST_ROOT;
      else process.env.TARGET_MANIFEST_ROOT = prevRoot;
    }
    assert.deepEqual(captured, [], "no extra stderr — the old collector discarded print-target-facts' stderr");
    assert.equal(payload(stdout).ok, false, "a missing manifest still fails closed");
  });

  test("an unresolvable facts read still fails closed to a well-formed object", async () => {
    const p = payload(
      await run(() => {
        throw new Error("manifest root unreadable");
      }),
    );
    assert.equal(p.ok, false);
    assert.deepEqual(p.errors, ["target_risk_surface_json: manifest root unreadable"]);
  });
});

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

describe("turn-snapshot CLI — Target collectors (ADR-0043 slice 4)", () => {
  test("the Target collectors are registered and their flags validated", () => {
    const a = parseArgs(["--collectors", "target-scan-boards,target-risk-surface", "--format", "values", "--target-lane-degraded", "1"]);
    assert.ok(!("error" in a));
    assert.equal(a.targetLaneDegraded, true);
    assert.ok("error" in parseArgs(["--collectors", "target-board", "--format", "values", "--target-lane-degraded", "yes"]));
    assert.ok("error" in parseArgs(["--collectors", "target-board", "--format", "values", "--target-work-queue", "4"]), "the retired flag is now unknown");
  });

  test("a crashing Target collector reports a note and returns its fail-closed fallback (exit 0)", async () => {
    let stdout = "";
    let stderr = "";
    const code = await main(
      ["--collectors", "target-board", "--format", "values"],
      {
        github: unusedOrchGithub,
        now: () => 0,
        sleep: async () => {},
        target: () => {
          throw new Error("boom");
        },
      },
      { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
    );
    assert.equal(code, 0);
    assert.match(stderr, /target turn-snapshot target-board collector crashed \(boom\)/);
    const value = JSON.parse(stdout)["target-board"] as TargetBoardSnapshot;
    assert.equal(boardView(value).target_dev_resume_pick, "none");
    assert.equal(boardView(value).target_ready_for_agent, "0");
    assert.equal(value.laneDegraded, true);
  });

  test("a pr-gate-only invocation never builds the Target deps", async () => {
    let built = false;
    const port = new Proxy({} as TurnSnapshotGithub, { get: () => async () => ({ kind: "empty" }) });
    await main(["--collectors", "pr-gate", "--format", "values"], {
      github: port,
      now: () => 0,
      sleep: async () => {},
      target: () => {
        built = true;
        throw new Error("unexpected");
      },
    }, { stdout: () => {}, stderr: () => {} });
    assert.equal(built, false);
  });
});

// ---------------------------------------------------------------------------
// A malformed payload degrades, never throws (#5084, the #4934 per-field contract)
// ---------------------------------------------------------------------------

describe("Target board family — a malformed payload degrades, never throws (#5084)", () => {
  const MALFORMED_READS: readonly GhJsonRead[] = [
    { kind: "unparseable" },
    ok(null),
    ok(true),
    ok("text"),
    ok({ a: 1 }),
    ok([null, 7, "x", [], { number: true, labels: null, head: 5, body: {}, html_url: [], pull_request: {} }, { number: 3.5, head: { ref: {} }, draft: [] }]),
  ];
  const MALFORMED_BOARDS: readonly unknown[] = [null, [], 7, "x", { degraded: { a: 1 }, ready_for_agent: 1 }, { ready_for_agent: [], needs_qa: {}, glm_withheld: { a: 1 }, blocker_excluded: "x" }];

  MALFORMED_READS.forEach((read, i) => {
    test(`every read malformed (shape #${i}) → the board and scan collectors resolve, degrading only their own fields`, async () => {
      for (const board of MALFORMED_BOARDS) {
        const r = await runBoard({ board, issuesFallback: read, blockerSearch: read, pulls: read, rfa: read, inProgress: read, needsQa: read, needsDevResume: read, verdicts: read, scanIssues: read });
        assert.ok(!r.value.counts.ok || r.value.counts.value.every(([k, v]) => typeof k === "string" && typeof v === "string"), `shape #${i}: count lines are text`);
        assert.ok(!r.value.wip.ok || Number.isInteger(r.value.wip.value.live), `shape #${i}: the WIP count is an integer`);
        assert.ok(r.value.devResumePick.ok === false || r.value.devResumePick.value === null, `shape #${i}: no pin from a malformed payload`);
        assert.doesNotThrow(() => JSON.stringify(r.value));
      }
      const scan = await runScan({ read });
      assert.equal(scan.value.signals.ok, read.kind === "ok", `shape #${i}: only an unreadable scan read degrades the scan signals`);
    });
  });

  test("the board's `degraded` flag: an EMPTY list / object reads healthy, a non-empty one routes to the gh fallback", async () => {
    const healthy = { ready_for_agent: 2, needs_qa: 0, needs_triage: 0, needs_research: 0 };
    for (const unset of [[], {}, 0, null]) {
      const r = await runBoard({ board: { ...healthy, degraded: unset } });
      assert.ok(!r.calls.includes("issuesFallback"), `${JSON.stringify(unset)} is not a degraded flag`);
    }
    for (const set of [[1], { a: 1 }, true]) {
      const r = await runBoard({ board: { ...healthy, degraded: set }, issuesFallback: ok([]) });
      assert.ok(r.calls.includes("issuesFallback"), `${JSON.stringify(set)} is a degraded flag`);
    }
  });

  test("a numbered fallback / blocker-search row whose `labels` is a scalar or an object reads as unlabelled — the collector resolves, only boardState degrades", async () => {
    const row = (n: number, labels: string[], body = "") => ({ number: n, labels: labels.map((name) => ({ name })), body });
    for (const labels of ["x", 7, true, { a: {} }]) {
      const what = `labels ${JSON.stringify(labels)}`;
      const r = await runBoard({
        issuesFallback: ok([{ number: 4, labels, body: "" }, row(5, ["needs-triage"]), row(100, ["ready-for-agent"], "Blocked by #900")]),
        blockerSearch: ok([{ number: 900, labels }]),
      });
      assert.equal(r.value.counts.ok, true, what);
      assert.equal(r.out.target_needs_triage, "1", `${what}: the well-formed row still counts`);
      assert.equal(r.out.target_ready_blocker_excluded, "1", `${what}: the blocker-search row still reads as open`);
      assert.equal(r.value.laneDegraded, false, what);
      assert.deepEqual(r.degraded.map((d) => d.field), ["boardState"], `${what}: the board-endpoint marker is the only one`);
    }
  });

  test("a healthy count that is not a string prints as JSON text; only a decimal integer counts", () => {
    assert.deepEqual(countsOf({ ready_for_agent: 3, needs_qa: "2", needs_triage: null, needs_research: [] }), {
      target_ready_for_agent: "3",
      target_needs_qa: "2",
      target_needs_triage: "null",
      target_needs_research: "[]",
      target_ready_blocker_excluded: "0",
    });
    assert.equal(adjustedReadyForAgent({ base: " 1_2 ", ready: [true, 5], inflight: new Set([1, 5]), glmWithheld: [], blockerExcluded: [] }), 10, "a bool issue number reads 0/1");
    assert.equal(adjustedReadyForAgent({ base: "null", ready: [], inflight: new Set(), glmWithheld: [], blockerExcluded: [] }), 0);
  });

  test("a throwing or malformed facts source fails the risk surface closed, never the turn", async () => {
    for (const facts of [() => { throw new Error("boom"); }, () => null, () => ({ manifest: [] }), () => ({ manifest: "x" })]) {
      const o = await collectTargetRiskSurface({ facts });
      assert.equal(o.value.manifest.ok, false);
      assert.equal(o.degraded.length, 1);
    }
  });
});

// ---------------------------------------------------------------------------
// #5957 — the R / P sets behind the dev_target zero-yield reset
// ---------------------------------------------------------------------------
describe("target-board — readyNumbers / openPrNumbers are whole or null (issue #5957)", () => {
  const board = { ready_for_agent: 2, needs_qa: 0, needs_triage: 0, needs_research: 0 };

  test("well-formed rows read as ascending deduplicated sets, PR-shaped ready rows filtered", async () => {
    const r = await runBoard({
      board,
      rfa: ok([...issues(9, 4, 9), { number: 11, pull_request: {} }]),
      pulls: ok([pr(16, "b", null), pr(15, "a", null)]),
    });
    assert.deepEqual([r.value.readyNumbers, r.value.openPrNumbers], [[4, 9], [15, 16]]);
  });

  test("empty payload lists read as empty sets, not failed reads", async () => {
    const r = await runBoard({ board, rfa: ok([]), pulls: ok([]) });
    assert.deepEqual([r.value.readyNumbers, r.value.openPrNumbers], [[], []]);
  });

  test("a failed ready read nulls readyNumbers only", async () => {
    const r = await runBoard({ board, rfa: EMPTY, pulls: ok([pr(15, "a", null)]) });
    assert.deepEqual([r.value.readyNumbers, r.value.openPrNumbers], [null, [15]]);
  });

  test("a failed open-PR read nulls openPrNumbers only", async () => {
    const r = await runBoard({ board, rfa: ok(issues(4)), pulls: EMPTY });
    assert.deepEqual([r.value.readyNumbers, r.value.openPrNumbers], [[4], null]);
  });

  for (const [name, bad] of [["numberless", {}], ["non-integer", { number: 3.5 }], ["null", null]] as const) {
    test(`a ${name} ready row nulls readyNumbers rather than yielding a partial set`, async () => {
      const r = await runBoard({ board, rfa: ok([...issues(4), bad]) });
      assert.equal(r.value.readyNumbers, null);
    });

    test(`a ${name} open-PR row nulls openPrNumbers rather than yielding a partial set`, async () => {
      const r = await runBoard({ board, pulls: ok([pr(15, "a", null), bad]) });
      assert.equal(r.value.openPrNumbers, null);
    });
  }
});
