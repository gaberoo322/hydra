/**
 * test/lifecycle-file.test.mts — `fileWorkItem` (src/lifecycle/file.ts) at its
 * interface, with fake gh + advance, plus the `file` verb of
 * scripts/lifecycle.ts on the paths that stop before any GitHub write.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  fileWorkItem,
  parseIssueNumber,
  type AdvanceResult,
  type FileWorkItemDeps,
  type FileWorkItemInput,
} from "../src/lifecycle/index.ts";
import type { AdvanceInput } from "../src/lifecycle/seam.ts";

const URL_77 = "https://github.com/o/r/issues/77";
const OK: AdvanceResult = { ok: true, issue: 77, from: null, to: "needs-triage", observed: { state: "OPEN", labels: [] } };
const NOOP: AdvanceResult = { ...OK, noop: true };
const REFUSED = (code: string): AdvanceResult => ({ ok: false, issue: 77, code, written: false });

const INPUT: FileWorkItemInput = { title: "t", body: "b", flagLabels: ["cleanup-scan"], actor: "tester" };
const LANE = { to: "hitl-grill", reason: "scope-negotiation", rationale: "why" };

function fakes(answers: AdvanceResult[] = [], stdout = `${URL_77}\n`) {
  const gh: string[][] = [];
  const advanced: AdvanceInput[] = [];
  const deps: FileWorkItemDeps = {
    repo: "o/r",
    gh: async (args) => {
      gh.push(args);
      return { ok: true, data: { stdout } };
    },
    advance: async (input) => {
      advanced.push(input);
      return answers[advanced.length - 1] ?? OK;
    },
  };
  return { deps, gh, advanced };
}

describe("fileWorkItem (#5899)", () => {
  test("created: flag labels only at create, then one needs-triage write", async () => {
    const { deps, gh, advanced } = fakes();
    const res = await fileWorkItem(INPUT, deps);
    assert.deepEqual(res, { ok: true, issue: 77, url: URL_77, state: "needs-triage", raced: false });
    assert.deepEqual(gh, [["issue", "create", "--repo", "o/r", "--title", "t", "--body", "b", "--label", "cleanup-scan"]]);
    assert.deepEqual(advanced, [{ issue: 77, to: "needs-triage", actor: "tester" }]);
  });

  test("created with lane: needs-triage first, then the lane with its reason and rationale", async () => {
    const { deps, advanced } = fakes();
    const res = await fileWorkItem({ ...INPUT, lane: LANE }, deps);
    assert.ok(res.ok === true && res.state === "hitl-grill");
    assert.deepEqual(advanced, [
      { issue: 77, to: "needs-triage", actor: "tester" },
      { issue: 77, to: "hitl-grill", reason: "scope-negotiation", rationale: "why", actor: "tester" },
    ]);
  });

  test("a needs-triage lane writes once", async () => {
    const { deps, advanced } = fakes();
    const res = await fileWorkItem({ ...INPUT, lane: { to: "needs-triage" } }, deps);
    assert.ok(res.ok === true && res.state === "needs-triage");
    assert.equal(advanced.length, 1);
  });

  test("raced via noop: the backstop winning the first write is success with raced true", async () => {
    const { deps, advanced } = fakes([NOOP]);
    const res = await fileWorkItem({ ...INPUT, lane: LANE }, deps);
    assert.ok(res.ok === true && res.raced === true && res.state === "hitl-grill");
    assert.equal(advanced.length, 2);
  });

  test("create failed: stage create with the gh code and no state write", async () => {
    const { deps, advanced } = fakes();
    deps.gh = async () => ({ ok: false, code: "gh-auth-failed", stderr: "no" });
    assert.deepEqual(await fileWorkItem(INPUT, deps), { ok: false, stage: "create", code: "gh-auth-failed" });
    assert.equal(advanced.length, 0);
  });

  test("a thrown gh call is returned as crashed at stage create", async () => {
    const { deps } = fakes();
    deps.gh = async () => {
      throw new TypeError("spawn blew up");
    };
    assert.deepEqual(await fileWorkItem(INPUT, deps), { ok: false, stage: "create", code: "crashed" });
  });

  test("unparseable URL: stage parse carries stdout truncated to 200 chars and writes no state", async () => {
    const { deps, advanced } = fakes([], "x".repeat(300));
    const res = await fileWorkItem(INPUT, deps);
    assert.deepEqual(res, { ok: false, stage: "parse", code: "gh-url-unparseable", stdout: "x".repeat(200) });
    assert.equal(advanced.length, 0);
  });

  test("first-state refused: one attempt, illegal-transition is not success", async () => {
    const { deps, advanced } = fakes([REFUSED("illegal-transition")]);
    const res = await fileWorkItem({ ...INPUT, lane: LANE }, deps);
    assert.deepEqual(res, { ok: false, stage: "first-state", code: "illegal-transition", issue: 77, url: URL_77, state: null });
    assert.equal(advanced.length, 1, "no retry and no lane write after a refusal");
  });

  test("lane refused: the item is reported in needs-triage", async () => {
    const { deps, advanced } = fakes([OK, REFUSED("gate-refused")]);
    const res = await fileWorkItem({ ...INPUT, lane: LANE }, deps);
    assert.deepEqual(res, { ok: false, stage: "lane", code: "gate-refused", issue: 77, url: URL_77, state: "needs-triage" });
    assert.equal(advanced.length, 2);
  });

  test("state label in flagLabels is refused before any gh call", async () => {
    const { deps, gh } = fakes();
    const res = await fileWorkItem({ ...INPUT, flagLabels: ["cleanup-scan", "ready-for-agent"] }, deps);
    assert.deepEqual(res, { ok: false, stage: "create", code: "state-label-at-create" });
    assert.equal(gh.length, 0);
  });

  test("a thrown advance is returned as crashed at the stage it hit", async () => {
    for (const failAt of [1, 2]) {
      const { deps } = fakes();
      let n = 0;
      deps.advance = async () => {
        if (++n === failAt) throw new TypeError("seam down");
        return OK;
      };
      const res = await fileWorkItem({ ...INPUT, lane: LANE }, deps);
      assert.ok(res.ok === false && res.code === "crashed" && res.stage === (failAt === 1 ? "first-state" : "lane"));
    }
  });

  test("parseIssueNumber reads the last issue URL line and never yields 0", () => {
    assert.equal(parseIssueNumber("https://github.com/o/r/issues/12\n"), 12);
    assert.equal(parseIssueNumber("https://github.com/o/r/issues/3\nhttps://github.com/o/r/issues/12\nnote\n"), 12);
    assert.equal(parseIssueNumber("https://github.com/o/r/issues/0"), null);
    assert.equal(parseIssueNumber("https://github.com/o/r/issues/12#issuecomment-1"), null);
    assert.equal(parseIssueNumber("nope"), null);
  });
});

describe("lifecycle CLI file verb (#5899)", () => {
  const CLI = fileURLToPath(new URL("../scripts/lifecycle.ts", import.meta.url));
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], {
      input: "body from stdin",
      encoding: "utf8",
      env: { ...process.env, HYDRA_GH_BIN: "/nonexistent/gh" },
      timeout: 30_000,
    });
  const base = ["file", "--title", "t", "--body-file", "-", "--actor", "tester"];

  test("exit 1 with one JSON result line when a state label is passed as --label", () => {
    const out = run([...base, "--label", "cleanup-scan", "--label", "needs-qa"]);
    assert.equal(out.status, 1, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout.trim()), { ok: false, stage: "create", code: "state-label-at-create" });
  });

  test("exit 1 at stage create when gh cannot run", () => {
    const out = run(base);
    assert.equal(out.status, 1, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout.trim()), { ok: false, stage: "create", code: "gh-not-installed" });
  });

  test("exit 2 on usage errors, printing no result line", () => {
    for (const args of [["file", "--title", "t"], [...base, "--reason", "scoped"], ["file", "--title", "t", "--body-file", "/nonexistent", "--actor", "a"]]) {
      const out = run(args);
      assert.equal(out.status, 2, out.stderr);
      assert.equal(out.stdout, "");
    }
  });
});
