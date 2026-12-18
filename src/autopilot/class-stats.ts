/**
 * Redis-backed composer for the per-class yield scoreboard + shadow-mode dampener
 * (issue #2943, follow-on to the Outcome Attribution Spine epic #2628 and the
 * per-dispatch outcome record #2942).
 *
 * The PURE scoreboard math ({@link computeClassScoreboard}, {@link shadowDampener},
 * {@link classRole}, and the tuning constants + result types) lives in the
 * sibling zero-IO leaf `class-stats-math.ts` (extracted by #3047). This file is
 * only the side-effecting orchestration: it fans out to `listDispatchOutcomes`
 * (#2942) and `getObservations`, fits the estimator, then hands the read inputs
 * to the pure `computeClassScoreboard`. It imports DOWN from the leaf.
 *
 * `decide.py` NEVER calls this: the scoreboard is computed orchestrator-side and
 * injected into `state.json` via the Turn Snapshot; decide.py stays a pure
 * function of `state.json` (the #2943 byte-identical-dispatch invariant).
 *
 * `src/outcome-attribution/estimator.ts` and `src/redis/attribution-ledger.ts`
 * are CONSUMED read-only here — this module mutates neither.
 */

import {
  listDispatchOutcomes,
  type DispatchOutcomeRecord,
} from "../redis/dispatch-outcomes.ts";
import {
  getObservations as defaultGetObservations,
  type LoadObservationsResult,
} from "../redis/attribution-ledger.ts";
import {
  estimateMarginalEffects,
  type AttributionEstimate,
} from "../outcome-attribution/index.ts";
import { computeClassScoreboard, CLASS_STATS_WINDOW_MS } from "./class-stats-math.ts";
import type { ClassCostMicros, ClassScoreboard } from "./class-stats-math.ts";
import { microsByRootDispatch } from "../allocation/ledger.ts";
import { listDispatchAgents, type DispatchAgentRecord } from "../redis/dispatch-agents.ts";
import { listOtelUsage } from "../redis/otel-usage.ts";
import type { ApiRequestRow } from "../schemas/otel.ts";
import { logger } from "../logger.ts";

// ---------------------------------------------------------------------------
// Composer — the Redis reads (the API view calls this)
// ---------------------------------------------------------------------------

/** The seam reads the composer needs (injectable for tests). */
export interface ClassScoreboardDeps {
  listRecords: (opts: { sinceMs: number }) => ReturnType<typeof listDispatchOutcomes>;
  loadObservations: () => Promise<LoadObservationsResult>;
  /**
   * Reads the stored usage events over the scoreboard window (the OTel usage-event
   * ledger). Injected by tests to pin a fixture ledger, or to assert the
   * degrade-to-null path on a read failure.
   */
  listUsage: (sinceMs: number, untilMs: number) => Promise<ApiRequestRow[]>;
  /** Dispatch-agent records, read from {@link DISPATCH_LOOKBACK_MS} before the window start. */
  listDispatchAgents: (sinceMs: number, untilMs: number) => Promise<DispatchAgentRecord[]>;
}

const defaultDeps: ClassScoreboardDeps = {
  listRecords: listDispatchOutcomes,
  loadObservations: defaultGetObservations,
  listUsage: listOtelUsage,
  listDispatchAgents,
};

/**
 * Dispatch-agent records are read from this far before the window start, so a
 * dispatch stamped just before the edge still resolves its in-window usage events.
 */
const DISPATCH_LOOKBACK_MS = 24 * 3600 * 1000;

/**
 * Sum the window's usage events per dispatch class. The event-to-root-dispatch
 * resolution lives in the allocation ledger ({@link microsByRootDispatch}); this
 * only groups its per-dispatch micros by the root record's class. A class with no
 * resolved event is ABSENT (its scoreboard cost is `null`, never a fabricated 0).
 * Pure over the two reads.
 */
function costByClassFromLedger(
  events: readonly ApiRequestRow[],
  records: readonly DispatchAgentRecord[],
): ClassCostMicros {
  const classOf = new Map(records.map((r) => [r.agentId, r.class] as const));
  const out: Record<string, number> = {};
  for (const [rootId, micros] of microsByRootDispatch({ events, records })) {
    const cls = classOf.get(rootId);
    if (cls !== undefined) out[cls] = (out[cls] ?? 0) + micros;
  }
  return out;
}

/**
 * Read the per-dispatch records + spine observations and compute the scoreboard.
 * Best-effort: a Redis-read failure degrades to an EMPTY input (every class
 * reports `insufficient-sample`) rather than throwing — the read-only view and
 * the shadow path must never wedge the autopilot turn. Never throws.
 *
 * @param opts.now Decision clock (epoch ms). Defaults to `Date.now()`.
 * @param opts.deps Seam-read overrides (tests inject fakes).
 */
export async function buildClassScoreboard(
  opts: {
    now?: number;
    minSample?: number;
    windowMs?: number;
    deps?: ClassScoreboardDeps;
  } = {},
): Promise<ClassScoreboard> {
  const now = opts.now ?? Date.now();
  const windowMs = opts.windowMs ?? CLASS_STATS_WINDOW_MS;
  const deps = opts.deps ?? defaultDeps;

  let records: DispatchOutcomeRecord[] = [];
  let degraded = false;
  try {
    const listed = await deps.listRecords({ sinceMs: now - windowMs });
    if (listed.ok === true) records = listed.records;
    else {
      degraded = true;
      logger.error({ error: listed.error }, "[class-stats] listDispatchOutcomes failed");
    }
  } catch (err: any) {
    /* intentional: a read failure degrades to an empty scoreboard (all
       insufficient-sample), never throws — the shadow path must not wedge. */
    degraded = true;
    logger.error({ err }, "[class-stats] listDispatchOutcomes threw");
  }

  let estimate: AttributionEstimate = { metrics: [] };
  try {
    const loaded = await deps.loadObservations();
    if (loaded.ok === true) estimate = estimateMarginalEffects(loaded.observations);
    else {
      degraded = true;
      logger.error({ error: loaded.error }, "[class-stats] getObservations failed");
    }
  } catch (err: any) {
    /* intentional: an estimator/read failure degrades to no β (producer classes
       fall to insufficient-sample), never throws. */
    degraded = true;
    logger.error({ err }, "[class-stats] estimate threw");
  }

  // Cost axis (list-price usage unit micros per class). Best-effort: a failed
  // read of either ledger nulls `costUsdMicros` on EVERY class while PRESERVING
  // each class's yield verdict — never throws, never fabricates a cost from
  // absent data. An empty but readable ledger leaves costs null and the board
  // healthy.
  let costByClass: ClassCostMicros | null = null;
  try {
    const [events, agents] = await Promise.all([
      deps.listUsage(now - windowMs, now),
      deps.listDispatchAgents(now - windowMs - DISPATCH_LOOKBACK_MS, now),
    ]);
    costByClass = costByClassFromLedger(events, agents);
  } catch (err: any) {
    /* intentional: a usage-ledger read failure degrades every class's cost to
       null, never throws. It deliberately marks the WHOLE board degraded (issue
       #5161, coarse by design): the expensive verdict is dead without cost, and a
       partially-trustworthy board is not worth a second flag, so the board is not
       memoised and /builder renders UNKNOWN. The cost is that a persistent usage
       outage recomputes per request. */
    degraded = true;
    logger.error({ err }, "[class-stats] usage ledger read threw (costUsdMicros degrades to null)");
  }

  const board = computeClassScoreboard(records, estimate, {
    now,
    minSample: opts.minSample,
    windowMs,
    costByClass,
  });
  // Issue #5161: a failed Redis/estimator read marks the board degraded so the
  // API memo skips it and /builder renders UNKNOWN. Healthy boards carry no flag.
  return degraded ? { ...board, degraded: true } : board;
}
