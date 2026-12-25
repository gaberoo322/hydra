/**
 * Regression tests for the per-class yield scoreboard + shadow-mode dampener
 * (`src/autopilot/class-stats.ts`, issue #2943).
 *
 * Coverage maps to the design-concept invariants for issue-2943:
 *   - Class-appropriate yield: dev classes scored on merge-rate + cost/merge;
 *     producer classes scored on the spine β (NEVER raw merge-rate); qa/health
 *     etc. `not-scored`.
 *   - Min-sample floor: a class below ~8 in-window dispatches reports
 *     `insufficient-sample` and its dampener multiplier is forced to 1.0
 *     (null-vs-zero discipline).
 *   - Identifiability: a suspect/below-floor/absent producer β is NEVER read as
 *     a verdict — such a class stays `insufficient-sample` even above the floor.
 *   - Dampener is SOFT (≤2x, never zero) + TIME-BOXED (a re-probe deadline).
 *   - The composer degrades to an all-insufficient-sample board on a Redis-read
 *     failure (never throws).
 *
 * PURE-core tests need no Redis (the composer degradation test injects a fake
 * seam). Own top-level describe with its own lifecycle (CLAUDE.md).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  computeClassScoreboard,
  shadowDampener,
  classRole,
  CLASS_STATS_MIN_SAMPLE,
  CLASS_STATS_WINDOW_MS,
  DAMPENER_MAX_MULTIPLIER,
  DAMPENER_MIN_MULTIPLIER,
  DEV_WEAK_MERGE_RATE,
  DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE,
  type ClassStat,
} from "../src/autopilot/class-stats-math.ts";
import {
  buildClassScoreboard,
  type ClassScoreboardDeps,
} from "../src/autopilot/class-stats.ts";
import { DISPATCH_CLASSES } from "../src/taxonomy/classes.ts";
import type { DispatchOutcomeRecord } from "../src/redis/dispatch-outcomes.ts";
import type { AttributionEstimate } from "../src/outcome-attribution/estimator.ts";
import type { ApiRequestRow } from "../src/schemas/otel.ts";
import type { DispatchAgentRecord } from "../src/redis/dispatch-agents.ts";
import { ALLOCATION_OVERHEAD_CLASSES } from "../src/allocation/ledger.ts";

const NOW = 1_800_000_000_000;

/** A first-party usage event charged `costUsdMicros` to `agentId`. */
function usageRow(over: Partial<ApiRequestRow> = {}): ApiRequestRow {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    tsMs: NOW - 1000,
    model: "claude-opus-4-7",
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    costUsdMicros: 1_000,
    agentId: "root-dev",
    parentAgentId: null,
    ...over,
  };
}

/** A recorded root dispatch of `className` keyed by `agentId`. */
function agentRecord(agentId: string, className: string): DispatchAgentRecord {
  return {
    agentId,
    dispatchId: `dispatch-${agentId}`,
    class: className,
    anchorRepo: "gaberoo322/hydra",
    targetId: null,
    anchor: null,
    runId: "run-1",
    stampedMs: NOW - 60_000,
  };
}

function rec(over: Partial<DispatchOutcomeRecord> = {}): DispatchOutcomeRecord {
  return {
    cycleId: "worktree-agent-277e4476-t4-dev_orch",
    anchorReference: null,
    runIdPrefix: "277e4476",
    turn: 4,
    className: "dev_orch",
    skill: "hydra-dev",
    outcome: "completed",
    tokens: 50_000,
    durationMs: 60_000,
    escalationAttempt: null,
    escalatedModel: null,
    recordedAt: NOW - 3600_000,
    ...over,
  };
}

/** N records for a class, `merged` of them merged (each merge = mergeTokens). */
function batch(
  className: string,
  n: number,
  merged: number,
  mergeTokens = 50_000,
): DispatchOutcomeRecord[] {
  const out: DispatchOutcomeRecord[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      rec({
        className,
        outcome: i < merged ? "merged" : "failed",
        tokens: i < merged ? mergeTokens : 30_000,
        recordedAt: NOW - (i + 1) * 60_000,
      }),
    );
  }
  return out;
}

const EMPTY_ESTIMATE: AttributionEstimate = { metrics: [] };

function find(scoreboard: { classes: ClassStat[] }, name: string): ClassStat {
  const s = scoreboard.classes.find((c) => c.className === name);
  assert.ok(s, `scoreboard must include a row for ${name}`);
  return s;
}

describe("class-stats — class role classification (issue #2943)", () => {
  test("dev_orch / dev_target are dev role", () => {
    assert.equal(classRole("dev_orch"), "dev");
    assert.equal(classRole("dev_target"), "dev");
  });

  test("research / discover / scout / retro / cleanup are producer role", () => {
    for (const c of [
      "research_orch",
      "research_target",
      "discover_orch",
      "discover_target",
      "scout_orch",
      "retro_orch",
      "cleanup_orch",
    ]) {
      assert.equal(classRole(c), "producer", `${c} should be producer`);
    }
  });

  test("qa / health / sweep / design-concept are other role (not-scored)", () => {
    for (const c of ["qa_orch", "qa_target", "health", "sweep_orch", "design_concept_orch"]) {
      assert.equal(classRole(c), "other", `${c} should be other`);
    }
  });

  test("unknown class → other", () => {
    assert.equal(classRole("nonexistent_class"), "other");
  });
});

describe("class-stats — dev-class yield (merge-rate + cost/merge)", () => {
  test("healthy dev class above the floor scores merge-rate", () => {
    // 10 dispatches, 6 merged @ 60k tokens each.
    const records = batch("dev_orch", 10, 6, 60_000);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.role, "dev");
    assert.equal(dev.dispatches, 10);
    assert.equal(dev.mergedCount, 6);
    assert.equal(dev.mergeRate, 0.6);
    assert.equal(dev.verdict, "healthy");
    // dev classes never carry a producer β.
    assert.equal(dev.beta, null);
    assert.equal(dev.betaSuspect, null);
  });

  test("dev class with merge-rate at/below the weak threshold is underperforming", () => {
    // 12 dispatches, 1 merged → rate ~0.083 <= DEV_WEAK_MERGE_RATE (0.1).
    const records = batch("dev_orch", 12, 1);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.ok(dev.mergeRate! <= DEV_WEAK_MERGE_RATE);
    assert.equal(dev.verdict, "underperforming");
  });

  test("a completed dispatch with no merged PR is never counted in mergedCount", () => {
    const records = Array.from({ length: 10 }, (_unused, i) =>
      rec({ className: "dev_orch", outcome: "completed", recordedAt: NOW - (i + 1) * 60_000 }),
    );
    const dev = find(computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW }), "dev_orch");
    assert.equal(dev.dispatches, 10);
    assert.equal(dev.mergedCount, 0);
    assert.equal(dev.mergeRate, 0);
  });

  test("a Target-scope dev class above the sample floor reports insufficient-sample with null merge evidence", () => {
    const targetDevNames = DISPATCH_CLASSES.filter(
      (r) => r.learningAgent === "executor" && r.scope === "target",
    ).map((r) => r.name);
    assert.ok(targetDevNames.length > 0, "taxonomy has at least one Target dev class");
    for (const name of targetDevNames) {
      const records = batch(name, CLASS_STATS_MIN_SAMPLE + 4, 0);
      const stat = find(computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW }), name);
      assert.equal(stat.dispatches, CLASS_STATS_MIN_SAMPLE + 4);
      assert.equal(stat.mergedCount, null);
      assert.equal(stat.mergeRate, null);
      assert.equal(stat.costUsdMicrosPerMerge, null);
      assert.equal(stat.verdict, "insufficient-sample");
    }
  });

  test("dev class with zero merges has costUsdMicrosPerMerge null (undefined, not 0)", () => {
    const records = batch("dev_orch", 10, 0);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.mergedCount, 0);
    assert.equal(dev.costUsdMicrosPerMerge, null);
    assert.equal(dev.verdict, "underperforming");
  });
});

describe("class-stats — min-sample floor (null-vs-zero)", () => {
  test("dev class below the floor → insufficient-sample, no rate verdict", () => {
    const records = batch("dev_orch", CLASS_STATS_MIN_SAMPLE - 1, 0);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.verdict, "insufficient-sample");
    assert.equal(dev.mergeRate, null, "no rate verdict below the floor");
  });

  test("a class with zero in-window dispatches is insufficient-sample", () => {
    const sb = computeClassScoreboard([], EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.dispatches, 0);
    assert.equal(dev.verdict, "insufficient-sample");
  });

  test("records outside the window do not count toward the floor", () => {
    // 10 records, all just OUTSIDE the 7d window.
    const old = batch("dev_orch", 10, 10).map((r) => ({
      ...r,
      recordedAt: NOW - CLASS_STATS_WINDOW_MS - 1000,
    }));
    const sb = computeClassScoreboard(old, EMPTY_ESTIMATE, { now: NOW });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.dispatches, 0);
    assert.equal(dev.verdict, "insufficient-sample");
  });
});

describe("class-stats — producer-class yield (spine β, identifiability)", () => {
  function estimateFor(className: string, beta: number, flags: {
    identifiabilitySuspect?: boolean;
    belowNoiseFloor?: boolean;
  } = {}): AttributionEstimate {
    return {
      metrics: [
        {
          metric: "forecast_brier",
          intercept: 0,
          sigma0: 0.01,
          // emptyWindowCount 5 > 0, so σ0 came from the empty-window std-dev.
          sigma0Source: "empty-windows",
          observationCount: 20,
          emptyWindowCount: 5,
          effects: [
            {
              producerClass: className,
              beta,
              lowVariance: false,
              collinear: false,
              collinearWith: [],
              belowNoiseFloor: flags.belowNoiseFloor ?? false,
              // observationCount 20 − emptyWindowCount 5 = 15 non-empty windows,
              // comfortably above NOISE_FLOOR_K (2) so the minimum-observation
              // guard never forces belowNoiseFloor here — the flag stays driven
              // solely by the flags.belowNoiseFloor param the helper receives.
              nonZeroObservationCount: 15,
              identifiabilitySuspect: flags.identifiabilitySuspect ?? false,
            },
          ],
        },
      ],
    };
  }

  test("producer class with a clean positive β above the floor is healthy", () => {
    const records = batch("research_orch", 10, 0); // producers never merge
    const est = estimateFor("research_orch", 1.5);
    const sb = computeClassScoreboard(records, est, { now: NOW });
    const p = find(sb, "research_orch");
    assert.equal(p.role, "producer");
    assert.equal(p.beta, 1.5);
    assert.equal(p.betaSuspect, false);
    assert.equal(p.verdict, "healthy");
    // producer classes are NEVER scored on raw merge-rate.
    assert.equal(p.mergeRate, null);
    assert.equal(p.mergedCount, null);
  });

  test("producer class with a non-positive β is underperforming", () => {
    const records = batch("research_orch", 10, 0);
    const est = estimateFor("research_orch", -0.5);
    const sb = computeClassScoreboard(records, est, { now: NOW });
    const p = find(sb, "research_orch");
    assert.equal(p.verdict, "underperforming");
  });

  test("a suspect β is NEVER read as a verdict (invariant 8) — stays insufficient-sample", () => {
    const records = batch("research_orch", 20, 0); // well above the floor
    const est = estimateFor("research_orch", 5.0, { identifiabilitySuspect: true });
    const sb = computeClassScoreboard(records, est, { now: NOW });
    const p = find(sb, "research_orch");
    assert.equal(p.betaSuspect, true);
    assert.equal(
      p.verdict,
      "insufficient-sample",
      "a suspect β must not produce a healthy/underperforming verdict",
    );
  });

  test("a below-noise-floor β is treated as suspect (cannot tell)", () => {
    const records = batch("research_orch", 20, 0);
    const est = estimateFor("research_orch", 0.001, { belowNoiseFloor: true });
    const sb = computeClassScoreboard(records, est, { now: NOW });
    const p = find(sb, "research_orch");
    assert.equal(p.betaSuspect, true);
    assert.equal(p.verdict, "insufficient-sample");
  });

  test("a producer class with NO β column at all → suspect, insufficient-sample", () => {
    const records = batch("discover_orch", 20, 0);
    // Estimate mentions a DIFFERENT class only.
    const est = estimateFor("dev_orch", 2.0);
    const sb = computeClassScoreboard(records, est, { now: NOW });
    const p = find(sb, "discover_orch");
    assert.equal(p.beta, null);
    assert.equal(p.betaSuspect, true);
    assert.equal(p.verdict, "insufficient-sample");
  });
});

describe("class-stats — not-scored classes", () => {
  test("qa_orch above the floor is not-scored (no yield metric)", () => {
    const records = batch("qa_orch", 15, 0);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const qa = find(sb, "qa_orch");
    assert.equal(qa.role, "other");
    assert.equal(qa.verdict, "not-scored");
    assert.equal(qa.mergeRate, null);
    assert.equal(qa.beta, null);
  });

  // Issue #4730: once hydra-qa joined CYCLE_RECORD_SKILLS, qa_orch dispatches
  // land in the dispatch-outcome ledger with `outcome: "completed"` and real
  // tokens but NEVER a merge (QA opens no PR). The scoreboard must report it the
  // way it reports design_concept_orch — dispatch count + cost, no merge-rate
  // score — and must never read "0 merges, lots of cost" as `underperforming` or
  // `expensive`.
  test("qa_orch is reported like design_concept_orch: dispatches + cost, not scored on merge rate (issue #4730)", () => {
    const records = [
      ...batch("qa_orch", 20, 0),
      ...batch("design_concept_orch", 10, 0),
    ];
    const costByClass = {
      // Far above the dev expensive ceiling — must still not read as expensive.
      qa_orch: DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 10,
      design_concept_orch: 900_000,
    };
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass });
    const qa = find(sb, "qa_orch");
    const dc = find(sb, "design_concept_orch");
    for (const row of [qa, dc]) {
      assert.equal(row.role, "other", `${row.className} is a non-merging other-role class`);
      assert.equal(row.verdict, "not-scored", `${row.className} is never scored on merge rate`);
      assert.equal(row.mergedCount, null);
      assert.equal(row.mergeRate, null);
      assert.equal(row.costUsdMicrosPerMerge, null);
    }
    assert.equal(qa.dispatches, 20, "qa_orch reports its real dispatch count");
    assert.equal(qa.costUsdMicros, DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 10, "qa_orch reports its cost");
    assert.equal(dc.dispatches, 10);
    assert.equal(dc.costUsdMicros, 900_000);
    // Shadow dampener: not-scored → multiplier 1.0, no re-probe.
    const plan = shadowDampener(sb);
    const v = plan.verdicts.find((x) => x.className === "qa_orch");
    assert.ok(v);
    assert.equal(v!.multiplier, 1.0);
    assert.equal(v!.reprobeAt, null);
  });
});

describe("class-stats — shadow dampener (soft, never-zero, time-boxed)", () => {
  test("underperforming class → max multiplier (2x), never zero, with a re-probe deadline", () => {
    const records = batch("dev_orch", 12, 1); // underperforming
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const plan = shadowDampener(sb);
    const v = plan.verdicts.find((x) => x.className === "dev_orch");
    assert.ok(v);
    assert.equal(v!.multiplier, DAMPENER_MAX_MULTIPLIER);
    assert.ok(v!.multiplier > 0, "dampener is NEVER zero (soft suppression)");
    assert.ok(v!.multiplier <= DAMPENER_MAX_MULTIPLIER, "bounded ceiling");
    assert.ok(v!.reprobeAt !== null, "underperforming dampener is time-boxed");
    assert.equal(v!.reprobeAt, NOW + plan.reprobeHours * 3600 * 1000);
  });

  test("healthy / insufficient-sample / not-scored → multiplier 1.0, no re-probe", () => {
    const records = [
      ...batch("dev_orch", 10, 8), // healthy
      ...batch("qa_orch", 12, 0), // not-scored
    ];
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const plan = shadowDampener(sb);
    for (const name of ["dev_orch", "qa_orch", "research_orch"]) {
      const v = plan.verdicts.find((x) => x.className === name);
      assert.ok(v, `${name} present`);
      assert.equal(v!.multiplier, DAMPENER_MIN_MULTIPLIER, `${name} multiplier 1.0`);
      assert.equal(v!.reprobeAt, null, `${name} not time-boxed`);
    }
  });

  test("every multiplier is in [MIN, MAX] and never zero", () => {
    const records = [...batch("dev_orch", 12, 1), ...batch("dev_target", 10, 9)];
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    const plan = shadowDampener(sb);
    for (const v of plan.verdicts) {
      assert.ok(v.multiplier >= DAMPENER_MIN_MULTIPLIER, `${v.className} >= min`);
      assert.ok(v.multiplier <= DAMPENER_MAX_MULTIPLIER, `${v.className} <= max`);
      assert.notEqual(v.multiplier, 0, `${v.className} never zero`);
    }
  });
});

describe("class-stats — composer degrades on Redis-read failure (never throws)", () => {
  test("a failed dispatch-record read yields an all-insufficient-sample board", async () => {
    const deps: ClassScoreboardDeps = {
      listRecords: async () => ({ ok: false, error: "redis down" }),
      loadObservations: async () => ({ ok: false, error: "redis down" }),
      listUsage: async () => [],
      listDispatchAgents: async () => [],
    };
    const sb = await buildClassScoreboard({ now: NOW, deps });
    assert.ok(sb.classes.length > 0, "scoreboard still lists every class");
    for (const c of sb.classes) {
      assert.equal(c.verdict, "insufficient-sample", `${c.className} degrades to insufficient-sample`);
      assert.equal(c.dispatches, 0);
    }
    assert.equal(sb.degraded, true, "a failed read marks the board degraded (issue #5161)");
  });

  test("a healthy read carries no degraded flag (issue #5161)", async () => {
    const deps: ClassScoreboardDeps = {
      listRecords: async () => ({ ok: true, records: [] }),
      loadObservations: async () => ({ ok: true, observations: [] }),
      listUsage: async () => [],
      listDispatchAgents: async () => [],
    };
    const sb = await buildClassScoreboard({ now: NOW, deps });
    assert.equal(sb.degraded, undefined);
  });

  test("composer folds injected records + observations into a scored board", async () => {
    const deps: ClassScoreboardDeps = {
      listRecords: async () => ({ ok: true, records: batch("dev_orch", 10, 7) }),
      loadObservations: async () => ({ ok: true, observations: [] }),
      listUsage: async () => [],
      listDispatchAgents: async () => [],
    };
    const sb = await buildClassScoreboard({ now: NOW, deps });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.dispatches, 10);
    assert.equal(dev.mergedCount, 7);
    assert.equal(dev.verdict, "healthy");
  });
});

// ---------------------------------------------------------------------------
// Cost axis — the pure leaf
// ---------------------------------------------------------------------------

describe("class-stats — cost axis: pure leaf", () => {
  test("costUsdMicros is null on every row when no cost map is injected", () => {
    const records = batch("dev_orch", 10, 6, 60_000);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    for (const c of sb.classes) {
      assert.equal(c.costUsdMicros, null, `${c.className} cost is null, never a fabricated 0`);
      assert.equal(c.costUsdMicrosPerMerge, null);
    }
  });

  test("a class reports the cost injected for it; a class absent from the map reports null", () => {
    const records = batch("dev_orch", 10, 6);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: { dev_orch: 500_000 } });
    assert.equal(find(sb, "dev_orch").costUsdMicros, 500_000);
    assert.equal(find(sb, "research_orch").costUsdMicros, null);
  });

  test("a class below the min-sample floor still reports its cost, with no per-merge figure", () => {
    const records = batch("dev_orch", CLASS_STATS_MIN_SAMPLE - 1, 3);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: { dev_orch: 999_999 } });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.verdict, "insufficient-sample");
    assert.equal(dev.costUsdMicros, 999_999);
    assert.equal(dev.costUsdMicrosPerMerge, null);
  });

  test("a producer with a suspect β still carries its cost, independent of the yield verdict", () => {
    const records = batch("research_orch", 20, 0);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: { research_orch: 120_000 } });
    const p = find(sb, "research_orch");
    assert.equal(p.verdict, "insufficient-sample", "yield axis unaffected");
    assert.equal(p.costUsdMicros, 120_000);
  });
});

describe("class-stats — cost per merge for dev classes", () => {
  test("costUsdMicrosPerMerge = round(costUsdMicros / mergedCount) for a dev class", () => {
    // 10 dispatches, 6 merged; 100_001 micros / 6 = 16_666.83 → 16_667.
    const records = batch("dev_orch", 10, 6, 60_000);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: { dev_orch: 100_001 } });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.mergedCount, 6);
    assert.equal(dev.costUsdMicrosPerMerge, 16_667);
  });

  test("costUsdMicrosPerMerge is null (not 0) when the dev class has zero merges", () => {
    const records = batch("dev_orch", 10, 0);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: { dev_orch: 200_000 } });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.mergedCount, 0);
    assert.equal(dev.costUsdMicros, 200_000, "the cost itself is still present");
    assert.equal(dev.costUsdMicrosPerMerge, null, "no merges → null per-merge, never 0");
  });

  test("costUsdMicrosPerMerge is null when the class has no cost", () => {
    const records = batch("dev_orch", 10, 6);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: {} });
    assert.equal(find(sb, "dev_orch").costUsdMicrosPerMerge, null);
  });

  test("non-dev classes never carry a cost per merge (only dev opens PRs)", () => {
    const records = [...batch("dev_orch", 10, 6), ...batch("research_orch", 20, 0)];
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: 300_000, research_orch: 400_000 },
    });
    const p = find(sb, "research_orch");
    assert.equal(p.role, "producer");
    assert.equal(p.costUsdMicros, 400_000);
    assert.equal(p.costUsdMicrosPerMerge, null, "producer never has a per-merge cost");
  });
});

// ---------------------------------------------------------------------------
// Cost verdict for dev classes — a healthy merge rate but an extreme
// cost-per-merge is reported `expensive` (SHADOW-ONLY: reporting changes,
// dispatch does not).
// ---------------------------------------------------------------------------

describe("class-stats — cost verdict", () => {
  test("healthy merge rate + extreme cost-per-merge → expensive (not healthy)", () => {
    const perMerge = DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE + 1_000_000;
    const records = batch("dev_orch", 10, 8);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: perMerge * 8 },
    });
    const dev = find(sb, "dev_orch");
    assert.ok(dev.mergeRate! > DEV_WEAK_MERGE_RATE, "merge rate is healthy");
    assert.equal(dev.costUsdMicrosPerMerge, perMerge);
    assert.equal(dev.verdict, "expensive", "cost-ineffective but productive → expensive");
  });

  test("healthy merge rate + cost-per-merge exactly at the ceiling stays healthy (strict boundary)", () => {
    const records = batch("dev_orch", 10, 8);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 8 },
    });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.costUsdMicrosPerMerge, DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE);
    assert.equal(dev.verdict, "healthy");
  });

  test("weak merge rate dominates: underperforming even with extreme cost-per-merge", () => {
    const records = batch("dev_orch", 12, 1);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 100 },
    });
    const dev = find(sb, "dev_orch");
    assert.ok(dev.mergeRate! <= DEV_WEAK_MERGE_RATE);
    assert.equal(dev.verdict, "underperforming", "weak merge rate is not overridden by cost");
  });

  test("no cost verdict below the min-sample floor", () => {
    const records = batch("dev_orch", CLASS_STATS_MIN_SAMPLE - 1, 3);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 100 },
    });
    assert.equal(find(sb, "dev_orch").verdict, "insufficient-sample");
  });

  test("a null cost never produces the expensive verdict", () => {
    const records = batch("dev_orch", 10, 8);
    const sb = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW, costByClass: {} });
    const dev = find(sb, "dev_orch");
    assert.equal(dev.costUsdMicrosPerMerge, null);
    assert.equal(dev.verdict, "healthy", "null per-merge cost → no cost verdict");
  });

  test("the served threshold is the exported ceiling constant", () => {
    const sb = computeClassScoreboard([], EMPTY_ESTIMATE, { now: NOW });
    assert.equal(sb.thresholds.devExpensiveCostUsdMicrosPerMerge, DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE);
  });

  test("producer β verdict is never overridden by its (reported) cost", () => {
    const estimate: AttributionEstimate = {
      metrics: [
        {
          metric: "forecast_brier",
          intercept: 0,
          sigma0: 0.01,
          sigma0Source: "empty-windows",
          observationCount: 20,
          emptyWindowCount: 5,
          effects: [
            {
              producerClass: "research_orch",
              beta: 0.5,
              lowVariance: false,
              collinear: false,
              collinearWith: [],
              belowNoiseFloor: false,
              nonZeroObservationCount: 15,
              identifiabilitySuspect: false,
            },
          ],
        },
      ],
    };
    const records = batch("research_orch", 20, 0);
    const sb = computeClassScoreboard(records, estimate, {
      now: NOW,
      costByClass: { research_orch: DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE * 100 },
    });
    const p = find(sb, "research_orch");
    assert.equal(p.beta, 0.5, "β is reported and scored");
    assert.equal(p.verdict, "healthy", "producer scored on β, not cost");
    assert.ok(p.costUsdMicros! > 0, "the cost is still reported alongside β");
  });
});

// ---------------------------------------------------------------------------
// The `expensive` verdict actuates nothing: the dampener plan is byte-identical
// to the baseline where the same class would have been plain `healthy` (#2943).
// ---------------------------------------------------------------------------

describe("class-stats — expensive verdict actuates nothing (shadow-only)", () => {
  test("an expensive class's dampener multiplier == the healthy baseline's (1.0)", () => {
    const shape = () => batch("dev_orch", 10, 8);
    const expensiveSb = computeClassScoreboard(shape(), EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: (DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE + 1_000_000) * 8 },
    });
    const cheapSb = computeClassScoreboard(shape(), EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: 8_000 },
    });
    assert.equal(find(expensiveSb, "dev_orch").verdict, "expensive");
    assert.equal(find(cheapSb, "dev_orch").verdict, "healthy");

    const expensiveV = shadowDampener(expensiveSb).verdicts.find((v) => v.className === "dev_orch")!;
    const cheapV = shadowDampener(cheapSb).verdicts.find((v) => v.className === "dev_orch")!;
    assert.equal(expensiveV.multiplier, cheapV.multiplier);
    assert.equal(expensiveV.multiplier, DAMPENER_MIN_MULTIPLIER, "expensive → 1.0, never dampens");
    assert.equal(expensiveV.reprobeAt, null, "expensive is not time-boxed (nothing to lift)");
    assert.notEqual(expensiveV.verdict, cheapV.verdict);
  });

  test("the whole dampener plan multipliers are unchanged vs a cost-blind baseline", () => {
    const records = [
      ...batch("dev_orch", 10, 8), // healthy rate → expensive when costed
      ...batch("dev_target", 12, 1), // weak rate → underperforming (cost-independent)
      ...batch("research_orch", 20, 0),
    ];
    const withCost = computeClassScoreboard(records, EMPTY_ESTIMATE, {
      now: NOW,
      costByClass: { dev_orch: (DEV_EXPENSIVE_COST_USD_MICROS_PER_MERGE + 1_000_000) * 8 },
    });
    const costBlind = computeClassScoreboard(records, EMPTY_ESTIMATE, { now: NOW });
    assert.equal(find(withCost, "dev_orch").verdict, "expensive");
    assert.equal(find(costBlind, "dev_orch").verdict, "healthy");

    const costedByName = new Map(shadowDampener(withCost).verdicts.map((v) => [v.className, v.multiplier]));
    for (const bv of shadowDampener(costBlind).verdicts) {
      assert.equal(costedByName.get(bv.className), bv.multiplier, `multiplier for ${bv.className}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Cost axis — the composer (usage-event ledger → class via the root dispatch)
// ---------------------------------------------------------------------------

describe("class-stats — cost axis: composer over a fixture usage ledger", () => {
  function depsWith(
    events: ApiRequestRow[] | (() => Promise<ApiRequestRow[]>),
    agents: DispatchAgentRecord[],
    outcomes = batch("dev_orch", 10, 7),
  ): ClassScoreboardDeps {
    return {
      listRecords: async () => ({ ok: true, records: outcomes }),
      loadObservations: async () => ({ ok: true, observations: [] }),
      listUsage: typeof events === "function" ? events : async () => events,
      listDispatchAgents: async () => agents,
    };
  }

  test("sums a root dispatch's events onto the class recorded for that root", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        [usageRow({ costUsdMicros: 1_000 }), usageRow({ costUsdMicros: 2_500 })],
        [agentRecord("root-dev", "dev_orch")],
      ),
    });
    assert.equal(find(sb, "dev_orch").costUsdMicros, 3_500);
  });

  test("a nested child agent is charged to its root dispatch's class", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        [
          usageRow({ agentId: "child-1", parentAgentId: "root-dev", costUsdMicros: 700 }),
          usageRow({ agentId: "grandchild", parentAgentId: "child-1", costUsdMicros: 300 }),
        ],
        [agentRecord("root-dev", "dev_orch")],
      ),
    });
    assert.equal(find(sb, "dev_orch").costUsdMicros, 1_000);
  });

  test("a non-first-party event is excluded from every class", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        [usageRow({ model: "glm-5", costUsdMicros: 9_000 }), usageRow({ costUsdMicros: 400 })],
        [agentRecord("root-dev", "dev_orch")],
      ),
    });
    assert.equal(find(sb, "dev_orch").costUsdMicros, 400);
  });

  test("an unresolved event and an agent-less event are counted on no class row", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        [
          usageRow({ agentId: "stranger", costUsdMicros: 5_000 }),
          usageRow({ agentId: null, costUsdMicros: 6_000 }),
        ],
        [agentRecord("root-dev", "dev_orch")],
      ),
    });
    for (const c of sb.classes) {
      assert.equal(c.costUsdMicros, null, `${c.className} charged nothing`);
    }
    assert.equal(sb.degraded, undefined, "an empty-for-us but readable ledger is not degraded");
  });

  test("a class with no resolved event reports null, not 0", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith([usageRow()], [agentRecord("root-dev", "dev_orch")]),
    });
    assert.equal(find(sb, "research_orch").costUsdMicros, null);
  });

  test("a class on the allocation overhead list still gets its own cost", async () => {
    const overheadClass = ALLOCATION_OVERHEAD_CLASSES[0];
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        [usageRow({ agentId: "root-overhead", costUsdMicros: 800 })],
        [agentRecord("root-overhead", overheadClass)],
      ),
    });
    assert.equal(find(sb, overheadClass).costUsdMicros, 800);
  });

  test("an empty readable ledger leaves every cost null and the board healthy", async () => {
    const sb = await buildClassScoreboard({ now: NOW, deps: depsWith([], []) });
    assert.equal(sb.degraded, undefined);
    for (const c of sb.classes) assert.equal(c.costUsdMicros, null);
  });

  test("usage events are read over the outcome window; dispatch records from one day earlier", async () => {
    const seen: { usage?: [number, number]; agents?: [number, number] } = {};
    const deps = depsWith([], []);
    deps.listUsage = async (since, until) => {
      seen.usage = [since, until];
      return [];
    };
    deps.listDispatchAgents = async (since, until) => {
      seen.agents = [since, until];
      return [];
    };
    await buildClassScoreboard({ now: NOW, deps });
    assert.deepEqual(seen.usage, [NOW - CLASS_STATS_WINDOW_MS, NOW]);
    assert.deepEqual(seen.agents, [NOW - CLASS_STATS_WINDOW_MS - 24 * 3600 * 1000, NOW]);
  });

  test("a throwing usage read nulls every class's cost, keeps yield verdicts, and marks the board degraded", async () => {
    const sb = await buildClassScoreboard({
      now: NOW,
      deps: depsWith(
        async () => {
          throw new Error("usage ledger unavailable");
        },
        [agentRecord("root-dev", "dev_orch")],
        batch("dev_orch", 10, 8),
      ),
    });
    assert.equal(sb.degraded, true, "a usage-read failure marks the board degraded");
    assert.equal(find(sb, "dev_orch").verdict, "healthy", "yield axis untouched by the cost-read failure");
    for (const c of sb.classes) {
      assert.equal(c.costUsdMicros, null, `${c.className} cost degrades to null`);
    }
  });
});
