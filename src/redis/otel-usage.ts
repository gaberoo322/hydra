/**
 * OTel usage ledger — per-request `api_request` rows from Claude Code's log
 * events (issue #6058, epic #6055, ADR-0048 Decision 4/5).
 *
 *   hydra:otel:usage:day:{YYYY-MM-DD}   hash, UTC day of the EVENT time;
 *       field = request_id, value = JSON of the allow-listed row. Written with
 *       HSETNX (first write wins) and EXPIREAT (end of that UTC day + 30 days)
 *       in one Lua script, so no key is ever without a TTL and a client cannot
 *       extend retention.
 *
 * The read contract is `src/allocation/ledger.ts` (`chargeUsage`), which joins these rows to the dispatch-agent records.
 * Identity fields never reach this module: `src/schemas/otel.ts` builds the row
 * from an allow-list.
 */
import { getRedisConnection } from "./connection.ts";
import { InvalidArgumentError } from "../errors.ts";
import { logger } from "../logger.ts";
import { OTEL_RETENTION_DAYS, type ApiRequestRow } from "../schemas/otel.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

export function otelUsageDayKey(tsMs: number): string {
  return `hydra:otel:usage:day:${utcDay(tsMs)}`;
}

/** Unix-seconds expiry: end of the event's UTC day + the retention window. */
export function otelUsageExpireAtSec(tsMs: number): number {
  const dayStart = Math.floor(tsMs / DAY_MS) * DAY_MS;
  return Math.floor((dayStart + DAY_MS + OTEL_RETENTION_DAYS * DAY_MS) / 1000);
}

const RECORD_LUA = `
local added = redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIREAT', KEYS[1], ARGV[3])
return added
`;

function assertCount(n: number, label: string): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new InvalidArgumentError(`otel ${label} must be a non-negative safe integer, got ${n}`);
  }
}

/**
 * Record one row. Returns `"deduped"` (and writes nothing) when the request id
 * is already stored for that event day. Throws InvalidArgumentError on a bad
 * count (before any write) or lets a Redis failure propagate — the route's
 * isolateAggregator turns it into a 500.
 */
export async function recordOtelUsage(row: ApiRequestRow): Promise<"accepted" | "deduped"> {
  for (const [label, n] of [
    ["input", row.input],
    ["output", row.output],
    ["cacheRead", row.cacheRead],
    ["cacheCreation", row.cacheCreation],
    ["costUsdMicros", row.costUsdMicros],
    ["tsMs", row.tsMs],
  ] as const) {
    assertCount(n, label);
  }
  const stored: ApiRequestRow = {
    requestId: row.requestId,
    tsMs: row.tsMs,
    model: row.model,
    input: row.input,
    output: row.output,
    cacheRead: row.cacheRead,
    cacheCreation: row.cacheCreation,
    costUsdMicros: row.costUsdMicros,
    agentId: row.agentId,
    parentAgentId: row.parentAgentId,
  };
  const r = getRedisConnection();
  const added = await r.eval(
    RECORD_LUA,
    1,
    otelUsageDayKey(row.tsMs),
    row.requestId,
    JSON.stringify(stored),
    String(otelUsageExpireAtSec(row.tsMs)),
  );
  return Number(added) === 1 ? "accepted" : "deduped";
}

/**
 * Windowed read: every stored row with `sinceMs <= tsMs < untilMs`, oldest first.
 * An undecodable stored value is logged and skipped, never thrown.
 */
export async function listOtelUsage(sinceMs: number, untilMs: number): Promise<ApiRequestRow[]> {
  if (!(untilMs > sinceMs)) return [];
  const r = getRedisConnection();
  const out: ApiRequestRow[] = [];
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  for (let d = firstDay; d < untilMs; d += DAY_MS) {
    let raw: Record<string, string>;
    try {
      raw = await r.hgetall(otelUsageDayKey(d));
    } catch (err) {
      logger.error({ err, dayMs: d }, "[otel-usage] day read failed; skipping day");
      continue;
    }
    for (const [requestId, json] of Object.entries(raw)) {
      try {
        const row = JSON.parse(json) as ApiRequestRow | null;
        if (row && typeof row.tsMs === "number" && row.tsMs >= sinceMs && row.tsMs < untilMs) out.push(row);
      } catch (err) {
        logger.error({ err, requestId }, "[otel-usage] skipping undecodable stored row");
      }
    }
  }
  return out.sort((a, b) => a.tsMs - b.tsMs);
}
