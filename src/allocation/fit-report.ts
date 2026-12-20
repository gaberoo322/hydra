/**
 * Fit report — advisory comparison of the usage-event ledger's summed list-price
 * cost to the OAuth utilization meter (issue #6159, slice of #6072, epic #6055,
 * ADR-0048 Decision 4).
 *
 * Pure: no Redis, fs, clock or meter read. The fit figure is list-price micros
 * per weekly-utilization percentage point; a figure that stays stable week over
 * week says `cost_usd` tracks the meter, drift is the operator's signal. An empty
 * ledger or an unreadable meter yields `fit: null` with a reason, never 0.
 */
import type { ApiRequestRow } from "../schemas/otel.ts";

export const FIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const FIT_NULL_REASONS = ["meter-unavailable", "window-unknown", "ledger-empty", "no-utilization"] as const;
export type FitNullReason = (typeof FIT_NULL_REASONS)[number];

export interface FitMeterWindow {
  utilization: number;
  resetsAt: string | null;
}

export interface FitMeter {
  sevenDay: FitMeterWindow;
  scopedWeekly?: Record<string, FitMeterWindow>;
}

export interface FitInput {
  nowMs: number;
  /** The cached meter reading, or null when none is available. */
  meter: FitMeter | null;
  /** Ledger rows inside the weekly window (the caller reads the window from {@link fitWindowStartMs}). */
  events: readonly ApiRequestRow[];
}

export interface FitResult {
  /** Micros of list-price usage per utilization percentage point, or null with `reason`. */
  fitMicrosPerPercent: number | null;
  reason: FitNullReason | null;
  windowStartMs: number | null;
  ledgerMicros: number;
  utilization: number | null;
  /** Same ratio per scoped weekly limit; only limits whose ledger slice and utilization are both positive. */
  scoped: Record<string, number>;
}

/** Start of the current weekly meter window (`seven_day.resets_at` minus 7 days), or null when unparseable. */
export function fitWindowStartMs(meter: FitMeter | null): number | null {
  if (meter === null) return null;
  const resetMs = Date.parse(meter.sevenDay.resetsAt ?? "");
  return Number.isFinite(resetMs) ? resetMs - FIT_WINDOW_MS : null;
}

function sumMicros(rows: readonly ApiRequestRow[]): number {
  let total = 0;
  for (const r of rows) total += r.costUsdMicros;
  return total;
}

/** Compute the fit figure. Never throws. */
export function computeFit(input: FitInput): FitResult {
  const empty = { ledgerMicros: 0, utilization: null, scoped: {}, windowStartMs: null };
  if (input.meter === null) return { fitMicrosPerPercent: null, reason: "meter-unavailable", ...empty };
  const windowStartMs = fitWindowStartMs(input.meter);
  if (windowStartMs === null) return { fitMicrosPerPercent: null, reason: "window-unknown", ...empty };

  const rows = input.events.filter((e) => e.tsMs >= windowStartMs && e.tsMs < input.nowMs);
  const ledgerMicros = sumMicros(rows);
  const utilization = input.meter.sevenDay.utilization;
  const base = { windowStartMs, ledgerMicros, utilization };

  const scoped: Record<string, number> = {};
  for (const [name, win] of Object.entries(input.meter.scopedWeekly ?? {})) {
    const needle = name.toLowerCase();
    const slice = sumMicros(rows.filter((e) => (e.model ?? "").toLowerCase().includes(needle)));
    if (slice > 0 && win.utilization > 0) scoped[name] = slice / win.utilization;
  }

  if (rows.length === 0) return { fitMicrosPerPercent: null, reason: "ledger-empty", ...base, scoped };
  if (!(utilization > 0)) return { fitMicrosPerPercent: null, reason: "no-utilization", ...base, scoped };
  return { fitMicrosPerPercent: ledgerMicros / utilization, reason: null, ...base, scoped };
}
