/**
 * Allocation ledger — joins stored usage events to (dispatch, Target) and
 * charges Allocation lines (issue #6063, epic #6055, ADR-0048 Decisions 3/4).
 *
 * Two pure halves, no Redis / fs / clock:
 *  - {@link attributeDispatch} — WRITE time: decides the anchor repo + Target id
 *    a dispatch-agent record carries (registry lookups injected).
 *  - {@link chargeUsage} — READ time: walks each event's agent id (via parent
 *    agent ids) to a recorded root dispatch and charges its line, or reports
 *    the event as Allocation overhead. Resolution at read time is order
 *    independent: a record written after the child's first event still repairs
 *    attribution.
 */
import { CLASS_STATS_MIN_SAMPLE, CLASS_STATS_WINDOW_MS } from "../autopilot/class-stats-math.ts";
import { DEFAULT_GITHUB_REPO } from "../github/repo-handle.ts";
import { isFirstPartyModelName } from "../glm/providers.ts";
import type { DispatchAgentRecord } from "../redis/dispatch-agents.ts";
import type { ApiRequestRow } from "../schemas/otel.ts";
import { ALLOCATION_OVERHEAD_CLASS_NAMES, classByName } from "../taxonomy/classes.ts";
import type { CurrentTargetResult, LookupTargetResult } from "../target-registry.ts";

/** Dispatch classes whose usage is Allocation overhead: the classes.json `allocationOverhead` column. Other overhead entries emit no agent_id. */
export const ALLOCATION_OVERHEAD_CLASSES: readonly string[] = ALLOCATION_OVERHEAD_CLASS_NAMES;

export const OVERHEAD_REASONS = ["overhead-class", "no-agent-id", "unresolved"] as const;
export type OverheadReason = (typeof OVERHEAD_REASONS)[number];

/** Longest parent chain the walk follows before calling the event unresolved. */
export const MAX_PARENT_DEPTH = 8;

export const ORCHESTRATOR_LINE = "orchestrator";

// ---- write time -----------------------------------------------------------

export interface AttributionDeps {
  lookupTarget: (id: string) => LookupTargetResult;
  resolveCurrentTarget: () => CurrentTargetResult;
}

export type AttributionResult =
  | { ok: true; anchorRepo: string; targetId: string | null }
  | { ok: false; code: string };

/** Decide the anchor repo and Target id for a dispatch of `className`. Never throws. */
export function attributeDispatch(
  input: { className: string; targetHint?: string | null },
  deps: AttributionDeps,
): AttributionResult {
  const row = classByName(input.className);
  if (!row) return { ok: false, code: "unknown-class" };
  if (row.scope === "orch" || row.scope === "both") {
    return { ok: true, anchorRepo: DEFAULT_GITHUB_REPO, targetId: null };
  }
  const hint = input.targetHint ?? null;
  const resolved = hint ? deps.lookupTarget(hint) : deps.resolveCurrentTarget();
  if (resolved.ok === false) return { ok: false, code: resolved.code };
  return { ok: true, anchorRepo: resolved.target.repo, targetId: resolved.target.id };
}

// ---- read time ------------------------------------------------------------

export interface LineCharge {
  settledMicros: number;
  inFlightMicros: number;
  totalMicros: number;
  dispatches: number;
}

export type InFlightBasis = "class-target-median" | "class-median" | "actual";

export interface InFlightCharge {
  agentId: string;
  line: string;
  actualMicros: number;
  chargedMicros: number;
  basis: InFlightBasis;
}

export interface AllocationCharges {
  lines: Record<string, LineCharge>;
  overhead: {
    totalMicros: number;
    byReason: Record<OverheadReason, number>;
    byTarget: Record<string, number>;
  };
  nonAnthropic: { micros: number; requests: number };
  inFlight: InFlightCharge[];
}

export interface ChargeInput {
  events: readonly ApiRequestRow[];
  records: readonly DispatchAgentRecord[];
  /** Root agent ids of dispatches still running. */
  openAgentIds: ReadonlySet<string>;
  nowMs: number;
}

type Resolution = { root: DispatchAgentRecord } | { unresolved: true };

function resolveRoot(
  agentId: string,
  byId: ReadonlyMap<string, DispatchAgentRecord>,
  parentOf: ReadonlyMap<string, string>,
): Resolution {
  const seen = new Set<string>();
  let id: string | undefined = agentId;
  for (let hops = 0; id !== undefined; hops++) {
    const rec = byId.get(id);
    if (rec) return { root: rec };
    if (seen.has(id) || hops >= MAX_PARENT_DEPTH) return { unresolved: true };
    seen.add(id);
    id = parentOf.get(id);
  }
  return { unresolved: true };
}

function lineOf(rec: DispatchAgentRecord): string {
  return rec.anchorRepo === DEFAULT_GITHUB_REPO || rec.targetId === null ? ORCHESTRATOR_LINE : rec.targetId;
}

/** Median of ascending-sortable integers; an even sample floors the mean of the middle two. */
function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Math.floor((s[mid - 1] + s[mid]) / 2);
}

/** One usage event charged to an Allocation line (the per-event half of {@link chargeUsage}). */
export interface LineChargeEvent {
  tsMs: number;
  line: string;
  micros: number;
  /** Root dispatch agent id the event resolved to (the in-flight and median bookkeeping key). */
  rootAgentId: string;
}

export interface EventAttribution {
  charged: LineChargeEvent[];
  /**
   * Charged micros per root dispatch agent id: every first-party event that
   * resolves to a recorded root, overhead-class roots included, in first-seen
   * order. The one event-to-root resolution both {@link chargeUsage} and the
   * class scoreboard read.
   */
  rootMicros: Map<string, number>;
  overhead: AllocationCharges["overhead"];
  nonAnthropic: AllocationCharges["nonAnthropic"];
}

/**
 * Attribute every usage event: a line charge, Allocation overhead, or
 * non-Anthropic spend. One resolution pass over the whole event set, so the
 * parent-agent walk sees every ancestor. Pure.
 */
export function attributeEvents(input: Pick<ChargeInput, "events" | "records">): EventAttribution {
  const byId = new Map(input.records.map((r) => [r.agentId, r] as const));
  const parentOf = new Map<string, string>();
  for (const e of input.events) {
    if (e.agentId && e.parentAgentId && !parentOf.has(e.agentId)) parentOf.set(e.agentId, e.parentAgentId);
  }

  const overhead: AllocationCharges["overhead"] = {
    totalMicros: 0,
    byReason: { "overhead-class": 0, "no-agent-id": 0, unresolved: 0 },
    byTarget: {},
  };
  const nonAnthropic = { micros: 0, requests: 0 };
  const charged: LineChargeEvent[] = [];
  const rootMicros = new Map<string, number>();

  const addOverhead = (reason: OverheadReason, micros: number, targetId: string | null): void => {
    overhead.totalMicros += micros;
    overhead.byReason[reason] += micros;
    if (reason === "overhead-class" && targetId !== null) {
      overhead.byTarget[targetId] = (overhead.byTarget[targetId] ?? 0) + micros;
    }
  };

  for (const e of input.events) {
    if (e.model !== null && !isFirstPartyModelName(e.model)) {
      nonAnthropic.micros += e.costUsdMicros;
      nonAnthropic.requests += 1;
      continue;
    }
    if (e.agentId === null) {
      addOverhead("no-agent-id", e.costUsdMicros, null);
      continue;
    }
    const res = resolveRoot(e.agentId, byId, parentOf);
    if ("unresolved" in res) {
      addOverhead("unresolved", e.costUsdMicros, null);
      continue;
    }
    rootMicros.set(res.root.agentId, (rootMicros.get(res.root.agentId) ?? 0) + e.costUsdMicros);
    if (ALLOCATION_OVERHEAD_CLASSES.includes(res.root.class)) {
      addOverhead("overhead-class", e.costUsdMicros, res.root.targetId);
      continue;
    }
    charged.push({ tsMs: e.tsMs, line: lineOf(res.root), micros: e.costUsdMicros, rootAgentId: res.root.agentId });
  }
  return { charged, rootMicros, overhead, nonAnthropic };
}

/**
 * Actual charged micros per root dispatch (keyed by root agent id) over `events`:
 * the single event-to-root resolution. Overhead-class roots are included (the
 * class scoreboard reports their cost; only the allocation ledger treats them as
 * overhead). Non-first-party, agent-less and unresolved events charge no root. Pure.
 */
export function microsByRootDispatch(input: Pick<ChargeInput, "events" | "records">): Map<string, number> {
  return attributeEvents(input).rootMicros;
}

export function chargeUsage(input: ChargeInput): AllocationCharges {
  const byId = new Map(input.records.map((r) => [r.agentId, r] as const));
  const { rootMicros, overhead, nonAnthropic } = attributeEvents(input);
  /** Charged micros per root dispatch (keyed by root agentId); overhead-class roots excluded. */
  const actualByRoot = new Map<string, number>();
  for (const [rootId, micros] of rootMicros) {
    const rec = byId.get(rootId);
    if (rec && !ALLOCATION_OVERHEAD_CLASSES.includes(rec.class)) actualByRoot.set(rootId, micros);
  }

  // Completed-dispatch samples inside the lookback window, for the in-flight median.
  const lo = input.nowMs - CLASS_STATS_WINDOW_MS;
  const completed: Array<{ class: string; line: string; micros: number }> = [];
  for (const [rootId, micros] of actualByRoot) {
    const rec = byId.get(rootId);
    if (!rec || input.openAgentIds.has(rootId)) continue;
    if (rec.stampedMs >= lo && rec.stampedMs < input.nowMs) {
      completed.push({ class: rec.class, line: lineOf(rec), micros });
    }
  }

  // An open dispatch with no usage events yet still owes the median (charges max(0, median)).
  for (const openId of input.openAgentIds) {
    const rec = byId.get(openId);
    if (rec && !actualByRoot.has(openId) && !ALLOCATION_OVERHEAD_CLASSES.includes(rec.class)) {
      actualByRoot.set(openId, 0);
    }
  }

  const lines: Record<string, LineCharge> = {};
  const lineFor = (id: string): LineCharge => (lines[id] ??= { settledMicros: 0, inFlightMicros: 0, totalMicros: 0, dispatches: 0 });
  const inFlight: InFlightCharge[] = [];

  for (const [rootId, actual] of actualByRoot) {
    const rec = byId.get(rootId);
    if (!rec) continue;
    const line = lineOf(rec);
    const l = lineFor(line);
    l.dispatches += 1;
    if (!input.openAgentIds.has(rootId)) {
      l.settledMicros += actual;
      l.totalMicros += actual;
      continue;
    }
    const sameClass = completed.filter((c) => c.class === rec.class);
    const sameClassLine = sameClass.filter((c) => c.line === line);
    let basis: InFlightBasis = "actual";
    let charged = actual;
    if (sameClassLine.length >= CLASS_STATS_MIN_SAMPLE) {
      basis = "class-target-median";
      charged = Math.max(actual, median(sameClassLine.map((c) => c.micros)));
    } else if (sameClass.length >= CLASS_STATS_MIN_SAMPLE) {
      basis = "class-median";
      charged = Math.max(actual, median(sameClass.map((c) => c.micros)));
    }
    l.inFlightMicros += charged;
    l.totalMicros += charged;
    inFlight.push({ agentId: rootId, line, actualMicros: actual, chargedMicros: charged, basis });
  }

  return { lines, overhead, nonAnthropic, inFlight };
}
