/**
 * Allocation deficit — the one pure function behind `GET /api/allocation` and
 * the Turn Snapshot's `allocation` field (issue #6065, epic #6055, ADR-0048
 * Decisions 5 and 6).
 *
 * `computeAllocation` takes every read as data (a failed read is a field of the
 * input, never an exception) and returns the whole allocation object. No Redis,
 * fs, clock or logger: `nowMs` is an input. The impure reader is
 * `src/allocation/snapshot.ts`.
 *
 * Model: each recorded autopilot turn names its active lines. For the interval
 * a turn governs, the usage charged to that turn's active lines is split by the
 * CURRENT allocation file's shares; a line's deficit is the sum, over the turns
 * it was active, of (expected charge - actual charge). A turn where a line was
 * not active contributes exactly 0, so an idle line banks neither credit nor
 * debt, and usage before the first record contributes 0.
 */
import { CLASS_STATS_WINDOW_MS } from "../autopilot/class-stats-math.ts";
import type { DispatchAgentRecord } from "../redis/dispatch-agents.ts";
import type { ActiveLineTurn, SlotWaitRecord } from "../redis/allocation.ts";
import { percentileNearestRank } from "../metrics/math.ts";
import type { LoadAllocationResult } from "../allocation.ts";
import type { AllocationLineState, AllocationSnapshot, UnmeteredReason } from "../schemas/allocation-query.ts";
import type { ApiRequestRow } from "../schemas/otel.ts";
import type { TargetLifecycle } from "../target-registry.ts";
import { ORCHESTRATOR_LINE, OVERHEAD_REASONS, attributeEvents, chargeUsage, type AllocationCharges } from "./ledger.ts";

/**
 * How long a dispatch recorded after the newest usage event may go with no usage event
 * arriving before the ledger reads as stalled (issue #6182). An ingest-latency bound, not
 * operator policy: a dispatch is recorded just before its first request is exported.
 */
export const LEDGER_STALL_AFTER_MS = 30 * 60 * 1000;

export type UsageRead =
  | {
      ok: true;
      events: readonly ApiRequestRow[];
      records: readonly DispatchAgentRecord[];
      /** Root agent ids of dispatches still running. */
      openAgentIds: ReadonlySet<string>;
    }
  | { ok: false };

export type RegistryRead = { ok: true; targets: ReadonlyArray<{ id: string; lifecycle: TargetLifecycle }> } | { ok: false };

export interface ComputeAllocationInput {
  nowMs: number;
  allocation: LoadAllocationResult;
  registry: RegistryRead;
  usage: UsageRead;
  /** Recorded active-line turns; must include the newest record before the window start. */
  turns: readonly ActiveLineTurn[];
  /** Recorded slot-wait samples (the 7-day window is applied here). Absent reads as none. */
  slotWaits?: readonly SlotWaitRecord[];
}

function emptyOverhead(): AllocationSnapshot["overhead"] {
  return { totalMicros: 0, byReason: Object.fromEntries(OVERHEAD_REASONS.map((r) => [r, 0])), byTarget: {} };
}

/** Compute the allocation object. Never throws; the result is always complete. */
export function computeAllocation(input: ComputeAllocationInput): AllocationSnapshot {
  const { nowMs, allocation, registry, usage } = input;
  const lo = nowMs - CLASS_STATS_WINDOW_MS;
  const lastUsageMs = usage.ok && usage.events.length > 0 ? usage.events.reduce((m, e) => Math.max(m, e.tsMs), 0) : null;

  const base = { asOfMs: nowMs, windowMs: CLASS_STATS_WINDOW_MS, lastUsageMs };
  if (!allocation.ok) {
    return {
      ...base,
      metered: false,
      unmeteredReason: "allocation-invalid",
      concurrencyCap: null,
      lines: [],
      overhead: emptyOverhead(),
      nonAnthropic: { micros: 0, requests: 0 },
    };
  }

  const file = allocation.allocation;
  const shareOf = new Map(file.lines.map((l) => [l.line, l.share] as const));
  const lifecycleOf = new Map<string, TargetLifecycle>(registry.ok ? registry.targets.map((t) => [t.id, t.lifecycle] as const) : []);

  // Line list: the file's lines in order, then every non-retired registry Target the file omits, by id.
  const order: string[] = file.lines.map((l) => l.line);
  if (registry.ok) {
    const extra = registry.targets
      .filter((t) => t.lifecycle !== "retired" && !shareOf.has(t.id))
      .map((t) => t.id)
      .sort();
    order.push(...extra);
  }

  /** A line can be active only with a positive current share and (orchestrator | active Target). */
  const eligible = (line: string): boolean =>
    registry.ok && (shareOf.get(line) ?? 0) > 0 && (line === ORCHESTRATOR_LINE || lifecycleOf.get(line) === "active");

  const sortedTurns = input.turns.filter((t) => t.turnMs < nowMs).sort((a, b) => a.turnMs - b.turnMs);
  const newest = sortedTurns.length > 0 ? sortedTurns[sortedTurns.length - 1] : undefined;
  const activeNow = new Set((newest?.lines ?? []).filter(eligible));

  let unmeteredReason: UnmeteredReason | null = null;
  if (!registry.ok) unmeteredReason = "registry-unreadable";
  else if (!usage.ok) unmeteredReason = "ledger-unreadable";
  else if (usage.events.length === 0) unmeteredReason = "ledger-empty";
  else if (lastUsageMs !== null) {
    // Silence alone is never a stall: only a dispatch newer than the newest event, a full grace
    // period old, is evidence that usage should have arrived.
    const newest = lastUsageMs;
    if (usage.records.some((r) => r.stampedMs > newest && nowMs - r.stampedMs >= LEDGER_STALL_AFTER_MS)) {
      unmeteredReason = "ledger-stalled";
    }
  }

  const expected = new Map<string, number>();
  const deficit = new Map<string, number>();
  let charges: AllocationCharges | null = null;

  if (unmeteredReason === null && usage.ok) {
    charges = chargeUsage({ events: usage.events, records: usage.records, openAgentIds: usage.openAgentIds, nowMs });
    const { charged } = attributeEvents({ events: usage.events, records: usage.records });
    const events = charged.filter((c) => c.tsMs >= lo && c.tsMs < nowMs).sort((a, b) => a.tsMs - b.tsMs);

    // The newest record before the window seeds the first interval; later ones follow in order.
    const before = sortedTurns.filter((t) => t.turnMs < lo);
    const seq = [...(before.length > 0 ? [before[before.length - 1]] : []), ...sortedTurns.filter((t) => t.turnMs >= lo)];

    let cursor = 0;
    for (let k = 0; k < seq.length; k++) {
      const start = Math.max(seq[k].turnMs, lo);
      const end = k + 1 < seq.length ? seq[k + 1].turnMs : nowMs;
      if (end <= start) continue;
      const perLine = new Map<string, number>();
      while (cursor < events.length && events[cursor].tsMs < start) cursor++;
      while (cursor < events.length && events[cursor].tsMs < end) {
        perLine.set(events[cursor].line, (perLine.get(events[cursor].line) ?? 0) + events[cursor].micros);
        cursor++;
      }
      if (k === seq.length - 1) {
        for (const f of charges.inFlight) {
          const topUp = f.chargedMicros - f.actualMicros;
          if (topUp > 0) perLine.set(f.line, (perLine.get(f.line) ?? 0) + topUp);
        }
      }
      const active = [...new Set(seq[k].lines)].filter(eligible);
      if (active.length === 0) continue;
      let pool = 0;
      let shares = 0;
      for (const l of active) {
        pool += perLine.get(l) ?? 0;
        shares += shareOf.get(l) as number;
      }
      for (const l of active) {
        const exp = (pool * (shareOf.get(l) as number)) / shares;
        expected.set(l, (expected.get(l) ?? 0) + exp);
        deficit.set(l, (deficit.get(l) ?? 0) + exp - (perLine.get(l) ?? 0));
      }
    }
  }

  // Open dispatches are countable whenever the usage read succeeded, metered or not (ADR-0048 D5):
  // the concurrency cap must bind while the ledger is still empty.
  const inFlightCharges: AllocationCharges | null =
    charges ??
    (usage.ok ? chargeUsage({ events: usage.events, records: usage.records, openAgentIds: usage.openAgentIds, nowMs }) : null);

  const waitsByLine = new Map<string, number[]>();
  for (const w of input.slotWaits ?? []) {
    if (w.turnMs < lo || w.turnMs >= nowMs) continue;
    const list = waitsByLine.get(w.line);
    if (list) list.push(w.waitMs);
    else waitsByLine.set(w.line, [w.waitMs]);
  }

  const totalCharged = charges ? Object.values(charges.lines).reduce((a, l) => a + l.totalMicros, 0) : 0;
  const lines: AllocationLineState[] = order.map((line) => {
    const actual = charges?.lines[line]?.totalMicros ?? 0;
    const expectedMicros = Math.round(expected.get(line) ?? 0);
    const deficitMicros = Math.round(deficit.get(line) ?? 0);
    return {
      line,
      setShare: shareOf.get(line) ?? 0,
      lifecycle: line === ORCHESTRATOR_LINE ? null : (lifecycleOf.get(line) ?? null),
      active: activeNow.has(line),
      expectedMicros,
      actualMicros: actual,
      actualShare: totalCharged > 0 ? actual / totalCharged : 0,
      deficitMicros,
      normalizedDeficit: expectedMicros === 0 ? 0 : deficitMicros / expectedMicros,
      inFlight: inFlightCharges ? inFlightCharges.inFlight.filter((f) => f.line === line).length : 0,
      slotWaitP50Ms: percentileNearestRank(waitsByLine.get(line) ?? [], 50),
      slotWaitP95Ms: percentileNearestRank(waitsByLine.get(line) ?? [], 95),
    };
  });

  return {
    ...base,
    metered: unmeteredReason === null,
    unmeteredReason,
    concurrencyCap: file.concurrencyCap,
    lines,
    overhead: charges ? charges.overhead : emptyOverhead(),
    nonAnthropic: charges ? charges.nonAnthropic : { micros: 0, requests: 0 },
  };
}
