import { checkMeasure, checkSignedMeasure, hasWellFormedEvidence } from "./evidence.ts";
import type { EffectiveValue, EvidenceGap, Lens, LensEvidence, LensResult, Measure } from "./types.ts";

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

/**
 * The share of the smallest comparable's size a new entrant is assumed to win: a derived reach's
 * low bound is its high bound times this. Operator decision, 2026-12-16.
 */
export const NEW_ENTRANT_SHARE = 0.1;

/** The fewest evidenced comparables a reach is derived from, and so the fewest a proposal must name. */
export const MIN_COMPARABLES = 2;

/** Accumulated results for one Prospect, keyed by lens. */
export type ResultMap = Partial<Record<Lens, LensResult>>;

type Checked = { m: Measure; reason: null } | { m: null; reason: string };

/**
 * A measure that passes `check` (the non-negative evidence check by default), or null with the
 * reason it does not. The one evidence-check-or-null helper: the Lenses and the profit fold share it.
 */
export function checked(m: Measure | null | undefined, now: Date, check: typeof checkMeasure = checkMeasure): Checked {
  const c = check(m, now);
  if (c.ok === false) return { m: null, reason: c.reason };
  return m ? { m, reason: null } : { m: null, reason: "missing" };
}

function measureOk(
  lens: Lens,
  field: string,
  m: Measure | null,
  now: Date,
  gaps: EvidenceGap[],
  check: typeof checkMeasure = checkMeasure,
): Measure | null {
  const c = checked(m, now, check);
  if (c.m === null) gaps.push({ lens, field, reason: c.reason });
  return c.m;
}

/** An effective value, or the gaps that explain why there is none. */
interface Derivation {
  value: EffectiveValue | null;
  /** Empty whenever `value` is set: a sourced value in force leaves no gap. */
  gaps: Array<Pick<EvidenceGap, "field" | "reason">>;
}

const cited = (m: Measure): Derivation => ({ value: { low: m.low, high: m.high, derived: false }, gaps: [] });

/**
 * The one home of the effective yield. A direct `yieldPerUnit` that passes the signed check wins
 * unchanged. Otherwise a non-empty factor list in which every factor passes the non-negative check
 * multiplies into the range (low bounds for low, high bounds for high). Otherwise the yield is
 * unevidenced, with a gap for the direct figure and one naming each failing factor by its label.
 */
export function effectiveYield(ev: Extract<LensEvidence, { lens: "yield" }>, now: Date): Derivation {
  const direct = checked(ev.yieldPerUnit, now, checkSignedMeasure);
  if (direct.m !== null) return cited(direct.m);
  const factors = ev.factors ?? [];
  const failing = factors.flatMap((f) => {
    const c = checked(f, now);
    return c.m === null ? [{ field: `factor: ${f.label}`, reason: c.reason }] : [];
  });
  if (factors.length > 0 && failing.length === 0) {
    const product = (bound: "low" | "high") => factors.reduce((acc, f) => acc * f[bound], 1);
    return { value: { low: product("low"), high: product("high"), derived: true }, gaps: [] };
  }
  return { value: null, gaps: [{ field: "yieldPerUnit", reason: direct.reason }, ...failing] };
}

/**
 * The one home of the effective reach. A direct `reach` that passes the evidence check wins
 * unchanged. Otherwise an audience business with at least MIN_COMPARABLES evidenced comparables
 * gets a pessimistic range, because products that publish a size are the survivors: the high bound
 * is the smallest comparable low bound and the low bound is that times NEW_ENTRANT_SHARE.
 * Comparables are ignored when no audience is needed (reach is then deployable capacity).
 */
export function effectiveReach(ev: Extract<LensEvidence, { lens: "reach" }>, now: Date): Derivation {
  const direct = checked(ev.reach, now);
  if (direct.m !== null) return cited(direct.m);
  const gaps = [{ field: "reach", reason: direct.reason }];
  if (!ev.needsAudience) return { value: null, gaps };
  const sizes = (ev.comparables ?? []).filter((c) => checked(c, now).m !== null).map((c) => c.low);
  if (sizes.length < MIN_COMPARABLES) {
    const reason = `too-few-comparables: ${sizes.length} evidenced, ${MIN_COMPARABLES} needed`;
    return { value: null, gaps: [...gaps, { field: "comparables", reason }] };
  }
  const smallest = Math.min(...sizes);
  return { value: { low: smallest * NEW_ENTRANT_SHARE, high: smallest, derived: true }, gaps: [] };
}

/** Record a derivation's value on a Reach or Yield result, where the fold and the renderer read it. */
function withEffective(r: LensResult, d: Derivation): LensResult {
  return d.value ? { ...r, effective: d.value } : r;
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
      const reach = effectiveReach(ev, now);
      const done = (r: LensResult): LensResult => withEffective(r, reach);
      // No audience needed: the audience flags are not evaluated, only the capacity measure.
      if (ev.needsAudience && ev.aiAnswersAbsorbQuery) {
        return done(flagFatal("aiAnswersAbsorbQuery", "AI answers absorb the query"));
      }
      for (const g of reach.gaps) gaps.push({ lens, ...g });
      const m = reach.value;
      if (!m) return result(lens, "unknown", "reach unsourced", ev, gaps);
      // Incumbents with positive reach never kill: the Yield Lens owns the economic floor for the reach that is left.
      if (ev.needsAudience && ev.incumbentsOwnResults) {
        if (m.high === 0) return done(result(lens, "fatal", "incumbents own the results and reach is zero", ev, gaps));
        return done(result(lens, "fail", "incumbents own the results", ev, gaps));
      }
      if (m.derived) return done(result(lens, "pass", "reach derived from comparables", ev, gaps));
      return done(
        result(lens, "pass", ev.needsAudience ? "reach evidenced" : "no audience needed, capacity evidenced", ev, gaps),
      );
    }
    case "yield": {
      const yld = effectiveYield(ev, now);
      const done = (r: LensResult): LensResult => withEffective(r, yld);
      for (const g of yld.gaps) gaps.push({ lens, ...g });
      const y = yld.value;
      const floor = measureOk(lens, "runCostFloor", ev.runCostFloor, now, gaps);
      // A sourced yield that cannot be positive kills regardless of floor or reach evidence.
      if (y && y.high <= 0) return done(result(lens, "fatal", "yield is not positive", ev, gaps));
      if (!y || !floor) return done(result(lens, "unknown", "yield or run-cost floor unsourced", ev, gaps));
      // The effective reach the Reach Lens recorded: one value for this Lens, the fold and the renderer.
      const reach = prior.reach?.effective;
      if (!reach) {
        gaps.push({ lens, field: "reach", reason: "reach-unevidenced" });
        return done(result(lens, "unknown", "cannot compare without evidenced reach", ev, gaps));
      }
      if (y.high * reach.high < floor.low) {
        return done(result(lens, "fatal", "yield x realistic reach is below run cost", ev, gaps));
      }
      return done(result(lens, "pass", "yield x reach covers run cost", ev, gaps));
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
