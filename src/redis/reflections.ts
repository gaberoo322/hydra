/**
 * Reflection Redis ops (per-anchor + by-file index).
 * Extracted from redis-adapter.ts (issue #269).
 *
 * Note: low-level Redis primitives. Higher-level reflection logic lives in
 * src/learning/reflections.ts.
 *
 * Issue #1454: the global reflection buffer (a Redis list) and its accessors
 * were deleted as a dead subsystem. Issue #1655: the reflection-outcomes zset
 * reader followed (its writer died in earlier retirements). Issue #3546: the
 * residual reflection-outcomes liveness PROBE (a read-only ZSET scaffold that
 * only existed to explain the retired corpse on the health surface) was buried
 * too — the retired key is DEL'd, so nothing needs to observe it. The per-anchor
 * list and the by-file index survive — they back the live #841 injection path.
 *
 * Repo-qualified keys (ADR-0048 Decision 9, #6057): every accessor takes the
 * GitHub `owner/name` repo handle FIRST and is the only place the key string is
 * assembled, so two repos' reflections for the same anchor or file never
 * collide. Writes go to the qualified key only. Reads for the Orchestrator repo
 * (and ONLY that repo — a Target never sees an Orchestrator reflection) also
 * consult the legacy unqualified key and return the UNION, legacy entries
 * first, so the first qualified write does not hide still-live legacy
 * reflections. The legacy keys are TTL-bound (7 to 30 days) and drain by expiry.
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";

/**
 * Normalize an anchor ref into the key suffix: whitespace to dashes, lowercase,
 * capped at 120 chars. Idempotent, so a normalized ref is safe to pass back in.
 */
export function normalizeReflectionRef(anchorRef: string): string {
  return (anchorRef || "unknown").replace(/\s+/g, "-").toLowerCase().slice(0, 120);
}

/**
 * Legacy dual-read gate: only the Orchestrator repo's reads consult a legacy
 * unqualified key. Fail closed for every other repo.
 *
 * REMOVAL CONDITION: delete every `isLegacyReadRepo` branch in this file 30
 * days after the repo-qualified keys deploy (the longest TTL is 30 days).
 */
function isLegacyReadRepo(repo: string): boolean {
  return repo === resolveGithubRepo();
}

/**
 * Count the per-anchor reflection keys via SCAN. Used by the health probe
 * to expose `reflectionKeys` without unbounded KEYS calls.
 */
export async function countReflectionKeys(): Promise<number> {
  const r = getRedisConnection();
  const pattern = redisKeys.reflectionScanPattern();
  let cursor = "0";
  let count = 0;
  do {
    const [next, batch] = await r.scan(cursor, "MATCH", pattern, "COUNT", 200);
    cursor = next;
    count += batch.length;
  } while (cursor !== "0");
  return count;
}

/**
 * Push a reflection entry for a specific anchor in `repo` and set TTL.
 * Trims to maxEntries. Writes the qualified key only.
 */
export async function pushAnchorReflection(
  repo: string,
  anchorRef: string,
  json: string,
  ttlSeconds: number,
  maxEntries: number,
): Promise<void> {
  const r = getRedisConnection();
  const key = redisKeys.reflection(repo, normalizeReflectionRef(anchorRef));
  await r.rpush(key, json);
  await r.expire(key, ttlSeconds);
  const len = await r.llen(key);
  if (len > maxEntries) {
    await r.ltrim(key, len - maxEntries, -1);
  }
}

/**
 * Fetch all entries from an anchor's reflection list in `repo`. For the
 * Orchestrator repo this is the union of the legacy list (first) and the
 * qualified list.
 */
export async function getAnchorReflections(repo: string, anchorRef: string): Promise<string[]> {
  const r = getRedisConnection();
  const normalized = normalizeReflectionRef(anchorRef);
  const qualified = await r.lrange(redisKeys.reflection(repo, normalized), 0, -1);
  if (!isLegacyReadRepo(repo)) return qualified;
  const legacy = await r.lrange(redisKeys.reflectionLegacy(normalized), 0, -1);
  return [...legacy, ...qualified];
}

// ===========================================================================
// By-file secondary index (issue #326)
// ===========================================================================
//
// Reflections are primarily keyed by anchor, which is too narrow: 103/127
// stored reflection keys are unique within the first 40 chars, so retries with
// a different anchor string but the same underlying file never re-use the
// reflection.
//
// This secondary index maps `file -> { normalizedAnchorRef, ... }` via a
// Redis Set per (repo, file), so a new anchor touching `foo.ts` can fan out to
// every reflection whose source anchor also touched `foo.ts`. Members are
// normalized anchor refs; a legacy member is a whole legacy key and is reduced
// to its normalized ref on read, so callers never see a key string.

/**
 * Add `anchorRef` to the by-file index for `file` in `repo` and set TTL.
 * Idempotent — SADD is a no-op on duplicates.
 */
export async function addReflectionToFileIndex(
  repo: string,
  file: string,
  anchorRef: string,
  ttlSeconds: number,
): Promise<void> {
  if (!file || !anchorRef) return;
  const r = getRedisConnection();
  const key = redisKeys.reflectionByFile(repo, file);
  await r.sadd(key, normalizeReflectionRef(anchorRef));
  await r.expire(key, ttlSeconds);
}

/** The legacy by-file set stored whole legacy anchor keys, not bare refs. */
const LEGACY_ANCHOR_KEY_PREFIX = redisKeys.reflectionLegacy("");

/**
 * Return the normalized anchor refs associated with `file` in `repo`. Empty
 * array if none. For the Orchestrator repo this unions the legacy set.
 */
export async function getReflectionAnchorsByFile(repo: string, file: string): Promise<string[]> {
  if (!file) return [];
  const r = getRedisConnection();
  const qualified = await r.smembers(redisKeys.reflectionByFile(repo, file));
  if (!isLegacyReadRepo(repo)) return qualified;
  const legacy = (await r.smembers(redisKeys.reflectionByFileLegacy(file))).map((m) =>
    m.startsWith(LEGACY_ANCHOR_KEY_PREFIX) ? m.slice(LEGACY_ANCHOR_KEY_PREFIX.length) : m,
  );
  return [...new Set([...legacy, ...qualified])];
}
