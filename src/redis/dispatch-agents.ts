/**
 * Dispatch-agent records — the join table from an Agent-tool agentId to the
 * dispatch that launched it (issue #6063, epic #6055, ADR-0048 Decision 3/4).
 *
 *   hydra:dispatch-agents:day:{YYYY-MM-DD}   hash, UTC day of `stampedMs`;
 *       field = agentId, value = JSON record. Written with HSETNX (first write
 *       wins) and EXPIREAT in one Lua script, so no key is ever without a TTL.
 *       Expiry = end of the stamp day + the OTel retention window + 1 day, so a
 *       record outlives every usage row that could need it.
 *
 * The key is the bare agentId, normalised with `normalizeAgentId` (the same
 * function ingest applies to `agent_id`), so a record key and a stored
 * `ApiRequestRow.agentId` compare equal by string equality.
 */
import { getRedisConnection } from "./connection.ts";
import { InvalidArgumentError } from "../errors.ts";
import { logger } from "../logger.ts";
import { OTEL_RETENTION_DAYS, normalizeAgentId } from "../schemas/otel.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DispatchAgentRecord {
  agentId: string;
  dispatchId: string;
  class: string;
  anchorRepo: string;
  /** Non-null for every Target-scope record. */
  targetId: string | null;
  anchor: string | null;
  runId: string;
  stampedMs: number;
}

export function dispatchAgentsDayKey(tsMs: number): string {
  return `hydra:dispatch-agents:day:${new Date(tsMs).toISOString().slice(0, 10)}`;
}

/** Unix-seconds expiry: end of the stamp day + retention + 1 day. */
export function dispatchAgentsExpireAtSec(tsMs: number): number {
  const dayStart = Math.floor(tsMs / DAY_MS) * DAY_MS;
  return Math.floor((dayStart + DAY_MS + (OTEL_RETENTION_DAYS + 1) * DAY_MS) / 1000);
}

const RECORD_LUA = `
local added = redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIREAT', KEYS[1], ARGV[3])
return added
`;

/**
 * Record one dispatch agent. Returns `"deduped"` (writing nothing) when the
 * agentId is already recorded for that stamp day. Throws InvalidArgumentError
 * on an agentId `normalizeAgentId` rejects or a bad `stampedMs`.
 */
export async function recordDispatchAgent(record: DispatchAgentRecord): Promise<"recorded" | "deduped"> {
  const norm = normalizeAgentId(record.agentId);
  if (norm === null) {
    throw new InvalidArgumentError(`dispatch-agent id is not a valid agent id: ${JSON.stringify(record.agentId)}`);
  }
  if (!Number.isSafeInteger(record.stampedMs) || record.stampedMs < 0) {
    throw new InvalidArgumentError(`dispatch-agent stampedMs must be a non-negative safe integer, got ${record.stampedMs}`);
  }
  const stored: DispatchAgentRecord = {
    agentId: norm.agentId,
    dispatchId: record.dispatchId,
    class: record.class,
    anchorRepo: record.anchorRepo,
    targetId: record.targetId,
    anchor: record.anchor,
    runId: record.runId,
    stampedMs: record.stampedMs,
  };
  const added = await getRedisConnection().eval(
    RECORD_LUA,
    1,
    dispatchAgentsDayKey(record.stampedMs),
    norm.agentId,
    JSON.stringify(stored),
    String(dispatchAgentsExpireAtSec(record.stampedMs)),
  );
  return Number(added) === 1 ? "recorded" : "deduped";
}

/** Every record with `sinceMs <= stampedMs < untilMs`, oldest first. Undecodable values are logged and skipped. */
export async function listDispatchAgents(sinceMs: number, untilMs: number): Promise<DispatchAgentRecord[]> {
  if (!(untilMs > sinceMs)) return [];
  const r = getRedisConnection();
  const out: DispatchAgentRecord[] = [];
  const firstDay = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  for (let d = firstDay; d < untilMs; d += DAY_MS) {
    let raw: Record<string, string>;
    try {
      raw = await r.hgetall(dispatchAgentsDayKey(d));
    } catch (err) {
      logger.error({ err, dayMs: d }, "[dispatch-agents] day read failed; skipping day");
      continue;
    }
    for (const [agentId, json] of Object.entries(raw)) {
      try {
        const rec = JSON.parse(json) as DispatchAgentRecord | null;
        if (rec && typeof rec.stampedMs === "number" && rec.stampedMs >= sinceMs && rec.stampedMs < untilMs) out.push(rec);
      } catch (err) {
        logger.error({ err, agentId }, "[dispatch-agents] skipping undecodable stored record");
      }
    }
  }
  return out.sort((a, b) => a.stampedMs - b.stampedMs);
}
