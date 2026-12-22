/**
 * Allocation assembler — the one impure reader behind `GET /api/allocation`
 * (issue #6065, epic #6055, ADR-0048 Decision 6).
 *
 * Every read is injected. Each failure is caught, logged with context through
 * `src/logger.ts` and handed to {@link computeAllocation} as data; the
 * assembler never throws.
 */
import { CLASS_STATS_WINDOW_MS } from "../autopilot/class-stats-math.ts";
import { loadAllocation, type LoadAllocationResult } from "../allocation.ts";
import { logger } from "../logger.ts";
import { listActiveLineTurns, listSlotWaits, ACTIVE_LINE_MAX_AGE_DAYS, DAY_MS, type ActiveLineTurn, type SlotWaitRecord } from "../redis/allocation.ts";
import { listDispatchAgents, type DispatchAgentRecord } from "../redis/dispatch-agents.ts";
import { listActiveSubagentDispatches } from "../redis/dispatches.ts";
import { listOtelUsage } from "../redis/otel-usage.ts";
import { OTEL_RETENTION_DAYS, normalizeAgentId, type ApiRequestRow } from "../schemas/otel.ts";
import type { AllocationSnapshot } from "../schemas/allocation-query.ts";
import { loadTargetRegistry, type LoadTargetRegistryResult } from "../target-registry.ts";
import { computeAllocation, type RegistryRead, type UsageRead } from "./deficit.ts";

export interface AllocationDeps {
  now: () => number;
  loadAllocation: () => LoadAllocationResult;
  loadRegistry: () => LoadTargetRegistryResult;
  listOtelUsage: (sinceMs: number, untilMs: number) => Promise<ApiRequestRow[]>;
  listDispatchAgents: (sinceMs: number, untilMs: number) => Promise<DispatchAgentRecord[]>;
  listActiveSubagentDispatches: () => Promise<Array<{ sessionId: string }>>;
  listActiveLineTurns: (sinceMs: number, untilMs: number) => Promise<ActiveLineTurn[]>;
  listSlotWaits: (sinceMs: number, untilMs: number) => Promise<SlotWaitRecord[]>;
}

export function defaultAllocationDeps(): AllocationDeps {
  return {
    now: () => Date.now(),
    loadAllocation: () => loadAllocation(),
    loadRegistry: () => loadTargetRegistry(),
    listOtelUsage,
    listDispatchAgents,
    listActiveSubagentDispatches,
    listActiveLineTurns,
    listSlotWaits,
  };
}

function readAllocationFile(deps: AllocationDeps): LoadAllocationResult {
  try {
    const loaded = deps.loadAllocation();
    if (loaded.ok === false) logger.error({ code: loaded.code, errors: loaded.errors }, "[allocation] allocation file unusable");
    return loaded;
  } catch (err) {
    logger.error({ err }, "[allocation] allocation load threw; treating as invalid");
    return { ok: false, code: "allocation-unreadable", errors: [String(err)] };
  }
}

function readRegistry(deps: AllocationDeps): RegistryRead {
  try {
    const loaded = deps.loadRegistry();
    if (loaded.ok === false) {
      logger.error({ code: loaded.code, errors: loaded.errors }, "[allocation] target registry unreadable");
      return { ok: false };
    }
    return { ok: true, targets: loaded.targets.map((t) => ({ id: t.id, lifecycle: t.lifecycle })) };
  } catch (err) {
    logger.error({ err }, "[allocation] target registry read threw");
    return { ok: false };
  }
}

/** Read every input and compute the allocation object. Never throws. */
export async function readAllocation(deps: AllocationDeps = defaultAllocationDeps()): Promise<AllocationSnapshot> {
  const nowMs = deps.now();
  const lo = nowMs - CLASS_STATS_WINDOW_MS;

  const allocation = readAllocationFile(deps);
  const registry = readRegistry(deps);

  let usage: UsageRead;
  try {
    const [events, records] = await Promise.all([
      deps.listOtelUsage(lo, nowMs),
      deps.listDispatchAgents(nowMs - OTEL_RETENTION_DAYS * DAY_MS, nowMs),
    ]);
    const openAgentIds = new Set<string>();
    try {
      for (const d of await deps.listActiveSubagentDispatches()) {
        const norm = normalizeAgentId(d.sessionId);
        if (norm !== null) openAgentIds.add(norm.agentId);
      }
    } catch (err) {
      logger.error({ err }, "[allocation] open-dispatch read failed; no dispatch is treated as in flight");
    }
    usage = { ok: true, events, records, openAgentIds };
  } catch (err) {
    logger.error({ err }, "[allocation] usage read failed");
    usage = { ok: false };
  }

  let turns: ActiveLineTurn[] = [];
  try {
    turns = await deps.listActiveLineTurns(nowMs - ACTIVE_LINE_MAX_AGE_DAYS * DAY_MS, nowMs);
  } catch (err) {
    logger.error({ err }, "[allocation] active-line record read failed; every deficit reads 0");
  }

  let slotWaits: SlotWaitRecord[] = [];
  try {
    slotWaits = await deps.listSlotWaits(lo, nowMs);
  } catch (err) {
    logger.error({ err }, "[allocation] slot-wait read failed; every slot-wait percentile reads null");
  }

  return computeAllocation({ nowMs, allocation, registry, usage, turns, slotWaits });
}
