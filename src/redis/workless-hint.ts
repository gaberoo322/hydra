/**
 * Workless-board backoff hint Redis ops (issue #2956).
 *
 * Owns the "board is workless until <t>" instant at
 * `hydra:autopilot:workless-until`. The Pace Gate's admission check is purely
 * usage-based ("already running?" + the pacing-curve consult); it never asks
 * whether any work is eligible. When every autopilot class is on cooldown and
 * no signals fire, the launched session's first decide.py turn is wait-only
 * with zero occupied slots, trips `_rule_idle_fallback`, and terminates the run
 * immediately with cause=idle. Observed ~14% of runs were these zero-dispatch
 * 2-minute idle exits, each burning a full claude session bootstrap for nothing
 * and adding noise rows to the behavior gallery.
 *
 * Shape 1 (idle-exit backoff) of #2956: when a run terminates cause=idle having
 * dispatched NOTHING, {@link endRun} stamps a short temporal hint here. While
 * that instant is in the future the pace-gate skips launch. Purely temporal —
 * the gate keeps NO work-selection knowledge (that stays in decide.py); the
 * hint self-heals if it is stale.
 *
 * Slice 2 of issue #3867 widens the WHEN, not the mechanism: a PRODUCTIVE run
 * that drains the board and then idle-exits (`cause=idle` with `dispatches > 0`)
 * used to stamp NOTHING, so the pace-gate's next ~15-min tick launched a fresh
 * claude session into the just-drained board, which zero-dispatch idle-exited
 * once — one wasted session bootstrap per drain cycle, structurally. `endRun`
 * now stamps on EVERY `cause=idle` termination, choosing the window by whether
 * the run did work: {@link worklessBackoffSec} (the full 45-min window) for a
 * true zero-dispatch exit, {@link worklessBackoffPostworkSec} (a shorter ~20-min
 * window) after a productive drain, because new QA-able output (e.g. GLM drainer
 * PRs) can arrive sooner once work has actually shipped. Both windows write the
 * SAME key through the SAME {@link setWorklessUntil} path, so the launcher-only
 * boundary below is untouched.
 *
 * **Launcher-only, NOT a hard stop.** UNLIKE the session block
 * (`session-block.ts`) and the operator pause (`autopilot-pause.ts`), this hint
 * does NOT force `allow=false`. `decide.py` gates ALL dispatch on
 * `not eligibility.allow`, so flipping `allow` would drain a legitimately
 * in-flight or operator-launched session the moment a workless hint were set.
 * Instead the hint is surfaced under `reasons.worklessUntil` and acted on ONLY
 * by the pace-gate at admission time — the boundary ADR-0021/ADR-0012 draw
 * between ADMISSION (the gate) and WHAT WORK to do (decide.py) is preserved.
 *
 * **Self-clearing by TTL.** The key is written with a TTL to the hint instant
 * plus a small clock-skew buffer, so it expires on its own the moment the
 * backoff window passes — a stale hint can never wedge the launcher off, even
 * if no relaunch ever runs a read-time clear. Belt-and-braces: the read also
 * treats a past instant as "not workless".
 *
 * Write path: {@link setWorklessUntil}, called from {@link endRun} on a
 * zero-dispatch idle exit; {@link clearWorklessBackoff} clears the hint and
 * the streak when the lifecycle seam moves an issue into `ready-for-agent`.
 * Read path: the `/api/usage/eligibility` route folds
 * it into `reasons.worklessUntil` via
 * `overlayWorklessEligibility`. Fail-safe on a corrupt / unreadable value:
 * returns `null` (not workless) so a bad write can never hold the launcher down.
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";
import { logger } from "../logger.ts";

/**
 * Default backoff window: how long to treat the board as workless after a
 * zero-dispatch idle exit. 45 minutes is the low end of the #2956 shape-1
 * recommendation (45–60 min) — conservative, so a signal that fires sooner is
 * only briefly deferred, and the hint self-clears by TTL regardless. Overridable
 * via `HYDRA_WORKLESS_BACKOFF_SEC` for operational tuning without a code change.
 */
export const WORKLESS_BACKOFF_DEFAULT_SEC = 45 * 60;

/**
 * Default POST-WORK backoff window (issue #3867 slice 2): how long to treat the
 * board as workless after an idle exit from a run that DID dispatch. Deliberately
 * shorter than {@link WORKLESS_BACKOFF_DEFAULT_SEC} — a run that drained the board
 * has just produced new artifacts (dev PRs awaiting QA, GLM drainer output), so
 * fresh eligible work can appear sooner than after a genuinely workless board.
 * 20 minutes is the issue's suggested value: longer than the pace-gate's ~15-min
 * tick (so it actually suppresses the one wasted relaunch it exists to prevent)
 * while staying well under the full window. Overridable via
 * `HYDRA_WORKLESS_BACKOFF_POSTWORK_SEC`.
 */
export const WORKLESS_BACKOFF_POSTWORK_DEFAULT_SEC = 20 * 60;

/**
 * Extra seconds of TTL beyond the hint instant, absorbing host-vs-Redis clock
 * skew so the key does not expire a hair before the window actually passes. The
 * read still treats a past instant as not-workless, so an over-long TTL is inert.
 */
export const WORKLESS_TTL_BUFFER_SEC = 60;

/**
 * Resolve the configured backoff window in seconds. Reads
 * `HYDRA_WORKLESS_BACKOFF_SEC` and falls back to {@link WORKLESS_BACKOFF_DEFAULT_SEC}
 * for a missing / non-positive / unparseable value (fail-safe to the default —
 * never a zero or negative window, which would make the hint a no-op).
 */
export function worklessBackoffSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HYDRA_WORKLESS_BACKOFF_SEC;
  if (raw === undefined) return WORKLESS_BACKOFF_DEFAULT_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return WORKLESS_BACKOFF_DEFAULT_SEC;
  return Math.floor(n);
}

/**
 * Default ceiling (issue #6185) for the growing zero-dispatch window: 2 hours.
 * The hourly producer classes (discover, architecture, cleanup) keep a 3600 s
 * cooldown, so a 2-hour ceiling lets them slip by at most one extra cooldown.
 * Overridable via `HYDRA_WORKLESS_BACKOFF_CEILING_SEC`.
 */
export const WORKLESS_BACKOFF_CEILING_DEFAULT_SEC = 2 * 60 * 60;

/**
 * Largest doubling exponent {@link worklessWindowSec} applies. Doubling past
 * this can only exceed any sane ceiling, and the clamp keeps the product finite.
 */
const WORKLESS_MAX_DOUBLINGS = 16;

/**
 * Resolve the ceiling for the growing zero-dispatch window in seconds. Reads
 * `HYDRA_WORKLESS_BACKOFF_CEILING_SEC`, failing safe to
 * {@link WORKLESS_BACKOFF_CEILING_DEFAULT_SEC} on a missing / non-positive /
 * unparseable value.
 */
export function worklessBackoffCeilingSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HYDRA_WORKLESS_BACKOFF_CEILING_SEC;
  if (raw === undefined) return WORKLESS_BACKOFF_CEILING_DEFAULT_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return WORKLESS_BACKOFF_CEILING_DEFAULT_SEC;
  return Math.floor(n);
}

/**
 * Pure window arithmetic (issue #6185): the seconds to back off after a
 * zero-dispatch idle exit that follows `priorStreak` consecutive such exits.
 * `min(base * 2^priorStreak, ceiling)`, never shorter than the base — a ceiling
 * below the base behaves as the base. A non-finite or negative `priorStreak`
 * yields the base window (fail toward the shorter wait). No Redis access.
 */
export function worklessWindowSec(
  priorStreak: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const base = worklessBackoffSec(env);
  if (!Number.isFinite(priorStreak) || priorStreak <= 0) return base;
  const doublings = Math.min(Math.floor(priorStreak), WORKLESS_MAX_DOUBLINGS);
  const ceiling = Math.max(worklessBackoffCeilingSec(env), base);
  return Math.min(base * 2 ** doublings, ceiling);
}

/**
 * Resolve the configured POST-WORK backoff window in seconds (issue #3867 slice 2).
 * Reads `HYDRA_WORKLESS_BACKOFF_POSTWORK_SEC` and falls back to
 * {@link WORKLESS_BACKOFF_POSTWORK_DEFAULT_SEC} for a missing / non-positive /
 * unparseable value — the same fail-safe-to-the-default shape as
 * {@link worklessBackoffSec}, never a zero or negative window (which would make
 * the hint a no-op and re-open the wasted-relaunch gap).
 *
 * A deliberate SIBLING of {@link worklessBackoffSec} rather than a mode parameter
 * on it: this file's shape is one-constant-one-function-per-window, and keeping
 * the two independent leaves each separately unit-testable and separately tunable
 * by an operator.
 */
export function worklessBackoffPostworkSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HYDRA_WORKLESS_BACKOFF_POSTWORK_SEC;
  if (raw === undefined) return WORKLESS_BACKOFF_POSTWORK_DEFAULT_SEC;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return WORKLESS_BACKOFF_POSTWORK_DEFAULT_SEC;
  return Math.floor(n);
}

/**
 * Read the recorded workless-until instant as epoch-ms, or `null` when no hint
 * is recorded (absent key), the stored value is unparseable, OR the instant is
 * already in the past. A corrupt / past value MUST fail SAFE to not-workless so
 * a bad write or a forgotten key can never wedge the launcher off — the same
 * fail-safe-to-running default the pause flag, emergency brake, and session
 * block use. `nowMs` is injected so the past-vs-future decision stays
 * deterministic/testable.
 */
export async function getWorklessUntil(nowMs: number = Date.now()): Promise<number | null> {
  const r = getRedisConnection();
  const raw = await r.get(redisKeys.autopilotWorklessUntil());
  if (!raw) return null;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    logger.error(
      { raw },
      "[workless-hint] unparseable workless-until value, treating as not workless",
    );
    return null;
  }
  // Already past → not workless (the TTL should have expired it; this is the
  // belt-and-braces read-side guard).
  if (ms <= nowMs) return null;
  return ms;
}

/**
 * Record a workless-until instant (epoch-ms). Stored as the raw epoch-ms string
 * with a TTL set to `(worklessUntilMs - now) + buffer`, so the key self-expires
 * once the backoff window passes. A non-finite / non-positive / already-past
 * instant is a no-op (logged) — recording a stale hint is meaningless and we
 * never want to risk holding the launcher down. `nowMs` is injected for tests.
 * Returns the epoch-ms actually stored, or `null` when nothing was stored.
 */
export async function setWorklessUntil(
  worklessUntilMs: number,
  nowMs: number = Date.now(),
): Promise<number | null> {
  if (!Number.isFinite(worklessUntilMs) || worklessUntilMs <= nowMs) {
    logger.error(
      { worklessUntilMs, now: nowMs },
      "[workless-hint] refusing to record non-future workless hint",
    );
    return null;
  }
  const ttlSec = Math.ceil((worklessUntilMs - nowMs) / 1000) + WORKLESS_TTL_BUFFER_SEC;
  const r = getRedisConnection();
  await r.set(redisKeys.autopilotWorklessUntil(), String(worklessUntilMs), "EX", ttlSec);
  return worklessUntilMs;
}

/** Clear the workless hint — remove it entirely. Idempotent. */
export async function clearWorklessUntil(): Promise<void> {
  const r = getRedisConnection();
  await r.del(redisKeys.autopilotWorklessUntil());
}

/**
 * Record one more consecutive zero-dispatch idle exit (issue #6185): INCR the
 * streak counter and refresh its TTL to twice the resolved ceiling, so it
 * outlives the window just stamped and a stale streak self-heals to zero.
 * Returns the new count, or `null` when Redis returned something that is not a
 * positive integer. Throws on a Redis error; the caller owns the catch.
 */
export async function bumpWorklessStreak(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | null> {
  const r = getRedisConnection();
  const key = redisKeys.autopilotWorklessStreak();
  const count = await r.incr(key);
  if (!Number.isInteger(count) || count < 1) return null;
  await r.expire(key, worklessBackoffCeilingSec(env) * 2);
  return count;
}

/** Clear the zero-dispatch streak (a run dispatched). Idempotent. */
export async function resetWorklessStreak(): Promise<void> {
  const r = getRedisConnection();
  await r.del(redisKeys.autopilotWorklessStreak());
}

/**
 * Clear the whole workless back-off: the hint first, then the streak (issue
 * #6232). The order is load-bearing: a failed streak delete still leaves the
 * hint cleared, and either key alone self-heals by TTL. Throws on a Redis
 * error; the lifecycle seam's helper owns the catch.
 */
export async function clearWorklessBackoff(): Promise<void> {
  await clearWorklessUntil();
  await resetWorklessStreak();
}
