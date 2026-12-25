import { Router } from "express";
import { getMetricsTrend } from "../metrics/trend.ts";
import { countsAsMerge } from "../metrics/merge-predicate.ts";
import { getCostByOutcome } from "../metrics/aggregate.ts";
import {
  getCostByClass,
  getRollingCostByClass,
  getCostPerMergedPr,
  projectCostPerMergedPr,
  planCostWindow,
  utcDayOf,
  getClassCostEfficiency,
  DEFAULT_COST_PER_MERGED_PR_WINDOW_DAYS,
  getDailyTokenCounter,
  todayDateString,
} from "../cost/index.ts";
import { countQuerySchema } from "../schemas/common.ts";
import { aggregatorRouteNoQuery } from "./route-helpers.ts";
import { z } from "zod";

/**
 * Cost-accounting READ seam for the metrics domain (architecture-scan #3495).
 *
 * Split out of `src/api/metrics.ts` — which becomes a pure cycle-performance
 * read surface — so that "where does the orchestrator serve cost-per-PR
 * metrics?" points at a file whose name is a true description of its body,
 * rather than the tail of a 458-line file mixing cycle abandonment rates,
 * grounding-duration percentiles, and instrumentation ring buffers. This is the
 * symmetric READ sibling of the already-extracted `api/metrics-tokens.ts` WRITE
 * seam (issue #3322).
 *
 * The five cost-accounting GET routes (`/metrics/cost`, `/metrics/cost-by-class`,
 * `/metrics/cost-per-merged-pr`, `/metrics/cost-efficiency`,
 * `/metrics/cost-by-outcome`) share two query schemas (`CostQuerySchema`,
 * `CostPerMergedPrQuerySchema`) and one composition seam (`src/cost/index.ts`)
 * not shared by the cycle-performance routes. The composition — resolve the
 * merged-PR count from the cycle trend, inject it into a Cost-module pure
 * function — lives HERE (not in `src/cost/`) so the Cost module stays free of a
 * `src/metrics/` import: the single-public-Interface + no-cross-import invariant.
 *
 * This router mounts at the same `/api` base as `createMetricsRouter` in
 * `src/api.ts`, so every URL path (`GET /metrics/cost`, `/metrics/cost-by-class`,
 * …) resolves byte-identically after the split. The route paths, query schemas,
 * never-throw-500 isolation, and HTTP response shapes are preserved verbatim.
 */

/**
 * Query schema for `GET /metrics/cost?date=YYYY-MM-DD` (ADR-0022 slice 1).
 * `date` is optional; an absent or non-string value defers to the caller's
 * `todayDateString()` fallback. Non-strict so it ignores any unknown params.
 */
const CostQuerySchema = z.object({
  date: z.string().trim().min(1).optional(),
});

/**
 * Query schema for `GET /metrics/cost-per-merged-pr?days=N&count=M` (issue #2807).
 * `days` is the trailing UTC-day window the token total is summed over
 * (defaults to the module's 30-day default); `count` is the recent-cycle window
 * the merged-PR count is derived from. Both optional; non-strict so unknown
 * params are ignored. `days` is coerced from the string query param and clamped
 * to a sane 1..90 range so a hostile value can't fan out an unbounded number of
 * per-day Redis reads.
 */
const CostPerMergedPrQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).optional(),
});

/**
 * Injectable dependencies for {@link createMetricsCostRouter} (issue #4008) —
 * the same factory-seam pattern as createTodayPageRouter. Every reader
 * defaults to the production binding, so existing zero-arg callers are
 * unchanged; a test substitutes them to pin the generatedAt trust field
 * without a live Redis or transcript scan.
 */
export interface MetricsCostRouterDeps {
  /** Clock source (default `new Date`) — pins generatedAt in tests. */
  now?: () => Date;
  getRollingCostByClass?: typeof getRollingCostByClass;
  getCostByClass?: typeof getCostByClass;
  getCostPerMergedPr?: typeof getCostPerMergedPr;
  getMetricsTrend?: typeof getMetricsTrend;
  getClassCostEfficiency?: typeof getClassCostEfficiency;
}

export function createMetricsCostRouter(deps: MetricsCostRouterDeps = {}) {
  const router = Router();
  const now = deps.now ?? (() => new Date());
  const rollingCostByClass = deps.getRollingCostByClass ?? getRollingCostByClass;
  const costByClass = deps.getCostByClass ?? getCostByClass;
  const costPerMergedPr = deps.getCostPerMergedPr ?? getCostPerMergedPr;
  const metricsTrend = deps.getMetricsTrend ?? getMetricsTrend;
  const classCostEfficiency = deps.getClassCostEfficiency ?? getClassCostEfficiency;

  // GET /metrics/cost — Daily token counter (issue #394, #704).
  //
  // After #383 deleted codex-runner.ts, the legacy `recordSpend()` writer
  // stopped feeding `hydra:scheduler:daily-spend` for code-writing work, #703
  // removed the last remaining writers (the dead budget-threshold bridge +
  // `setDailySpendRaw`), and #704 stripped the dollar-conversion machinery
  // entirely (`HYDRA_TOKEN_USD_RATE` was structurally $0; no live dollar cap
  // existed). This endpoint now surfaces the per-day / per-skill token counts
  // populated by autopilot subagents (writers post to /metrics/tokens).
  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // Issue #4630 (design-concept 883fd8c2 INV-2): /health homes this route in
  // CostPanel's cost-x3 breakdown, so it must carry its own generatedAt — same
  // additive `{ ...base, generatedAt }` pattern as cost-by-class below.
  router.get(
    "/metrics/cost",
    aggregatorRouteNoQuery("api/metrics/cost", async (req) => {
      // ADR-0022 slice 1: read `date` through the Schemas seam. An absent or
      // empty value defers to today's date string.
      const parsedDate = CostQuerySchema.safeParse(req.query).data?.date;
      const date = parsedDate || todayDateString();
      const base = await getDailyTokenCounter(date);
      return { ...base, generatedAt: now().toISOString() };
    }),
  );

  // GET /metrics/cost-by-class — Per-class token attribution (issue #1439, #3752).
  //
  // Two arms, distinguished by the result's `source` field:
  //  - Default (NO `?date=`) → `getRollingCostByClass()`: folds the
  //    transcript-scan 24h cross-tab (bySkillByModel24h) into the dispatch
  //    classes (research / dev-orch / dev-target / qa / cleanup / retro /
  //    interactive / other), `source: "transcript-24h"`. Per-class fractions are
  //    a TRUE share of REAL burn across ALL sessions — interactive operator
  //    sessions + the autopilot parent loop + reaped subagents — so they sum to
  //    the snapshot's `tokensLast24h`. This replaced the prior read, which folded
  //    the dispatch-observed surrogate (~13% coverage — reaped subagents only)
  //    and so attributed only a fraction of real token usage (#3752).
  //  - Explicit `?date=YYYY-MM-DD` → `getCostByClass(date)`: folds the
  //    per-skill daily token surrogate for that single UTC calendar day,
  //    `source: "dispatch-surrogate"` (the ~13%-coverage historical arm — never
  //    rank classes on it; use the default arm for a per-class share).
  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // Issue #4008 (design-concept 2880e735 INV-8): the response now carries its
  // OWN generatedAt so the /health page's CostPanel renders one as-of age per
  // figure — each of the three cost figures stays independently timestamped,
  // never blended into one combined number. Additive: the cost fields survive.
  router.get(
    "/metrics/cost-by-class",
    aggregatorRouteNoQuery("api/metrics/cost-by-class", async (req) => {
      const parsedDate = CostQuerySchema.safeParse(req.query).data?.date;
      // Explicit date → single-day read; default → rolling trailing-24h window.
      const base = parsedDate ? await costByClass(parsedDate) : await rollingCostByClass();
      return { ...base, generatedAt: now().toISOString() };
    }),
  );

  // GET /metrics/cost-per-merged-pr — Derived cost-per-merged-PR ratio (issue #2807).
  //
  // Answers "how many subagent tokens does the system spend per merged PR?" —
  // the cost/outcome unit-economics number the architecture review (2026-07-02
  // Rec #5) flagged as missing. A PURE DERIVED read (design-concept 99ef93a0):
  //   - token total: summed from the per-day surrogate buckets over a trailing
  //     `days`-day UTC window (default 30), via the Cost module's
  //     `getCostPerMergedPr`.
  //   - merged-PR count: derived HERE from the existing cycle-metrics merged
  //     feed through `countsAsMerge`, restricted to the same whole UTC days as the
  //     token sum (`planCostWindow`), then injected into the Cost module.
  // No new token-recording writer, no USD/dollar surface — the ratio is derived
  // over totals the surrogate + cycle-metrics feed already record.
  //
  // Composition lives here (not in src/cost/) so the Cost module stays free of a
  // src/metrics/ import — the single-public-Interface + no-cross-import invariant.
  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // Issue #4008 (INV-8): own generatedAt, same as /metrics/cost-by-class above.
  router.get(
    "/metrics/cost-per-merged-pr",
    aggregatorRouteNoQuery("api/metrics/cost-per-merged-pr", async (req) => {
      const days =
        CostPerMergedPrQuerySchema.safeParse(req.query).data?.days ??
        DEFAULT_COST_PER_MERGED_PR_WINDOW_DAYS;
      // Cycle-metrics rows carry a 7-day TTL and `count` caps the read, so the
      // merge feed covers fewer days than a 30-day request. Cut the window to the
      // days the feed fully covers and count tokens AND merges over those same
      // days, so the ratio never divides a long token window by a short merge one.
      const count = countQuerySchema(200).safeParse(req.query).data?.count ?? 200;
      const trend = await metricsTrend(count);
      const at = now();
      const plan = planCostWindow(
        trend.map((row) => row.recordedAt),
        days,
        at,
      );
      const covered = new Set(plan.dates);
      const mergedPrCount = trend.filter((row) => {
        const day = utcDayOf(row.recordedAt);
        return day !== null && covered.has(day) && countsAsMerge(row);
      }).length;
      const base =
        plan.coveredDays > 0
          ? await costPerMergedPr(mergedPrCount, plan.coveredDays, at)
          : projectCostPerMergedPr(0, 0, 0, "no fully covered day (UTC)");
      return {
        ...base,
        requestedWindowDays: plan.requestedDays,
        windowLimitedBy: plan.windowLimitedBy,
        generatedAt: at.toISOString(),
      };
    }),
  );

  // GET /metrics/cost-efficiency — Per-class cost efficiency: the QA-cost-dominance audit read (issue #2971).
  //
  // The discover finding #2971 flagged QA as ~38% of daily tokens and asked
  // whether validation scope is appropriately scoped. This route answers that
  // with the FALSIFIABLE number the raw share hides: QA tokens PER MERGED PR
  // (surfaced at `.qa.tokensPerMergedPr`), plus the same per-merge ratio for
  // every sibling class under `byClass` so QA is judged against a comparative
  // baseline rather than in isolation. A high raw share is expected of a class
  // whose work scales with dev output (QA does); the per-merge cost is what
  // tells an over-scoped class apart from a merely busy one.
  //
  // A PURE DERIVED read (design-concept 4d98ab3d, invariant 6): it composes the
  // per-class token rollup (rolling trailing-24h UTC window, issue #2427 window
  // semantics) with a merged-PR count derived HERE from the cycle-metrics merged
  // feed (a cycle counts as a merged PR when `tasksMerged > 0`, mirroring
  // getAggregateStats + the sibling /metrics/cost-per-merged-pr route), then
  // folds them through the Cost module's pure projectClassCostEfficiency. No new
  // token-recording writer, no USD/dollar surface, no gating — the per-class
  // buckets still sum to the daily total (invariants 1–5).
  //
  // Composition lives here (not in src/cost/) so the Cost module stays free of a
  // src/metrics/ import — the single-public-Interface + no-cross-import invariant.
  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // Issue #4630 (design-concept 883fd8c2 INV-2): own generatedAt, same
  // additive pattern as /metrics/cost-by-class above — /health homes this
  // route in CostPanel's cost-x3 breakdown.
  router.get(
    "/metrics/cost-efficiency",
    aggregatorRouteNoQuery("api/metrics/cost-efficiency", async (req) => {
      const count = countQuerySchema(200).safeParse(req.query).data?.count ?? 200;
      const trend = await metricsTrend(count);
      const mergedPrCount = trend.filter(countsAsMerge).length;
      const base = await classCostEfficiency(mergedPrCount);
      return { ...base, generatedAt: now().toISOString() };
    }),
  );

  // GET /metrics/cost-by-outcome — Token cost split by cycle outcome (issue #3024).
  //
  // Answers "what is the token cost of empty cycles vs failed retries vs
  // successful merges?" — the cost/outcome GRANULARITY #3024 asked for, the
  // per-outcome sibling of /metrics/cost-per-merged-pr's single ratio.
  //
  // A PURE DERIVED read (design-concept c1644ee7): NO new `outcomeType` writer.
  // Unlike the cost-per-merged-pr / cost-efficiency routes, no merged count is
  // injected — BOTH the outcome (from tasksMerged/tasksFailed/tasksAbandoned/
  // tasksAttempted) AND the per-cycle `tokenCost` are already joined into every
  // trend row, so the whole split derives from the trend alone. The three-way
  // split reuses the exact predicates of the merge-rate / empty-rate gauges
  // (computeRollingMergeRateFromTrend / computeEmptyRateFromTrend) so it can
  // never disagree with them. Cost is TOKENS, never USD (the dollar plane was
  // retired, #1651). Additive — the default /metrics payload is unchanged.
  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // Issue #4630 (design-concept 883fd8c2 INV-2): own generatedAt, same
  // additive pattern as /metrics/cost-by-class above — /health homes this
  // route in CostPanel's cost-x3 breakdown.
  router.get(
    "/metrics/cost-by-outcome",
    aggregatorRouteNoQuery("api/metrics/cost-by-outcome", async (req) => {
      const count = countQuerySchema(200).safeParse(req.query).data?.count ?? 200;
      const base = await getCostByOutcome(count);
      return { ...base, generatedAt: now().toISOString() };
    }),
  );

  return router;
}
