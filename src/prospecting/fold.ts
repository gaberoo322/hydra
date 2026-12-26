import { evaluateSynergy, LENSES, RESEARCHED_LENSES, type ResultMap } from "./lenses.ts";
import type { ListedTargetProfile } from "./target-profiles.ts";
import type { Assessment, EvidenceGap, LensResult, Prospect, Range, ValidationExperiment } from "./types.ts";

const MAX_EXPERIMENT_COST_USD = 100;
const MAX_EXPERIMENT_DAYS = 14;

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

/** Pessimistic edge margin used to pick stage C and to rank; unevidenced sorts last. */
export function pessimisticMargin(netEdge: Range | null | undefined): number {
  return netEdge?.low ?? Number.NEGATIVE_INFINITY;
}

/** Fold a Prospect's lens results into an Assessment (deterministic). Synergy is computed here, for every Prospect. */
export function foldAssessment(
  prospect: Prospect,
  results: ResultMap,
  depth: number,
  budgetExhausted: boolean,
  listed?: readonly ListedTargetProfile[],
): Assessment {
  const synergy = evaluateSynergy(prospect, listed);
  const all: ResultMap = { ...results, synergy };
  const lenses: LensResult[] = LENSES.map(
    (lens) => all[lens] ?? { lens, verdict: "not-run" as const, reason: "not reached", evidence: null, gaps: [] },
  );
  const fatal = lenses.find((r) => r.verdict === "fatal");
  const figures = results.testability?.testability;
  return {
    prospect,
    lenses,
    killedBy: fatal ? { lens: fatal.lens, reason: fatal.reason } : null,
    evidenceGaps: lenses.flatMap((r): EvidenceGap[] => r.gaps),
    netEdge: results.edge?.netEdge ?? null,
    daysToVerdict: figures ? { optimistic: figures.optimistic.days, pessimistic: figures.pessimistic.days } : null,
    synergy: synergy.synergy ?? 0,
    depth,
    budgetExhausted,
  };
}

/**
 * Ranking comparator for non-killed Assessments paired with propose order: pessimistic edge margin
 * descending, pessimistic days to a verdict ascending, Synergy descending, then propose order.
 * Unevidenced margin sorts last and unevidenced days sort last.
 */
export function compareRanked(
  a: { assessment: Assessment; order: number },
  b: { assessment: Assessment; order: number },
): number {
  const ma = pessimisticMargin(a.assessment.netEdge);
  const mb = pessimisticMargin(b.assessment.netEdge);
  if (ma !== mb) return mb - ma;
  const da = a.assessment.daysToVerdict?.pessimistic ?? Number.POSITIVE_INFINITY;
  const db = b.assessment.daysToVerdict?.pessimistic ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  if (a.assessment.synergy !== b.assessment.synergy) return b.assessment.synergy - a.assessment.synergy;
  return a.order - b.order;
}

/** The first researched Lens that is not a pass, as a note fragment naming its first gap (lens and field). */
export function firstGap(a: Assessment): string | null {
  for (const lens of RESEARCHED_LENSES) {
    const r = a.lenses.find((x) => x.lens === lens);
    if (!r || r.verdict === "pass") continue;
    const gap = r.gaps[0];
    return gap ? `${gap.lens} / ${gap.field}: ${gap.reason}` : `${lens} not run`;
  }
  return null;
}
