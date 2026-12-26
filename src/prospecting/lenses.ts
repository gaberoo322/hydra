import { checkMeasure, checkSignedMeasure, hasWellFormedEvidence } from "./evidence.ts";
import { LISTED_TARGET_PROFILES, type ListedTargetProfile } from "./target-profiles.ts";
import type {
  EvidenceGap,
  Lens,
  LensEvidence,
  LensResult,
  Measure,
  Prospect,
  Range,
  ResearchedLens,
  TestabilityFigures,
  TradingProfile,
  VerdictBound,
} from "./types.ts";

/** Funnel order. */
export const LENSES: readonly Lens[] = ["access", "distinctness", "edge", "testability", "economics", "synergy"];

/** The Lenses that call the researcher, once each per Prospect. Distinctness and Synergy are computed from profiles. */
export const RESEARCHED_LENSES: readonly ResearchedLens[] = ["access", "edge", "testability", "economics"];

/** Dollars each Target is assumed to trade with; matches the claw-street-bets canary cap. Used by Access and Economics. */
export const BANKROLL_USD = 10_000;

/** One-sided 5% significance. */
export const Z_SIGNIFICANCE = 1.6449;
/** 80% power. */
export const Z_POWER = 0.8416;

/** Testability is fatal when even the optimistic bound needs longer than this to reach a verdict. */
export const MAX_DAYS_TO_VERDICT = 180;

export const DAYS_PER_MONTH = 30;

/** Accumulated results for one Prospect, keyed by lens. */
export type ResultMap = Partial<Record<Lens, LensResult>>;

type Checked = { m: Measure; reason: null } | { m: null; reason: string };

function checked(m: Measure | null | undefined, now: Date, check: typeof checkMeasure = checkMeasure): Checked {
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
export function emptyEvidence(lens: ResearchedLens): LensEvidence {
  switch (lens) {
    case "access":
      return {
        lens,
        evidence: [],
        dependsOnTosOrLegalViolation: false,
        venueAccessRestricted: false,
        noTradingApi: false,
        minAccountUsd: null,
      };
    case "edge":
      return { lens, evidence: [], mechanism: null, grossEdge: null, roundTripCost: null };
    case "testability":
      return {
        lens,
        evidence: [],
        dispersion: null,
        tradesPerDay: null,
        historyTrades: null,
        llmDerivedSignal: false,
        historyRecordedLive: false,
        experiment: null,
      };
    case "economics":
      return { lens, evidence: [], fixedMonthlyCostUsd: null };
  }
}

/** Trades needed to detect `netEdge` against per-trade `dispersion`: a one-sided 5% test at 80% power. */
export function requiredTrades(netEdge: number, dispersion: number): number {
  if (!(netEdge > 0)) return Number.POSITIVE_INFINITY;
  return Math.ceil(((Z_SIGNIFICANCE + Z_POWER) * dispersion / netEdge) ** 2);
}

/** Days to a verdict for one bound: zero when history already covers the sample, else the forward wait. No partial credit. */
function verdictBound(netEdge: number, dispersion: number, tradesPerDay: number, history: number): VerdictBound {
  const required = requiredTrades(netEdge, dispersion);
  const days = history >= required ? 0 : required / tradesPerDay;
  return { requiredTrades: required, usableHistory: history, days };
}

const norm = (s: string): string => s.trim().toLowerCase();

/** Two profile values match when equal after trim and case-fold and neither is `other`. */
function sameValue(a: string, b: string): boolean {
  return norm(a) !== "other" && norm(a) === norm(b);
}

/**
 * Distinctness: fatal when a listed Target has the same edge source AND the same instrument class.
 * Computed from the profiles; `other` never matches.
 */
export function evaluateDistinctness(
  prospect: Prospect,
  listed: readonly ListedTargetProfile[] = LISTED_TARGET_PROFILES,
): LensResult {
  const p = prospect.profile;
  const twin = listed.find(
    (t) => sameValue(p.edgeSource, t.profile.edgeSource) && sameValue(p.instrumentClass, t.profile.instrumentClass),
  );
  if (twin) {
    return result(
      "distinctness",
      "fatal",
      `same edge source (${p.edgeSource}) and instrument class (${p.instrumentClass}) as Target ${twin.targetId}: file a Hypothesis there instead of a new Target`,
      null,
      [],
    );
  }
  return result("distinctness", "pass", "different edge source or instrument class from every listed Target", null, []);
}

/** How many of edge source, instrument class and venue two profiles share. */
function sharedDimensions(a: TradingProfile, b: TradingProfile): number {
  return [
    sameValue(a.edgeSource, b.edgeSource),
    sameValue(a.instrumentClass, b.instrumentClass),
    sameValue(a.venue, b.venue),
  ].filter(Boolean).length;
}

/** Synergy: never fatal, never unknown. A tie-break score only. */
export function evaluateSynergy(
  prospect: Prospect,
  listed: readonly ListedTargetProfile[] = LISTED_TARGET_PROFILES,
): LensResult {
  let best = 0;
  let with_ = "no listed Target";
  for (const t of listed) {
    const n = sharedDimensions(prospect.profile, t.profile);
    if (n > best) {
      best = n;
      with_ = t.targetId;
    }
  }
  return { ...result("synergy", "pass", `shares ${best} of 3 dimensions with ${with_}`, null, []), synergy: best };
}

/** Pure verdict computation for a researched Lens: the researcher supplies typed fields, never a verdict. */
export function evaluateLens(
  lens: ResearchedLens,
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
    case "access": {
      if (ev.dependsOnTosOrLegalViolation) {
        return flagFatal("dependsOnTosOrLegalViolation", "depends on a terms-of-service or legal violation");
      }
      if (ev.venueAccessRestricted) {
        return flagFatal(
          "venueAccessRestricted",
          "the venue bans, restricts or limits a US resident to close-only",
        );
      }
      if (ev.noTradingApi) return flagFatal("noTradingApi", "no trading API exists");
      const account = measureOk(lens, "minAccountUsd", ev.minAccountUsd, now, gaps);
      if (account && account.low > BANKROLL_USD) {
        return result("access", "fatal", `minimum account size exceeds the $${BANKROLL_USD} bankroll`, ev, gaps);
      }
      if (!wf) gaps.push({ lens, field: "evidence", reason: "no-well-formed-evidence" });
      if (!account || !wf) return result(lens, "unknown", "access claims or minimum account size unsourced", ev, gaps);
      return result(lens, "pass", "tradable through an API at the bankroll", ev, gaps);
    }
    case "edge": {
      if (ev.mechanism === null || ev.mechanism.trim() === "") {
        return flagFatal("mechanism", "no named mechanism for who pays the edge and why");
      }
      const gross = measureOk(lens, "grossEdge", ev.grossEdge, now, gaps, checkSignedMeasure);
      const cost = measureOk(lens, "roundTripCost", ev.roundTripCost, now, gaps);
      if (!gross || !cost) return result(lens, "unknown", "gross edge or round-trip cost unsourced", ev, gaps);
      if (gross.high <= cost.low) {
        return result(lens, "fatal", "gross edge high bound is at or below round-trip cost low bound", ev, gaps);
      }
      // The one recorded net-edge margin: Testability, Economics, the fold, ranking and the renderer read it.
      const netEdge: Range = { low: gross.low - cost.high, high: gross.high - cost.low };
      if (!wf) gaps.push({ lens, field: "evidence", reason: "no-well-formed-evidence" });
      const r = wf
        ? result(lens, "pass", "named mechanism and gross edge above round-trip cost", ev, gaps)
        : result(lens, "unknown", "no sourced evidence for the mechanism", ev, gaps);
      return { ...r, netEdge };
    }
    case "testability": {
      const dispersion = measureOk(lens, "dispersion", ev.dispersion, now, gaps);
      const rate = measureOk(lens, "tradesPerDay", ev.tradesPerDay, now, gaps);
      const netEdge = prior.edge?.netEdge;
      if (!netEdge) gaps.push({ lens, field: "netEdge", reason: "edge-margin-unevidenced" });
      if (!dispersion || !rate || !netEdge) {
        const unknown = result(lens, "unknown", "dispersion, trade rate or edge margin unsourced", ev, gaps);
        // An evidenced trade rate is recorded even when the verdict is unknown, so Economics reads it.
        return rate ? { ...unknown, tradesPerDay: { low: rate.low, high: rate.high } } : unknown;
      }
      // History counts for an LLM-derived signal only when it was recorded live: a model scoring an
      // old post may know what happened next.
      const hist = checked(ev.historyTrades, now).m;
      const lookAheadSafe = !ev.llmDerivedSignal || ev.historyRecordedLive;
      const usable = (bound: "low" | "high"): number => (hist && lookAheadSafe ? hist[bound] : 0);
      const figures: TestabilityFigures = {
        optimistic: verdictBound(netEdge.high, dispersion.low, rate.high, usable("high")),
        pessimistic: verdictBound(netEdge.low, dispersion.high, rate.low, usable("low")),
      };
      const done = (r: LensResult): LensResult => ({
        ...r,
        testability: figures,
        tradesPerDay: { low: rate.low, high: rate.high },
      });
      if (figures.optimistic.days > MAX_DAYS_TO_VERDICT) {
        return done(result(lens, "fatal", `no honest answer within ${MAX_DAYS_TO_VERDICT} days even on the optimistic bound`, ev, gaps));
      }
      return done(result(lens, "pass", `an honest answer within ${MAX_DAYS_TO_VERDICT} days on the optimistic bound`, ev, gaps));
    }
    case "economics": {
      const cost = measureOk(lens, "fixedMonthlyCostUsd", ev.fixedMonthlyCostUsd, now, gaps);
      const netEdge = prior.edge?.netEdge;
      if (!netEdge) gaps.push({ lens, field: "netEdge", reason: "edge-margin-unevidenced" });
      const rate = prior.testability?.tradesPerDay;
      if (!rate) gaps.push({ lens, field: "tradesPerDay", reason: "trade-rate-unevidenced" });
      if (!cost || !netEdge || !rate) {
        return result(lens, "unknown", "fixed cost, edge margin or trade rate unsourced", ev, gaps);
      }
      const profit = netEdge.high * BANKROLL_USD * rate.high * DAYS_PER_MONTH;
      if (profit < cost.low) {
        return result(lens, "fatal", "optimistic monthly trading profit does not cover fixed monthly costs", ev, gaps);
      }
      return result(lens, "pass", "optimistic monthly trading profit covers fixed monthly costs", ev, gaps);
    }
  }
}
