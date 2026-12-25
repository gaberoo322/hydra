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
import { redisKeys } from "./keys.ts";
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

// ---------------------------------------------------------------------------
// Slot-wait samples (ADR-0048 Decision 6)
// ---------------------------------------------------------------------------

/**
 *   hydra:allocation:slot-waits:day:{YYYY-MM-DD}   hash, UTC day of the turn;
 *       field = `{turnMs}:{line}`, value = waitMs. HSETNX per sample (first
 *       write wins) and one EXPIREAT, in one Lua script, with the same expiry as
 *       the active-line record so a sample never outlives the window it feeds.
 */
export interface SlotWaitRecord {
  turnMs: number;
  line: string;
  waitMs: number;
}

export function slotWaitsDayKey(turnMs: number): string {
  return `hydra:allocation:slot-waits:day:${new Date(turnMs).toISOString().slice(0, 10)}`;
}

const SLOT_WAIT_LUA = `
local added = 0
for i = 2, #ARGV, 2 do
  added = added + redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('EXPIREAT', KEYS[1], ARGV[1])
return added
`;

/** Store the samples one turn closed; returns how many were newly stored. Throws InvalidArgumentError on a bad `turnMs` or `waitMs`. */
export async function recordSlotWaits(turnMs: number, samples: ReadonlyArray<{ line: string; waitMs: number }>): Promise<number> {
  if (!Number.isSafeInteger(turnMs) || turnMs < 0) {
    throw new InvalidArgumentError(`slot-wait turnMs must be a non-negative safe integer, got ${turnMs}`);
  }
  if (samples.length === 0) return 0;
  const args: string[] = [String(activeLinesExpireAtSec(turnMs))];
  for (const s of samples) {
    if (!Number.isSafeInteger(s.waitMs) || s.waitMs < 0) {
      throw new InvalidArgumentError(`slot-wait waitMs must be a non-negative safe integer, got ${s.waitMs}`);
    }
    args.push(`${turnMs}:${s.line}`, String(s.waitMs));
  }
  const added = await getRedisConnection().eval(SLOT_WAIT_LUA, 1, slotWaitsDayKey(turnMs), ...args);
  return Number(added);
}

/** Every sample with `sinceMs <= turnMs < untilMs`, oldest first. An undecodable entry is logged and skipped. */
export async function listSlotWaits(sinceMs: number, untilMs: number): Promise<SlotWaitRecord[]> {
  if (!(untilMs > sinceMs)) return [];
  const r = getRedisConnection();
  const out: SlotWaitRecord[] = [];
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  for (let d = firstDay; d < untilMs; d += DAY_MS) {
    let raw: Record<string, string>;
    try {
      raw = await r.hgetall(slotWaitsDayKey(d));
    } catch (err) {
      logger.error({ err, dayMs: d }, "[allocation] slot-wait day read failed; skipping day");
      continue;
    }
    for (const [field, value] of Object.entries(raw)) {
      const sep = field.indexOf(":");
      const turnMs = Number(field.slice(0, sep));
      const waitMs = Number(value);
      if (sep > 0 && Number.isSafeInteger(turnMs) && Number.isSafeInteger(waitMs) && waitMs >= 0) {
        if (turnMs >= sinceMs && turnMs < untilMs) out.push({ turnMs, line: field.slice(sep + 1), waitMs });
      } else {
        logger.error({ field }, "[allocation] skipping undecodable slot-wait record");
      }
    }
  }
  return out.sort((a, b) => a.turnMs - b.turnMs);
}

// ---------------------------------------------------------------------------
// Unmetered episode (ADR-0048 Decision 6)
// ---------------------------------------------------------------------------

/**
 *   hydra:allocation:unmetered   hash { sinceMs, alertedMs? }; present while the
 *       allocation is unmetered. Durable, so a restart inside the first hour does
 *       not restart the clock and a restart after the alert does not repeat it.
 *       Sole writer: `src/scheduler/tick-unmetered-alert.ts`.
 */
export interface UnmeteredEpisode {
  /** When a tick first observed the allocation unmetered. */
  sinceMs: number;
  /** True once the episode's one alert was published. */
  alerted: boolean;
}

/** The open episode, or null when none is recorded. An undecodable start is logged and reads as none. */
export async function getUnmeteredEpisode(): Promise<UnmeteredEpisode | null> {
  const raw = await getRedisConnection().hgetall(redisKeys.allocationUnmetered());
  if (raw.sinceMs === undefined) return null;
  const sinceMs = Number(raw.sinceMs);
  if (!Number.isSafeInteger(sinceMs) || sinceMs < 0) {
    logger.error({ sinceMs: raw.sinceMs }, "[allocation] undecodable unmetered-episode start");
    return null;
  }
  return { sinceMs, alerted: raw.alertedMs !== undefined };
}

/** Open an episode at `sinceMs`, replacing whatever was stored. */
export async function openUnmeteredEpisode(sinceMs: number): Promise<void> {
  await getRedisConnection().multi().del(redisKeys.allocationUnmetered()).hset(redisKeys.allocationUnmetered(), "sinceMs", String(sinceMs)).exec();
}

/** Record that the open episode's alert was published. */
export async function markUnmeteredAlerted(nowMs: number): Promise<void> {
  await getRedisConnection().hset(redisKeys.allocationUnmetered(), "alertedMs", String(nowMs));
}

/** Close the episode: the allocation is metered again. */
export async function closeUnmeteredEpisode(): Promise<void> {
  await getRedisConnection().del(redisKeys.allocationUnmetered());
}
