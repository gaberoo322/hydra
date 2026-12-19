/**
 * Active-line record — which Allocation lines were active at each autopilot
 * turn (issue #6065, epic #6055, ADR-0048 Decision 5).
 *
 *   hydra:allocation:active-lines:day:{YYYY-MM-DD}   hash, UTC day of the turn;
 *       field = turnMs, value = JSON list of line ids. Written with HSETNX
 *       (first write wins) and EXPIREAT in one Lua script, so no key is ever
 *       without a TTL. Expiry = end of the turn's UTC day + the retention below,
 *       so the newest record before a 7-day window start still seeds it.
 *
 * Line ids only, never weights: an allocation edit re-prices the whole window.
 * The only accessor for this record.
 */
import { getRedisConnection } from "./connection.ts";
import { InvalidArgumentError } from "../errors.ts";
import { logger } from "../logger.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Days the record outlives the end of its turn's UTC day. */
export const ACTIVE_LINE_RETENTION_DAYS = 8;

/**
 * Oldest age a stored record can have: it expires ACTIVE_LINE_RETENTION_DAYS after
 * the end of its UTC day, so up to one day longer than the retention itself.
 */
export const ACTIVE_LINE_MAX_AGE_DAYS = ACTIVE_LINE_RETENTION_DAYS + 1;

export interface ActiveLineTurn {
  turnMs: number;
  lines: string[];
}

export function activeLinesDayKey(turnMs: number): string {
  return `hydra:allocation:active-lines:day:${new Date(turnMs).toISOString().slice(0, 10)}`;
}

/** Unix-seconds expiry: end of the turn's UTC day + the retention. */
export function activeLinesExpireAtSec(turnMs: number): number {
  const dayStart = Math.floor(turnMs / DAY_MS) * DAY_MS;
  return Math.floor((dayStart + DAY_MS + ACTIVE_LINE_RETENTION_DAYS * DAY_MS) / 1000);
}

const RECORD_LUA = `
local added = redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIREAT', KEYS[1], ARGV[3])
return added
`;

/** Record one turn. `"deduped"` when that turn is already stored. Throws InvalidArgumentError on a bad `turnMs`. */
export async function recordActiveLines(turn: ActiveLineTurn): Promise<"recorded" | "deduped"> {
  if (!Number.isSafeInteger(turn.turnMs) || turn.turnMs < 0) {
    throw new InvalidArgumentError(`active-line turnMs must be a non-negative safe integer, got ${turn.turnMs}`);
  }
  const added = await getRedisConnection().eval(
    RECORD_LUA,
    1,
    activeLinesDayKey(turn.turnMs),
    String(turn.turnMs),
    JSON.stringify(turn.lines),
    String(activeLinesExpireAtSec(turn.turnMs)),
  );
  return Number(added) === 1 ? "recorded" : "deduped";
}

/** Every turn with `sinceMs <= turnMs < untilMs`, oldest first. An undecodable value is logged and skipped. */
export async function listActiveLineTurns(sinceMs: number, untilMs: number): Promise<ActiveLineTurn[]> {
  if (!(untilMs > sinceMs)) return [];
  const r = getRedisConnection();
  const out: ActiveLineTurn[] = [];
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  for (let d = firstDay; d < untilMs; d += DAY_MS) {
    let raw: Record<string, string>;
    try {
      raw = await r.hgetall(activeLinesDayKey(d));
    } catch (err) {
      logger.error({ err, dayMs: d }, "[allocation] active-line day read failed; skipping day");
      continue;
    }
    for (const [field, json] of Object.entries(raw)) {
      try {
        const turnMs = Number(field);
        const lines = JSON.parse(json) as unknown;
        if (
          Number.isSafeInteger(turnMs) &&
          turnMs >= sinceMs &&
          turnMs < untilMs &&
          Array.isArray(lines) &&
          lines.every((l) => typeof l === "string")
        ) {
          out.push({ turnMs, lines: lines as string[] });
        }
      } catch (err) {
        logger.error({ err, field }, "[allocation] skipping undecodable active-line record");
      }
    }
  }
  return out.sort((a, b) => a.turnMs - b.turnMs);
}
