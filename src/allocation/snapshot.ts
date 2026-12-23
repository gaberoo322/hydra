/**
 * Allocation assembler — the one impure reader behind `GET /api/allocation`
 * (issue #6065, epic #6055, ADR-0048 Decision 6).
 *
 * Every read is injected. Each failure is caught, logged with context through
 * `src/logger.ts` and handed to {@link computeAllocation} as data; the
 * assembler never throws.
 */
import { CLASS_STATS_WINDOW_MS } from "../autopilot/class-stats-math.ts";
import { deriveLifecycleState } from "../autopilot/run-lifecycle-state.ts";
import { WATCHDOG_SUBAGENT_SHIELD_CEILING_S } from "../autopilot/stale-thresholds.ts";
import { loadAllocation, type LoadAllocationResult } from "../allocation.ts";
import { logger } from "../logger.ts";
import { isLivePid, type LivePidCheck } from "../process-probe.ts";
import { listActiveLineTurns, listSlotWaits, ACTIVE_LINE_MAX_AGE_DAYS, DAY_MS, type ActiveLineTurn, type SlotWaitRecord } from "../redis/allocation.ts";
import { getAutopilotRun } from "../redis/autopilot-runs.ts";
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
  listActiveSubagentDispatches: () => Promise<Array<{ sessionId: string; runId?: string }>>;
  getAutopilotRun: (runId: string) => Promise<Record<string, string>>;
  isPidAlive: LivePidCheck;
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
    getAutopilotRun,
    isPidAlive: isLivePid,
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

/**
 * Is the run behind this row still live? The run lifecycle must read `running`
 * (no end record, launching pid alive), and the run's per-turn heartbeat must be
 * younger than the watchdog's shield ceiling: a pid alone can be reused, or
 * belong to a session that moved on to another run. The ceiling, not the shorter
 * wedge threshold, because that heartbeat stands still through one long turn.
 */
function isRunLive(row: Record<string, string>, nowMs: number, isPidAlive: LivePidCheck): boolean {
  if (deriveLifecycleState(row, isPidAlive).state !== "running") return false;
  const heartbeatS = Number(row.last_heartbeat_epoch || row.started_epoch || "0");
  return nowMs / 1000 - heartbeatS < WATCHDOG_SUBAGENT_SHIELD_CEILING_S;
}

/**
 * Agent ids of the dispatches in flight: a dispatch row exists AND the autopilot
 * run that launched it is live. The row alone is no proof, because only a reap
 * ends it and a run may end without reaping. A row with no run id cannot be tied
 * to a live run, so it is not in flight. Any failed read empties the set.
 */
async function readOpenAgentIds(deps: AllocationDeps, nowMs: number): Promise<Set<string>> {
  try {
    const dispatches = await deps.listActiveSubagentDispatches();
    const runIds = new Set(dispatches.flatMap((d) => (d.runId ? [d.runId] : [])));
    const liveRunIds = new Set<string>();
    await Promise.all(
      [...runIds].map(async (runId) => {
        if (isRunLive(await deps.getAutopilotRun(runId), nowMs, deps.isPidAlive)) liveRunIds.add(runId);
      }),
    );
    const openAgentIds = new Set<string>();
    for (const d of dispatches) {
      const norm = normalizeAgentId(d.sessionId);
      if (norm !== null && d.runId && liveRunIds.has(d.runId)) openAgentIds.add(norm.agentId);
    }
    return openAgentIds;
  } catch (err) {
    logger.error({ err }, "[allocation] open-dispatch or run-state read failed; no dispatch is treated as in flight");
    return new Set();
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
    usage = { ok: true, events, records, openAgentIds: await readOpenAgentIds(deps, nowMs) };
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
