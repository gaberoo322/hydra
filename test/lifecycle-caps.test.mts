/**
 * Lifecycle caps (ADR-0047 D6, issue #5314): the pure cap table + predicates in
 * src/lifecycle/caps.ts and their wiring into the writer seam (openClaim,
 * advance in-progress -> ready-for-agent, parkForCap, postCapReset). Offline:
 * every gh / Redis / clock effect is the shared in-memory board.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  CAP_DEFAULTS,
  CAP_TABLE,
  buildSeedEvidence,
  capEnvName,
  classRole,
  countDeepQaFailsAfterReset,
  countReviewedFailRoundsAfterReset,
  evaluateCaps,
  latestResetMs,
  parseCapResetTs,
  resetsCapsOnExit,
  resolveCapLimits,
  timelineArmCounts,
  type CapJournalEntry,
  type TimedBody,
  type TimelineLabelEvent,
} from "../src/lifecycle/caps.ts";
import { advance, openClaim, releaseClaim } from "../src/lifecycle/index.ts";
import { postCapReset } from "../src/lifecycle/park.ts";
import { TRANSITIONS } from "../src/lifecycle/transitions.ts";
import type { DispatchClaim, LifecycleJournalEntry } from "../src/redis/lifecycle-journal.ts";
import { inMemoryBoard, type Fault, type WriteRecord } from "./_helpers/lifecycle-board.mts";

const NOW = Date.parse("2026-11-04T12:00:00Z");
const LIMITS = { ...CAP_DEFAULTS };

function je(over: Partial<CapJournalEntry> = {}): CapJournalEntry {
  return { ts: NOW - 1000, kind: "claim-opened", from: null, to: null, evidence: {}, reason: null, result: "ok", written: true, ...over };
}
const opened = (cls = "dev_orch", extra: Record<string, string> = {}, ts = NOW - 1000) =>
  je({ ts, kind: "claim-opened", evidence: { class: cls, state: "ready-for-agent", ...extra } });
const closed = (cls: string, outcome: string, ts = NOW - 900) =>
  je({ ts, kind: "claim-closed", evidence: { class: cls, outcome } });

function claimAttempt(over: Record<string, unknown> = {}) {
  return { kind: "claim" as const, class: "dev_orch", state: "ready-for-agent", pr: null, purpose: null, ...over } as any;
}
function evalArms(entries: CapJournalEntry[], attempt: any, extra: Record<string, unknown> = {}) {
  return evaluateCaps({ attempt, entries, resetMs: 0, timeline: [], trailerRounds: null, limits: LIMITS, ...extra });
}
const countOf = (ev: ReturnType<typeof evaluateCaps>, arm: string) => ev.counts.find((c) => c.arm === arm)!.count;

/** Untimed strings count as newer than any reset (the fail-toward-counting rule). */
const timedBodies = (bs: Array<string | TimedBody>): TimedBody[] =>
  bs.map((b) => (typeof b === "string" ? { body: b, tsMs: null } : b));

const failBody = (pr: number, round: number) =>
  `### Findings\n| x |\n\n## Standards\nQA-Verdict: FAIL pr=${pr} round=${round} sha=abcdef123456 blockers=1 max_severity=high`;

describe("cap table (INV-1)", () => {
  test("arms, units and limits are the ADR-0047 D6 table", () => {
    assert.deepEqual(
      CAP_TABLE.map((r) => `${r.arm}:${r.unit}:${r.limit}`),
      [
        "qa-fail-rounds:pr:3",
        "dev-nopr-resume:issue:2",
        "qa-stall:issue:3",
        "red-ci-forward-fix:pr:2",
        "stale-requeue:issue:2",
        "needs-dev-resume-claims:issue:4",
        "total-claims:issue:10",
        "deep-qa-fails:pr:2",
      ],
    );
  });

  test("env override takes a positive integer; anything else falls back with a warning", () => {
    assert.equal(capEnvName("needs-dev-resume-claims"), "HYDRA_LIFECYCLE_CAP_NEEDS_DEV_RESUME_CLAIMS");
    const ok = resolveCapLimits({ HYDRA_LIFECYCLE_CAP_TOTAL_CLAIMS: "20" });
    assert.equal(ok.limits["total-claims"], 20);
    for (const bad of ["0", "-3", "2.5", "abc"]) {
      const r = resolveCapLimits({ HYDRA_LIFECYCLE_CAP_TOTAL_CLAIMS: bad });
      assert.equal(r.limits["total-claims"], 10);
      assert.equal(r.warnings.length, 1);
    }
  });

  test("the exit column: every row parks except deep-qa-fails, which escalates", () => {
    assert.deepEqual(
      Object.fromEntries(CAP_TABLE.map((r) => [r.arm, r.exit])),
      {
        "qa-fail-rounds": "park",
        "dev-nopr-resume": "park",
        "qa-stall": "park",
        "red-ci-forward-fix": "park",
        "stale-requeue": "park",
        "needs-dev-resume-claims": "park",
        "total-claims": "park",
        "deep-qa-fails": "escalate",
      },
    );
  });

  test("deep-qa-fails is NOT env-overridable (ADR-0015: a second failed deep-QA pass)", () => {
    const r = resolveCapLimits({ HYDRA_LIFECYCLE_CAP_DEEP_QA_FAILS: "5" });
    assert.equal(r.limits["deep-qa-fails"], 2);
    assert.deepEqual(r.warnings, []);
  });

  test("deep-qa-fails counts markers after the latest reset only, and applies only to a qa-fail attempt", () => {
    const M = "Verifier-Core deep-QA: FAIL";
    const t = (n: number) => Date.parse("2026-11-04T09:00:00Z") + n * 1000;
    const real = (sha: string) => `REPORT\n\n${M}\n\nQA-Verdict: FAIL pr=7 round=1 sha=${sha} blockers=1 max_severity=high`;
    const bodies: TimedBody[] = [
      { body: real("aaaaaaaaaaaa"), tsMs: t(1) },
      { body: `Hydra-Cap-Reset: by=op ts=${new Date(t(2)).toISOString()}`, tsMs: t(2) },
      { body: real("bbbbbbbbbbbb"), tsMs: t(3) },
      { body: real("cccccccccccc"), tsMs: null },
      { body: "unrelated", tsMs: t(4) },
    ];
    assert.equal(countDeepQaFailsAfterReset(bodies, 0), 2);
    assert.equal(countDeepQaFailsAfterReset(bodies, t(3)), 1, "an issue-side reset newer than a marker hides it");
    // sibling shape that must keep its verdict: a retry on a NEW head is a second FAIL
    // (covered above by distinct shas), while the same head counts once and prose quotes never count.
    const retry = [
      { body: real("dddddddddddd"), tsMs: t(1) },
      { body: real("dddddddddddd"), tsMs: t(2) },
    ];
    assert.equal(countDeepQaFailsAfterReset(retry, 0), 1, "a retry on the same head sha is one FAIL");
    const quoted = [
      { body: `we quote ${M} here`, tsMs: t(1) },
      { body: `we quote ${M} again`, tsMs: t(2) },
      { body: `${M}\n(no verdict trailer)`, tsMs: t(3) },
    ];
    assert.equal(countDeepQaFailsAfterReset(quoted, 0), 0, "a T1-T3 PR quoting the literal never reaches the arm");
    const ev = evalArms([], { kind: "qa-fail", pr: 7 }, { deepQaFails: 2 });
    assert.equal(ev.over?.arm, "deep-qa-fails");
    const claim = evalArms([], claimAttempt({ class: "qa_orch", pr: 7 }), { deepQaFails: 9 });
    assert.equal(claim.over, null, "markers never park a dispatch claim");
  });

  test("qa-fail-rounds is NOT env-overridable", () => {
    const r = resolveCapLimits({ HYDRA_LIFECYCLE_CAP_QA_FAIL_ROUNDS: "9" });
    assert.equal(r.limits["qa-fail-rounds"], 3);
    assert.equal(r.warnings.length, 0);
  });

  test("classRole is a pure prefix rule", () => {
    assert.equal(classRole("dev_orch"), "dev");
    assert.equal(classRole("glm-drainer"), "dev");
    assert.equal(classRole("qa_orch"), "qa");
    assert.equal(classRole("sweep_orch"), "other");
  });
});

describe("reset marker (INV-4, INV-5)", () => {
  test("a malformed marker is ignored, never a reset", () => {
    assert.equal(parseCapResetTs("Hydra-Cap-Reset: by=op ts=not-a-date"), null);
    assert.equal(parseCapResetTs("Hydra-Cap-Reset: by=op ts=2026-11-04T10:00:00Z"), Date.parse("2026-11-04T10:00:00Z"));
    assert.equal(latestResetMs(["x", "Hydra-Cap-Reset: by=op ts=garbage"]), 0);
  });

  test("countReviewedFailRoundsAfterReset counts only bodies newer than a reset marker's ts", () => {
    const T0 = Date.parse("2026-11-04T10:00:00Z");
    const marker: TimedBody = { body: "Hydra-Cap-Reset: by=op ts=2026-11-04T10:00:00Z", tsMs: T0 };
    const f = (round: number, min: number): TimedBody => ({ body: failBody(7, round), tsMs: T0 + min * 60_000 });
    assert.equal(countReviewedFailRoundsAfterReset([f(1, -3), f(2, -2)], 7, 0), 2);
    assert.equal(countReviewedFailRoundsAfterReset([f(1, -3), f(2, -2), marker, f(3, 1)], 7, 0), 1);
  });

  test("a malformed Hydra-Cap-Reset line does NOT reset the PR-side round count (INV-4)", () => {
    const T0 = Date.parse("2026-11-04T10:00:00Z");
    const f = (round: number, min: number): TimedBody => ({ body: failBody(7, round), tsMs: T0 + min * 60_000 });
    for (const bad of ["Hydra-Cap-Reset: garbage", "Hydra-Cap-Reset: by=op", "Hydra-Cap-Reset: by=op ts=notadate"]) {
      const badBody: TimedBody = { body: bad, tsMs: T0 };
      assert.equal(countReviewedFailRoundsAfterReset([f(1, -3), f(2, -2), badBody, f(3, 1)], 7, 0), 3, bad);
    }
  });
});

describe("timestamped qa-fail-rounds count (#5437)", () => {
  const T = Date.parse("2026-11-04T10:00:00Z");
  const at = (min: number) => T + min * 60_000;
  const timed = (round: number, min: number): TimedBody => ({ body: failBody(7, round), tsMs: at(min) });
  const rounds3 = [timed(1, 1), timed(2, 2), timed(3, 3)];

  test("three FAIL rounds then a newer issue-side reset counts 0; one more FAIL counts 1", () => {
    assert.equal(countReviewedFailRoundsAfterReset(rounds3, 7, 0), 3);
    assert.equal(countReviewedFailRoundsAfterReset(rounds3, 7, at(4)), 0);
    assert.equal(countReviewedFailRoundsAfterReset([...rounds3, timed(4, 5)], 7, at(4)), 1);
  });

  test("a reset marker posted only on the PR (legacy) resets the count the same way", () => {
    const marker: TimedBody = { body: `Hydra-Cap-Reset: by=op ts=${new Date(at(4)).toISOString()}`, tsMs: at(4) };
    assert.equal(countReviewedFailRoundsAfterReset([...rounds3, marker], 7, 0), 0);
    assert.equal(countReviewedFailRoundsAfterReset([...rounds3, marker, timed(4, 5)], 7, 0), 1);
  });

  test("a count taken after a ready-for-human exit marker starts at zero (#5661 INV-6)", () => {
    for (const by of ["board:promote", "external"]) {
      const marker: TimedBody = { body: `Hydra-Cap-Reset: by=${by} ts=${new Date(at(4)).toISOString()}`, tsMs: at(4) };
      const issueResetMs = latestResetMs([marker.body]);
      assert.equal(countReviewedFailRoundsAfterReset(rounds3, 7, issueResetMs), 0, by);
      assert.equal(countReviewedFailRoundsAfterReset([...rounds3, timed(4, 5)], 7, issueResetMs), 1, by);
    }
  });

  test("a reset older than the FAIL rounds does not hide them", () => {
    assert.equal(countReviewedFailRoundsAfterReset(rounds3, 7, at(0)), 3);
  });

  test("a body with a missing time counts as newer than any reset", () => {
    const untimed: TimedBody = { body: failBody(7, 4), tsMs: null };
    assert.equal(countReviewedFailRoundsAfterReset([...rounds3, untimed], 7, at(4)), 1);
  });

  test("a CI-only round (no findings table) never counts", () => {
    const ciOnly: TimedBody = {
      body: "QA-Verdict: FAIL pr=7 round=1 sha=abcdef123456 blockers=0 max_severity=none",
      tsMs: at(1),
    };
    assert.equal(countReviewedFailRoundsAfterReset([ciOnly], 7, 0), 0);
  });

  test("seam: an issue-side reset newer than 3 FAIL rounds lets the QA claim proceed; a 4th round parks", async () => {
    const w = world(["needs-qa"]);
    const reset = `Hydra-Cap-Reset: by=op ts=${new Date(at(4)).toISOString()}`;
    w.setPrBodies(rounds3, 7);
    w.setCommentBodies([reset]);
    const ok = await openClaim(claimInput({ class: "qa_orch", pr: 7 }), w.deps);
    assert.equal(ok.ok, true);
    const w2 = world(["needs-qa"]);
    w2.setPrBodies([...rounds3, timed(4, 5), timed(5, 6), timed(6, 7)], 7);
    w2.setCommentBodies([reset]);
    const parked = await openClaim(claimInput({ class: "qa_orch", pr: 7 }), w2.deps);
    assert.deepEqual(parked, { ok: false, code: "parked:qa-fail-rounds", written: true });
  });
});

describe("one comparator, per-arm counts (INV-2, INV-3)", () => {
  test("total-claims parks at the limit, counting only prior attempts", () => {
    const nine = Array.from({ length: 9 }, () => opened());
    assert.equal(evalArms(nine, claimAttempt()).over, null);
    const ten = Array.from({ length: 10 }, () => opened());
    assert.equal(evalArms(ten, claimAttempt()).over?.arm, "total-claims");
  });

  test("needs-dev-resume-claims applies only when the re-read state is needs-dev-resume", () => {
    const four = Array.from({ length: 4 }, () => opened("dev_orch", { state: "needs-dev-resume" }));
    assert.equal(evalArms(four, claimAttempt({ state: "ready-for-agent" })).over, null);
    assert.equal(evalArms(four, claimAttempt({ state: "needs-dev-resume" })).over?.arm, "needs-dev-resume-claims");
  });

  test("dev-nopr-resume: 2 resumes run, the 3rd no-PR stall parks", () => {
    const afterOne = [opened(), closed("dev_orch", "no-pr")];
    assert.equal(evalArms(afterOne, claimAttempt()).over, null);
    const afterTwo = [...afterOne, opened(), closed("dev_orch", "no-pr")];
    const ev2 = evalArms(afterTwo, claimAttempt());
    assert.equal(countOf(ev2, "dev-nopr-resume"), 1);
    assert.equal(ev2.over, null);
    const afterThree = [...afterTwo, opened(), closed("dev_orch", "no-pr")];
    assert.equal(evalArms(afterThree, claimAttempt()).over?.arm, "dev-nopr-resume");
  });

  test("dev-nopr-resume does not apply when the last dev claim closed pr-opened", () => {
    const entries = [opened(), closed("dev_orch", "no-pr"), opened(), closed("dev_orch", "no-pr"), opened(), closed("dev_orch", "pr-opened")];
    assert.equal(evalArms(entries, claimAttempt()).over, null);
  });

  test("qa-stall: 3 stalls, the 4th qa claim parks; a dev claim is unaffected", () => {
    const stalls = [1, 2, 3].flatMap(() => [opened("qa_orch"), closed("qa_orch", "stall")]);
    assert.equal(evalArms(stalls, claimAttempt({ class: "qa_orch" })).over?.arm, "qa-stall");
    assert.equal(evalArms(stalls, claimAttempt({ class: "dev_orch" })).over, null);
  });

  test("red-ci-forward-fix counts only red-ci-triggered forward-fix claims on the same PR", () => {
    const red = { purpose: "forward-fix", trigger: "red-ci", pr: "9" };
    const two = [opened("dev_orch", red), opened("dev_orch", red)];
    const attempt = { purpose: "forward-fix", trigger: "red-ci" };
    assert.equal(evalArms(two, claimAttempt({ ...attempt, pr: 9 })).over?.arm, "red-ci-forward-fix");
    assert.equal(evalArms(two, claimAttempt({ ...attempt, pr: 10 })).over, null);
    assert.equal(evalArms(two, claimAttempt({ purpose: "fresh", pr: 9 })).over, null);
  });

  test("a needs-dev-resume or conflict forward-fix claim neither counts toward nor is gated by red-ci-forward-fix", () => {
    const red = { purpose: "forward-fix", trigger: "red-ci", pr: "9" };
    const twoRed = [opened("dev_orch", red), opened("dev_orch", red)];
    for (const trigger of ["needs-dev-resume", "conflict"]) {
      const resumes = [1, 2].map(() => opened("dev_orch", { purpose: "forward-fix", trigger, pr: "9" }));
      const attempt = claimAttempt({ purpose: "forward-fix", trigger, pr: 9 });
      assert.equal(evalArms(resumes, claimAttempt({ purpose: "forward-fix", trigger: "red-ci", pr: 9 })).over, null, trigger);
      assert.equal(countOf(evalArms(resumes, attempt), "red-ci-forward-fix"), 0, trigger);
      assert.equal(evalArms(twoRed, attempt).over, null, `${trigger} attempt is not gated by red-ci claims`);
    }
  });

  test("a forward-fix entry with no trigger counts toward red-ci-forward-fix (the cap fails closed)", () => {
    const legacy = [1, 2].map(() => opened("dev_orch", { purpose: "forward-fix", pr: "9" }));
    const ev = evalArms(legacy, claimAttempt({ purpose: "forward-fix", trigger: "red-ci", pr: 9 }));
    assert.equal(countOf(ev, "red-ci-forward-fix"), 2);
    assert.equal(ev.over?.arm, "red-ci-forward-fix");
  });

  test("a forward-fix attempt with no trigger is gated by red-ci-forward-fix", () => {
    const red = { purpose: "forward-fix", trigger: "red-ci", pr: "9" };
    const two = [opened("dev_orch", red), opened("dev_orch", red)];
    assert.equal(evalArms(two, claimAttempt({ purpose: "forward-fix", pr: 9 })).over?.arm, "red-ci-forward-fix");
  });

  test("two needs-dev-resume forward-fix claims with green CI admit the third", () => {
    const resume = { purpose: "forward-fix", trigger: "needs-dev-resume", pr: "9", state: "needs-dev-resume" };
    const two = [opened("dev_orch", resume), opened("dev_orch", resume)];
    const third = claimAttempt({ purpose: "forward-fix", trigger: "needs-dev-resume", state: "needs-dev-resume", pr: 9 });
    assert.equal(evalArms(two, third).over, null);
  });

  test("qa-fail-rounds (trailer source) parks the next claim on that PR at 3", () => {
    assert.equal(evalArms([], claimAttempt({ class: "qa_orch", pr: 5 }), { trailerRounds: 2 }).over, null);
    const ev = evalArms([], claimAttempt({ class: "qa_orch", pr: 5 }), { trailerRounds: 3 });
    assert.equal(ev.over?.arm, "qa-fail-rounds");
    assert.equal(ev.over?.source, "trailer");
  });

  test("stale-requeue counts written in-progress -> ready-for-agent entries of any kind", () => {
    const rq = (kind: string) => je({ kind, from: "in-progress", to: "ready-for-agent", written: true });
    const ev = evalArms([rq("transition"), rq("refused")], { kind: "requeue" });
    assert.equal(ev.over?.arm, "stale-requeue");
    const unwritten = je({ kind: "refused", from: "in-progress", to: "ready-for-agent", written: false });
    assert.equal(evalArms([unwritten, unwritten], { kind: "requeue" }).over, null);
  });

  test("when several arms are over, the first in table order names the park", () => {
    const entries = [...Array.from({ length: 10 }, () => opened("dev_orch", { state: "needs-dev-resume" }))];
    const ev = evalArms(entries, claimAttempt({ state: "needs-dev-resume" }));
    assert.equal(ev.over?.arm, "needs-dev-resume-claims");
    assert.ok(ev.counts.find((c) => c.arm === "total-claims")!.count >= 10);
  });

  test("entries at or before the reset ts are ignored", () => {
    const entries = Array.from({ length: 10 }, () => opened("dev_orch", {}, NOW - 5000));
    assert.equal(evalArms(entries, claimAttempt(), { resetMs: NOW - 1000 }).over, null);
  });
});

describe("timeline fallback + baseline seeding (INV-11)", () => {
  const ev = (event: "labeled" | "unlabeled", label: string, tsMs: number) => ({ event, label, tsMs });

  test("timelineArmCounts pairs unlabeled in-progress with labeled ready-for-agent within 60s", () => {
    const events = [
      ev("labeled", "in-progress", 1000),
      ev("unlabeled", "in-progress", 100_000),
      ev("labeled", "ready-for-agent", 130_000),
      ev("unlabeled", "in-progress", 500_000),
      ev("labeled", "ready-for-agent", 900_000),
      ev("labeled", "needs-dev-resume", 2000),
    ];
    const c = timelineArmCounts(events, 0);
    assert.equal(c["total-claims"], 1);
    assert.equal(c["stale-requeue"], 1);
    assert.equal(c["needs-dev-resume-claims"], 1);
    assert.equal(timelineArmCounts(events, 200_000)["stale-requeue"], 0);
  });

  test("a journal miss counts from the timeline and tags timeline-derived", () => {
    const events = Array.from({ length: 10 }, (_, i) => ev("labeled", "in-progress", 1000 + i));
    const r = evalArms([], claimAttempt(), { timeline: events });
    assert.equal(r.journalMiss, true);
    assert.equal(r.over?.arm, "total-claims");
    assert.equal(r.over?.source, "timeline-derived");
  });

  test("seed evidence folds in the seeding entry; later counts are baseline + entries after", () => {
    const seed = buildSeedEvidence({ "total-claims": 8, "needs-dev-resume-claims": 0, "stale-requeue": 0 }, opened());
    assert.equal(seed["cap-baseline"], "timeline-derived");
    assert.equal(seed["baseline.total-claims"], "9");
    const seeded = opened("dev_orch", seed);
    const r1 = evalArms([seeded], claimAttempt());
    assert.equal(countOf(r1, "total-claims"), 9);
    assert.equal(r1.over, null);
    const r2 = evalArms([seeded, opened()], claimAttempt());
    assert.equal(r2.over?.arm, "total-claims");
    assert.equal(r2.over?.source, "timeline-derived");
  });

  test("an all-zero baseline seeds nothing", () => {
    assert.deepEqual(buildSeedEvidence({ "total-claims": 0, "needs-dev-resume-claims": 0, "stale-requeue": 0 }, je({ kind: "refused" })), {});
  });
});

// ---------------------------------------------------------------------------
// Seam wiring
// ---------------------------------------------------------------------------

const ISSUE = 42;

/** The caps test's view of one issue (#42) on the shared in-memory board; every read goes back through the board. */
function world(labels: string[], env: Record<string, string> = {}) {
  const board = inMemoryBoard({ now: NOW });
  board.env = env;
  board.seedIssue({ number: ISSUE, labels });
  const faultFor: Record<string, Fault> = { view: "view", comments: "issueComments", timeline: "timeline", qaLive: "qaLive", journal: "journalRead" };
  const writes = <K extends WriteRecord["kind"]>(kind: K) => board.writes.filter((x): x is Extract<WriteRecord, { kind: K }> => x.kind === kind);
  return {
    board,
    deps: board.deps,
    get journal(): LifecycleJournalEntry[] {
      return board.journal(ISSUE);
    },
    addJournal(entry: LifecycleJournalEntry) {
      board.seedJournal(ISSUE, [...board.journal(ISSUE), entry]);
    },
    get edits() {
      return writes("edit").map(({ issue, remove, add }) => ({ issue, remove, add }));
    },
    get comments() {
      return writes("comment").map(({ issue, body }) => ({ number: issue, body }));
    },
    get labels() {
      return board.issue(ISSUE).labels;
    },
    get claim() {
      return board.claim(ISSUE);
    },
    setClaim(c: DispatchClaim) {
      board.seedClaim(ISSUE, c);
    },
    fail(what: string) {
      board.faults.add(faultFor[what]);
    },
    setCommentBodies(bodies: string[]) {
      for (const body of bodies) board.seedComment(ISSUE, { body });
    },
    setTimeline(timeline: TimelineLabelEvent[]) {
      board.seedIssue({ number: ISSUE, labels: board.issue(ISSUE).labels, timeline });
    },
    /** PR review bodies (default PR #5); an untimed string counts as newer than any reset. */
    setPrBodies(bodies: Array<string | TimedBody>, pr = 5) {
      board.seedPr({ number: pr, state: "OPEN", reviews: timedBodies(bodies).map((t) => ({ body: t.body, tsMs: t.tsMs })) });
    },
  };
}
type World = ReturnType<typeof world>;

const seedClaims = (w: World, n: number, state = "ready-for-agent") => {
  for (let i = 0; i < n; i++) {
    w.addJournal({
      v: 1, ts: NOW - 5000 + i, kind: "claim-opened", from: null, to: null, source: "cli", actor: "t",
      evidence: { dispatch: `d${i}`, class: "dev_orch", run: "r", state }, reason: null, rationale: null, result: "ok", written: true,
    });
  }
};
const claimInput = (over: Record<string, unknown> = {}) => ({ issue: 42, dispatchId: "dNew", class: "dev_orch", run: "r1", ...over }) as any;

describe("openClaim wiring (INV-6, INV-7, INV-10, INV-12, INV-13)", () => {
  test("under cap: claim opens, entry carries {dispatch,class,run,state[,pr][,purpose]}", async () => {
    const w = world(["ready-for-agent"]);
    w.setPrBodies([]);
    const res = await openClaim(claimInput({ pr: 5, purpose: "resume" }), w.deps);
    assert.equal(res.ok, true);
    const e = w.journal.find((x) => x.kind === "claim-opened")!;
    assert.deepEqual(e.evidence, { dispatch: "dNew", class: "dev_orch", run: "r1", state: "ready-for-agent", pr: "5", purpose: "resume" });
  });

  test("enforce over cap: no claim, parks in the same call, returns parked:<arm>", async () => {
    const w = world(["ready-for-agent"]);
    seedClaims(w, 10);
    const res = await openClaim(claimInput(), w.deps);
    assert.deepEqual(res, { ok: false, code: "parked:total-claims", written: true });
    assert.equal(w.claim, null);
    assert.equal(w.edits.length, 1);
    assert.deepEqual(w.edits[0], { issue: 42, remove: ["ready-for-agent"], add: ["parked"] });
    const park = w.journal.find((e) => e.kind === "transition" && e.to === "parked")!;
    assert.equal(park.reason, "cap:total-claims");
    assert.equal(park.result, "parked:total-claims");
  });

  test("a park posts exactly ONE unified comment on the issue, never the PR", async () => {
    const w = world(["needs-qa"]);
    seedClaims(w, 10);
    w.setPrBodies([], 77);
    await openClaim(claimInput({ class: "qa_orch", pr: 77 }), w.deps);
    assert.equal(w.comments.length, 1);
    assert.equal(w.comments[0].number, 42);
    assert.match(w.comments[0].body, /^## Hydra cap park/);
    assert.match(w.comments[0].body, /^Hydra-Cap-Park: arm=total-claims count=10 limit=10 unit=issue pr=77 source=journal ts=/m);
    assert.ok(w.comments.every((c) => c.number !== 77));
  });

  test("a held claim returns claim-held with no counting and no park", async () => {
    const w = world(["ready-for-agent"]);
    seedClaims(w, 10);
    w.setClaim({ dispatchId: "other", class: "dev_orch", run: "r", artifactHash: null, openedAt: 1 });
    const res = await openClaim(claimInput(), w.deps);
    assert.equal(res.ok, false);
    assert.equal((res as any).code, "claim-held");
    assert.equal(w.edits.length, 0);
    assert.equal(w.comments.length, 0);
  });

  test("a park from a state with no parked row writes no label, journals refused:park-illegal-from, still refuses", async () => {
    const w = world(["qa-passed"]);
    seedClaims(w, 10);
    const res = await openClaim(claimInput(), w.deps);
    assert.deepEqual(res, { ok: false, code: "parked:total-claims", written: false });
    assert.equal(w.edits.length, 0);
    assert.ok(w.journal.some((e) => e.result === "refused:park-illegal-from:qa-passed"));
  });

  test("a fetch failure skips the cap check: claim proceeds, entry carries cap-check=skipped:fetch-failed", async () => {
    for (const failing of ["comments", "qaLive", "view"]) {
      const w = world(["ready-for-agent"]);
      seedClaims(w, 10);
      w.setPrBodies([]);
      w.fail(failing);
      const res = await openClaim(claimInput({ pr: 5 }), w.deps);
      assert.equal(res.ok, true, failing);
      assert.equal(w.edits.length, 0, failing);
      const e = w.journal.filter((x) => x.kind === "claim-opened").at(-1)!;
      assert.equal(e.evidence["cap-check"], "skipped:fetch-failed", failing);
    }
  });

  test("journal read AND timeline both failing skips the check", async () => {
    const w = world(["ready-for-agent"]);
    w.fail("journal");
    w.fail("timeline");
    const res = await openClaim(claimInput(), w.deps);
    assert.equal(res.ok, true);
    assert.equal(w.journal.at(-1)!.evidence["cap-check"], "skipped:fetch-failed");
  });

  test("journal miss falls back to the timeline, parks tagged timeline-derived", async () => {
    const w = world(["ready-for-agent"]);
    w.setTimeline(Array.from({ length: 10 }, (_, i) => ({ event: "labeled" as const, label: "in-progress", tsMs: 1000 + i })));
    const res = await openClaim(claimInput(), w.deps);
    assert.deepEqual(res, { ok: false, code: "parked:total-claims", written: true });
    const park = w.journal.find((e) => e.kind === "transition")!;
    assert.equal(park.evidence.source, "timeline-derived");
    assert.equal(park.evidence["cap-baseline"], "timeline-derived");
    assert.match(w.comments[0].body, /source=timeline-derived/);
  });

  test("a journal miss with timeline events seeds the first entry so no fresh budget follows Redis loss", async () => {
    const w = world(["ready-for-agent"]);
    w.setTimeline(Array.from({ length: 9 }, (_, i) => ({ event: "labeled" as const, label: "in-progress", tsMs: 1000 + i })));
    const first = await openClaim(claimInput(), w.deps);
    assert.equal(first.ok, true);
    assert.equal(w.journal[0].evidence["baseline.total-claims"], "10");
    await releaseClaim(42, "dNew", w.deps, "cli", "pr-opened");
    const second = await openClaim(claimInput({ dispatchId: "dNew2" }), w.deps);
    assert.equal(second.ok, false);
    assert.equal((second as any).code, "parked:total-claims");
  });

  test("total-claims parks an alternating-arm loop while every per-arm count stays under its limit (AC1)", async () => {
    const w = world(["ready-for-agent"]);
    const shapes = [{}, { class: "qa_orch", pr: 5 }, { pr: 5, purpose: "resume" }];
    for (let i = 0; i < 10; i++) {
      const r = await openClaim(claimInput({ dispatchId: `d${i}`, ...shapes[i % 3] }), w.deps);
      assert.equal(r.ok, true, `claim ${i + 1} opens`);
      await releaseClaim(42, `d${i}`, w.deps, "cli", "pr-opened");
    }
    const eleventh = await openClaim(claimInput({ dispatchId: "d10" }), w.deps);
    assert.deepEqual(eleventh, { ok: false, code: "parked:total-claims", written: true });
  });

  test("Hydra-Cap-Reset on the issue restarts every count", async () => {
    const w = world(["ready-for-agent"]);
    seedClaims(w, 10);
    w.setCommentBodies([`Hydra-Cap-Reset: by=op ts=${new Date(NOW - 1000).toISOString()}`]);
    const res = await openClaim(claimInput(), w.deps);
    assert.equal(res.ok, true);
  });

  test("qa-fail-rounds parks a QA claim on a PR with 3 reviewed FAIL rounds", async () => {
    const w = world(["needs-qa"]);
    w.setPrBodies([failBody(5, 1), failBody(5, 2), failBody(5, 3)]);
    const res = await openClaim(claimInput({ class: "qa_orch", pr: 5 }), w.deps);
    assert.deepEqual(res, { ok: false, code: "parked:qa-fail-rounds", written: true });
    const park = w.journal.find((e) => e.kind === "transition")!;
    assert.equal(park.evidence.source, "trailer");
    assert.equal(park.evidence.pr, "5");
  });

  test("a failed park label write journals write-failed and enforce still refuses", async () => {
    const w = world(["ready-for-agent"]);
    seedClaims(w, 10);
    w.deps.edit = async () => ({ ok: false, code: "gh-failed", stderr: "no such label" });
    const res = await openClaim(claimInput(), w.deps);
    assert.deepEqual(res, { ok: false, code: "parked:total-claims", written: false });
    assert.ok(w.journal.some((e) => e.result === "write-failed:gh-failed"));
    assert.equal(w.comments.length, 0);
  });
});

describe("releaseClaim outcome (INV-13)", () => {
  test("claim-closed carries {dispatch, class, outcome}; outcome is optional", async () => {
    const w = world(["ready-for-agent"]);
    await openClaim(claimInput(), w.deps);
    await releaseClaim(42, "dNew", w.deps, "cli", "no-pr");
    assert.deepEqual(w.journal.at(-1)!.evidence, { dispatch: "dNew", class: "dev_orch", outcome: "no-pr" });
    await openClaim(claimInput({ dispatchId: "d2" }), w.deps);
    await releaseClaim(42, "d2", w.deps);
    assert.deepEqual(w.journal.at(-1)!.evidence, { dispatch: "d2", class: "dev_orch" });
  });
});

describe("advance in-progress -> ready-for-agent is the stale re-queue (INV-3, INV-6, INV-7)", () => {
  const requeueEntries = (w: World, n: number) => {
    for (let i = 0; i < n; i++) {
      w.addJournal({
        v: 1, ts: NOW - 5000 + i, kind: "transition", from: "in-progress", to: "ready-for-agent", source: "cli",
        actor: "t", evidence: {}, reason: null, rationale: null, result: "ok", written: true,
      });
    }
  };

  test("enforce over cap: ready-for-agent is NOT written, the seam parks instead", async () => {
    const w = world(["in-progress"]);
    requeueEntries(w, 2);
    const res = await advance({ issue: 42, to: "ready-for-agent" }, w.deps);
    assert.deepEqual({ ok: res.ok, code: (res as any).code, written: (res as any).written }, { ok: false, code: "parked:stale-requeue", written: true });
    assert.deepEqual(w.edits, [{ issue: 42, remove: ["in-progress"], add: ["parked"] }]);
    assert.ok(!w.labels.includes("ready-for-agent"));
  });

  test("under cap: advance is unchanged and no cap entry appears", async () => {
    const w = world(["in-progress"]);
    requeueEntries(w, 1);
    const res = await advance({ issue: 42, to: "ready-for-agent" }, w.deps);
    assert.equal(res.ok, true);
    assert.deepEqual(w.edits, [{ issue: 42, remove: ["in-progress"], add: ["ready-for-agent"] }]);
    assert.ok(!w.journal.some((e) => e.to === "parked" || (e.reason ?? "").startsWith("cap:")));
  });

  test("other transitions do no cap work", async () => {
    const w = world(["needs-triage"]);
    w.fail("comments");
    await advance({ issue: 42, to: "needs-info", reason: "missing-repro", rationale: "x" }, w.deps);
    assert.ok(!w.journal.some((e) => "cap-check" in e.evidence));
  });
});

describe("postCapReset (INV-14)", () => {
  test("posts the marker on the issue ONLY, even when the latest cap park names pr=", async () => {
    const w = world(["ready-for-agent"]);
    w.addJournal({
      v: 1, ts: NOW - 10, kind: "transition", from: "needs-qa", to: "parked", source: "cli", actor: "t",
      evidence: { pr: "77" }, reason: "cap:qa-fail-rounds", rationale: null, result: "parked:qa-fail-rounds", written: true,
    });
    const ts = new Date(NOW).toISOString();
    const res = await postCapReset(42, { by: "operator", ts }, w.deps);
    assert.deepEqual(res, { ok: true });
    const line = `Hydra-Cap-Reset: by=operator ts=${ts}`;
    assert.deepEqual(w.comments, [{ number: 42, body: line }]);
    assert.equal(latestResetMs([line]), NOW);
  });

  test("an invalid ts is rejected without posting", async () => {
    const w = world(["ready-for-agent"]);
    const res = await postCapReset(42, { by: "op", ts: "nope" }, w.deps);
    assert.deepEqual(res, { ok: false, code: "invalid-reset-input" });
    assert.equal(w.comments.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Caps as transition data, one guardCaps step (issue #5421)
// ---------------------------------------------------------------------------

describe("caps as data (#5421)", () => {
  test("the edge-to-cap mapping is a field on the Transition rows", () => {
    const capped = TRANSITIONS.filter((t) => t.cap !== undefined).map((t) => `${t.from}->${t.to}:${t.cap}`);
    assert.deepEqual(capped.sort(), [
      "in-progress->ready-for-agent:requeue",
      "needs-qa->needs-dev-resume:qa-fail",
      "needs-qa->ready-for-agent:qa-fail",
    ]);
  });

  const requeueSeed = (w: World, n: number) => {
    for (let i = 0; i < n; i++) {
      w.addJournal({
        v: 1, ts: NOW - 5000 + i, kind: "transition", from: "in-progress", to: "ready-for-agent", source: "cli",
        actor: "t", evidence: {}, reason: null, rationale: null, result: "ok", written: true,
      });
    }
  };
  const noPrSeed = (w: World, n: number) => {
    for (let i = 0; i < n; i++) {
      seedClaims(w, 1);
      w.addJournal({
        v: 1, ts: NOW - 4000 + i, kind: "claim-closed", from: null, to: null, source: "cli", actor: "t",
        evidence: { class: "dev_orch", outcome: "no-pr" }, reason: null, rationale: null, result: "ok", written: true,
      });
    }
  };

  const goRequeue = (w: World) => advance({ issue: 42, to: "ready-for-agent" }, w.deps);
  const goClaim = (w: World) => openClaim(claimInput(), w.deps);
  const rows = [
    { name: "requeue edge (stale-requeue)", labels: ["in-progress"], seed: (w: World) => requeueSeed(w, 2), go: goRequeue, arm: "stale-requeue" },
    { name: "claim attempt (total-claims)", labels: ["ready-for-agent"], seed: (w: World) => seedClaims(w, 10), go: goClaim, arm: "total-claims" },
    { name: "claim attempt (dev-nopr-resume)", labels: ["ready-for-agent"], seed: (w: World) => noPrSeed(w, 3), go: goClaim, arm: "dev-nopr-resume" },
  ];

  for (const r of rows) {
    test(`${r.name}: over cap parks`, async () => {
      const w = world([...r.labels]);
      r.seed(w);
      const res = (await r.go(w)) as any;
      assert.equal(res.ok, false);
      assert.equal(res.code, `parked:${r.arm}`);
      assert.equal(w.edits.at(-1)!.add[0], "parked");
    });
  }

  test("an illegal transition refuses before any cap count is read", async () => {
    // ready-for-agent -> needs-dev-resume has NO row, yet its destination is a qa-fail capped one.
    const w = world(["ready-for-agent"]);
    w.setPrBodies([failBody(5, 1), failBody(5, 2), failBody(5, 3)]);
    let capReads = 0;
    const orig = w.deps.fetch.issueComments;
    w.deps.fetch.issueComments = async (n) => {
      capReads++;
      return orig(n);
    };
    const res = (await advance({ issue: 42, to: "needs-dev-resume", evidence: { pr: "5" } }, w.deps)) as any;
    assert.equal(res.ok, false);
    assert.equal(res.code, "illegal-transition");
    assert.equal(capReads, 0);
    assert.deepEqual(w.edits, []);
  });

  test("sibling shape: the same destination from the legal capped edge still parks", async () => {
    const w = world(["needs-qa"]);
    w.setPrBodies([failBody(5, 1), failBody(5, 2), failBody(5, 3)]);
    const res = (await advance({ issue: 42, to: "needs-dev-resume", evidence: { pr: "5" } }, w.deps)) as any;
    assert.equal(res.ok, false);
    assert.equal(res.code, "parked:qa-fail-rounds");
  });
});

describe("qa-fail edge with an unreadable live PR record", () => {
  const FAIL_TRAILER = "QA-Verdict: FAIL pr=5 round=1 sha=0123456789ab blockers=1 max_severity=high";
  const entered = (w: World) => w.board.seedIssue({ number: 42, labels: ["needs-qa"], timeline: [{ event: "labeled", label: "needs-qa", tsMs: NOW - 60_000 }] });

  test("a FAIL bounce with an unreadable live PR record fails closed: refused fetch-failed, nothing written", async () => {
    const w = world(["needs-qa"]);
    entered(w);
    w.setPrBodies([]);
    w.fail("qaLive");
    const res = (await advance({ issue: 42, to: "needs-dev-resume", evidence: { pr: "5" } }, w.deps)) as any;
    assert.equal(res.ok, false);
    assert.equal(res.code, "fetch-failed");
    assert.deepEqual(w.edits, []);
  });

  test("sibling shape: a FAIL bounce with a readable record and no deep-QA marker still bounces", async () => {
    const w = world(["needs-qa"]);
    entered(w);
    w.board.seedPr({ number: 5, state: "OPEN", headSha: "0123456789abcdef0123456789abcdef01234567", reviews: [{ body: FAIL_TRAILER, tsMs: NOW + 1 }] });
    const res = (await advance({ issue: 42, to: "needs-dev-resume", evidence: { pr: "5" } }, w.deps)) as any;
    assert.equal(res.ok, true);
  });

  test("sibling shape: with the bodies readable the second deep-QA FAIL marker still escalates", async () => {
    const w = world(["needs-qa"]);
    const real = (sha: string) => `Verifier-Core deep-QA: FAIL\n\nQA-Verdict: FAIL pr=5 round=1 sha=${sha} blockers=1 max_severity=high`;
    w.setPrBodies([real("aaaaaaaaaaaa"), real("bbbbbbbbbbbb")]);
    const res = (await advance({ issue: 42, to: "needs-dev-resume", evidence: { pr: "5" } }, w.deps)) as any;
    assert.equal(res.ok, false);
    assert.equal(res.code, "escalated:deep-qa-fails");
  });
});

describe("resetsCapsOnExit (#5661 INV-1)", () => {
  test("true only for the two Cap Arm human-hold states", () => {
    for (const s of ["parked", "ready-for-human"]) assert.equal(resetsCapsOnExit(s), true, s);
    for (const s of ["hitl-grill", "blocked", "needs-triage", "ready-for-agent", "in-progress", "closed", ""]) {
      assert.equal(resetsCapsOnExit(s), false, s);
    }
  });
});
