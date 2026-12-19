/**
 * pattern-memory/cross-target-promotion.ts — the cross-Target promotion planner
 * (ADR-0048 D8, issue #6075).
 *
 * A friction cue that has crossed its promotion threshold on each of at least
 * two distinct Targets is builder evidence, not a Target quirk: Hydra files ONE
 * `needs-triage` issue on its own repo citing every qualifying Target. The
 * evidence is the counting ledger (`src/redis/retro-seen.ts`), keyed by
 * (Target id, canonical cue). It holds no lesson text.
 *
 * Pure and deterministic: ledger rows plus the retro seen-list in, a plan out.
 * No Redis, no `gh`, no clock. Matching is by canonical cue only, re-applied
 * HERE at read time, so an alias added to `CUE_ALIAS_TABLE` after hits were
 * recorded merges them retroactively and no judgement happens at promotion
 * time. Every Target id in the ledger counts whatever its lifecycle: a retired
 * Target's friction is still evidence about the builder.
 *
 * The effects (filing, recording the seen cue) live in
 * `scripts/retro/record-emit.ts promote`.
 */

import { PROMOTION_THRESHOLD } from "./constants.ts";
import { canonicalizeCue, escalationThresholdForCue } from "./cue-policy.ts";

/** One promotion-ledger row: `count` accepted captures of `cue` on `targetId`. */
export interface LedgerRow {
  targetId: string;
  cue: string;
  count: number;
}

/** A Target at or above the promotion threshold for a cue, with its summed count. */
export interface QualifyingTarget {
  targetId: string;
  count: number;
}

export interface PromotionCandidate {
  /** The canonical cue. */
  cue: string;
  /** Qualifying Targets, sorted by id. */
  targets: QualifyingTarget[];
}

export interface SkippedPromotion {
  cue: string;
  reason: "already-promoted";
}

export interface PromotionPlan {
  /** Cues to file, sorted by canonical cue. */
  candidates: PromotionCandidate[];
  /** Candidates whose promote cue is already on the retro seen-list. */
  skipped: SkippedPromotion[];
}

/** Distinct Targets a cue must qualify on before it is promoted. */
export const PROMOTION_MIN_TARGETS = 2;

/** The retro seen-list cue that marks a canonical cue as already promoted. */
export function promoteSeenCue(canonicalCue: string): string {
  return `promote:${canonicalCue}`;
}

/** The title of a promotion issue: anchored on the canonical cue. */
export function promotionTitle(candidate: PromotionCandidate): string {
  return `promote(cross-target): ${candidate.cue} on ${candidate.targets.map((t) => t.targetId).join(", ")}`;
}

/**
 * Plan the promotions. A canonical cue is a candidate when its summed count is
 * at or above `escalationThresholdForCue(cue, PROMOTION_THRESHOLD)` on at least
 * {@link PROMOTION_MIN_TARGETS} distinct Targets. A cue at threshold on exactly
 * one Target yields nothing; the never-escalate sentinel threshold (Infinity)
 * can never be met.
 */
export function planCrossTargetPromotion(
  ledger: readonly LedgerRow[],
  seenCues: ReadonlySet<string>,
): PromotionPlan {
  const summed = new Map<string, Map<string, number>>();
  for (const row of ledger) {
    const cue = canonicalizeCue(row.cue);
    const byTarget = summed.get(cue) ?? new Map<string, number>();
    byTarget.set(row.targetId, (byTarget.get(row.targetId) ?? 0) + row.count);
    summed.set(cue, byTarget);
  }

  const candidates: PromotionCandidate[] = [];
  const skipped: SkippedPromotion[] = [];
  for (const cue of [...summed.keys()].sort()) {
    const threshold = escalationThresholdForCue(cue, PROMOTION_THRESHOLD);
    const targets: QualifyingTarget[] = [...(summed.get(cue) as Map<string, number>)]
      .filter(([, count]) => count >= threshold)
      .map(([targetId, count]) => ({ targetId, count }))
      .sort((a, b) => (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0));
    if (targets.length < PROMOTION_MIN_TARGETS) continue;
    if (seenCues.has(promoteSeenCue(cue))) {
      skipped.push({ cue, reason: "already-promoted" });
      continue;
    }
    candidates.push({ cue, targets });
  }
  return { candidates, skipped };
}

/** Per-Target facts the issue body cites; both come from outside the planner. */
export interface PromotionEvidence {
  /** `owner/name` from the Target Registry, when the id still resolves. */
  repoOf(targetId: string): string | null;
  /** Up to a few example lines from the Target's friction stores. */
  examplesOf(targetId: string): readonly string[];
}

/** Example lines cited per Target in a promotion issue body. */
export const MAX_PROMOTION_EXAMPLES = 3;

/** The body of a promotion issue: each qualifying Target's id, repo, count and examples. */
export function promotionBody(candidate: PromotionCandidate, evidence: PromotionEvidence): string {
  const parts: string[] = [];
  parts.push(
    `Cue \`${candidate.cue}\` crossed its promotion threshold on ${candidate.targets.length} Targets, ` +
      "so the fix likely belongs in the builder (ADR-0048 D8).",
  );
  parts.push("");
  for (const t of candidate.targets) {
    const repo = evidence.repoOf(t.targetId);
    parts.push(`### ${t.targetId}${repo ? ` (${repo})` : ""}`);
    parts.push(`- Hit count: ${t.count}`);
    for (const line of evidence.examplesOf(t.targetId).slice(0, MAX_PROMOTION_EXAMPLES)) {
      parts.push(`- Example: ${line}`);
    }
    parts.push("");
  }
  parts.push(
    "<!-- filed by `record-emit.ts promote` (src/pattern-memory/cross-target-promotion.ts). Target-side rules stay until the builder fix merges. -->",
  );
  return parts.join("\n");
}
