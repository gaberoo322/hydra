/**
 * turn-snapshot/pr-gate-recheck.ts - the host-port fan-outs of the PR Gate
 * collector (issue #5750): the #5052 durable QA-verdict recheck and the #5253
 * dirty-fix QA-FAIL-at-head predicate. Imports the classifier and the inputs
 * leaf only; `pr-gate.ts` orchestrates these after classification.
 */

import { isFailVerdict, type FinalVerdict } from "../../qa/verdict-trailer.ts";
import { DEGRADE, type Classified } from "./collector.ts";
import type { QaVerdictRunner } from "./host-port.ts";
import { asRow, isSet, rowsOf } from "./json-values.ts";
import { checkVerdictFor, type PrGateClassification } from "./pr-gate-classify.ts";
import { labelsOf, orEmpty } from "./pr-gate-inputs.ts";

/**
 * One `orch_qa_verdict_recheck` entry (#5052): the stdout of
 * `qa-verdict-event.sh <PR> <TIER>` for a PR that could merge once its QA
 * verdict binds to the current head - the durable twin of the session's
 * in-memory `qa-verdict` event.
 */
export interface QaRecheckEntry {
  readonly pr: number;
  readonly tier: number;
  readonly verdict: string;
  readonly verdictSha: string;
  readonly headSha: string;
  /** The merge guard's sha-match (`qaVerdictShaMatches`), computed once at the producer (#5078). */
  readonly verdictAtHead: boolean;
}

/**
 * The `Tier: N` line of a PR body (N in 1-4), or `null` when absent/unparseable.
 * Line-anchored so a mid-sentence mention never counts.
 */
export function parseTierLine(body: unknown): number | null {
  if (typeof body !== "string") return null;
  const m = /^[ \t>*_-]*Tier\s*:\s*[*_]*\s*([1-4])(?!\d)/im.exec(body);
  return m === null ? null : Number(m[1]);
}

/**
 * #5052 INV-6: the pure pre-filter over the ONE open-PR read. A candidate is
 * open, non-draft, not `ready-for-human`, not already armed for auto-merge
 * (`autoMergeRequest === null` - an absent field is NOT proof it is unarmed),
 * mergeable-shaped (not DIRTY/UNKNOWN), carries a parseable `Tier: N` line,
 * and has every required check settled and none red. No script run or read is
 * spent on anything else.
 */
export function qaRecheckCandidates(
  prs: readonly unknown[],
  required: ReadonlySet<string>,
  parkedPrs: ReadonlySet<number> = new Set(),
): { readonly pr: number; readonly tier: number }[] {
  const out: { pr: number; tier: number }[] = [];
  for (const pr of rowsOf(prs)) {
    const number = pr.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) continue;
    if (parkedPrs.has(number)) continue; // #5319: the auto-merge sweep never arms a parked PR
    if (isSet(pr.isDraft) || labelsOf(pr).has("ready-for-human")) continue;
    if (pr.autoMergeRequest !== null) continue;
    const state = orEmpty(pr.mergeStateStatus);
    if (state === "DIRTY" || state === "UNKNOWN") continue;
    const tier = parseTierLine(pr.body);
    if (tier === null) continue;
    const verdict = checkVerdictFor(pr.statusCheckRollup, required);
    if (!verdict.settled || verdict.red) continue;
    out.push({ pr: number, tier });
  }
  return out.sort((a, b) => a.pr - b.pr);
}

/** A `qa-verdict-event.sh` stdout object as a typed entry, or `null` when it is not the expected shape. */
export function parseQaRecheckEntry(raw: unknown, pr: number, tier: number): QaRecheckEntry | null {
  const e = asRow(raw);
  if (e === null) return null;
  if (e.pr_number !== pr || e.tier !== tier) return null;
  if (typeof e.verdict !== "string" || e.verdict === "") return null;
  if (typeof e.verdict_sha !== "string" || typeof e.head_sha !== "string") return null;
  if (typeof e.verdict_at_head !== "boolean") return null;
  return { pr, tier, verdict: e.verdict, verdictSha: e.verdict_sha, headSha: e.head_sha, verdictAtHead: e.verdict_at_head };
}

/** Max `qa-verdict-event.sh` runs in flight at once, and per snapshot turn (#5052 QA round 1). */
export const QA_RECHECK_CONCURRENCY = 3; // matches the gh secondary-rate-limit-safe parallelism used elsewhere in the snapshot
export const QA_RECHECK_MAX_PER_TURN = 12; // 4 waves at concurrency 3: ~1 minute typical, up to 4 x 90s per-script timeout worst case
/**
 * #5052 QA rounds 2-3: pick at most `max` candidates, starting at a pseudo-random
 * offset derived from a hash of the wall-clock millisecond and wrapping, so a
 * persistent set of non-mergeable low-numbered PRs cannot starve higher-numbered
 * PASS-pending-CI PRs. Stateless, and (unlike a linear `floor(now/period)*max`
 * offset) it cannot alias with a fixed turn cadence: the start is a mixed hash,
 * not an arithmetic progression, so no turn spacing pins the same window.
 */
export function rotateQaRecheckBatch<T>(candidates: readonly T[], max: number, nowMs: number): T[] {
  if (candidates.length <= max) return [...candidates];
  // 32-bit integer mix (murmur3 finalizer) of the epoch-ms value.
  let h = (Math.floor(nowMs) ^ Math.floor(nowMs / 4294967296)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  const start = h % candidates.length;
  return Array.from({ length: max }, (_, k) => candidates[(start + k) % candidates.length]);
}

export async function collectQaRecheck(
  prs: readonly unknown[],
  prListReadOk: boolean,
  requiredContexts: Classified<ReadonlySet<string>>,
  host: QaVerdictRunner | undefined,
  notes: string[],
  nowMs: number,
  parkedIssues: Classified<ReadonlySet<number>>,
  parkedPrs: ReadonlySet<number>,
): Promise<Classified<readonly QaRecheckEntry[]>> {
  if (!prListReadOk) return { ok: false, reason: DEGRADE.PR_LIST_UNREADABLE };
  if (!requiredContexts.ok) return { ok: false, reason: DEGRADE.REQUIRED_CONTEXTS_UNREADABLE };
  if (!parkedIssues.ok) return { ok: false, reason: DEGRADE.PARKED_UNREADABLE }; // #5319 INV-4
  const candidates = qaRecheckCandidates(prs, requiredContexts.value, parkedPrs);
  if (candidates.length === 0) return { ok: true, value: [] };
  if (host === undefined) return { ok: false, reason: DEGRADE.HOST_UNAVAILABLE };
  // Bounded: at most QA_RECHECK_MAX_PER_TURN scripts per turn in a ROTATING window
  // (no starvation), QA_RECHECK_CONCURRENCY at a time. Skipped PRs are omitted (fail closed) and named.
  const batch = rotateQaRecheckBatch(candidates, QA_RECHECK_MAX_PER_TURN, nowMs);
  if (candidates.length > batch.length) {
    const picked = new Set(batch.map((c) => c.pr));
    const skipped = candidates.filter((c) => !picked.has(c.pr)).map((c) => `#${c.pr}`);
    notes.push(
      `orch qa-verdict recheck capped at ${QA_RECHECK_MAX_PER_TURN} PR(s) this turn; skipped ${skipped.join(", ")} (rotates next turn; issue #5052)`,
    );
  }
  const results: (QaRecheckEntry | null)[] = new Array(batch.length).fill(null);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < batch.length) {
      const i = next++;
      const c = batch[i];
      try {
        results[i] = parseQaRecheckEntry(await host.runQaVerdictEvent(c.pr, c.tier), c.pr, c.tier);
      } catch (err) {
        /* intentional: surfaced as a stderr note; the PR's entry is omitted (fail closed), never the turn */
        const msg = err instanceof Error ? err.message : String(err);
        notes.push(`orch qa-verdict recheck host call threw for PR ${c.pr} (${msg}) - omitting entry (issue #5052)`);
        results[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(QA_RECHECK_CONCURRENCY, batch.length) }, () => worker()));
  const entries: QaRecheckEntry[] = [];
  results.forEach((entry, i) => {
    if (entry === null) {
      notes.push(`orch qa-verdict recheck produced no usable event for PR ${batch[i].pr} - omitting entry (issue #5052)`);
    } else {
      entries.push(entry);
    }
  });
  return { ok: true, value: entries };
}

/**
 * #5253 INV-1/2/5: is a QA FAIL pending AT the dirty pick's current head?
 * Runs qa-merge-guard once, for the pick only (never when there is no pick).
 * `isFailVerdict && verdictAtHead` - a FAIL at an older sha keeps conflict-only.
 * Every unreadable shape fails closed to `null` with one note naming the PR.
 */
export async function collectDirtyFixFailPr(
  dirtyFix: PrGateClassification["dirtyFix"],
  host: QaVerdictRunner | undefined,
  notes: string[],
): Promise<number | null> {
  if (!dirtyFix.ok || dirtyFix.value.pick === null) return null;
  const pr = dirtyFix.value.pick.pr;
  const closedNote = (why: string): null => {
    notes.push(`orch dirty-fix QA-FAIL-at-head read ${why} for PR ${pr} - conflict-only arm (issue #5253, INV-2)`);
    return null;
  };
  if (host === undefined || host.runQaMergeGuard === undefined) return closedNote("unavailable (no host port)");
  let raw: unknown;
  try {
    raw = await host.runQaMergeGuard(pr);
  } catch (err) {
    /* intentional: surfaced as a stderr note; unknown verdict fails closed to the conflict-only arm */
    return closedNote(`threw (${err instanceof Error ? err.message : String(err)})`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return closedNote("unreadable");
  const r = raw as Record<string, unknown>;
  const verdict = r.verdict;
  if (verdict === null) return null; // no verdict recorded: conflict-only, not an error
  if (typeof verdict !== "string" || typeof r.verdictAtHead !== "boolean") return closedNote("malformed");
  return isFailVerdict(verdict as FinalVerdict) && r.verdictAtHead ? pr : null;
}