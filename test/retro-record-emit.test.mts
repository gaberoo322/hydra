/**
 * test/retro-record-emit.test.mts — scripts/retro/record-emit.ts decision
 * function (issue #5739), driven with fakes: no Redis, gh or network IO.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { runRecordEmit, main, targetSeenCue, type RecordEmitPorts } from "../scripts/retro/record-emit.ts";
import type { RetroSeenEntry } from "../src/redis/retro-seen.ts";
import { fromTargetLabel } from "../src/board-labels.ts";
import { PROMOTION_THRESHOLD } from "../src/pattern-memory/constants.ts";
import { promoteSeenCue } from "../src/pattern-memory/cross-target-promotion.ts";
import { HITL_GRILL_INBOX_CAP } from "../src/autopilot/turn-snapshot/board-saturation.ts";
import { fileWorkItem, type AdvanceResult, type FileWorkItemDeps } from "../src/lifecycle/index.ts";

const OK_ADVANCE = { ok: true, issue: 77, from: null, to: "needs-triage", observed: { state: "needs-triage", labels: [] } } as unknown as AdvanceResult;
const REFUSED = (code: string): AdvanceResult => ({ ok: false, issue: 77, code, written: false });

function fakePorts(
  over: Partial<RecordEmitPorts> & Partial<Pick<FileWorkItemDeps, "gh" | "advance">> = {},
  files: Record<string, string> = {},
) {
  const calls: string[] = [];
  const recorded: RetroSeenEntry[] = [];
  const bumped: string[] = [];
  const { gh, advance, ...portOver } = over;
  const filing: FileWorkItemDeps = {
    repo: "o/r",
    gh:
      gh ??
      (async () => {
        calls.push("gh");
        return { ok: true, data: { stdout: "https://github.com/o/r/issues/77\n" } };
      }),
    advance:
      advance ??
      (async () => {
        calls.push("advance");
        return OK_ADVANCE;
      }),
  };
  const ports: RecordEmitPorts = {
    fileWorkItem: (input) => fileWorkItem(input, filing),
    async recordSeen(e) {
      calls.push("record");
      recorded.push(e);
    },
    async bumpRecurrence(c) {
      bumped.push(c);
      return 1;
    },
    async getSeen() {
      return { a: {} as RetroSeenEntry, b: {} as RetroSeenEntry };
    },
    async getRecurrence() {
      return { a: 2 };
    },
    async ensureFromTargetLabel(id) {
      calls.push(`label:${id}`);
      return fromTargetLabel(id);
    },
    targetRepo: (id) => (id === "alpha" || id === "beta" ? `acme/${id}` : null),
    activeTargets: () => [{ id: "alpha", repo: "acme/alpha" }],
    async fileTargetIssue(repo) {
      calls.push(`target-issue:${repo}`);
      return { ok: true, issue: 31 };
    },
    async openHitlGrillCount() {
      return 0;
    },
    async getTargetLedger() {
      return [];
    },
    async exampleLines(id) {
      return [`example from ${id}`];
    },
    now: () => "2026-11-25T00:00:00.000Z",
    readFile: (p) => files[p] ?? "body",
    ...portOver,
  };
  return { ports, calls, recorded, bumped };
}

const ISSUE_ARGV = ["issue", "--title", "t", "--body-file", "f", "--cue", "some-cue", "--run-id", "run-1"];

describe("retro record-emit", () => {
  test("issue runs gh create, advance, record in order and records the issue ref", async () => {
    const { ports, calls, recorded } = fakePorts();
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 0);
    assert.deepEqual(calls, ["gh", "advance", "record"]);
    assert.deepEqual(recorded, [{ cue: "some-cue", decision: "issue", runId: "run-1", ref: "77", at: "2026-11-25T00:00:00.000Z" }]);
  });

  test("a refused first-state advance leaves the cue unrecorded and exits 1 with the code", async () => {
    const { ports, recorded } = fakePorts({ advance: async () => REFUSED("parked:cap") });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 1);
    assert.equal(out.result.code, "parked:cap");
    assert.equal(out.result.issue, 77);
    assert.equal(recorded.length, 0);
  });

  test("a flag whose value is missing or another --flag is a usage error and creates nothing", async () => {
    for (const argv of [
      ["issue", "--title", "--body-file", "f", "--cue", "c", "--run-id", "r"],
      ["issue", "--title", "t", "--body-file", "f", "--cue", "c", "--run-id"],
    ]) {
      const { ports, calls } = fakePorts();
      const out = await runRecordEmit(argv, ports);
      assert.equal(out.code, 2);
      assert.equal(out.result.code, "usage");
      assert.deepEqual(calls, []);
    }
  });

  test("a well-formed flag list still runs (sibling shape keeps its verdict)", async () => {
    const { ports, calls } = fakePorts();
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 0);
    assert.deepEqual(calls, ["gh", "advance", "record"]);
  });

  test("a noop first-state answer (reconcile backstop won the race) records the cue", async () => {
    const noop = { ...(OK_ADVANCE as object), noop: true } as unknown as AdvanceResult;
    const { ports, recorded } = fakePorts({ advance: async () => noop });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 0);
    assert.equal(recorded.length, 1);
  });

  test("main reports crashed with exit 1 when port construction throws", async () => {
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (writes.push(String(c)), true)) as typeof process.stdout.write;
    const origErr = console.error;
    console.error = () => {};
    let code: number;
    try {
      code = await main(["pr"], () => {
        throw new Error("redis down");
      });
    } finally {
      process.stdout.write = orig;
      console.error = origErr;
    }
    assert.equal(code, 1);
    assert.equal(JSON.parse(writes.join("")).code, "crashed");
  });

  test("illegal-transition is a final refusal: one attempt, cue unrecorded", async () => {
    let n = 0;
    const { ports, recorded } = fakePorts({ advance: async () => (n++, REFUSED("illegal-transition")) });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 1);
    assert.equal(out.result.code, "illegal-transition");
    assert.equal(n, 1);
    assert.equal(recorded.length, 0);
  });

  test("a seam throw exits 1 unrecorded", async () => {
    const { ports, recorded } = fakePorts({
      advance: async () => {
        throw new Error("boom");
      },
    });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 1);
    assert.equal(recorded.length, 0);
  });

  test("an unparseable gh issue create stdout exits 1 before any advance", async () => {
    const { ports, calls } = fakePorts({ gh: async () => ({ ok: true, data: { stdout: "no url" } }) });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 1);
    assert.ok(!calls.includes("advance"));
  });

  test("a failed gh create runs no later step", async () => {
    const { ports, calls } = fakePorts({ gh: async () => ({ ok: false, code: "gh-auth-failed", stderr: "" }) });
    const out = await runRecordEmit(ISSUE_ARGV, ports);
    assert.equal(out.code, 1);
    assert.ok(!calls.includes("advance") && !calls.includes("record"));
  });

  test("recheck preserves every field but at, and never creates or advances", async () => {
    const entry = { cue: "review:check:x", decision: "issue", runId: "r", ref: "5", at: "old" };
    const { ports, calls, recorded } = fakePorts({}, { "e.json": JSON.stringify([entry]) });
    const out = await runRecordEmit(["recheck", "--entries-file", "e.json"], ports);
    assert.equal(out.code, 0);
    assert.deepEqual(recorded, [{ ...entry, at: "2026-11-25T00:00:00.000Z" }]);
    assert.deepEqual(calls, ["record"]);
  });

  test("pr writes decision pr", async () => {
    const { ports, recorded } = fakePorts();
    const out = await runRecordEmit(["pr", "--cue", "c", "--run-id", "r", "--ref", "9"], ports);
    assert.equal(out.code, 0);
    assert.equal(recorded[0].decision, "pr");
    assert.equal(recorded[0].ref, "9");
  });

  test("ledger bumps once per cue in order and prints the seenCues and recurrence shape", async () => {
    const { ports, bumped } = fakePorts({}, { "c.json": JSON.stringify(["x", "y"]) });
    const out = await runRecordEmit(["ledger", "--cues-file", "c.json"], ports);
    assert.equal(out.code, 0);
    assert.deepEqual(bumped, ["x", "y"]);
    assert.deepEqual(out.result, { seenCues: ["a", "b"], recurrence: { a: 2 } });
  });

  test("missing flags and unknown verbs exit 2", async () => {
    const { ports } = fakePorts();
    assert.equal((await runRecordEmit(["issue"], ports)).code, 2);
    assert.equal((await runRecordEmit(["nope"], ports)).code, 2);
  });

  describe("Target sub-pass (ADR-0048 D8)", () => {
    test("issue --target files a builder lesson on the Hydra repo with the from-target label and a Target-scoped seen cue", async () => {
      const filedWith: unknown[] = [];
      const { ports, recorded } = fakePorts({
        fileWorkItem: async (input) => (filedWith.push(input), { ok: true, issue: 77, url: "u", state: "needs-triage", raced: false }),
      });
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "alpha"], ports);
      assert.equal(out.code, 0);
      assert.deepEqual((filedWith[0] as { flagLabels: string[] }).flagLabels, [fromTargetLabel("alpha")]);
      assert.equal(recorded[0].cue, "target:alpha:some-cue");
    });

    test("issue --target --quirk files on the Target's own repo and not on the Hydra repo", async () => {
      const { ports, calls, recorded } = fakePorts();
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "alpha", "--quirk"], ports);
      assert.equal(out.code, 0);
      assert.ok(calls.includes("target-issue:acme/alpha"));
      assert.ok(!calls.includes("gh"), "a quirk must not create a Hydra-repo issue");
      assert.equal(recorded[0].ref, "31");
      assert.equal(recorded[0].cue, "target:alpha:some-cue");
    });

    test("--quirk with an id the registry does not resolve files nothing", async () => {
      const { ports, calls, recorded } = fakePorts();
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "ghost", "--quirk"], ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "unknown-target");
      assert.deepEqual(calls, []);
      assert.deepEqual(recorded, []);
    });

    test("issue --target answers a parse-stage filing failure with its code and the raw stdout, recording nothing", async () => {
      const { ports, recorded } = fakePorts({
        gh: async () => ({ ok: true, data: { stdout: "not a url" } }),
      });
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "alpha"], ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.stdout, "not a url");
      assert.deepEqual(recorded, []);
    });

    test("issue --target for an id the registry does not resolve files nothing", async () => {
      const { ports, calls, recorded } = fakePorts();
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "ghost"], ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "unknown-target");
      assert.deepEqual(calls, []);
      assert.deepEqual(recorded, []);
    });

    test("--quirk without --target is a usage error", async () => {
      const { ports, calls } = fakePorts();
      const out = await runRecordEmit([...ISSUE_ARGV, "--quirk"], ports);
      assert.equal(out.code, 2);
      assert.deepEqual(calls, []);
    });

    test("a Target quirk refused by its repo leaves the cue unrecorded", async () => {
      const { ports, recorded } = fakePorts({ fileTargetIssue: async () => ({ ok: false, code: "gh-auth-failed" }) });
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "alpha", "--quirk"], ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "gh-auth-failed");
      assert.deepEqual(recorded, []);
    });

    test("ledger --target returns only that Target's seen cues, stripped to the bare cue", async () => {
      const entry = {} as RetroSeenEntry;
      const { ports } = fakePorts({
        getSeen: async () => ({ "target:alpha:one": entry, "target:beta:two": entry, "plain-cue": entry }),
      });
      const out = await runRecordEmit(["ledger", "--cues-file", "c.json", "--target", "alpha"], {
        ...ports,
        readFile: () => "[]",
      });
      assert.deepEqual(out.result.seenCues, ["one"]);
    });

    test("ledger without --target returns only run-pass seen cues, dropping Target-scoped and promotion keys", async () => {
      const entry = {} as RetroSeenEntry;
      const { ports } = fakePorts({
        getSeen: async () => ({
          [targetSeenCue("alpha", "one")]: entry,
          [promoteSeenCue("shared-gotcha")]: entry,
          "plain-cue": entry,
          "review:check:some-slug": entry,
        }),
      });
      const out = await runRecordEmit(["ledger", "--cues-file", "c.json"], { ...ports, readFile: () => "[]" });
      assert.deepEqual(out.result.seenCues, ["plain-cue", "review:check:some-slug"]);
    });

    test("ledger without --target filters Target-scoped counters out of the recurrence map", async () => {
      const { ports } = fakePorts({
        getRecurrence: async () => ({ "plain-cue": 3, [targetSeenCue("alpha", "plain-cue")]: 5 }),
      });
      const out = await runRecordEmit(["ledger", "--cues-file", "c.json"], { ...ports, readFile: () => "[]" });
      assert.deepEqual(out.result.recurrence, { "plain-cue": 3 });
    });

    test("ledger --target bumps the Target-scoped counter, never the bare cue, and returns its counters stripped", async () => {
      const { ports, bumped } = fakePorts({
        getRecurrence: async () => ({ "plain-cue": 3, [targetSeenCue("alpha", "plain-cue")]: 1, [targetSeenCue("beta", "plain-cue")]: 7 }),
      });
      const out = await runRecordEmit(["ledger", "--cues-file", "c.json", "--target", "alpha"], {
        ...ports,
        readFile: () => JSON.stringify(["plain-cue"]),
      });
      assert.deepEqual(bumped, [targetSeenCue("alpha", "plain-cue")]);
      assert.deepEqual(out.result.recurrence, { "plain-cue": 1 });
    });

    test("targets lists the active registry Targets and fails when the registry is unreadable", async () => {
      const ok = await runRecordEmit(["targets"], fakePorts().ports);
      assert.deepEqual(ok.result, { ok: true, targets: [{ id: "alpha", repo: "acme/alpha" }] });
      const bad = await runRecordEmit(["targets"], fakePorts({ activeTargets: () => null }).ports);
      assert.equal(bad.code, 1);
      assert.equal(bad.result.code, "registry-unreadable");
    });
  });

  describe("hitl-grill lane cap", () => {
    const TWO = [
      { targetId: "alpha", cue: "shared-gotcha", count: PROMOTION_THRESHOLD },
      { targetId: "beta", cue: "shared-gotcha", count: PROMOTION_THRESHOLD },
    ];

    test("issue at the cap creates nothing, records no cue and exits 1 with hitl-grill-lane-full", async () => {
      const { ports, calls, recorded } = fakePorts({ openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP });
      const out = await runRecordEmit(ISSUE_ARGV, ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "hitl-grill-lane-full");
      assert.deepEqual(calls, []);
      assert.deepEqual(recorded, []);
    });

    test("issue one under the cap files as usual", async () => {
      const { ports, calls } = fakePorts({ openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP - 1 });
      const out = await runRecordEmit(ISSUE_ARGV, ports);
      assert.equal(out.code, 0);
      assert.deepEqual(calls, ["gh", "advance", "record"]);
    });

    test("an unreadable count (null or thrown) refuses with hitl-grill-count-unreadable and records no cue", async () => {
      for (const openHitlGrillCount of [async () => null, async (): Promise<number | null> => { throw new Error("boom"); }]) {
        const { ports, calls, recorded } = fakePorts({ openHitlGrillCount });
        const out = await runRecordEmit(ISSUE_ARGV, ports);
        assert.equal(out.code, 1);
        assert.equal(out.result.code, "hitl-grill-count-unreadable");
        assert.deepEqual(calls, []);
        assert.deepEqual(recorded, []);
      }
    });

    test("promote at the cap files nothing on the Hydra repo", async () => {
      const { ports, calls, recorded } = fakePorts({
        openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP,
        getTargetLedger: async () => TWO,
      });
      const out = await runRecordEmit(["promote", "--run-id", "run-1"], ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "hitl-grill-lane-full");
      assert.deepEqual(calls, []);
      assert.deepEqual(recorded, []);
    });

    test("issue --target --quirk still files on the Target repo at the cap", async () => {
      const { ports, calls } = fakePorts({ openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP });
      const out = await runRecordEmit([...ISSUE_ARGV, "--target", "alpha", "--quirk"], ports);
      assert.equal(out.code, 0);
      assert.deepEqual(calls, ["target-issue:acme/alpha", "record"]);
    });
  });

  describe("promote", () => {
    const TWO_TARGETS = [
      { targetId: "alpha", cue: "shared-gotcha", count: PROMOTION_THRESHOLD },
      { targetId: "beta", cue: "shared-gotcha", count: PROMOTION_THRESHOLD },
    ];
    const TWO_CUES = [
      ...TWO_TARGETS,
      { targetId: "alpha", cue: "other-gotcha", count: PROMOTION_THRESHOLD },
      { targetId: "beta", cue: "other-gotcha", count: PROMOTION_THRESHOLD },
    ];
    const PROMOTE_ARGV = ["promote", "--run-id", "run-1"];

    test("--dry-run plans but files and records nothing", async () => {
      const { ports, calls, recorded } = fakePorts({ getTargetLedger: async () => TWO_TARGETS });
      const out = await runRecordEmit([...PROMOTE_ARGV, "--dry-run"], ports);
      assert.equal(out.code, 0);
      assert.equal(out.result.dryRun, true);
      assert.equal((out.result.candidates as unknown[]).length, 1);
      assert.deepEqual(calls, []);
      assert.deepEqual(recorded, []);
    });

    test("without --dry-run it files one issue carrying a from-target label per Target, then records the promote cue", async () => {
      const filedWith: { title: string; flagLabels: string[] }[] = [];
      const { ports, recorded } = fakePorts({
        getTargetLedger: async () => TWO_TARGETS,
        fileWorkItem: async (input) => (
          filedWith.push(input as never),
          { ok: true, issue: 90, url: "u", state: "needs-triage", raced: false }
        ),
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.code, 0);
      assert.equal(filedWith.length, 1);
      assert.deepEqual(filedWith[0].flagLabels, [fromTargetLabel("alpha"), fromTargetLabel("beta")]);
      assert.equal(filedWith[0].title, "promote(cross-target): shared-gotcha on alpha, beta");
      assert.deepEqual(recorded.map((r) => r.cue), [promoteSeenCue("shared-gotcha")]);
    });

    test("a refused filing leaves the promote cue unrecorded and exits 1", async () => {
      const { ports, recorded } = fakePorts({
        getTargetLedger: async () => TWO_TARGETS,
        fileWorkItem: async () => ({ ok: false, stage: "create", code: "gh-auth-failed" }),
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.code, 1);
      assert.deepEqual(recorded, []);
    });

    test("both modes answer with the same fields", async () => {
      const dry = await runRecordEmit([...PROMOTE_ARGV, "--dry-run"], fakePorts({ getTargetLedger: async () => TWO_TARGETS }).ports);
      const applied = await runRecordEmit(PROMOTE_ARGV, fakePorts({ getTargetLedger: async () => TWO_TARGETS }).ports);
      assert.deepEqual(Object.keys(applied.result).sort(), Object.keys(dry.result).sort());
      assert.deepEqual(applied.result.candidates, dry.result.candidates);
      assert.deepEqual(applied.result.promoted, [{ cue: "shared-gotcha", issue: 77 }]);
      assert.deepEqual(dry.result.promoted, []);
    });

    test("a ledger read failure exits 1 with ledger-failed and files nothing", async () => {
      const { ports, calls } = fakePorts({
        getTargetLedger: async () => {
          throw new Error("redis down");
        },
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.code, 1);
      assert.equal(out.result.code, "ledger-failed");
      assert.deepEqual(calls, []);
    });

    test("a seen-cue write failure after filing reports record-failed with the filed issue, and promotes nothing", async () => {
      const { ports } = fakePorts({
        getTargetLedger: async () => TWO_TARGETS,
        recordSeen: async () => {
          throw new Error("redis down");
        },
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.code, 1);
      assert.deepEqual(out.result.promoted, []);
      assert.deepEqual(out.result.failures, [{ cue: "shared-gotcha", code: "record-failed", issue: 77 }]);
    });

    test("a cue whose promote cue is already seen files nothing", async () => {
      const filed: unknown[] = [];
      const { ports } = fakePorts({
        getTargetLedger: async () => TWO_TARGETS,
        getSeen: async () => ({ [promoteSeenCue("shared-gotcha")]: {} as RetroSeenEntry }),
        fileWorkItem: async (input) => (filed.push(input), { ok: true, issue: 1, url: "u", state: "needs-triage", raced: false }),
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.code, 0);
      assert.deepEqual(filed, []);
    });

    test("promote re-reads the lane before each filing and holds back what the cap no longer admits", async () => {
      const filed: unknown[] = [];
      const { ports } = fakePorts({
        openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP - 1,
        getTargetLedger: async () => TWO_CUES,
        fileWorkItem: async (input) => (filed.push(input), { ok: true, issue: 90, url: "u", state: "needs-triage", raced: false }),
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(filed.length, 1);
      assert.equal((out.result.promoted as unknown[]).length, 1);
      const promotedCue = (out.result.promoted as { cue: string }[])[0].cue;
      const heldBack = out.result.heldBack as { cue: string }[];
      assert.equal(heldBack.length, 1);
      assert.notEqual(heldBack[0].cue, promotedCue);
      assert.equal(out.result.code, "hitl-grill-lane-full");
      assert.equal(out.code, 1);
    });

    test("a refused promote still prints candidates, skipped, promoted, failures and heldBack beside the code", async () => {
      const { ports } = fakePorts({
        openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP,
        getTargetLedger: async () => TWO_TARGETS,
      });
      const out = await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(out.result.code, "hitl-grill-lane-full");
      assert.equal(out.result.open, HITL_GRILL_INBOX_CAP);
      assert.equal((out.result.candidates as unknown[]).length, 1);
      assert.deepEqual(out.result.promoted, []);
      assert.deepEqual(out.result.skipped, []);
      assert.deepEqual(out.result.failures, []);
      assert.deepEqual(out.result.heldBack, [{ cue: "shared-gotcha" }]);
    });

    test("a held-back candidate records no promote cue", async () => {
      const { ports, recorded } = fakePorts({
        openHitlGrillCount: async () => HITL_GRILL_INBOX_CAP - 1,
        getTargetLedger: async () => TWO_CUES,
      });
      await runRecordEmit(PROMOTE_ARGV, ports);
      assert.equal(recorded.length, 1);
    });

    test("promote requires --run-id", async () => {
      const out = await runRecordEmit(["promote"], fakePorts().ports);
      assert.equal(out.code, 2);
    });
  });
});
