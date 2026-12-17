/** Prospecting vocabulary: pure data shapes, no behaviour. */

/** Operator input to `scout()`. Revenue model is never assumed. */
export interface Brief {
  /** Operator interests, domains, assets. */
  seeds?: string[];
  /** Prospect names already covered by earlier `prospect-slate` issues. */
  exclude?: string[];
}

/** A candidate business. `revenueModel` is free text, never an enum. */
export interface Prospect {
  name: string;
  revenueModel: string;
  description?: string;
  /** Bare names of existing paid products the proposal gave, unsized and uncited; the Reach and Yield Lenses start from them. */
  comparableNames?: string[];
}

/** The seven Lenses, in funnel order. */
export type Lens =
  | "fragility"
  | "hydra-fit"
  | "demand"
  | "reach"
  | "yield"
  | "run-cost"
  | "time-to-first-dollar";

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

/** One labelled, separately cited multiplicand of a derived yield (a price, a conversion rate, an ad rate). */
export interface YieldFactor extends Measure {
  label: string;
}

/** A named existing product and its cited size, in the unit reach is counted in. */
export interface ReachComparable extends Measure {
  name: string;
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
      lens: "fragility";
      evidence: EvidenceRecord[];
      dependsOnTosOrLegalViolation: boolean;
      /** A venue the revenue model requires restricts the operator's access today (ban, geo-restriction, close-only). */
      venueAccessRestricted: boolean;
      singleChannel: boolean;
    }
  | {
      lens: "hydra-fit";
      evidence: EvidenceRecord[];
      revenueApi: string | null;
      /** Human-only operator hours per week the business needs at month 6. */
      operatorHoursPerWeek: Measure | null;
      /** Build cost in percent of weekly quota (1 means 1%). */
      buildCostPct: Measure | null;
    }
  | { lens: "demand"; evidence: EvidenceRecord[]; demandSignal: Measure | null }
  | {
      lens: "reach";
      evidence: EvidenceRecord[];
      /** False when the revenue model needs no audience (e.g. own-capital trading): the audience flags are then skipped. */
      needsAudience: boolean;
      incumbentsOwnResults: boolean;
      aiAnswersAbsorbQuery: boolean;
      reach: Measure | null;
      /** Sized, cited products. Ignored when `needsAudience` is false, and when `reach` itself is evidenced. */
      comparables?: ReachComparable[];
    }
  | {
      lens: "yield";
      evidence: EvidenceRecord[];
      yieldPerUnit: Measure | null;
      /** Multiplied into the yield when `yieldPerUnit` is not evidenced. */
      factors?: YieldFactor[];
      runCostFloor: Measure | null;
    }
  | { lens: "run-cost"; evidence: EvidenceRecord[]; runCost: Measure | null }
  | {
      lens: "time-to-first-dollar";
      evidence: EvidenceRecord[];
      days: Measure | null;
      experiment: ValidationExperiment | null;
    };

export interface BudgetExhausted {
  kind: "budget-exhausted";
}

/** The only side-effecting collaborator. Exactly two methods. */
export interface ProspectResearcher {
  propose(brief: Brief): Promise<Prospect[] | BudgetExhausted>;
  investigate(lens: Lens, prospect: Prospect): Promise<LensEvidence | BudgetExhausted>;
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

/** A revenue-side number as the core uses it: cited directly, or derived from factors or comparables. */
export interface EffectiveValue extends Range {
  derived: boolean;
}

export interface LensResult {
  lens: Lens;
  verdict: Verdict;
  reason: string;
  evidence: LensEvidence | null;
  gaps: EvidenceGap[];
  /** The effective reach on a Reach result and the effective yield on a Yield result; absent when unevidenced. */
  effective?: EffectiveValue;
}

export interface Assessment {
  prospect: Prospect;
  /** All seven Lenses in funnel order; unreached ones are `not-run`. */
  lenses: LensResult[];
  killedBy: { lens: Lens | "profit"; reason: string } | null;
  evidenceGaps: EvidenceGap[];
  /** Month-6 monthly profit range in $/month. */
  profit: Range;
  /** Build cost in percent of weekly quota, null when unevidenced. */
  buildCostPct: number | null;
  /** Low-bound month-6 profit / max(build cost, 1%). */
  score: number;
  /** Time-to-first-dollar in days, null when unevidenced. */
  daysToFirstDollar: number | null;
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
  revenueModel: string;
  /** Rank for a ranked Prospect that did not earn a full entry, else null. */
  rank: number | null;
  killedBy: { lens: Lens | "profit"; reason: string } | null;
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
