/**
 * Outcome-Holdback tier-enrollment policy (issue #2671, mirroring the #2507
 * `src/outcome-regression.ts` extraction).
 *
 * This module owns the *pure* Outcome Holdback enrollment policy: which tiers
 * enroll in an Outcome Holdback watch, how long the watch window runs for a
 * given tier, and which declared outcomes may drive the decision
 * ({@link isHoldbackEligibleOutcome}, #4413). The tier predicates are
 * deterministic tier-membership / watch-window arithmetic over env-read
 * constants; the outcome predicate is a pure function of the validated
 * outcome record — no Redis I/O, no filesystem, no event bus. They previously lived in `src/redis/holdback.ts` (a Redis Adapter),
 * which violated the Redis Adapters Seam contract (CLAUDE.md: the typed accessor
 * family owns storage, not policy). Relocating them here concentrates the policy
 * where its name matches the concept and lets a caller test "T1 never enrolls,
 * T2/T3/T4 always enroll" as a pure unit test with no Redis fixture.
 *
 * No behaviour change — the predicate logic is byte-for-byte relocated, not
 * modified. `src/redis/holdback.ts` retains only storage operations; both
 * callers (`src/holdback.ts`, `src/scheduler/chores/holdback-merge-watch.ts`)
 * import the policy from here.
 *
 * Per CLAUDE.md conventions: this module has ZERO Redis import-time side effect —
 * importing it never opens a connection.
 */

import type { Outcome } from "./outcomes-types.ts";

// ---------------------------------------------------------------------------
// Tunables (ADR-0005 — named, not magic literals; env-overridable so #741 can
// layer a tier-aware window map on top without editing code).
// ---------------------------------------------------------------------------

/**
 * Default watch window length in autopilot cycles for the T2 floor (ADR-0004
 * step-4 default + `outcomes.yaml` schema comment). This is the **floor** of
 * the tier-aware window map (#741): deeper tiers watch at least as long. See
 * {@link windowCyclesForTier} for the carry-up.
 */
export const HOLDBACK_WINDOW_CYCLES = numFromEnv("HYDRA_HOLDBACK_WINDOW_CYCLES", 5);

/**
 * Tier-aware watch windows (#741, ADR-0015 monotonic ladder). Outcome Holdback
 * "carries up" the ladder: every tier deeper than T1 enrolls, and the deeper
 * the blast radius the longer the post-merge watch. The window is monotonic in
 * tier depth — `window(T4) >= window(T3) >= window(T2)` — with the existing
 * 5-cycle T2 value as the floor (clamped at read time, so a misconfigured env
 * override can never make a deeper tier watch for *less* time).
 *
 * Defaults: T2=5 (floor), T3=7, T4=10. All env-overridable (ADR-0005 — named,
 * not magic literals), documented in the Target's `.hydra/direction/outcomes.yaml`.
 */
export const HOLDBACK_WINDOW_CYCLES_T3 = numFromEnv("HYDRA_HOLDBACK_WINDOW_CYCLES_T3", 7);
const HOLDBACK_WINDOW_CYCLES_T4 = numFromEnv("HYDRA_HOLDBACK_WINDOW_CYCLES_T4", 10);

/**
 * The tiers that enroll in Outcome Holdback. T1 (prompt-shaped) is exempt — too
 * low signal-to-noise for a leading-outcome watch to attribute regressions
 * (ADR-0004 reasoning, preserved by ADR-0015). The carry-up applies to
 * **T2, T3, T4 only**.
 */
const HOLDBACK_ENROLLED_TIERS: ReadonlyArray<number> = [2, 3, 4];

/**
 * True when an outcome may drive an Outcome Holdback decision (issue #4413,
 * swap-readiness under #4324 / ADR-0013 Decision 4).
 *
 * Pure predicate over the validated {@link Outcome} record: eligible iff the
 * outcome is `kind: leading` AND declares `holdback: include` (the
 * `outcomes.yaml` default). Both conjuncts are load-bearing:
 *
 *   - `kind === "leading"` pins the existing invariant that terminal outcomes
 *     are never holdback-eligible (too slow for any watch window). A
 *     `holdback: exclude` on a terminal row is accepted and inert.
 *   - `holdback === "include"` is the declarative per-outcome opt-out that
 *     replaced the hardcoded exclusion name set (#4247, emptied by #4410,
 *     deleted here): a target marks a market-driven
 *     leading outcome `holdback: exclude` in its own outcomes.yaml and the
 *     orchestrator never reverts a merge on it — no `src/` edit required.
 *
 * Applied at the holdback call site only (`src/holdback.ts` passes it as the
 * `select` option of `snapshotLeadingOutcomesChecked`), so the outcome-attribution
 * ledger keeps seeing excluded outcomes as display numbers.
 */
export function isHoldbackEligibleOutcome(o: Pick<Outcome, "kind" | "holdback">): boolean {
  return o.kind === "leading" && o.holdback === "include";
}

/**
 * True when a merge of the given post-#767 monotonic tier enrolls in Outcome
 * Holdback. T1 → false; T2/T3/T4 → true; null/unknown → false (a merge whose
 * tier we cannot resolve is treated as "no signal" rather than over-watched —
 * matches the no-false-holdback posture elsewhere in this seam).
 */
export function isEnrolledTier(tier: number | null | undefined): boolean {
  return tier != null && HOLDBACK_ENROLLED_TIERS.includes(tier);
}

/**
 * The watch-window length (in autopilot cycles) for a merged diff's tier.
 *
 * Monotonic and floor-clamped: T2 is the floor (`HOLDBACK_WINDOW_CYCLES`), T3
 * is at least the T2 window, and T4 is at least the T3 window — even if an
 * operator's env override would otherwise invert the order. T1 and
 * null/unknown fall back to the T2 floor (they never actually enroll; this is
 * a safe default for any caller that asks anyway).
 */
export function windowCyclesForTier(tier: number | null | undefined): number {
  const t2 = HOLDBACK_WINDOW_CYCLES;
  if (tier === 3) return Math.max(HOLDBACK_WINDOW_CYCLES_T3, t2);
  if (tier === 4) {
    const t3 = Math.max(HOLDBACK_WINDOW_CYCLES_T3, t2);
    return Math.max(HOLDBACK_WINDOW_CYCLES_T4, t3);
  }
  // T2, T1, null/unknown → the floor.
  return t2;
}

function numFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// ---------------------------------------------------------------------------
// Merge-event enrol-state attempt ladder (issue #4632, ADR-0034 §8/§9)
// ---------------------------------------------------------------------------

/**
 * How many automatic enrolment attempts a commit gets before its enrol-state
 * record (`src/redis/holdback-merge-watch.ts`) becomes terminal `'failed'`.
 * Shared by every writer of an attempt-failure row — the merge-event-enrol
 * chore, `holdback-merge-watch.ts`'s landed-but-enroll-failed path, and the
 * manual `POST /holdback/enroll` route — so the ladder is counted in exactly
 * one place (`src/holdback.ts`'s `recordEnrolAttemptFailure`).
 */
export const HOLDBACK_ENROL_MAX_ATTEMPTS = numFromEnv("HYDRA_HOLDBACK_ENROL_MAX_ATTEMPTS", 3);

/**
 * Classify an `enrollHoldback` `enrolled:false` outcome into the enrol-state
 * `'exempt'` / `'no-signal'` bucket, from its `reason` string. `'exempt'`
 * covers the T1 carry-up-exemption reason (`"tier T1 is exempt from Outcome
 * Holdback..."`); every other `enrolled:false` reason (no leading outcomes
 * declared, no adapter data yet, tier unknown) is `'no-signal'` — a legitimate
 * drop, never a failure (issue #4632 INV-6).
 */
export function classifyEnrolNoEnrollState(reason: string | undefined): "exempt" | "no-signal" {
  return reason != null && /exempt/i.test(reason) ? "exempt" : "no-signal";
}

/**
 * Guard for `POST /holdback/enroll`'s `ok:false` branch (issue #4632 INV-11):
 * an attempt failure is recorded ONLY when an enrol-state record already
 * exists for the SHA — a manual "Enrol now" call for a SHA the enrol-state
 * substrate has never seen must never invent a row. Pure — the route passes
 * whatever `getEnrolState(commitSha).state` returned.
 */
export function shouldRecordManualAttemptFailure(existingState: unknown): boolean {
  return existingState != null;
}

/** The subset of a prior enrol-state record the attempt ladder needs. */
export interface PriorEnrolMeta {
  attempts: number;
  firstSeenAt: string;
}

/**
 * Compute the next `{ attempts, firstSeenAt, state }` for one failed
 * enrolment attempt, given the prior record (or `null` for a first-ever
 * observation of this SHA). Pure — no I/O — so every writer of an
 * attempt-failure row (the merge-event-enrol chore's own injected
 * `getEnrolState`/`recordEnrolState`, and `src/holdback.ts`'s
 * `recordEnrolAttemptFailure` for `holdback-merge-watch.ts` + the manual
 * `POST /holdback/enroll` route) computes the ladder identically without
 * duplicating the increment/threshold logic at each call site.
 */
export function nextEnrolFailureRecord(
  existing: PriorEnrolMeta | null,
  nowIso: string,
): { attempts: number; firstSeenAt: string; state: "retrying" | "failed" } {
  const attempts = (existing?.attempts ?? 0) + 1;
  const firstSeenAt = existing?.firstSeenAt ?? nowIso;
  const state: "retrying" | "failed" = attempts >= HOLDBACK_ENROL_MAX_ATTEMPTS ? "failed" : "retrying";
  return { attempts, firstSeenAt, state };
}

/**
 * Compute the `{ attempts, firstSeenAt }` for a terminal, non-retry outcome
 * (`'enrolled'` / `'exempt'` / `'no-signal'`) — `attempts` always resets to 0
 * (a success always clears a prior retry streak), `firstSeenAt` carries
 * forward from the prior record when one exists. Pure — see
 * {@link nextEnrolFailureRecord}.
 */
export function nextEnrolOutcomeRecord(
  existing: PriorEnrolMeta | null,
  nowIso: string,
): { attempts: number; firstSeenAt: string } {
  return { attempts: 0, firstSeenAt: existing?.firstSeenAt ?? nowIso };
}
