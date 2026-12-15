import { checkMeasure, checkSignedMeasure } from "./evidence.ts";
import { LENSES, MAX_OPERATOR_HOURS_PER_WEEK, type ResultMap } from "./lenses.ts";
import type {
  Assessment,
  EvidenceGap,
  LensResult,
  Measure,
  Prospect,
  Range,
  ValidationExperiment,
} from "./types.ts";

const MAX_EXPERIMENT_COST_USD = 100;
const MAX_EXPERIMENT_DAYS = 14;
const BUILD_COST_FLOOR_PCT = 1;
const OPERATOR_HOUR_COST_USD = 50;
const WEEKS_PER_MONTH = 52 / 12;

/** Profit-kill reason: yield and reach are both evidenced and the month-6 profit high bound is <= 0. */
export const EVIDENCED_LOSS_REASON = "evidenced loss: month-6 profit range is entirely <= 0";
/** Profit-kill reason: yield or reach is unevidenced, so revenue folded to $0 and profit high is <= 0. */
export const NO_EVIDENCED_REVENUE_REASON =
  "no evidenced revenue: yield or reach is unevidenced, so month-6 profit range is entirely <= 0";

interface Inputs {
  yieldPerUnit: Measure | null;
  reach: Measure | null;
  runCost: Measure | null;
  buildCostPct: Measure | null;
  operatorHoursPerWeek: Measure | null;
  days: Measure | null;
}

function evidenced(
  m: Measure | null | undefined,
  now: Date,
  check: typeof checkMeasure = checkMeasure,
): Measure | null {
  return m && check(m, now).ok ? m : null;
}

function inputs(results: ResultMap, now: Date): Inputs {
  const y = results.yield?.evidence;
  const r = results.reach?.evidence;
  const c = results["run-cost"]?.evidence;
  const b = results["hydra-fit"]?.evidence;
  const d = results["time-to-first-dollar"]?.evidence;
  return {
    yieldPerUnit: y?.lens === "yield" ? evidenced(y.yieldPerUnit, now, checkSignedMeasure) : null,
    reach: r?.lens === "reach" ? evidenced(r.reach, now) : null,
    runCost: c?.lens === "run-cost" ? evidenced(c.runCost, now) : null,
    buildCostPct: b?.lens === "hydra-fit" ? evidenced(b.buildCostPct, now) : null,
    operatorHoursPerWeek: b?.lens === "hydra-fit" ? evidenced(b.operatorHoursPerWeek, now) : null,
    days: d?.lens === "time-to-first-dollar" ? evidenced(d.days, now) : null,
  };
}

/** True when both revenue-side numbers are evidenced; the one predicate revenue() and the profit-kill reason share. */
function revenueEvidenced(i: Inputs): i is Inputs & { yieldPerUnit: Measure; reach: Measure } {
  return i.yieldPerUnit !== null && i.reach !== null;
}

/** Month-6 monthly revenue range; unevidenced revenue-side numbers count as 0. */
function revenue(i: Inputs): Range {
  if (!revenueEvidenced(i)) return { low: 0, high: 0 };
  const y = i.yieldPerUnit;
  const r = i.reach;
  // Reach is non-negative, so a negative yield bound pairs with the opposite reach bound.
  return {
    low: y.low * (y.low < 0 ? r.high : r.low),
    high: y.high * (y.high < 0 ? r.low : r.high),
  };
}

/** Operator labour as a monthly dollar cost. */
export function labourCost(hoursPerWeek: number): number {
  return hoursPerWeek * WEEKS_PER_MONTH * OPERATOR_HOUR_COST_USD;
}

/**
 * Monthly labour charge for one bound of the hours measure. Unevidenced hours are charged at the
 * kill threshold, so a gap never beats a Prospect evidenced at it.
 */
function chargedLabour(m: Measure | null, bound: "low" | "high"): number {
  return labourCost(m ? m[bound] : MAX_OPERATOR_HOURS_PER_WEEK);
}

/** Profit low over build cost. A loss is not divided: that would rank the costlier build higher. */
function rankScore(profitLow: number, buildCostPct: Measure | null): number {
  if (profitLow < 0) return profitLow;
  return profitLow / Math.max(buildCostPct?.low ?? 0, BUILD_COST_FLOOR_PCT);
}

/** Provisional score used to pick the top 5 for stage C. */
export function provisionalScore(results: ResultMap, now: Date): number {
  const i = inputs(results, now);
  const profitLow = revenue(i).low - chargedLabour(i.operatorHoursPerWeek, "high");
  const score = rankScore(profitLow, i.buildCostPct);
  // A build-cost or labour gap can never raise a score.
  return i.buildCostPct && i.operatorHoursPerWeek ? score : Math.min(score, 0);
}

export function validExperiment(x: ValidationExperiment | null | undefined): x is ValidationExperiment {
  if (!x) return false;
  const text = (s: unknown) => typeof s === "string" && s.trim() !== "";
  return (
    text(x.hypothesis) &&
    text(x.method) &&
    text(x.successMetric) &&
    text(x.killCriterion) &&
    Number.isFinite(x.costUsd) &&
    x.costUsd >= 0 &&
    x.costUsd <= MAX_EXPERIMENT_COST_USD &&
    Number.isFinite(x.durationDays) &&
    x.durationDays >= 0 &&
    x.durationDays <= MAX_EXPERIMENT_DAYS
  );
}

/** Fold a Prospect's lens results into an Assessment (deterministic). */
export function foldAssessment(
  prospect: Prospect,
  results: ResultMap,
  depth: number,
  budgetExhausted: boolean,
  now: Date,
): Assessment {
  const i = inputs(results, now);
  const lenses: LensResult[] = LENSES.map(
    (lens) =>
      results[lens] ?? { lens, verdict: "not-run" as const, reason: "not reached", evidence: null, gaps: [] },
  );
  const fatal = lenses.find((r) => r.verdict === "fatal");

  const rev = revenue(i);
  // Cost-side unknowns (including lenses never run) clamp the low bound at <= 0.
  const costGap = !i.runCost || !i.buildCostPct || !i.operatorHoursPerWeek;
  let profitLow = rev.low - (i.runCost?.high ?? 0) - chargedLabour(i.operatorHoursPerWeek, "high");
  if (costGap) profitLow = Math.min(profitLow, 0);
  const profitHigh = rev.high - (i.runCost?.low ?? 0) - labourCost(i.operatorHoursPerWeek?.low ?? 0);

  // A Lens never asked (budget ran out first) is not a kill: only a run reach and yield can be judged.
  const revenueLensesRun = [results.reach, results.yield].every((r) => r && r.verdict !== "not-run");
  let killedBy: Assessment["killedBy"] = null;
  if (fatal) killedBy = { lens: fatal.lens, reason: fatal.reason };
  else if (revenueLensesRun && profitHigh <= 0) {
    const reason = revenueEvidenced(i) ? EVIDENCED_LOSS_REASON : NO_EVIDENCED_REVENUE_REASON;
    killedBy = { lens: "profit", reason };
  }

  return {
    prospect,
    lenses,
    killedBy,
    evidenceGaps: lenses.flatMap((r): EvidenceGap[] => r.gaps),
    profit: { low: profitLow, high: profitHigh },
    buildCostPct: i.buildCostPct?.low ?? null,
    score: rankScore(profitLow, i.buildCostPct),
    daysToFirstDollar: i.days?.low ?? null,
    depth,
    budgetExhausted,
  };
}

/** Ranking comparator for non-killed Assessments paired with propose order. */
export function compareRanked(
  a: { assessment: Assessment; order: number },
  b: { assessment: Assessment; order: number },
): number {
  if (a.assessment.depth !== b.assessment.depth) return b.assessment.depth - a.assessment.depth;
  if (a.assessment.score !== b.assessment.score) return b.assessment.score - a.assessment.score;
  const da = a.assessment.daysToFirstDollar ?? Number.POSITIVE_INFINITY;
  const db = b.assessment.daysToFirstDollar ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  return a.order - b.order;
}
