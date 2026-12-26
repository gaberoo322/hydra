/**
 * Autonomy Rate fan-out tests (issue #2068).
 *
 * `computeAutonomyRate(prWindow, deps)` is the multi-source fan-out extracted
 * from builder-health.ts: it reads the dispatch->PR links, views each PR via a
 * `fetchPrView` dep, classifies autonomy, and folds into the autonomy-rate +
 * time-to-merge slices. These tests exercise it with a stubbed `fetchPrView`
 * and `listPrLinksSince` — no Redis, no live `gh` process, and no full
 * scorecard fixture — covering the headline branches:
 *   - merged with no recorded rescue   => autonomous
 *   - a recorded rescue                => non-autonomous (rescue:<kind>)
 * plus the unmerged / unavailable-view edge cases the contract pins.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  FANOUT_CONCURRENCY,
  computeAutonomyRate,
  type AutonomyRateDeps,
} from "../src/aggregators/autonomy-rate.ts";
import { percentileInterpolated as percentile } from "../src/metrics/math.ts";
import {
  RESCUE_KINDS,
  classifyAutonomy,
  collectRescueActs,
  reviewRoundsOf,
  type GhPrView,
  type PrRescueEvidence,
  type RescueKind,
} from "../src/aggregators/autonomy-classifier.ts";
import { CAP_RESET_EXIT_STATES, CAP_RESET_PREFIX } from "../src/lifecycle/caps.ts";
import { renderQaOverrideLine } from "../src/qa/override-trailer.ts";
import { QA_VERDICT_TRAILER_PREFIX } from "../src/qa/verdict-trailer.ts";
import type { LifecycleJournalEntry } from "../src/redis/lifecycle-journal.ts";

const NOW = new Date("2026-06-18T12:00:00.000Z");
const MERGED_MS = NOW.getTime();
const SHA = "abcdef123456";

function overrideLine(pr: number, sha = SHA): string {
  const line = renderQaOverrideLine({ pr, headSha: sha, reason: "operator landed it" });
  assert.ok(line, "fixture override line renders");
  return line;
}

function marker(tsMs: number): string {
  return `${CAP_RESET_PREFIX} by=gabe ts=${new Date(tsMs).toISOString()}`;
}

function verdict(pr: number, round: number): string {
  return `${QA_VERDICT_TRAILER_PREFIX} PASS pr=${pr} round=${round} sha=${SHA} blockers=0 max_severity=none`;
}

function journalEntry(over: Partial<LifecycleJournalEntry>): LifecycleJournalEntry {
  return {
    v: 1,
    ts: MERGED_MS - 60_000,
    kind: "transition",
    from: "parked",
    to: "ready-for-agent",
    source: "operator-route",
    actor: "gabe",
    evidence: {},
    reason: null,
    rationale: null,
    result: "ok",
    written: true,
    ...over,
  };
}

function evidence(over: Partial<PrRescueEvidence> = {}): PrRescueEvidence {
  return { prNumber: 100, mergedAtMs: MERGED_MS, prBodies: [], issues: [], ...over };
}

function withIssue(
  journal: LifecycleJournalEntry[],
  commentBodies: string[] = [],
): PrRescueEvidence {
  return evidence({ issues: [{ commentBodies, journal }] });
}

/** One fixture per rescue kind; typed `Record` so a new kind cannot ship without a case. */
const RESCUE_FIXTURES: Record<RescueKind, PrRescueEvidence> = {
  "qa-override": evidence({ prBodies: [overrideLine(100)] }),
  "cap-reset": withIssue([], [marker(MERGED_MS - 120_000)]),
  "release-from-parked": withIssue([journalEntry({ from: "parked" })]),
  "release-from-ready-for-human": withIssue([journalEntry({ from: "ready-for-human" })]),
};

describe("classifyAutonomy — recorded rescue evidence", () => {
  test("a PR with no recorded rescue is autonomous whatever the merge identity", () => {
    const r = classifyAutonomy(collectRescueActs(evidence()));
    assert.deepEqual(r, { autonomous: true, reason: "autonomous" });
  });

  for (const kind of RESCUE_KINDS) {
    test(`a ${kind} rescue makes the PR non-autonomous and names the kind`, () => {
      const acts = collectRescueActs(RESCUE_FIXTURES[kind]);
      assert.deepEqual(acts.map((a) => a.kind), [kind]);
      assert.deepEqual(classifyAutonomy(acts), { autonomous: false, reason: `rescue:${kind}` });
    });
  }

  test("the reason names the EARLIEST act's kind", () => {
    const acts = collectRescueActs(
      withIssue([
        journalEntry({ from: "ready-for-human", ts: MERGED_MS - 50_000 }),
        journalEntry({ from: "parked", ts: MERGED_MS - 90_000 }),
      ]),
    );
    assert.equal(classifyAutonomy(acts).reason, "rescue:release-from-parked");
  });

  test("a planned release from hitl-grill is not a rescue", () => {
    const acts = collectRescueActs(withIssue([journalEntry({ from: "hitl-grill" })]));
    assert.deepEqual(acts, []);
  });

  test("closing an issue straight out of a hold is not a rescue", () => {
    const acts = collectRescueActs(withIssue([journalEntry({ from: "parked", to: "closed" })]));
    assert.deepEqual(acts, []);
  });

  test("a release that also posted a cap reset counts once, as the release", () => {
    const ts = MERGED_MS - 60_000;
    const acts = collectRescueActs(
      withIssue([journalEntry({ from: "parked", ts })], [marker(ts - 1_000)]),
    );
    assert.deepEqual(acts.map((a) => a.kind), ["release-from-parked"]);
  });

  test("a release whose marker post failed still counts once", () => {
    const acts = collectRescueActs(withIssue([journalEntry({ from: "parked" })]));
    assert.equal(acts.length, 1);
  });

  test("a marker posted before an earlier release does not hide a later release's own marker", () => {
    const t1 = MERGED_MS - 300_000;
    const t2 = MERGED_MS - 100_000;
    const acts = collectRescueActs(
      withIssue(
        [journalEntry({ from: "parked", ts: t1 }), journalEntry({ from: "parked", ts: t2 })],
        [marker(t1 - 1_000), marker(t2 - 1_000)],
      ),
    );
    assert.deepEqual(acts.map((a) => a.kind), ["release-from-parked", "release-from-parked"]);
  });

  test("a hand-posted marker with no release counts once, even beside an absorbed one", () => {
    const ts = MERGED_MS - 60_000;
    const acts = collectRescueActs(
      withIssue(
        [journalEntry({ from: "parked", ts })],
        [marker(ts - 1_000), marker(ts + 5_000)],
      ),
    );
    assert.deepEqual(acts.map((a) => a.kind).sort(), ["cap-reset", "release-from-parked"]);
  });

  test("a refused or unwritten journal move is not a release", () => {
    const acts = collectRescueActs(
      withIssue([
        journalEntry({ written: false }),
        journalEntry({ kind: "refused" }),
      ]),
    );
    assert.deepEqual(acts, []);
  });

  test("an act after the merge does not count", () => {
    const late = MERGED_MS + 60_000;
    const acts = collectRescueActs(
      withIssue([journalEntry({ ts: late })], [marker(late)]),
    );
    assert.deepEqual(acts, []);
  });

  test("a journal move of kind external out of a hold is a release", () => {
    const acts = collectRescueActs(withIssue([journalEntry({ kind: "external" })]));
    assert.deepEqual(acts.map((a) => a.kind), ["release-from-parked"]);
  });

  test("a marker stamped at the same instant as the release is absorbed into it", () => {
    const ts = MERGED_MS - 60_000;
    const acts = collectRescueActs(withIssue([journalEntry({ ts })], [marker(ts)]));
    assert.deepEqual(acts.map((a) => a.kind), ["release-from-parked"]);
  });

  test("a comma-joined from naming a hold is a release out of that hold", () => {
    const acts = collectRescueActs(
      withIssue([journalEntry({ from: "needs-qa,ready-for-human", to: "needs-qa" })]),
    );
    assert.deepEqual(acts.map((a) => a.kind), ["release-from-ready-for-human"]);
  });

  test("a marker hand-posted on the PR itself counts as a cap-reset", () => {
    const acts = collectRescueActs(evidence({ prBodies: [marker(MERGED_MS - 10_000)] }));
    assert.deepEqual(acts.map((a) => a.kind), ["cap-reset"]);
  });

  for (const state of CAP_RESET_EXIT_STATES) {
    test(`every cap-reset hold has a rescue kind: leaving ${state} is counted`, () => {
      const acts = collectRescueActs(withIssue([journalEntry({ from: state })]));
      assert.equal(acts.length, 1);
    });
  }

  test("an override naming a different PR is ignored; one sha counts once", () => {
    const acts = collectRescueActs(
      evidence({ prBodies: [overrideLine(999), overrideLine(100), overrideLine(100)] }),
    );
    assert.deepEqual(acts.map((a) => a.kind), ["qa-override"]);
  });
});

describe("reviewRoundsOf — QA-Verdict trailers", () => {
  test("the highest round among trailers naming the PR", () => {
    assert.equal(reviewRoundsOf(100, [verdict(100, 1), verdict(100, 3), verdict(7, 9)]), 3);
  });

  test("no trailer naming the PR is unreviewed (null), never 0", () => {
    assert.equal(reviewRoundsOf(100, [verdict(7, 2), "plain comment"]), null);
  });
});

/** Evidence readers that find nothing: the default for a fan-out case that is not about evidence. */
const QUIET_READERS: Pick<AutonomyRateDeps, "readPrBodies" | "readIssueBodies" | "readJournal"> = {
  readPrBodies: async () => ({ ok: true, bodies: [] }),
  readIssueBodies: async () => ({ ok: true, bodies: [] }),
  readJournal: async () => ({ ok: true, entries: [] }),
};

function deps(overrides: Partial<AutonomyRateDeps> = {}): AutonomyRateDeps {
  return {
    now: NOW,
    listPrLinksSince: async () => [
      { prNumber: "100", openedAtMs: String(NOW.getTime() - 30 * 60_000) },
    ],
    fetchPrView: async (): Promise<GhPrView | null> => ({
      number: 100,
      mergedAt: NOW.toISOString(),
      body: "Closes #50",
    }),
    ...QUIET_READERS,
    lifecycleHealth: {
      readFile: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    },
    ...overrides,
  };
}

describe("computeAutonomyRate — fan-out", () => {
  test("merged with no recorded rescue => autonomous (rate 1.0)", async () => {
    const { autonomy } = await computeAutonomyRate(50, deps());
    assert.equal(autonomy.total, 1);
    assert.equal(autonomy.autonomous, 1);
    assert.equal(autonomy.rate, 1);
    const d = autonomy.breakdown.find((x) => x.prNumber === 100);
    assert.equal(d?.autonomous, true);
    assert.equal(d?.reason, "autonomous");
  });

  test("a QA-Override on the PR => non-autonomous (rescue:qa-override, rate 0)", async () => {
    const { autonomy, operatorRescues } = await computeAutonomyRate(
      50,
      deps({ readPrBodies: async () => ({ ok: true, bodies: [overrideLine(100)] }) }),
    );
    assert.equal(autonomy.autonomous, 0);
    assert.equal(autonomy.rate, 0);
    assert.equal(autonomy.breakdown[0]?.reason, "rescue:qa-override");
    assert.equal(operatorRescues.byKind["qa-override"], 1);
    assert.equal(operatorRescues.mean, 1);
  });

  test("a release on the closing issue's journal => non-autonomous", async () => {
    const readIssues: number[] = [];
    const { autonomy } = await computeAutonomyRate(
      50,
      deps({
        readJournal: async (_repo, issue) => {
          readIssues.push(issue);
          return { ok: true, entries: [journalEntry({ from: "parked", ts: MERGED_MS - 1_000 })] };
        },
      }),
    );
    assert.deepEqual(readIssues, [50]);
    assert.equal(autonomy.breakdown[0]?.reason, "rescue:release-from-parked");
  });

  test("an evidence read that fails is unreadable: non-autonomous, left out of both means", async () => {
    const { autonomy, reviewRounds, operatorRescues } = await computeAutonomyRate(
      50,
      deps({ readIssueBodies: async () => ({ ok: false, code: "gh-timeout" }) }),
    );
    assert.equal(autonomy.breakdown[0]?.reason, "rescue-evidence-unavailable");
    assert.equal(autonomy.rate, 0);
    for (const m of [reviewRounds, operatorRescues]) {
      assert.equal(m.unreadable, 1);
      assert.equal(m.population, 0);
      assert.equal(m.mean, null);
      assert.equal(m.mergedPrs, 1);
    }
  });

  test("a failed journal read is unreadable, never read as no rescue", async () => {
    const { autonomy } = await computeAutonomyRate(
      50,
      deps({ readJournal: async () => ({ ok: false, error: "redis down" }) }),
    );
    assert.equal(autonomy.breakdown[0]?.reason, "rescue-evidence-unavailable");
  });

  test("an evidence reader that throws is unreadable, not a crash", async () => {
    const { autonomy } = await computeAutonomyRate(
      50,
      deps({
        readPrBodies: async () => {
          throw new Error("boom");
        },
      }),
    );
    assert.equal(autonomy.breakdown[0]?.reason, "rescue-evidence-unavailable");
  });

  test("a merged PR that closes no issue is readable from the PR side alone", async () => {
    let issueReads = 0;
    const { autonomy, operatorRescues } = await computeAutonomyRate(
      50,
      deps({
        fetchPrView: async () => ({ number: 100, mergedAt: NOW.toISOString(), body: "no closing ref" }),
        readIssueBodies: async () => {
          issueReads += 1;
          return { ok: true, bodies: [] };
        },
      }),
    );
    assert.equal(issueReads, 0);
    assert.equal(autonomy.autonomous, 1);
    assert.equal(operatorRescues.population, 1);
    assert.equal(operatorRescues.mean, 0);
  });

  test("review rounds: max round across PR and closing-issue bodies; unreviewed PRs are not averaged in", async () => {
    const { reviewRounds } = await computeAutonomyRate(
      50,
      deps({
        listPrLinksSince: async () => [
          { prNumber: "100", openedAtMs: "1" },
          { prNumber: "101", openedAtMs: "1" },
          { prNumber: "102", openedAtMs: "1" },
        ],
        fetchPrView: async (pr: number) => ({
          number: pr,
          mergedAt: NOW.toISOString(),
          body: pr === 100 ? "Closes #50" : "no ref",
        }),
        readPrBodies: async (_repo, pr) => ({
          ok: true,
          bodies: pr === 101 ? [verdict(101, 1)] : [],
        }),
        readIssueBodies: async () => ({ ok: true, bodies: [verdict(100, 2), verdict(100, 3)] }),
      }),
    );
    // #100 -> 3 (issue side), #101 -> 1, #102 unreviewed.
    assert.equal(reviewRounds.population, 2);
    assert.equal(reviewRounds.total, 4);
    assert.equal(reviewRounds.mean, 2);
    assert.equal(reviewRounds.unreviewed, 1);
    assert.equal(reviewRounds.mergedPrs, 3);
  });

  test("an empty population reports null means, never 0", async () => {
    const { reviewRounds, operatorRescues } = await computeAutonomyRate(
      50,
      deps({ listPrLinksSince: async () => [] }),
    );
    assert.equal(reviewRounds.mean, null);
    assert.equal(operatorRescues.mean, null);
    assert.equal(reviewRounds.mergedPrs, 0);
  });

  test("both slices carry the same merge volume, the window and the baseline echo", async () => {
    const { reviewRounds, operatorRescues } = await computeAutonomyRate(
      7,
      deps({
        lifecycleHealth: {
          readFile: async () =>
            JSON.stringify({
              reviewRoundsPerMergedPr: { baseline: { value: 2.4, source: "s" } },
              operatorRescuesPerMergedPr: { baseline: { value: 0.3, source: "t" } },
            }),
        },
      }),
    );
    assert.equal(reviewRounds.mergedPrs, operatorRescues.mergedPrs);
    assert.equal(reviewRounds.window, 7);
    assert.equal(operatorRescues.windowDays, 30);
    assert.equal(reviewRounds.baseline?.value, 2.4);
    assert.equal(operatorRescues.baseline?.value, 0.3);
  });

  test("mixed window: one autonomous, one rescued => rate 0.5", async () => {
    const { autonomy, timeToMerge } = await computeAutonomyRate(
      50,
      deps({
        listPrLinksSince: async () => [
          { prNumber: "100", openedAtMs: String(NOW.getTime() - 30 * 60_000) },
          { prNumber: "101", openedAtMs: String(NOW.getTime() - 90 * 60_000) },
        ],
        fetchPrView: async (pr: number) => ({
          number: pr,
          mergedAt: NOW.toISOString(),
          body: "",
        }),
        readPrBodies: async (_repo, pr) => ({
          ok: true,
          bodies: pr === 101 ? [overrideLine(101)] : [],
        }),
      }),
    );
    assert.equal(autonomy.total, 2);
    assert.equal(autonomy.autonomous, 1);
    assert.equal(autonomy.rate, 0.5);
    // latencies 30m + 90m => median 60.
    assert.equal(timeToMerge.samples, 2);
    assert.equal(timeToMerge.medianMinutes, 60);
    assert.equal(timeToMerge.window, 50);
  });

  test("unmerged PRs are excluded from the denominator", async () => {
    const { autonomy, timeToMerge } = await computeAutonomyRate(
      50,
      deps({
        fetchPrView: async () => ({
          number: 100,
          mergedAt: null, // still open
          body: "",
        }),
      }),
    );
    assert.equal(autonomy.total, 0);
    assert.equal(autonomy.rate, 0);
    assert.equal(timeToMerge.samples, 0);
    assert.equal(timeToMerge.medianMinutes, null);
  });

  test("an unavailable PR view counts as non-autonomous-unknown", async () => {
    const { autonomy } = await computeAutonomyRate(
      50,
      deps({ fetchPrView: async () => null }),
    );
    const d = autonomy.breakdown.find((x) => x.prNumber === 100);
    assert.equal(d?.autonomous, false);
    assert.equal(d?.reason, "pr-view-unavailable");
  });

  test("non-integer / non-positive PR numbers are skipped", async () => {
    const { autonomy } = await computeAutonomyRate(
      50,
      deps({
        listPrLinksSince: async () => [
          { prNumber: "0", openedAtMs: String(NOW.getTime()) },
          { prNumber: "abc", openedAtMs: String(NOW.getTime()) },
          { prNumber: "-5", openedAtMs: String(NOW.getTime()) },
        ],
      }),
    );
    assert.equal(autonomy.total, 0);
    assert.equal(autonomy.breakdown.length, 0);
  });

  test("prWindow caps the newest links and is echoed on both slices", async () => {
    const { autonomy, timeToMerge } = await computeAutonomyRate(
      1,
      deps({
        listPrLinksSince: async () => [
          { prNumber: "100", openedAtMs: String(NOW.getTime() - 30 * 60_000) },
          { prNumber: "101", openedAtMs: String(NOW.getTime() - 90 * 60_000) },
        ],
        fetchPrView: async (pr: number) => ({
          number: pr,
          mergedAt: NOW.toISOString(),
          body: "",
        }),
      }),
    );
    // Only the first (newest) link is processed.
    assert.equal(autonomy.total, 1);
    assert.equal(autonomy.window, 1);
    assert.equal(timeToMerge.window, 1);
  });
});

describe("computeAutonomyRate — bounded fan-out", () => {
  const N = FANOUT_CONCURRENCY * 3;
  const links = Array.from({ length: N }, (_, i) => ({
    prNumber: String(100 + i),
    openedAtMs: String(NOW.getTime() - 60_000),
  }));
  const tick = () => new Promise((r) => setTimeout(r, 5));

  test("PR evidence reads run concurrently but never beyond the bound", async () => {
    let inFlight = 0;
    let peak = 0;
    const { autonomy } = await computeAutonomyRate(
      N,
      deps({
        listPrLinksSince: async () => links,
        fetchPrView: async (pr: number) => ({ number: pr, mergedAt: NOW.toISOString(), body: "" }),
        readPrBodies: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await tick();
          inFlight -= 1;
          return { ok: true, bodies: [] };
        },
      }),
    );
    assert.equal(autonomy.total, N);
    assert.ok(peak > 1, `expected parallel reads, peak ${peak}`);
    assert.ok(peak <= FANOUT_CONCURRENCY, `peak ${peak} exceeds the bound`);
  });

  test("the breakdown keeps link order whatever order the reads finish in", async () => {
    const { autonomy } = await computeAutonomyRate(
      N,
      deps({
        listPrLinksSince: async () => links,
        fetchPrView: async (pr: number) => {
          // earlier links finish last
          await new Promise((r) => setTimeout(r, (N - (pr - 100)) * 2));
          return { number: pr, mergedAt: NOW.toISOString(), body: "" };
        },
      }),
    );
    assert.deepEqual(
      autonomy.breakdown.map((d) => d.prNumber),
      links.map((l) => Number(l.prNumber)),
    );
  });
});

describe("percentile — pure helper (re-exported from autonomy-rate)", () => {
  test("returns 0 for empty input", () => {
    assert.equal(percentile([], 50), 0);
  });

  test("returns the single value", () => {
    assert.equal(percentile([42], 90), 42);
  });

  test("linear-interpolates between samples", () => {
    assert.equal(percentile([40, 10, 30, 20], 50), 25);
  });

  test("filters non-finite values", () => {
    assert.equal(percentile([10, NaN, 20, Infinity], 50), 15);
  });
});

describe("computeAutonomyRate — per-link repo (ADR-0048 Decision 9)", () => {
  test("each PR is viewed in the repo its link was stamped under", async () => {
    const calls: Array<[number, string | undefined]> = [];
    await computeAutonomyRate(
      50,
      deps({
        listPrLinksSince: async () => [
          { prNumber: "100", repo: "owner-a/repo-a", openedAtMs: "1" },
          { prNumber: "100", repo: "owner-b/repo-b", openedAtMs: "1" },
        ],
        fetchPrView: async (n, repo) => {
          calls.push([n, repo]);
          return null;
        },
      }),
    );
    assert.deepEqual(calls, [
      [100, "owner-a/repo-a"],
      [100, "owner-b/repo-b"],
    ]);
  });
});
