/**
 * allocation-view.ts: the display model of `GET /allocation` for the Health
 * page's Allocation panel and Builder Health's orchestrator tile (issue #6069,
 * ADR-0048 Decision 6).
 *
 * Line shares and deficits come from the server (`src/allocation/`) and are
 * never derived here; the only arithmetic is overhead's percentage of the total
 * and the slots in use. A figure the payload does not prove is
 * {@link UNKNOWN_VALUE}, never a zero: the server sends zeros for every measured
 * field while unmetered, for every share while no line has a charge, and for
 * in-flight counts whose read failed.
 *
 * Pure and DOM-free, so node:test drives it (test/allocation-panel.test.mts);
 * the dashboard ships no JSX test runner.
 */
import { formatDuration } from "./display-format.ts";
import type { AllocationLineState, AllocationSnapshot } from "../../../src/schemas/allocation-query.ts";

export const UNKNOWN_VALUE = "—";

/** The line id of Hydra's own work in the payload. */
const ORCHESTRATOR_LINE_ID = "orchestrator";

const REASON_TEXT: Record<NonNullable<AllocationSnapshot["unmeteredReason"]>, string> = {
  "ledger-empty": "the usage ledger holds no usage for the 7-day window",
  "ledger-unreadable": "the usage ledger could not be read",
  "allocation-invalid": "the allocation file could not be read",
  "registry-unreadable": "the Target registry could not be read",
  "ledger-stalled": "dispatches are running but no usage has reached the ledger since they started",
};

export interface AllocationRow {
  line: string;
  /** Set share, 0-100; the allocation file's own value, known even while unmetered. */
  setShare: number;
  set: string;
  /** Actual share, 0-100, or null while unmetered or while no line has a charge to share. */
  actualShare: number | null;
  actual: string;
  cost: string;
  deficit: string;
  inFlight: string;
  lifecycle: string;
  /** null = the pause could not be read; undefined = the line has no pause of its own. */
  paused: boolean | null | undefined;
  slotWait: string;
}

export interface AllocationView {
  metered: boolean;
  /** Plain-words cause; null while metered. */
  reason: string | null;
  /** ISO start of the unmetered episode, or null when no start is recorded. */
  unmeteredSince: string | null;
  /** Why no line has an actual share; null when they have one. */
  noActual: string | null;
  rows: AllocationRow[];
  inFlightTotal: number | null;
  concurrencyCap: number | null;
  overhead: { cost: string; share: string; byTarget: Array<{ target: string; cost: string }> };
}

const iso = (ms: number | null | undefined): string | null => (typeof ms === "number" ? new Date(ms).toISOString() : null);

const pct = (v: number): string => `${v > 0 && v < 1 ? "<1" : Math.round(v)}%`;

const usd = (micros: number): string =>
  (micros / 1_000_000).toLocaleString("en-US", { style: "currency", currency: "USD" });

const wait = (ms: number | null): string =>
  ms === null ? UNKNOWN_VALUE : formatDuration(ms / 1000, { precision: ms < 60_000 ? "seconds" : "minutes" });

function lifecycleLabel(l: AllocationLineState): string {
  if (l.line === ORCHESTRATOR_LINE_ID) return "always on";
  if (l.lifecycle === "active" && l.setShare === 0) return "Mothballed";
  return l.lifecycle ?? "unknown";
}

/** Normalized deficit with its direction; unknown when the line was never active, so nothing was expected of it. */
function deficitLabel(l: AllocationLineState): string {
  if (l.expectedMicros === 0) return UNKNOWN_VALUE;
  const v = Math.round(l.normalizedDeficit * 100);
  if (v === 0) return "0%";
  return v > 0 ? `${v}% under` : `${-v}% over`;
}

/** The panel's model, or null for a payload that is not an allocation object. */
export function allocationView(data: AllocationSnapshot | null | undefined): AllocationView | null {
  if (!data || !Array.isArray(data.lines) || typeof data.metered !== "boolean" || !data.overhead) return null;
  const { metered } = data;
  const countsInFlight = data.inFlightKnown !== false;
  const charged = data.lines.reduce((sum, l) => sum + l.actualMicros, 0);
  const noActual = !metered ? "unmetered" : charged === 0 ? "no charged usage yet" : null;
  const rows = data.lines.map((l): AllocationRow => ({
    line: l.line,
    setShare: l.setShare,
    set: pct(l.setShare),
    actualShare: noActual === null ? l.actualShare * 100 : null,
    actual: noActual === null ? pct(l.actualShare * 100) : UNKNOWN_VALUE,
    cost: metered ? usd(l.actualMicros) : UNKNOWN_VALUE,
    deficit: metered ? deficitLabel(l) : UNKNOWN_VALUE,
    inFlight: countsInFlight ? String(l.inFlight) : UNKNOWN_VALUE,
    lifecycle: lifecycleLabel(l),
    paused: l.paused,
    slotWait: l.slotWaitP50Ms === null && l.slotWaitP95Ms === null ? UNKNOWN_VALUE : `${wait(l.slotWaitP50Ms)} / ${wait(l.slotWaitP95Ms)}`,
  }));
  const total = charged + data.overhead.totalMicros;
  return {
    metered,
    reason: metered ? null : data.unmeteredReason ? REASON_TEXT[data.unmeteredReason] : "no cause was reported",
    unmeteredSince: metered ? null : iso(data.unmeteredSinceMs),
    noActual,
    rows,
    inFlightTotal: countsInFlight ? data.lines.reduce((sum, l) => sum + l.inFlight, 0) : null,
    concurrencyCap: data.concurrencyCap,
    overhead: {
      cost: metered ? usd(data.overhead.totalMicros) : UNKNOWN_VALUE,
      share: metered && total > 0 ? pct((data.overhead.totalMicros / total) * 100) : UNKNOWN_VALUE,
      byTarget: metered
        ? Object.entries(data.overhead.byTarget)
            .filter(([, micros]) => micros > 0)
            .sort((a, b) => b[1] - a[1])
            .map(([target, micros]) => ({ target, cost: usd(micros) }))
        : [],
    },
  };
}

/** Builder Health's tile: the orchestrator line's actual share against its set share. */
export function orchestratorLineTile(data: AllocationSnapshot | null | undefined): { value: string; sub: string } {
  const view = allocationView(data);
  const row = view?.rows.find((r) => r.line === ORCHESTRATOR_LINE_ID);
  if (!view || !row) return { value: UNKNOWN_VALUE, sub: "unavailable" };
  return { value: row.actual, sub: view.noActual === null ? `set ${row.set} · 7d` : `${view.noActual} · set ${row.set}` };
}

/**
 * The payload as the shared trust seam (`derivePageStatus`) reads it: its as-of
 * under `generatedAt`, and an unmetered or malformed payload marked unproven so it
 * takes the UNKNOWN treatment.
 */
export function trustPayload(data: AllocationSnapshot | null | undefined) {
  if (!data) return null;
  return { generatedAt: iso(data.asOfMs), sourcesOk: allocationView(data)?.metered === true };
}
