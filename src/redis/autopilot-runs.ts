/**
 * Autopilot run + turn Redis ops.
 *
 * The autopilot writes one hash per long-running session (the "run"), a
 * sorted set indexing runs by started_epoch, and a sorted set of immutable
 * turn records per run. This Module owns key + TTL + index maintenance for
 * the autopilot-runs sub-domain so api/autopilot.ts route handlers stay
 * about HTTP shape and idempotency rather than Redis bookkeeping.
 *
 * Schema (frozen by issue #498 slice-2 AC10):
 *   hydra:autopilot:run:{runId}            — hash, 7d TTL
 *   hydra:autopilot:runs:index             — sorted set, 7d TTL refresh
 *   hydra:autopilot:run:{runId}:turns      — sorted set scored by turn_n, 7d TTL
 *   hydra:autopilot:pr:{repo}#{prNumber}   — dispatch->PR link hash, 14d TTL (issue #732; repo-qualified, #6057)
 *   hydra:autopilot:prs:index              — sorted set of `{repo}#{prNumber}` members scored by openedAt (issue #732)
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";
import { isLegacyReadRepo, REPO_HANDLE_PATTERN, resolveGithubRepo } from "../github/repo-handle.ts";

// ---------------------------------------------------------------------------
// Dispatch -> PR link (issue #732)
//
// One of the two new persisted Builder-Health signals: when a dispatch opens
// a PR we stamp a link record so the Autonomy Rate + time-to-merge metrics can
// be derived from GitHub on read (the link supplies the PR number + the open
// timestamp; mergedBy / labels / reviews are queried live). Kept independent
// of the cycle-record prNumber (which is for the per-cycle dashboard join) so
// the scorecard reader has a single, time-indexed source for "PRs a dispatch
// opened in the last N", without enumerating every cycle hash.
// ---------------------------------------------------------------------------

/** 14 days — covers any scorecard window plus merge latency tail. */
const PR_LINK_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * The repo-qualified link-hash key (ADR-0048 Decision 9, #6057): `repo` is the
 * GitHub `owner/name` handle, so two repos' PR #N never collide. The only place
 * the key is assembled.
 */
function autopilotPrKey(repo: string, prNumber: number): string {
  return `hydra:autopilot:pr:${repo}#${prNumber}`;
}
/** The pre-qualification link key — READ for the Orchestrator repo only, never written. */
function legacyAutopilotPrKey(prNumber: number): string {
  return `hydra:autopilot:pr:${prNumber}`;
}
function autopilotPrsIndexKey(): string {
  return "hydra:autopilot:prs:index";
}
function autopilotPrIndexMember(repo: string, prNumber: number): string {
  return `${repo}#${prNumber}`;
}

const PR_QUALIFIED_MEMBER = new RegExp(`^(${REPO_HANDLE_PATTERN})#(\\d+)$`);

/**
 * Parse a PR-link index member into `{repo, prNumber}`. A member with no
 * `<owner>/<name>#` prefix (a bare PR number) is a LEGACY member and parses as
 * the Orchestrator repo.
 */
export function parseAutopilotPrIndexMember(member: string): { repo: string; prNumber: string } {
  const m = PR_QUALIFIED_MEMBER.exec(member);
  if (m) return { repo: m[1], prNumber: m[2] };
  return { repo: resolveGithubRepo(), prNumber: member };
}

/**
 * Read a link hash: the qualified key first, else (Orchestrator repo ONLY) the
 * legacy key. REMOVAL CONDITION: delete the legacy branch 30 days after the
 * repo-qualified keys deploy (the link TTL is 14 days).
 */
async function readPrLinkNewElseLegacy(repo: string, prNumber: number): Promise<Record<string, string>> {
  const r = getRedisConnection();
  const qualified = await r.hgetall(autopilotPrKey(repo, prNumber));
  if (Object.keys(qualified).length > 0 || !isLegacyReadRepo(repo)) return qualified;
  return r.hgetall(legacyAutopilotPrKey(prNumber));
}

/**
 * Record a dispatch->PR link. Idempotent on `(repo, prNumber)` — a second call
 * for the same PR refreshes the TTL and keeps the first `openedAtMs` (PR-open
 * time is immutable, read through the same new-else-legacy path as every read).
 * `fields` carries the dispatch provenance (runId, dispatchId, skill, issueRef)
 * plus `openedAtMs` as a string. Writes the qualified key only.
 */
export async function putAutopilotPrLink(
  repo: string,
  prNumber: number,
  fields: Record<string, string>,
  openedAtMs: number,
): Promise<void> {
  const r = getRedisConnection();
  const key = autopilotPrKey(repo, prNumber);
  const existing = (await readPrLinkNewElseLegacy(repo, prNumber)).openedAtMs;
  // Preserve the first-seen open time across retries.
  const toWrite = existing
    ? { ...fields, openedAtMs: existing }
    : { ...fields, openedAtMs: String(openedAtMs) };
  await r.hset(key, ...Object.entries(toWrite).flat());
  await r.expire(key, PR_LINK_TTL_SECONDS);
  const score = existing ? Number(existing) || openedAtMs : openedAtMs;
  await r.zadd(autopilotPrsIndexKey(), score, autopilotPrIndexMember(repo, prNumber));
  // The qualified member supersedes a legacy bare one for the same PR.
  if (isLegacyReadRepo(repo)) await r.zrem(autopilotPrsIndexKey(), String(prNumber));
  await r.expire(autopilotPrsIndexKey(), PR_LINK_TTL_SECONDS);
}

/**
 * List PR-link hashes opened in `[sinceMs, +inf)`, newest-first. Each row
 * carries its `repo` so a reader views the PR in the repo it belongs to; a
 * legacy bare member and its qualified successor list the PR once.
 */
export async function listAutopilotPrLinksSince(
  sinceMs: number,
): Promise<Array<Record<string, string>>> {
  const r = getRedisConnection();
  const members: string[] = await r.zrevrangebyscore(
    autopilotPrsIndexKey(),
    "+inf",
    sinceMs,
  );
  const out: Array<Record<string, string>> = [];
  const seen = new Set<string>();
  for (const member of members) {
    const { repo, prNumber } = parseAutopilotPrIndexMember(member);
    const identity = `${repo}#${prNumber}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const hash = await readPrLinkNewElseLegacy(repo, Number(prNumber));
    if (hash && Object.keys(hash).length > 0) {
      out.push({ prNumber, ...hash, repo });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Run hash CRUD
// ---------------------------------------------------------------------------

/** Read the full run hash. Returns {} when absent. */
export async function getAutopilotRun(runId: string): Promise<Record<string, string>> {
  const r = getRedisConnection();
  return r.hgetall(redisKeys.autopilotRun(runId));
}

/**
 * Init a run row with `fields` and stamp the TTL. Used by /autopilot/run-start.
 * Caller is responsible for idempotency (check getAutopilotRun first).
 */
export async function initAutopilotRun(
  runId: string,
  fields: Record<string, string>,
  ttlSeconds: number,
): Promise<void> {
  const r = getRedisConnection();
  await r.hset(redisKeys.autopilotRun(runId), ...Object.entries(fields).flat());
  await r.expire(redisKeys.autopilotRun(runId), ttlSeconds);
}

/**
 * Partial update of multiple fields + TTL refresh. Used by /autopilot/run-end
 * and the read-time sweeper.
 */
export async function updateAutopilotRunFields(
  runId: string,
  fields: Record<string, string>,
  ttlSeconds: number,
): Promise<void> {
  const r = getRedisConnection();
  await r.hset(redisKeys.autopilotRun(runId), ...Object.entries(fields).flat());
  await r.expire(redisKeys.autopilotRun(runId), ttlSeconds);
}

/** Single-field write. */
export async function setAutopilotRunField(
  runId: string,
  field: string,
  value: string,
): Promise<void> {
  const r = getRedisConnection();
  await r.hset(redisKeys.autopilotRun(runId), field, value);
}

/** HINCRBY a numeric field on the run hash. */
export async function incrAutopilotRunField(
  runId: string,
  field: string,
  by: number,
): Promise<void> {
  const r = getRedisConnection();
  await r.hincrby(redisKeys.autopilotRun(runId), field, by);
}

/** Refresh the run hash TTL. */
export async function refreshAutopilotRunTTL(runId: string, ttlSeconds: number): Promise<void> {
  const r = getRedisConnection();
  await r.expire(redisKeys.autopilotRun(runId), ttlSeconds);
}

// ---------------------------------------------------------------------------
// Runs index (ZSET scored by started_epoch)
// ---------------------------------------------------------------------------

/** Add a run to the index and stamp the index TTL. */
export async function addAutopilotRunToIndex(
  runId: string,
  score: number,
  ttlSeconds: number,
): Promise<void> {
  const r = getRedisConnection();
  await r.zadd(redisKeys.autopilotRunsIndex(), score, runId);
  await r.expire(redisKeys.autopilotRunsIndex(), ttlSeconds);
}

/** List recent run IDs, newest-first (ZREVRANGE 0 limit-1). */
export async function listRecentAutopilotRunIds(limit: number): Promise<string[]> {
  if (limit <= 0) return [];
  const r = getRedisConnection();
  return r.zrevrange(redisKeys.autopilotRunsIndex(), 0, limit - 1);
}

/**
 * Runs whose started_epoch (index score, seconds) is at or after
 * `sinceEpochSeconds`, oldest first, with that score. One ZRANGEBYSCORE
 * WITHSCORES round-trip (issue #5324: the parentExceptionRate window).
 */
export async function listAutopilotRunsSince(
  sinceEpochSeconds: number,
): Promise<Array<{ runId: string; startedEpoch: number }>> {
  // The aggregate client type truncates zrangebyscore's WITHSCORES overload
  // (cf. xrange below, #3037); narrow-cast just this call.
  const r = getRedisConnection() as unknown as {
    zrangebyscore(key: string, min: string, max: string, withScores: "WITHSCORES"): Promise<string[]>;
  };
  const flat: string[] = await r.zrangebyscore(
    redisKeys.autopilotRunsIndex(),
    String(Math.floor(sinceEpochSeconds)),
    "+inf",
    "WITHSCORES",
  );
  const out: Array<{ runId: string; startedEpoch: number }> = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    out.push({ runId: flat[i], startedEpoch: Number(flat[i + 1]) });
  }
  return out;
}

/**
 * Count runs in the index whose score (started_epoch, seconds) is at or after
 * `sinceEpochSeconds`. A single ZCOUNT round-trip — returns the cardinality of
 * the score range without pulling the IDs. Owns the runs-index key shape so the
 * overnight-summary aggregator no longer dynamically imports `redis/connection`
 * + `redis/keys` to do this read (issue #1121).
 */
export async function countAutopilotRunsSince(sinceEpochSeconds: number): Promise<number> {
  const r = getRedisConnection();
  const count = await r.zcount(
    redisKeys.autopilotRunsIndex(),
    String(Math.floor(sinceEpochSeconds)),
    "+inf",
  );
  return Number(count) || 0;
}

// ---------------------------------------------------------------------------
// Stream range read (issue #4700)
// ---------------------------------------------------------------------------

/** One stream entry with its flat field/value list folded into a record. */
export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/**
 * ONE bounded XRANGE over `stream` from stream-id `${sinceMs}-0` to `+`, capped
 * at `count` entries. Stream ids are emission milliseconds, so this returns
 * everything emitted at or after `sinceMs`. The caller owns the stream name
 * (keys stay outside this module). Unlike `EventBus.readRaw` this THROWS on a
 * Redis error - run-end merge counting must never read a failure as zero.
 */
export async function listStreamEntriesSince(
  stream: string,
  sinceMs: number,
  count: number,
): Promise<StreamEntry[]> {
  // `xrange` is among the verbs the aggregate compile truncates off the
  // client type (issue #3037); narrow-cast just this call instead of widening
  // connection.ts's RedisCommands for a single reader.
  const r = getRedisConnection() as unknown as {
    xrange(
      key: string,
      start: string,
      end: string,
      ...args: (string | number)[]
    ): Promise<Array<[string, string[]]>>;
  };
  const raw = await r.xrange(
    stream,
    `${Math.max(0, Math.floor(sinceMs))}-0`,
    "+",
    "COUNT",
    count,
  );
  return raw.map(([id, flat]) => {
    const fields: Record<string, string> = {};
    for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]] = flat[i + 1];
    return { id, fields };
  });
}

// ---------------------------------------------------------------------------
// Turn records (ZSET scored by turn_n)
// ---------------------------------------------------------------------------

/**
 * Append a turn record. Idempotency on (runId, turnN) is the caller's job —
 * use `hasAutopilotRunTurnAt(runId, turnN)` first.
 */
export async function addAutopilotRunTurn(
  runId: string,
  turnN: number,
  member: string,
  ttlSeconds: number,
): Promise<void> {
  const r = getRedisConnection();
  await r.zadd(redisKeys.autopilotRunTurns(runId), turnN, member);
  await r.expire(redisKeys.autopilotRunTurns(runId), ttlSeconds);
}

/** Idempotency probe — true iff a turn member already exists at this score. */
export async function hasAutopilotRunTurnAt(runId: string, turnN: number): Promise<boolean> {
  const r = getRedisConnection();
  const existing: string[] = await r.zrangebyscore(
    redisKeys.autopilotRunTurns(runId),
    turnN,
    turnN,
  );
  return Array.isArray(existing) && existing.length > 0;
}

/**
 * List turn members in descending turn_n order, up to `limit`.
 * Used by the /runs/current and /runs/:id endpoints to render the turn timeline.
 */
export async function listAutopilotRunTurnsDesc(
  runId: string,
  limit: number,
): Promise<string[]> {
  if (limit <= 0) return [];
  const r = getRedisConnection();
  return r.zrevrangebyscore(
    redisKeys.autopilotRunTurns(runId),
    "+inf",
    "-inf",
    "LIMIT",
    0,
    limit,
  );
}
