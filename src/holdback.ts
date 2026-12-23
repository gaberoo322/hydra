/**
 * Outcome Holdback producer (issue #786, ADR-0004 step 4).
 *
 * This is the *producer* half of the Outcome Holdback mechanism — the thing
 * that was a documented no-op until now. The notification consumer (today the
 * Operator Channel router, `src/operator-channel/route-event.ts`) has long consumed
 * `holdback.reverted` / `holdback.cap-reached` / `holdback.revert_failed`
 * events, but nothing produced them since the in-process `src/holdback.ts`
 * watcher was deleted in the ADR-0006 codex cut-over. This module rebuilds the
 * producer in the autopilot-only execution model:
 *
 *   - It is **request-scoped**, invoked by the hydra-qa post-merge path which
 *     is dispatched by the autopilot poll loop after a merge. There is NO
 *     timer, NO sampler, NO long-lived loop here — re-introducing one would
 *     reintroduce the orphaned-recorder failure mode that retired the
 *     stuckness detector (ADR-0010) and violate ADR-0006/0012 (autopilot is
 *     the single brain).
 *   - It is **read-only with respect to merge**: `enroll` runs strictly AFTER
 *     a merge; `check` can only signal that a revert should happen. A merge is
 *     never blocked or delayed by holdback. The actual `git revert` + PR is
 *     performed by the playbook caller (which shells `gh`), not here.
 *   - It watches **leading** Target Outcomes only (terminal outcomes are too
 *     slow for the window) and reverts only when a leading outcome regresses
 *     past its `noise_epsilon` in the unfavorable direction vs the pre-merge
 *     baseline.
 *   - It enforces the ADR-0004 step-4 **per-day revert cap**: once the cap is
 *     hit it emits `holdback.cap-reached` and SUPPRESSES further reverts for
 *     the UTC day rather than reverting.
 *
 * Event payloads are fixed by the existing consumer (the Operator Channel's
 * `messageFromEvent` / brief line renderers):
 * `holdback.reverted` carries `payload.commitSha` (string) and
 * `payload.regressedOutcomes` (string[]); `holdback.cap-reached` and
 * `holdback.revert_failed` are also consumed. Emitting any other event name
 * leaves the consumer orphaned — the exact no-op this issue fixes.
 *
 * Per CLAUDE.md: never throws — returns structured result objects so the
 * caller (the API route, then the playbook) decides how to report. Every
 * catch logs with the `[holdback]` prefix.
 */

import {
  recordBaseline,
  loadBaseline,
  clearBaseline,
  getRevertCount,
  incrRevertCount,
  utcDateKey,
  type HoldbackBaseline,
} from "./redis/holdback.ts";
import {
  isEnrolledTier,
  isHoldbackEligibleOutcome,
  windowCyclesForTier,
  nextEnrolFailureRecord,
  nextEnrolOutcomeRecord,
} from "./holdback-policy.ts";
import {
  getEnrolState,
  recordEnrolState,
  type HoldbackEnrolState,
} from "./redis/holdback-merge-watch.ts";
import {
  snapshotLeadingOutcomesChecked,
  decideHoldback,
  type LeadingOutcomeSample,
} from "./outcome-regression.ts";
import { markMergeReverted } from "./redis/attribution-reverted.ts";
import { logger } from "./logger.ts";

/** Stream the digest consumer reads from (see src/index.ts startConsumers). */
const NOTIFICATIONS_STREAM = "hydra:notifications";

/** Minimal shape of the event bus this module needs. */
export interface HoldbackEventBus {
  publish(stream: string, event: { type: string; source: string; payload: unknown }): Promise<unknown>;
}

// The pure Outcome Regression Policy (snapshotLeadingOutcomesChecked,
// isOutcomeRegressed, detectRegressions, decideHoldback, cycleDurationMs, and
// the LeadingOutcomeSample / OutcomeRegression / DecideHoldbackInput types)
// lives in the sibling `src/outcome-regression.ts` (issue #2507). This module
// is the Redis-touching *coordinator* half: it imports the policy from that
// sibling and applies the side effects (Redis reads/writes + event-bus
// publish) the pure decision asks for.

// ---------------------------------------------------------------------------
// Enroll — snapshot the pre-merge baseline of the leading outcomes.
// ---------------------------------------------------------------------------

export interface EnrollInput {
  commitSha: string;
  prNumber?: number | null;
  /** Post-#767 monotonic tier of the merged diff (T1–T4). */
  tier?: number | null;
  /**
   * Override the watch window length (cycles). When omitted, the window is
   * derived from `tier` via the tier-aware map (deeper = at least as long;
   * #741). An explicit override always wins (operator/test escape hatch).
   */
  windowCycles?: number;
  /** Test seam — explicit outcomes.yaml path. */
  outcomesFile?: string;
}

export type EnrollResult =
  | { ok: true; enrolled: true; leadingCount: number; baseline: HoldbackBaseline }
  | { ok: true; enrolled: false; reason: string }
  | { ok: false; error: string };

/**
 * Capture the pre-merge baseline for a just-merged commit.
 *
 * Enrollment carries **up** the monotonic tier ladder (#741, ADR-0015): T2, T3,
 * and T4 merges enroll; **T1 (prompt-shaped) is always exempt** and a merge
 * whose tier is unknown does not enroll either (no signal). The watch window is
 * tier-aware — deeper tiers watch at least as long — unless the caller passes
 * an explicit `windowCycles` override. This is the server-side enforcement of
 * the carry-up invariant: it holds regardless of what the playbook caller
 * sends, so a forgotten client-side `if tier in {2,3,4}` guard cannot enroll a
 * T1 merge.
 *
 * Skips enrollment (does NOT persist a baseline) when no leading outcome
 * adapter returned data — recording an all-null baseline would make every
 * future "regression" unknowable, so such a merge sits as "no signal" rather
 * than as a false holdback (matches the historical watcher posture).
 */
export async function enrollHoldback(input: EnrollInput): Promise<EnrollResult> {
  if (!input.commitSha) {
    return { ok: false, error: "enrollHoldback: commitSha is required" };
  }

  // Carry-up predicate (#741): only T2/T3/T4 enroll. T1 and null/unknown are
  // exempt — enforced here so the invariant cannot be bypassed by the caller.
  if (!isEnrolledTier(input.tier)) {
    return {
      ok: true,
      enrolled: false,
      reason:
        input.tier == null
          ? "tier unknown — not enrolled (no signal)"
          : `tier T${input.tier} is exempt from Outcome Holdback (only T2/T3/T4 enroll)`,
    };
  }

  // #4413 (formerly #4247 / ADR-0007 D5): `holdback: exclude` outcomes are
  // dropped BEFORE the baseline is built, so an excluded name is never
  // persisted into a watch. The filter is applied here — at the holdback call
  // site, via the leaf's `select` option — and NOT baked into the shared
  // `snapshotLeadingOutcomesChecked` leaf, which the outcome-attribution ledger also
  // reads (excluded outcomes must stay visible to it as display numbers).
  let leading: LeadingOutcomeSample[];
  try {
    const snap = await snapshotLeadingOutcomesChecked(input.outcomesFile, {
      select: isHoldbackEligibleOutcome,
    });
    if (snap.ok === false) {
      const msg = `[holdback] enroll: Target Outcomes unreadable: ${snap.errors.join("; ")}`;
      logger.error({ commitSha: input.commitSha, tier: input.tier, errors: snap.errors }, "[holdback] enroll: Target Outcomes unreadable");
      return { ok: false, error: msg };
    }
    leading = snap.samples;
  } catch (err: any) {
    const msg = `[holdback] enroll: snapshotLeadingOutcomesChecked threw: ${err?.message || String(err)}`;
    logger.error({ commitSha: input.commitSha, tier: input.tier, err }, "[holdback] enroll: snapshotLeadingOutcomesChecked threw");
    return { ok: false, error: msg };
  }

  if (leading.length === 0) {
    return { ok: true, enrolled: false, reason: "no leading outcomes declared" };
  }
  if (leading.every((l) => l.value == null)) {
    return {
      ok: true,
      enrolled: false,
      reason: "no leading-outcome adapter returned data at enroll time",
    };
  }

  const baseline: HoldbackBaseline = {
    commitSha: input.commitSha,
    prNumber: input.prNumber ?? null,
    tier: input.tier ?? null,
    enrolledAt: Date.now(),
    windowCycles: input.windowCycles ?? windowCyclesForTier(input.tier),
    leading: leading.map((l) => ({
      name: l.name,
      direction: l.direction,
      noiseEpsilon: l.noiseEpsilon,
      value: l.value,
    })),
  };

  const rec = await recordBaseline(baseline);
  if (rec.ok === false) return { ok: false, error: rec.error };
  return { ok: true, enrolled: true, leadingCount: leading.length, baseline };
}

// ---------------------------------------------------------------------------
// Check — sample the leading outcomes and decide whether to revert.
// ---------------------------------------------------------------------------

export interface CheckInput {
  commitSha: string;
  /** Test seam — explicit outcomes.yaml path. */
  outcomesFile?: string;
  /** Test seam — override "now" for the per-day cap bucket. */
  now?: Date;
}

type CheckDecision =
  /** No enrollment found (expired/never recorded) — nothing to watch. */
  | { decision: "no-enrollment" }
  /** Window completed clean — baseline cleared, no revert. */
  | { decision: "passed"; commitSha: string }
  /** No regression yet; keep watching. */
  | { decision: "watching"; commitSha: string }
  /** Cap reached — revert SUPPRESSED; `holdback.cap-reached` emitted. */
  | { decision: "cap-reached"; commitSha: string; regressedOutcomes: string[] }
  /** Revert WARRANTED — `holdback.reverted` emitted; caller performs the revert. */
  | { decision: "revert"; commitSha: string; prNumber: number | null; regressedOutcomes: string[] };

export type CheckResult =
  | { ok: true; result: CheckDecision }
  | { ok: false; error: string };

/**
 * Evaluate an enrolled commit's window once.
 *
 * Re-samples the leading outcomes, compares against the persisted baseline, and:
 *   - emits `holdback.reverted` + returns `revert` when a leading outcome
 *     regressed past its epsilon AND the per-day cap is not yet reached;
 *   - emits `holdback.cap-reached` + returns `cap-reached` when a regression is
 *     present but the cap is reached (revert suppressed);
 *   - returns `passed` (and clears the baseline) when the watch window has
 *     elapsed with no regression;
 *   - returns `watching` otherwise.
 *
 * The caller (the playbook, via the API) performs the actual `git revert` only
 * on a `revert` decision; on failure it reports back so the producer emits
 * `holdback.revert_failed` via {@link reportRevertFailed}.
 *
 * This is the **thin orchestrator** half of the producer (issue #2096): it
 * performs the Redis reads (`loadBaseline`, `getRevertCount`), delegates the
 * branching logic to the pure {@link decideHoldback}, then applies the side
 * effects (Redis writes + event-bus publish) keyed on the returned decision.
 * The decision itself is bus-free and Redis-free — see {@link decideHoldback}.
 */
export async function checkHoldback(
  eventBus: HoldbackEventBus,
  input: CheckInput,
): Promise<CheckResult> {
  if (!input.commitSha) {
    return { ok: false, error: "checkHoldback: commitSha is required" };
  }

  const loaded = await loadBaseline(input.commitSha);
  if (loaded.ok === false) return { ok: false, error: loaded.error };
  const baseline = loaded.baseline;
  if (!baseline) return { ok: true, result: { decision: "no-enrollment" } };

  // #4413: same `holdback: exclude` filter on the re-sample. This also
  // protects baselines persisted BEFORE an outcome was marked `exclude` (they
  // still carry its name in `leading`): filtered out of `current`, the name
  // matches nothing in `detectRegressions` and reads as no-data — never a
  // revert.
  let current: LeadingOutcomeSample[];
  try {
    const snap = await snapshotLeadingOutcomesChecked(input.outcomesFile, {
      select: isHoldbackEligibleOutcome,
    });
    if (snap.ok === false) {
      const msg = `[holdback] check: Target Outcomes unreadable: ${snap.errors.join("; ")}`;
      logger.error({ commitSha: input.commitSha, errors: snap.errors }, "[holdback] check: Target Outcomes unreadable");
      return { ok: false, error: msg };
    }
    current = snap.samples;
  } catch (err: any) {
    const msg = `[holdback] check: snapshotLeadingOutcomesChecked threw: ${err?.message || String(err)}`;
    logger.error({ commitSha: input.commitSha, err }, "[holdback] check: snapshotLeadingOutcomesChecked threw");
    return { ok: false, error: msg };
  }

  const now = input.now ?? new Date();
  const day = utcDateKey(now);
  const revertCount = await getRevertCount(day);

  // Pure decision — no side effects. The discriminant below drives which
  // notifications + Redis mutations fire.
  const decision = decideHoldback({
    baseline,
    current,
    revertCount,
    nowMs: now.getTime(),
  });

  switch (decision.decision) {
    case "passed":
      // Window elapsed clean — leave probation.
      await clearBaseline(baseline.commitSha);
      break;
    case "cap-reached":
      // Regression present but the per-day cap is reached — revert suppressed.
      await publishSafe(eventBus, "holdback.cap-reached", {
        commitSha: baseline.commitSha,
        prNumber: baseline.prNumber,
        regressedOutcomes: decision.regressedOutcomes,
      });
      break;
    case "revert":
      // Revert warranted. Count this revert against today's cap, clear the
      // baseline (the merge is leaving probation either way), and emit.
      await incrRevertCount(day);
      await clearBaseline(baseline.commitSha);
      // Durably register the revert on the attribution reverted-merge registry
      // so the attribution recorder chore (#2632) voids this PR's ledger rows
      // (AC3). Outcome Holdback is the sole revert authority (design-concept
      // invariant #8: the recorder reverts nothing), so this write MUST
      // originate here — the recorder only DRAINS the registry and appends the
      // compensating void tombstone. Fail-loud + never-throw: markMergeReverted
      // logs `[attribution] …` and returns a structured result on error; we
      // surface a non-fatal `[holdback]` line and continue (the revert itself
      // already happened — a registry miss must not break the revert flow).
      {
        const marked = await markMergeReverted({
          commitSha: baseline.commitSha,
          prNumber: baseline.prNumber,
          revertedAt: Date.now(),
        });
        if (marked.ok === false) {
          logger.error(
            { commitSha: baseline.commitSha, prNumber: baseline.prNumber ?? null, error: marked.error },
            "[holdback] check: failed to register reverted merge for attribution void",
          );
        }
      }
      await publishSafe(eventBus, "holdback.reverted", {
        commitSha: baseline.commitSha,
        prNumber: baseline.prNumber,
        regressedOutcomes: decision.regressedOutcomes,
      });
      break;
    case "watching":
      // No regression yet, window still open — no side effects.
      break;
  }

  return { ok: true, result: decision };
}

/**
 * Emit `holdback.revert_failed` when the caller's `git revert` / PR-open failed
 * after a `revert` decision. The watcher will retry next cycle — but the
 * baseline was already cleared on the `revert` decision, so the caller should
 * re-enroll if it wants the next poll to retry. We surface the failure to the
 * digest regardless so the operator sees that a warranted revert did not land.
 */
export async function reportRevertFailed(
  eventBus: HoldbackEventBus,
  commitSha: string,
  reason?: string,
): Promise<void> {
  await publishSafe(eventBus, "holdback.revert_failed", { commitSha, reason: reason ?? null });
}

// ---------------------------------------------------------------------------
// Enrol-state writers (issue #4632, ADR-0034 §8/§9)
// ---------------------------------------------------------------------------
//
// Shared by three writers of the `hydra:holdback:enrol-state:<sha>` record
// (`src/redis/holdback-merge-watch.ts`): the merge-event-enrol chore (for an
// unregistered merge), `holdback-merge-watch.ts` (for its own tier-known
// registry landings), and the manual `POST /holdback/enroll` route. Both
// functions read the prior record (if any) to carry forward `firstSeenAt`
// (and, for the failure ladder, `attempts`), so the attempt-count ladder and
// "when did we first see this SHA" timestamp are computed in exactly one
// place rather than re-derived at each call site.

/** Read the prior `{ attempts, firstSeenAt }` for a SHA, defaulting to a fresh
 * `{ attempts: 0, firstSeenAt: nowIso }` when no record exists yet or the read
 * fails (best-effort — never blocks the caller's write). */
async function priorEnrolMeta(
  commitSha: string,
  nowIso: string,
): Promise<{ attempts: number; firstSeenAt: string }> {
  const existing = await getEnrolState(commitSha);
  if (existing.ok && existing.state) {
    return { attempts: existing.state.attempts, firstSeenAt: existing.state.firstSeenAt };
  }
  return { attempts: 0, firstSeenAt: nowIso };
}

export interface RecordEnrolOutcomeInput {
  commitSha: string;
  prNumber: number | null;
  tier: number | null;
  source: HoldbackEnrolState["source"];
  state: "enrolled" | "exempt" | "no-signal";
  reason?: string;
  mergedAt?: string;
  /** Injectable clock — tests pin `nowIso`/`firstSeenAt` without faking Date. */
  now?: () => number;
}

/**
 * Upsert a terminal, non-retry enrol-state outcome — `'enrolled'`,
 * `'exempt'`, or `'no-signal'` — resetting `attempts` to 0 (a later success
 * always clears a prior retry streak; issue #4632 INV-5/INV-6). Best-effort:
 * the underlying accessor never throws.
 */
export async function recordEnrolOutcome(input: RecordEnrolOutcomeInput): Promise<void> {
  const now = input.now ?? Date.now;
  const nowIso = new Date(now()).toISOString();
  const existing = await priorEnrolMeta(input.commitSha, nowIso);
  const next = nextEnrolOutcomeRecord(existing, nowIso);
  const record: HoldbackEnrolState = {
    commitSha: input.commitSha,
    prNumber: input.prNumber,
    tier: input.tier,
    source: input.source,
    state: input.state,
    attempts: next.attempts,
    firstSeenAt: next.firstSeenAt,
    updatedAt: nowIso,
  };
  if (input.reason) record.reason = input.reason;
  if (input.mergedAt) record.mergedAt = input.mergedAt;
  await recordEnrolState(record);
}

export interface RecordEnrolAttemptFailureInput {
  commitSha: string;
  prNumber: number | null;
  tier: number | null;
  source: HoldbackEnrolState["source"];
  reason: string;
  mergedAt?: string;
  now?: () => number;
}

/**
 * Record one failed enrolment attempt for a commit: read the prior attempts
 * count, increment it, and persist `'retrying'` — or `'failed'` once
 * `HOLDBACK_ENROL_MAX_ATTEMPTS` (`src/holdback-policy.ts`) is reached (issue
 * #4632 INV-6; ladder arithmetic lives in the pure `nextEnrolFailureRecord`).
 * Returns the state written so the caller can tally it. Best-effort: never
 * throws.
 */
export async function recordEnrolAttemptFailure(
  input: RecordEnrolAttemptFailureInput,
): Promise<"retrying" | "failed"> {
  const now = input.now ?? Date.now;
  const nowIso = new Date(now()).toISOString();
  const existing = await priorEnrolMeta(input.commitSha, nowIso);
  const next = nextEnrolFailureRecord(existing, nowIso);
  const record: HoldbackEnrolState = {
    commitSha: input.commitSha,
    prNumber: input.prNumber,
    tier: input.tier,
    source: input.source,
    state: next.state,
    reason: input.reason,
    attempts: next.attempts,
    firstSeenAt: next.firstSeenAt,
    updatedAt: nowIso,
  };
  if (input.mergedAt) record.mergedAt = input.mergedAt;
  await recordEnrolState(record);
  return next.state;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Publish best-effort — a bus error must never break the producer flow. */
async function publishSafe(
  eventBus: HoldbackEventBus,
  type: string,
  payload: unknown,
): Promise<void> {
  try {
    await eventBus.publish(NOTIFICATIONS_STREAM, { type, source: "holdback-producer", payload });
  } catch (err: any) {
    const commitSha = (payload as { commitSha?: unknown })?.commitSha;
    logger.error({ type, commitSha, err }, "[holdback] publish failed");
  }
}
