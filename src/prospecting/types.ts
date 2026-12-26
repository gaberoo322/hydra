/** Prospecting vocabulary: pure data shapes, no behaviour. */

/** Operator input to `scout()`. */
export interface Brief {
  /** Operator interests, domains, assets. */
  seeds?: string[];
  /** Prospect names already covered by earlier `prospect-slate` issues. */
  exclude?: string[];
}

/** Where a trading edge comes from. Closed list so the core can compare profiles; `other` never matches. */
export const EDGE_SOURCES = [
  "price-pattern",
  "volatility-premium",
  "sentiment",
  "macro",
  "event",
  "carry",
  "outcome-forecast",
  "structural-arbitrage",
  "liquidity-provision",
  "other",
] as const;
export type EdgeSource = (typeof EDGE_SOURCES)[number];

/** What is traded. Closed list so the core can compare profiles; `other` never matches. */
export const INSTRUMENT_CLASSES = [
  "equity",
  "equity-option",
  "futures",
  "fx",
  "crypto",
  "prediction-market",
  "fixed-income",
  "other",
] as const;
export type InstrumentClass = (typeof INSTRUMENT_CLASSES)[number];

/** What a trading Prospect would do, in the terms the core compares. */
export interface TradingProfile {
  edgeSource: EdgeSource;
  instrumentClass: InstrumentClass;
  /** Free text; compared only for the Synergy tie-break. */
  venue: string;
  holdingPeriod: string;
  requiredData: string;
}

/** A candidate own-capital trading app. */
export interface Prospect {
  name: string;
  description?: string;
  profile: TradingProfile;
}

/** The six Lenses, in funnel order. */
export type Lens = "access" | "distinctness" | "edge" | "testability" | "economics" | "synergy";

/** The Lenses that call the researcher; Distinctness and Synergy are computed from profiles. */
export type ResearchedLens = Exclude<Lens, "distinctness" | "synergy">;

/** One citation backing a claim. */
export interface EvidenceRecord {
  url: string;
  /** ISO date the source was read. */
  retrievedAt: string;
  /** Quoted source passage. */
  quote: string;
}

/** A number (or low/high range) plus its citation. Scalars use low === high. */
export interface Measure extends EvidenceRecord {
  low: number;
  high: number;
}

export interface ValidationExperiment {
  hypothesis: string;
  method: string;
  costUsd: number;
  durationDays: number;
  successMetric: string;
  /** Written in advance of running the experiment. */
  killCriterion: string;
}

/** Per-lens typed fields from the researcher. The core computes the verdict. */
export type LensEvidence =
  | {
      lens: "access";
      evidence: EvidenceRecord[];
      dependsOnTosOrLegalViolation: boolean;
      /** The venue bans, geo-restricts or limits a US resident to close-only today. */
      venueAccessRestricted: boolean;
      noTradingApi: boolean;
      /** Smallest account the venue or strategy needs, in dollars. */
      minAccountUsd: Measure | null;
    }
  | {
      lens: "edge";
      evidence: EvidenceRecord[];
      /** Who is on the other side and why they keep paying; null or blank when none can be named. */
      mechanism: string | null;
      /** Per trade, fraction of the capital committed to it. May be negative. */
      grossEdge: Measure | null;
      /** Per trade, fraction of the capital committed to it. */
      roundTripCost: Measure | null;
    }
  | {
      lens: "testability";
      evidence: EvidenceRecord[];
      /** Per-trade standard deviation of the net return, fraction of committed capital. */
      dispersion: Measure | null;
      tradesPerDay: Measure | null;
      /** Trades the point-in-time history already available would hold. Null means none. */
      historyTrades: Measure | null;
      /** A language model produces or scores the signal. */
      llmDerivedSignal: boolean;
      /** The signal was recorded live, stored at the time with a timestamp and model version. */
      historyRecordedLive: boolean;
      experiment: ValidationExperiment | null;
    }
  | {
      lens: "economics";
      evidence: EvidenceRecord[];
      /** Data, fees and hosting, in dollars per month. */
      fixedMonthlyCostUsd: Measure | null;
    };

export interface BudgetExhausted {
  kind: "budget-exhausted";
}

/** The only side-effecting collaborator. Exactly two methods. */
export interface ProspectResearcher {
  propose(brief: Brief): Promise<Prospect[] | BudgetExhausted>;
  investigate(lens: ResearchedLens, prospect: Prospect): Promise<LensEvidence | BudgetExhausted>;
}

type Verdict = "pass" | "fail" | "fatal" | "unknown" | "not-run";

export interface EvidenceGap {
  lens: Lens;
  field: string;
  reason: string;
}

export interface Range {
  low: number;
  high: number;
}

/** One bound (optimistic or pessimistic) of the Testability arithmetic. */
export interface VerdictBound {
  /** Infinity when the bound's net edge is <= 0. */
  requiredTrades: number;
  usableHistory: number;
  /** Zero when history already covers the required trades; Infinity when it can never be answered. */
  days: number;
}

/** What the Testability Lens computed, recorded on its result for the fold, ranking and renderer. */
export interface TestabilityFigures {
  optimistic: VerdictBound;
  pessimistic: VerdictBound;
}

export interface LensResult {
  lens: Lens;
  verdict: Verdict;
  reason: string;
  evidence: LensEvidence | null;
  gaps: EvidenceGap[];
  /** Edge result only, when both measures are evidenced and the Lens is not fatal: the one recorded net-edge margin. */
  netEdge?: Range;
  /** Testability result only, when it could be computed. */
  testability?: TestabilityFigures;
  /** Trades per day the Testability Lens used, recorded for Economics. */
  tradesPerDay?: Range;
  /** Synergy result only: the largest count of matching dimensions over listed Targets. */
  synergy?: number;
}

export interface Assessment {
  prospect: Prospect;
  /** All six Lenses in funnel order; unreached ones are `not-run`. */
  lenses: LensResult[];
  killedBy: { lens: Lens; reason: string } | null;
  evidenceGaps: EvidenceGap[];
  /** The recorded net-edge margin, null when unevidenced. */
  netEdge: Range | null;
  /** Days to a verdict at each bound, null when Testability could not be computed. */
  daysToVerdict: { optimistic: number; pessimistic: number } | null;
  synergy: number;
  /** Funnel stages entered: 0 none, 1 = A, 2 = B, 3 = C. */
  depth: number;
  budgetExhausted: boolean;
}

export interface SlateFullEntry {
  rank: number;
  assessment: Assessment;
  experiment: ValidationExperiment;
}

export interface SlateRow {
  name: string;
  profile: TradingProfile;
  /** Rank for a ranked Prospect that did not earn a full entry, else null. */
  rank: number | null;
  killedBy: { lens: Lens; reason: string } | null;
  note: string;
}

export interface Slate {
  full: SlateFullEntry[];
  rows: SlateRow[];
  budgetExhausted: boolean;
}

export interface ProspectingOptions {
  /** Clock injection; defaults to `new Date()` at the entry point only. */
  now?: Date;
}
