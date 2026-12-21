/**
 * Usage fit-report chore (issue #6159, slice of #6072, ADR-0048 Decision 4).
 *
 * Advisory Housekeeping chore: reads the usage-event ledger for the current
 * weekly meter window and the CACHED OAuth meter, computes the fit figure and
 * logs one structured line. It writes no Redis key, publishes no event, files no
 * issue and changes no label; the meter is read through the cached reader, which
 * serves within its TTL and backoff gate rather than forcing a GET.
 */
import { computeFit, fitWindowStartMs, FIT_WINDOW_MS, type FitMeter, type FitResult } from "../../allocation/fit-report.ts";
import { getEligibilityUsage } from "../../cost/index.ts";
import { logger } from "../../logger.ts";
import { listOtelUsage } from "../../redis/otel-usage.ts";
import type { ApiRequestRow } from "../../schemas/otel.ts";

/** Minimum spacing between two fit-report runs; the report is advisory, so hourly is plenty. */
export const USAGE_FIT_REPORT_PERIOD_MS = 60 * 60 * 1000;

/** In-process cadence state: a restart re-arms the report, which is harmless (no persisted stamp, no write). */
export interface FitReportCadence {
  lastRunMs: number | null;
}
const processCadence: FitReportCadence = { lastRunMs: null };

/** True when the period has elapsed since the last run (the run itself stamps); no Redis involved. */
export function usageFitReportDue(nowMs: number, cadence: FitReportCadence = processCadence): boolean {
  return cadence.lastRunMs === null || nowMs - cadence.lastRunMs >= USAGE_FIT_REPORT_PERIOD_MS;
}

export type EligibilityReading = Awaited<ReturnType<typeof getEligibilityUsage>>;

export interface UsageFitReportDeps {
  /** Cadence state the run stamps; defaults to the process-wide one the housekeeping guard reads. */
  cadence?: FitReportCadence;
  now?: () => number;
  listOtelUsage?: (sinceMs: number, untilMs: number) => Promise<ApiRequestRow[]>;
  /** Cached meter read: the meter, or null when unavailable. */
  readMeter?: (nowMs: number) => Promise<FitMeter | null>;
  /** Cached eligibility read behind the default meter read. */
  readEligibility?: (nowMs: number) => Promise<EligibilityReading>;
  /** Receives the computed fit; defaults to one structured log line. */
  emit?: (fit: FitResult) => void;
}

/** Map an eligibility reading to the fit meter; null when the reading carries no usable OAuth utilization. */
export function meterFromEligibility(reading: Pick<EligibilityReading, "input" | "meterUnavailable">): FitMeter | null {
  const { input, meterUnavailable } = reading;
  if (meterUnavailable || input.usageSource !== "oauth" || input.percentLast7d === null) return null;
  const anchorMs = input.weeklyResetAnchor === null ? NaN : Date.parse(input.weeklyResetAnchor);
  return {
    utilization: input.percentLast7d,
    windowStartMs: Number.isFinite(anchorMs) ? anchorMs : null,
    scopedWeekly: input.scopedWeekly,
  };
}

/** Log the fit figure. Returns true when it ran to completion; never throws. */
export async function runUsageFitReport(deps: UsageFitReportDeps = {}): Promise<boolean> {
  const nowMs = (deps.now ?? Date.now)();
  (deps.cadence ?? processCadence).lastRunMs = nowMs;
  let meter: FitMeter | null = null;
  try {
    meter =
      deps.readMeter !== undefined
        ? await deps.readMeter(nowMs)
        // The meter-only eligibility read goes through the cached reader (TTL, backoff, last-good).
        : meterFromEligibility(await (deps.readEligibility ?? ((n) => getEligibilityUsage({ now: () => n })))(nowMs));
  } catch (err) {
    logger.error({ err }, "[usage-fit-report] meter read threw; reporting meter-unavailable");
  }

  let events: ApiRequestRow[] = [];
  try {
    const since = fitWindowStartMs(meter) ?? nowMs - FIT_WINDOW_MS;
    events = await (deps.listOtelUsage ?? listOtelUsage)(since, nowMs);
  } catch (err) {
    logger.error({ err }, "[usage-fit-report] ledger read failed; skipping fit report");
    return false;
  }

  const fit: FitResult = computeFit({ nowMs, meter, events });
  (deps.emit ?? ((f) => logger.info({ fit: f }, "[usage-fit-report] ledger-vs-meter fit")))(fit);
  return true;
}
