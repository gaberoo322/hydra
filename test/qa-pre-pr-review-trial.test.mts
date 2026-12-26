/**
 * The pre-PR review trial (ADR-0046 amendment): the arm rule, the PR-body record line, the pre-PR packet
 * mode of scripts/qa/packet.ts and the read-only report. No test touches live gh, Redis or the network.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  KEEP_MIN_FIRST_REVIEW_PASS_RATE,
  PRE_PR_REVIEW_VALUES,
  TRIAL_PRS_PER_ARM,
  foldPrePrTrial,
  parsePrePrRecord,
  renderPrePrRecord,
  resolvePrePrArm,
  type TrialPrInput,
} from "../src/qa/pre-pr-trial.ts";
import { resolvePrePrReviewFromText, resolveRolloutSwitches } from "../src/qa/rollout-switches.ts";
import { runPrePrCli, runPrePrPacket } from "../scripts/qa/packet.ts";
import { buildTrialReport } from "../scripts/qa/pre-pr-trial-report.ts";
import { PrePrPacketResultSchema } from "../src/schemas/qa-plumbing-cli.ts";
import type { CmdResult, PlumbingPorts } from "../scripts/qa/_lib.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PACKET = join(ROOT, "scripts", "qa", "packet.ts");

describe("pre-pr-review switch", () => {
  test("the stages are exactly off and trial", () => {
    assert.deepEqual([...PRE_PR_REVIEW_VALUES], ["off", "trial"]);
  });

  test("a missing config, key, unparsable file or foreign value resolves off", () => {
    assert.equal(resolvePrePrReviewFromText(undefined), "off");
    assert.equal(resolvePrePrReviewFromText("{oops"), "off");
    assert.equal(resolvePrePrReviewFromText("[]"), "off");
    assert.equal(resolvePrePrReviewFromText("{}"), "off");
    for (const bad of ["on", "A", "Trial", 1, null, ["trial"]]) {
      assert.equal(resolveRolloutSwitches({ "pre-pr-review": bad })["pre-pr-review"], "off");
    }
  });

  test("trial passes through and adding the key does not disturb reviewer-commits or report either key as unknown", () => {
    const r = resolveRolloutSwitches({ "reviewer-commits": "A", "pre-pr-review": "trial" });
    assert.equal(r["pre-pr-review"], "trial");
    assert.equal(r["reviewer-commits"], "A");
    assert.deepEqual(r.reasons, []);
  });
});

describe("resolvePrePrArm", () => {
  test("an off switch gives off for every issue", () => {
    for (const n of [1, 2, 6188, 6187]) assert.equal(resolvePrePrArm("off", n), "off");
  });

  test("under trial an even positive issue is trial and an odd one control", () => {
    assert.equal(resolvePrePrArm("trial", 6188), "trial");
    assert.equal(resolvePrePrArm("trial", 6187), "control");
  });

  test("a non-integer, zero, negative or absent issue is off", () => {
    for (const bad of [0, -2, 2.5, Number.NaN, undefined, null, "6188"]) {
      assert.equal(resolvePrePrArm("trial", bad), "off", String(bad));
    }
  });
});

describe("Pre-PR-Review record line", () => {
  test("render then parse round-trips for the trial arm, ran yes and no", () => {
    for (const ran of [true, false]) {
      const line = renderPrePrRecord("trial", ran);
      assert.ok(line !== null);
      assert.deepEqual(parsePrePrRecord(`intro\n\n${line}\n\nClose #1`), { kind: "recorded", arm: "trial", ran });
    }
  });

  test("the control arm always renders ran=no", () => {
    assert.equal(renderPrePrRecord("control", true), "Pre-PR-Review: arm=control ran=no");
    assert.deepEqual(parsePrePrRecord(renderPrePrRecord("control", true)), { kind: "recorded", arm: "control", ran: false });
  });

  test("the off arm renders no line", () => {
    assert.equal(renderPrePrRecord("off", true), null);
  });

  test("no line, a malformed line or a control line claiming ran=yes parses as unrecorded", () => {
    for (const body of [
      "",
      "no record here",
      "Pre-PR-Review: arm=trial",
      "Pre-PR-Review: arm=other ran=yes",
      "Pre-PR-Review: arm=control ran=yes",
      "see Pre-PR-Review: arm=trial ran=yes mid-sentence",
    ]) {
      assert.deepEqual(parsePrePrRecord(body), { kind: "unrecorded" }, body);
    }
    assert.deepEqual(parsePrePrRecord(undefined), { kind: "unrecorded" });
  });
});

describe("packet --pre-pr (runPrePrPacket)", () => {
  const ok = (stdout: string): CmdResult => ({ ok: true, stdout });
  const standardsOk = async () => ({ ok: true as const, found: true as const, path: "/x", text: "RULES-TEXT", parsed: { rules: [], sections: [] } as never });
  const HEAD = "a".repeat(40);
  const BASE = "b".repeat(40);

  function fakePorts(over: { git?: (argv: string[]) => CmdResult | undefined; http?: PlumbingPorts["http"] } = {}) {
    const calls: { git: string[][]; http: string[]; gh: string[][] } = { git: [], http: [], gh: [] };
    const ports = {
      async git(argv: string[]) {
        calls.git.push(argv);
        const o = over.git?.(argv);
        if (o) return o;
        if (argv[0] === "rev-parse") return ok(`${HEAD}\n`);
        if (argv[0] === "merge-base") return ok(`${BASE}\n`);
        if (argv[0] === "diff" && argv.includes("--name-only")) return ok("src/a.ts\n");
        if (argv[0] === "diff") return ok("DIFF-BODY\n");
        if (argv[0] === "show") return ok("A-BODY\n");
        return ok("");
      },
      async gh(argv: string[]) {
        calls.gh.push(argv);
        return ok("");
      },
      http: over.http ?? (async (path: string) => {
        calls.http.push(path);
        return { status: 200, body: JSON.stringify({ found: true, concept: { anchorRef: "issue-6188" } }) };
      }),
    } as unknown as PlumbingPorts;
    return { ports, calls };
  }

  function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "pre-pr-packet-test-"));
    return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  test("the trial arm builds the review, standards and spec material from the merge-base to HEAD", async () => {
    await withDir(async (dir) => {
      const { ports, calls } = fakePorts();
      const r = await runPrePrPacket({ issue: 6188, body: "Closes #6188", switchValue: "trial", armOnly: false }, ports, { loadStandards: standardsOk, outDir: dir });
      PrePrPacketResultSchema.parse(r);
      assert.equal(r.arm, "trial");
      assert.equal(r.recordLineRan, "Pre-PR-Review: arm=trial ran=yes");
      assert.equal(r.recordLineNotRun, "Pre-PR-Review: arm=trial ran=no");
      const review = readFileSync(r.reviewPacketPath as string, "utf8");
      assert.match(review, /DIFF-BODY/);
      assert.match(review, /===== src\/a\.ts @ aaaaaaaaaaaa =====\nA-BODY/);
      assert.match(readFileSync(r.standardsPacketPath as string, "utf8"), /^RULES-TEXT/);
      assert.deepEqual(JSON.parse(readFileSync(r.specInputPath as string, "utf8")), { anchorRef: "issue-6188" });
      assert.ok(calls.git.some((a) => a.join(" ") === `diff ${BASE}...${HEAD}`));
      assert.deepEqual(calls.http, ["/api/design-concepts/6188/resolve"]);
    });
  });

  test("the control arm and the off arm build nothing and call nothing", async () => {
    for (const [value, issue, arm] of [["trial", 6187, "control"], ["off", 6188, "off"]] as const) {
      const { ports, calls } = fakePorts();
      const r = await runPrePrPacket({ issue, body: "b", switchValue: value, armOnly: false }, ports, { loadStandards: standardsOk });
      assert.equal(r.arm, arm);
      assert.equal(r.reviewPacketPath, null);
      assert.equal(r.recordLineRan, null);
      assert.deepEqual([calls.git.length, calls.http.length, calls.gh.length], [0, 0, 0]);
    }
    const control = await runPrePrPacket({ issue: 6187, body: "b", switchValue: "trial", armOnly: false }, fakePorts().ports, { loadStandards: standardsOk });
    assert.equal(control.recordLineNotRun, "Pre-PR-Review: arm=control ran=no");
  });

  test("the arm-only form of a trial issue names the arm and builds nothing", async () => {
    const { ports, calls } = fakePorts();
    const r = await runPrePrPacket({ issue: 6188, body: null, switchValue: "trial", armOnly: true }, ports, { loadStandards: standardsOk });
    assert.equal(r.arm, "trial");
    assert.equal(r.reviewPacketPath, null);
    assert.equal(calls.git.length, 0);
  });

  test("an unreadable standards catalog still resolves with the arm, ran=no and a named reason", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      const r = await runPrePrPacket({ issue: 6188, body: "b", switchValue: "trial", armOnly: false }, fakePorts().ports, {
        loadStandards: async () => ({ ok: false as const, message: "EACCES" }) as never,
      });
      assert.equal(r.arm, "trial");
      assert.equal(r.recordLineNotRun, "Pre-PR-Review: arm=trial ran=no");
      assert.equal(r.reviewPacketPath, null);
      assert.deepEqual(r.degraded, ["standards-unreadable"]);
    } finally {
      console.error = origErr;
    }
  });

  test("a git failure resolves with null packet paths and a named reason", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      const { ports } = fakePorts({ git: (argv) => (argv[0] === "merge-base" ? { ok: false, stderr: "fatal" } : undefined) });
      const r = await runPrePrPacket({ issue: 6188, body: "b", switchValue: "trial", armOnly: false }, ports, { loadStandards: standardsOk });
      assert.equal(r.reviewPacketPath, null);
      assert.deepEqual(r.degraded, ["git-unresolved"]);
    } finally {
      console.error = origErr;
    }
  });

  test("a missing design concept skips the Spec half and still returns the Standards material", async () => {
    await withDir(async (dir) => {
      const { ports } = fakePorts({ http: async () => ({ status: 404, body: JSON.stringify({ found: false, reason: "none" }) }) });
      const r = await runPrePrPacket({ issue: 6188, body: "b", switchValue: "trial", armOnly: false }, ports, { loadStandards: standardsOk, outDir: dir });
      assert.equal(r.specInputPath, null);
      assert.ok(r.specSkippedReason !== null);
      assert.ok(r.standardsPacketPath !== null);
      assert.ok(r.degraded.includes("spec-skipped"));
      assert.deepEqual(readdirSync(dir).sort(), ["review-packet.txt", "standards-packet.txt"]);
    });
  });

  test("the packet mode makes no GitHub write", async () => {
    await withDir(async (dir) => {
      const { ports, calls } = fakePorts();
      await runPrePrPacket({ issue: 6188, body: "b", switchValue: "trial", armOnly: false }, ports, { loadStandards: standardsOk, outDir: dir });
      assert.deepEqual(calls.gh, []);
    });
  });

  const withRolloutRoot = async (value: string | null, fn: () => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "pre-pr-root-"));
    const prev = process.env.HYDRA_QA_ROLLOUT_ROOT;
    const quiet = console.error;
    try {
      if (value !== null) {
        mkdirSync(join(dir, "config", "orchestrator"), { recursive: true });
        writeFileSync(join(dir, "config", "orchestrator", "qa-rollout.json"), JSON.stringify({ "pre-pr-review": value }));
      }
      process.env.HYDRA_QA_ROLLOUT_ROOT = dir;
      console.error = () => {};
      await fn();
    } finally {
      console.error = quiet;
      if (prev === undefined) delete process.env.HYDRA_QA_ROLLOUT_ROOT;
      else process.env.HYDRA_QA_ROLLOUT_ROOT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const boom = async (): Promise<PlumbingPorts> => {
    throw new Error("ports boom");
  };

  test("a ports construction failure on the trial arm keeps the arm and renders the ran=no record line", async () => {
    await withRolloutRoot("trial", async () => {
      const res = await runPrePrCli({ issue: 6188, body: "x", armOnly: false }, boom);
      assert.equal(res.arm, "trial");
      assert.deepEqual(res.degraded, ["packet-crashed"]);
      assert.equal(res.recordLineNotRun, renderPrePrRecord("trial", false));
      assert.equal(res.reviewPacketPath, null);
    });
  });

  test("a ports construction failure on the control arm keeps the control record line", async () => {
    await withRolloutRoot("trial", async () => {
      const res = await runPrePrCli({ issue: 6187, body: "x", armOnly: false }, boom);
      assert.equal(res.arm, "control");
      assert.deepEqual(res.degraded, ["packet-crashed"]);
      assert.equal(res.recordLineNotRun, renderPrePrRecord("control", false));
    });
  });

  test("a ports construction failure with the switch off resolves off with the packet-crashed reason", async () => {
    await withRolloutRoot(null, async () => {
      const res = await runPrePrCli({ issue: 6188, body: "x", armOnly: false }, boom);
      assert.equal(res.arm, "off");
      assert.deepEqual(res.degraded, ["packet-crashed"]);
      assert.equal(res.recordLineNotRun, null);
    });
  });

  test("a working ports builder still resolves the arm through the CLI body", async () => {
    const res = await runPrePrCli({ issue: 6188, body: null, armOnly: true }, async () => ({}) as PlumbingPorts);
    assert.deepEqual(res.degraded, []);
    assert.equal(res.arm, "off");
  });

  test("the spawned arm-only CLI reads the switch from HYDRA_QA_ROLLOUT_ROOT", () => {
    const dir = mkdtempSync(join(tmpdir(), "pre-pr-root-"));
    try {
      const arm = (issue: string, cfg: string | null): string => {
        const r = spawnSync("node", ["--experimental-strip-types", "--no-warnings", PACKET, "--pre-pr", "--issue", issue, "--arm-only"], {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...process.env, HYDRA_QA_ROLLOUT_ROOT: dir },
        });
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout).arm;
      };
      // no config under the fixture root: missing means off
      assert.equal(arm("6188", null), "off");
      // a config under the fixture root: trial switch splits on parity
      spawnSync("mkdir", ["-p", join(dir, "config", "orchestrator")]);
      writeFileSync(join(dir, "config", "orchestrator", "qa-rollout.json"), JSON.stringify({ "pre-pr-review": "trial" }));
      assert.equal(arm("6188", null), "trial");
      assert.equal(arm("6187", null), "control");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("foldPrePrTrial", () => {
  const trailer = (pr: number, round: number, verdict: "PASS" | "FAIL") =>
    `QA-Verdict: ${verdict} pr=${pr} round=${round} sha=abcdef123456 blockers=0 max_severity=none`;
  const pr = (n: number, line: string, trailers: string[], tokens: number | null): TrialPrInput => ({
    pr: n,
    issue: n,
    body: `Closes #${n}\n\n${line}`,
    verdictBodies: trailers,
    tokens,
  });

  test("PRs land in trial, control and trial-not-run buckets; a PR with no record line is in none", () => {
    const report = foldPrePrTrial([
      pr(1, "Pre-PR-Review: arm=trial ran=yes", [trailer(1, 1, "PASS")], 100),
      pr(2, "Pre-PR-Review: arm=control ran=no", [trailer(2, 1, "FAIL"), trailer(2, 2, "PASS")], 200),
      pr(3, "Pre-PR-Review: arm=trial ran=no", [trailer(3, 1, "PASS")], 50),
      pr(4, "no record", [trailer(4, 1, "PASS")], 10),
    ]);
    assert.deepEqual(report.buckets.trial.prs, [1]);
    assert.deepEqual(report.buckets.control.prs, [2]);
    assert.deepEqual(report.buckets["trial-not-run"].prs, [3]);
  });

  test("first-review pass rate counts only the first-round trailer naming that PR", () => {
    const report = foldPrePrTrial([
      pr(1, "Pre-PR-Review: arm=control ran=no", [trailer(1, 1, "PASS")], null),
      pr(2, "Pre-PR-Review: arm=control ran=no", [trailer(2, 1, "FAIL"), trailer(2, 2, "PASS")], null),
      // a PASS trailer naming another PR must not count for PR 3
      pr(3, "Pre-PR-Review: arm=control ran=no", [trailer(99, 1, "PASS")], null),
    ]);
    const c = report.buckets.control;
    assert.equal(c.firstReviewCovered, 2);
    assert.equal(c.firstReviewPasses, 1);
    assert.equal(c.firstReviewPassRate, 0.5);
  });

  test("mean rounds uses the highest round per PR", () => {
    const report = foldPrePrTrial([
      pr(1, "Pre-PR-Review: arm=control ran=no", [trailer(1, 1, "FAIL"), trailer(1, 2, "FAIL"), trailer(1, 3, "PASS")], null),
      pr(2, "Pre-PR-Review: arm=control ran=no", [trailer(2, 1, "PASS")], null),
    ]);
    assert.equal(report.buckets.control.meanRounds, 2);
  });

  test("an unknown token figure is left out of the mean and the covered count is reported", () => {
    const report = foldPrePrTrial([
      pr(1, "Pre-PR-Review: arm=control ran=no", [], 100),
      pr(2, "Pre-PR-Review: arm=control ran=no", [], null),
      pr(3, "Pre-PR-Review: arm=control ran=no", [], 300),
    ]);
    assert.equal(report.buckets.control.meanTokens, 200);
    assert.equal(report.buckets.control.tokensCovered, 2);
    assert.equal(report.buckets.control.mergedPrs, 3);
  });

  function arms(trialPass: number, trialTokens: number, controlTokens: number) {
    const rows: TrialPrInput[] = [];
    for (let i = 0; i < TRIAL_PRS_PER_ARM; i++) {
      rows.push(pr(1000 + i, "Pre-PR-Review: arm=trial ran=yes", [trailer(1000 + i, 1, i < trialPass ? "PASS" : "FAIL")], trialTokens));
      rows.push(pr(2000 + i, "Pre-PR-Review: arm=control ran=no", [trailer(2000 + i, 1, "PASS")], controlTokens));
    }
    return foldPrePrTrial(rows);
  }

  test("the trial is incomplete until both arms reach the exported count", () => {
    const partial = foldPrePrTrial([pr(1, "Pre-PR-Review: arm=trial ran=yes", [], 1)]);
    assert.equal(partial.complete, false);
    assert.equal(partial.keep, null);
    assert.equal(arms(20, 1, 1).complete, true);
  });

  test("keep holds only at the pass-rate floor with tokens no higher than control", () => {
    const floor = Math.ceil(TRIAL_PRS_PER_ARM * KEEP_MIN_FIRST_REVIEW_PASS_RATE);
    assert.equal(arms(floor, 100, 100).keep, true);
    assert.equal(arms(floor - 1, 100, 100).keep, false, "just under the pass-rate floor");
    assert.equal(arms(floor, 101, 100).keep, false, "tokens above control");
  });

  test("trial-not-run PRs count toward neither arm's end", () => {
    const rows: TrialPrInput[] = [];
    for (let i = 0; i < TRIAL_PRS_PER_ARM; i++) {
      rows.push(pr(1000 + i, "Pre-PR-Review: arm=trial ran=no", [], null));
      rows.push(pr(2000 + i, "Pre-PR-Review: arm=control ran=no", [], null));
    }
    assert.equal(foldPrePrTrial(rows).complete, false);
  });
});

describe("buildTrialReport", () => {
  test("a token read failure degrades tokens to unknown and still returns a report", async () => {
    const r = await buildTrialReport(
      {
        listMergedPrs: async () => [{ number: 5, body: "Closes #5\n\nPre-PR-Review: arm=control ran=no" }],
        verdictBodies: async () => [],
        tokensByAnchor: async () => null,
      },
      10,
    );
    assert.deepEqual(r.degraded, ["tokens-unavailable"]);
    assert.equal(r.buckets.control.mergedPrs, 1);
    assert.equal(r.buckets.control.meanTokens, null);
  });

  test("tokens are joined by the issue the PR closes", async () => {
    const r = await buildTrialReport(
      {
        listMergedPrs: async () => [{ number: 5, body: "Closes #77\n\nPre-PR-Review: arm=control ran=no" }],
        verdictBodies: async () => [],
        tokensByAnchor: async () => new Map([["issue-77", 4200]]),
      },
      10,
    );
    assert.equal(r.buckets.control.meanTokens, 4200);
  });
});

describe("dev child flow — Pre-PR review section", () => {
  const flow = readFileSync(join(ROOT, "docs", "operator-playbooks", "_fragments", "hydra-dev-child-flow.md"), "utf8");
  const start = flow.indexOf("## Pre-PR review");
  assert.ok(start !== -1, "hydra-dev-child-flow.md is missing the Pre-PR review section");
  const next = flow.indexOf("\n## ", start + 1);
  const section = flow.slice(start, next === -1 ? undefined : next).replace(/\s+/g, " ");

  test("the section spawns one blocking reviewer, then re-runs the gates and never spawns a second", () => {
    assert.match(section, /exactly ONE `general-purpose` sub-agent with `run_in_background: false`/);
    assert.match(section, /re-run Gates 1 to 4 on the new HEAD/);
    assert.match(section, /Never spawn a second reviewer/);
  });

  test("the section forbids a QA verdict from the pre-PR review", () => {
    assert.match(section, /never a QA verdict: write no `QA-Verdict:` trailer/);
  });

  test("a review that did not run is recorded with the not-run line", () => {
    assert.match(section, /a spawn error, an empty return or a missing findings block is a review that did not run, so use `\.recordLineNotRun`/);
  });
});
