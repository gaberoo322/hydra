/**
 * Housekeeping Redis ops: per-chore idempotency time-guards.
 *
 * Extracted from redis/scheduler.ts (issue #1956). These accessors carry
 * non-scheduler key namespaces (hydra:metrics:usage-snapshot:*, hydra:memory:*,
 * hydra:cleanup:*) and are consumed ONLY by
 * src/scheduler/housekeeping.ts. Moving them here:
 *
 *   1. Concentrates the Housekeeping Redis contract at a natural boundary
 *      (new time-guard → add here + one import line in housekeeping.ts).
 *   2. Eliminates the cross-domain coupling in redis/scheduler.ts (which
 *      now honestly owns only Scheduler ops: counters, state, research
 *      events, deliberate-stop).
 *   3. Makes the Seam unit-testable in isolation (stub getRedisConnection,
 *      exercise time-guard round-trips without importing Lua scripts or
 *      scheduler cycle counters).
 *
 * KEY STRINGS ARE UNCHANGED — this is a source-location move, not a key
 * migration. npm test exercises the time-guard round-trips through the
 * housekeeping API route (api-maintenance.test.mts) and would fail if any
 * accessor was dropped or renamed.
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";

// ---------------------------------------------------------------------------
// Weekly usage-snapshot + memory consolidation timestamps
// ---------------------------------------------------------------------------
//
// The weekly-digest guard (`hydra:digest:last-weekly`) was deleted in issue
// #5047: the standalone weekly Telegram digest is now the Morning Brief's
// Monday section (ADR-0045 Decision 7), bounded by the brief's own last-sent
// key.

// Weekly usage-snapshot cadence stamp (issue #2404). The chore persists the
// per-skill rollup at most once per ISO week; this is the composition-level
// cadence stamp.
export async function getUsageSnapshotLastWeekly(): Promise<string | null> {
  const r = getRedisConnection();
  return r.get(redisKeys.usageSnapshotLastWeekly());
}

export async function setUsageSnapshotLastWeekly(value: string): Promise<void> {
  const r = getRedisConnection();
  await r.set(redisKeys.usageSnapshotLastWeekly(), value);
}

export async function getMemoryLastConsolidation(): Promise<string | null> {
  const r = getRedisConnection();
  return r.get(redisKeys.memoryLastConsolidation());
}

export async function setMemoryLastConsolidation(value: string): Promise<void> {
  const r = getRedisConnection();
  await r.set(redisKeys.memoryLastConsolidation(), value);
}

// ---------------------------------------------------------------------------
// Cleanup daily-sweep timestamp (issue #1876)
// ---------------------------------------------------------------------------
//
// The stale-Redis-key sweep was folded out of the cleanup.ts in-process 24h
// setInterval into a housekeeping Chore. Housekeeping runs hourly, so the
// chore carries a daily time-guard stamped here — the same shape as the
// usage-snapshot / memory-consolidation guards above.

export async function getCleanupLastDaily(): Promise<string | null> {
  const r = getRedisConnection();
  return r.get(redisKeys.cleanupLastDaily());
}

export async function setCleanupLastDaily(value: string): Promise<void> {
  const r = getRedisConnection();
  await r.set(redisKeys.cleanupLastDaily(), value);
}

// ---------------------------------------------------------------------------
// Ratchet-tighten chore cadence stamp (issue #5775)
// ---------------------------------------------------------------------------
//
// The chore runs at most once a day. The stamp is written when a run SETTLES,
// whatever the outcome, so a persistent failure retries daily, not hourly.

export async function getRatchetTightenLastRun(): Promise<string | null> {
  const r = getRedisConnection();
  return r.get(redisKeys.ratchetTightenLastRun());
}

export async function setRatchetTightenLastRun(value: string): Promise<void> {
  const r = getRedisConnection();
  await r.set(redisKeys.ratchetTightenLastRun(), value);
}
