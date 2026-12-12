import { checkMeasure, checkSignedMeasure, hasWellFormedEvidence } from "./evidence.ts";
import type { EvidenceGap, Lens, LensEvidence, LensResult, Measure } from "./types.ts";

/** Funnel order. */
export const LENSES: readonly Lens[] = [
  "fragility",
  "hydra-fit",
  "demand",
  "reach",
  "yield",
  "run-cost",
  "time-to-first-dollar",
];

const MAX_DAYS_TO_FIRST_DOLLAR = 90;

/** Hydra-fit kills when even the low bound of weekly operator hours is above this. */
export const MAX_OPERATOR_HOURS_PER_WEEK = 5;

/** Accumulated results for one Prospect, keyed by lens. */
export type ResultMap = Partial<Record<Lens, LensResult>>;

function measureOk(
  lens: Lens,
  field: string,
  m: Measure | null,
  now: Date,
  gaps: EvidenceGap[],
  check: typeof checkMeasure = checkMeasure,
): Measure | null {
  const c = check(m, now);
  if (c.ok === false) {
    gaps.push({ lens, field, reason: c.reason });
    return null;
  }
  return m;
}

function result(
  lens: Lens,
  verdict: LensResult["verdict"],
  reason: string,
  evidence: LensEvidence | null,
  gaps: EvidenceGap[],
): LensResult {
  return { lens, verdict, reason, evidence, gaps };
}

/** An evidence-less result for a lens: the adapter-failure shape. */
export function emptyEvidence(lens: Lens): LensEvidence {
  switch (lens) {
    case "fragility":
      return { lens, evidence: [], dependsOnTosOrLegalViolation: false, venueAccessRestricted: false, singleChannel: false };
    case "hydra-fit":
      return { lens, evidence: [], revenueApi: "unknown", operatorHoursPerWeek: null, buildCostPct: null };
    case "demand":
      return { lens, evidence: [], demandSignal: null };
    case "reach":
      return { lens, evidence: [], needsAudience: true, incumbentsOwnResults: false, aiAnswersAbsorbQuery: false, reach: null };
    case "yield":
      return { lens, evidence: [], yieldPerUnit: null, runCostFloor: null };
    case "run-cost":
      return { lens, evidence: [], runCost: null };
    case "time-to-first-dollar":
      return { lens, evidence: [], days: null, experiment: null };
  }
}

/** The evidenced reach measure from an earlier Reach result, if any. */
function evidencedReach(results: ResultMap, now: Date): Measure | null {
  const ev = results.reach?.evidence;
  if (!ev || ev.lens !== "reach") return null;
  return checkMeasure(ev.reach, now).ok ? ev.reach : null;
}

/** Pure verdict computation: the researcher supplies typed fields, never a verdict. */
export function evaluateLens(
  lens: Lens,
  ev: LensEvidence | null,
  prior: ResultMap,
  now: Date,
): LensResult {
  const gaps: EvidenceGap[] = [];
  if (!ev || ev.lens !== lens) {
    gaps.push({ lens, field: "lens", reason: ev ? "lens-mismatch" : "no-evidence" });
    return result(lens, "unknown", "no usable evidence returned", null, gaps);
  }
  const wf = hasWellFormedEvidence(ev.evidence, now);
  // A qualitative kill needs at least one well-formed evidence record.
  const flagFatal = (field: string, why: string): LensResult => {
    if (wf) return result(lens, "fatal", why, ev, gaps);
    gaps.push({ lens, field, reason: "no-well-formed-evidence" });
    return result(lens, "unknown", `${why} (unsourced, so not a kill)`, ev, gaps);
  };

  switch (ev.lens) {
    case "fragility": {
      if (ev.dependsOnTosOrLegalViolation) {
        return flagFatal("dependsOnTosOrLegalViolation", "depends on a terms-of-service or legal violation");
      }
      if (ev.venueAccessRestricted) {
        return flagFatal(
          "venueAccessRestricted",
          "a required venue bans, geo-restricts or limits the operator to close-only",
        );
      }
      if (!wf) {
        gaps.push({ lens, field: "evidence", reason: "no-well-formed-evidence" });
        return result(lens, "unknown", "no sourced evidence", ev, gaps);
      }
      if (ev.singleChannel) return result(lens, "fail", "depends on a single channel", ev, gaps);
      return result(lens, "pass", "no fatal fragility", ev, gaps);
    }
    case "hydra-fit": {
      if (ev.revenueApi === null) return flagFatal("revenueApi", "revenue not readable through an API");
      const hours = measureOk(lens, "operatorHoursPerWeek", ev.operatorHoursPerWeek, now, gaps);
      if (hours && hours.low > MAX_OPERATOR_HOURS_PER_WEEK) {
        return result(lens, "fatal", `needs more than ${MAX_OPERATOR_HOURS_PER_WEEK} operator hours per week`, ev, gaps);
      }
      const build = measureOk(lens, "buildCostPct", ev.buildCostPct, now, gaps);
      if (!wf) gaps.push({ lens, field: "evidence", reason: "no-well-formed-evidence" });
      if (!build || !hours || !wf) {
        return result(lens, "unknown", "fit claims, operator hours or build cost unsourced", ev, gaps);
      }
      return result(lens, "pass", "revenue readable via API, operator hours within limit", ev, gaps);
    }
    case "demand": {
      const m = measureOk(lens, "demandSignal", ev.demandSignal, now, gaps);
      if (!m) return result(lens, "unknown", "demand signal unsourced", ev, gaps);
      if (m.low === 0 && m.high === 0) return result(lens, "fatal", "zero measurable demand signal", ev, gaps);
      return result(lens, "pass", "measurable demand signal", ev, gaps);
    }
    case "reach": {
      // No audience needed: the audience flags are not evaluated, only the capacity measure.
      if (ev.needsAudience && ev.aiAnswersAbsorbQuery) {
        return flagFatal("aiAnswersAbsorbQuery", "AI answers absorb the query");
      }
      const m = measureOk(lens, "reach", ev.reach, now, gaps);
      if (!m) return result(lens, "unknown", "reach unsourced", ev, gaps);
      // Incumbents with positive reach never kill: the Yield Lens owns the economic floor for the reach that is left.
      if (ev.needsAudience && ev.incumbentsOwnResults) {
        if (m.high === 0) return result(lens, "fatal", "incumbents own the results and reach is zero", ev, gaps);
        return result(lens, "fail", "incumbents own the results", ev, gaps);
      }
      return result(lens, "pass", ev.needsAudience ? "reach evidenced" : "no audience needed, capacity evidenced", ev, gaps);
    }
    case "yield": {
      const y = measureOk(lens, "yieldPerUnit", ev.yieldPerUnit, now, gaps, checkSignedMeasure);
      const floor = measureOk(lens, "runCostFloor", ev.runCostFloor, now, gaps);
      // A sourced yield that cannot be positive kills regardless of floor or reach evidence.
      if (y && y.high <= 0) return result(lens, "fatal", "yield is not positive", ev, gaps);
      if (!y || !floor) return result(lens, "unknown", "yield or run-cost floor unsourced", ev, gaps);
      const reach = evidencedReach(prior, now);
      if (!reach) {
        gaps.push({ lens, field: "reach", reason: "reach-unevidenced" });
        return result(lens, "unknown", "cannot compare without evidenced reach", ev, gaps);
      }
      if (y.high * reach.high < floor.low) {
        return result(lens, "fatal", "yield x realistic reach is below run cost", ev, gaps);
      }
      return result(lens, "pass", "yield x reach covers run cost", ev, gaps);
    }
    case "run-cost": {
      const m = measureOk(lens, "runCost", ev.runCost, now, gaps);
      if (!m) return result(lens, "unknown", "run cost unsourced", ev, gaps);
      return result(lens, "pass", "run cost evidenced", ev, gaps);
    }
    case "time-to-first-dollar": {
      const m = measureOk(lens, "days", ev.days, now, gaps);
      if (!m) return result(lens, "unknown", "time-to-first-dollar unsourced", ev, gaps);
      if (m.low > MAX_DAYS_TO_FIRST_DOLLAR) {
        return result(lens, "fatal", `first dollar later than ${MAX_DAYS_TO_FIRST_DOLLAR} days`, ev, gaps);
      }
      return result(lens, "pass", "first dollar within 90 days", ev, gaps);
    }
  }
}
