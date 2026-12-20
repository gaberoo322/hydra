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
import { readOAuthCached } from "../../cost/oauth-read-cache.ts";
import { readOAuthUsage } from "../../cost/oauth-usage.ts";
import { logger } from "../../logger.ts";
import { listOtelUsage } from "../../redis/otel-usage.ts";
import type { ApiRequestRow } from "../../schemas/otel.ts";

export interface UsageFitReportDeps {
  now?: () => number;
  listOtelUsage?: (sinceMs: number, untilMs: number) => Promise<ApiRequestRow[]>;
  /** Cached meter read: the meter, or null when unavailable. */
  readMeter?: (nowMs: number) => Promise<FitMeter | null>;
}

async function defaultReadMeter(nowMs: number): Promise<FitMeter | null> {
  const cached = await readOAuthCached(readOAuthUsage, nowMs);
  if (cached.result.ok) return cached.result.data;
  return cached.lastKnownOAuth ?? null;
}

/** Log the fit figure. Returns true when it ran to completion; never throws. */
export async function runUsageFitReport(deps: UsageFitReportDeps = {}): Promise<boolean> {
  const nowMs = (deps.now ?? Date.now)();
  let meter: FitMeter | null = null;
  try {
    meter = await (deps.readMeter ?? defaultReadMeter)(nowMs);
  } catch (err) {
    logger.error({ err }, "[usage-fit-report] meter read threw; reporting meter-unavailable");
  }

  let events: ApiRequestRow[] = [];
  try {
    const since = fitWindowStartMs(meter) ?? nowMs - FIT_WINDOW_MS;
    events = await (deps.listOtelUsage ?? listOtelUsage)(since, nowMs);
  } catch (err) {
    logger.error({ err }, "[usage-fit-report] ledger read failed; reporting an empty ledger");
    return false;
  }

  const fit: FitResult = computeFit({ nowMs, meter, events });
  logger.info({ fit }, "[usage-fit-report] ledger-vs-meter fit");
  return true;
}
