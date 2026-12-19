/**
 * Per-class yield-scoreboard Redis seam (issue #2943).
 *
 * The rolling class scoreboard (`src/autopilot/class-stats.ts`) is DERIVED from
 * the per-dispatch outcome records (#2942) + the spine estimate, but the
 * autopilot turn reads a single pre-computed snapshot rather than re-deriving it
 * every Turn Snapshot tick. This seam persists that snapshot at
 * `hydra:autopilot:class-stats:7d` (a single JSON blob, refreshed on a cadence)
 * and reads it back.
 *
 * Storage shape: one string key holding the JSON-serialised {@link ClassScoreboard}.
 * A short TTL (2h) makes the snapshot self-expire so a stalled refresher can
 * never serve a week-old board silently — a missing key reads back `null` and the
 * caller recomputes (the API view computes fresh on every request and only writes
 * the snapshot as a cache).
 *
 * All Redis access goes through this accessor (ADR-0009 / Redis-seam rule;
 * `scripts/ci/redis-seam-check.ts`) — no `new Redis()`, no `redis/kv` import
 * outside `src/redis/`. Every function is best-effort: a Redis error is logged
 * with the `[class-stats]` prefix and surfaces as a structured result / null,
 * never a thrown exception.
 */

import { getRedisConnection } from "./connection.ts";
import { logger } from "../logger.ts";
import type { ClassScoreboard } from "../autopilot/class-stats-math.ts";

/** The single snapshot key. JSON {@link ClassScoreboard}. */
export function classStatsKey(): string {
  return "hydra:autopilot:class-stats:7d";
}

/**
 * Snapshot TTL: 2h. The scoreboard is a cache of a derivation, refreshed on a
 * cadence; expiring it means a wedged refresher serves `null` (recompute) rather
 * than a silently-stale board.
 */
export const CLASS_STATS_TTL_SECONDS = 2 * 3600;

export type PutClassScoreboardResult = { ok: true } | { ok: false; error: string };

/**
 * Persist the scoreboard snapshot (SET + TTL). Best-effort — returns a
 * structured result, never throws.
 */
export async function putClassScoreboard(
  scoreboard: ClassScoreboard,
): Promise<PutClassScoreboardResult> {
  try {
    const r = getRedisConnection();
    await r.set(
      classStatsKey(),
      JSON.stringify(scoreboard),
      "EX",
      CLASS_STATS_TTL_SECONDS,
    );
    return { ok: true };
  } catch (err: any) {
    const msg = `[class-stats] putClassScoreboard failed: ${err?.message || String(err)}`;
    logger.error({ err }, "[class-stats] putClassScoreboard failed");
    return { ok: false, error: msg };
  }
}

/**
 * Read the persisted scoreboard snapshot, or `null` when the key is absent /
 * expired / malformed / written before the cost axis. Best-effort — never throws.
 */
export async function getClassScoreboard(): Promise<ClassScoreboard | null> {
  try {
    const r = getRedisConnection();
    const raw: string | null = await r.get(classStatsKey());
    if (!raw) return null;
    const board = JSON.parse(raw) as ClassScoreboard;
    // A board persisted before the cost axis carries the retired token/weight
    // fields and no cost threshold: never serve it as the current shape. It
    // reads back `null` and the caller recomputes (ADR-0048 Decision 4).
    if (typeof board?.thresholds?.devExpensiveCostUsdMicrosPerMerge !== "number") return null;
    return board;
  } catch (err: any) {
    logger.error({ err }, "[class-stats] getClassScoreboard failed");
    return null;
  }
}
