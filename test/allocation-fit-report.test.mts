import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeFit, fitWindowStartMs, type FitMeter, type FitResult } from "../src/allocation/fit-report.ts";
import { readFileSync } from "node:fs";
import {
  runUsageFitReport,
  meterFromEligibility,
  usageFitReportDue,
  USAGE_FIT_REPORT_PERIOD_MS,
  type EligibilityReading,
} from "../src/scheduler/chores/usage-fit-report.ts";
import type { ApiRequestRow } from "../src/schemas/otel.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const WINDOW_START = NOW - 5 * 24 * 60 * 60 * 1000;

function row(id: string, tsMs: number, costUsdMicros: number, model: string | null = "claude-opus-5-5"): ApiRequestRow {
  return { requestId: id, tsMs, model, input: 1, output: 1, cacheRead: 0, cacheCreation: 0, costUsdMicros, agentId: null, parentAgentId: null };
}

function meter(utilization: number, extra: Partial<FitMeter> = {}): FitMeter {
  return { utilization, windowStartMs: WINDOW_START, ...extra };
}

describe("computeFit", () => {
  test("divides summed in-window ledger micros by weekly utilization percent", () => {
    const events = [row("a", WINDOW_START + 1000, 3_000_000), row("b", NOW - 1000, 1_000_000)];
    const fit = computeFit({ nowMs: NOW, meter: meter(40), events });
    assert.equal(fit.fitMicrosPerPercent, 100_000);
    assert.equal(fit.reason, null);
    assert.equal(fit.ledgerMicros, 4_000_000);
    assert.equal(fit.utilization, 40);
    assert.equal(fit.windowStartMs, WINDOW_START);
  });

  test("excludes ledger rows older than the weekly window start", () => {
    const events = [row("old", WINDOW_START - 1, 9_000_000), row("in", WINDOW_START, 1_000_000)];
    assert.equal(computeFit({ nowMs: NOW, meter: meter(10), events }).ledgerMicros, 1_000_000);
  });

  test("an empty ledger yields fit null with reason ledger-empty, never 0", () => {
    const fit = computeFit({ nowMs: NOW, meter: meter(40), events: [] });
    assert.equal(fit.fitMicrosPerPercent, null);
    assert.equal(fit.reason, "ledger-empty");
  });

  test("an unavailable meter yields fit null with reason meter-unavailable", () => {
    const fit = computeFit({ nowMs: NOW, meter: null, events: [row("a", NOW - 1, 5)] });
    assert.equal(fit.fitMicrosPerPercent, null);
    assert.equal(fit.reason, "meter-unavailable");
  });

  test("a meter with no reset time yields reason window-unknown", () => {
    const m: FitMeter = { utilization: 40, windowStartMs: null };
    assert.equal(fitWindowStartMs(m), null);
    assert.equal(computeFit({ nowMs: NOW, meter: m, events: [row("a", NOW - 1, 5)] }).reason, "window-unknown");
  });

  test("zero utilization yields reason no-utilization rather than a division by zero", () => {
    const fit = computeFit({ nowMs: NOW, meter: meter(0), events: [row("a", NOW - 1, 5)] });
    assert.equal(fit.fitMicrosPerPercent, null);
    assert.equal(fit.reason, "no-utilization");
  });

  test("reports a per-limit ratio for a scoped weekly limit from the matching model slice", () => {
    const events = [row("a", NOW - 1, 2_000_000, "claude-fable-5-2"), row("b", NOW - 2, 6_000_000, "claude-opus-5-5")];
    const m = meter(80, { scopedWeekly: { Fable: { utilization: 20 } } });
    const fit = computeFit({ nowMs: NOW, meter: m, events });
    assert.deepEqual(fit.scoped, { Fable: 100_000 });
    assert.equal(fit.fitMicrosPerPercent, 100_000);
  });
});

describe("runUsageFitReport", () => {
  test("reads the ledger from the meter-derived window start and returns true", async () => {
    let since = -1;
    let until = -1;
    const ok = await runUsageFitReport({
      now: () => NOW,
      readMeter: async () => meter(40),
      listOtelUsage: async (s, u) => {
        since = s;
        until = u;
        return [row("a", NOW - 1, 1_000_000)];
      },
    });
    assert.equal(ok, true);
    assert.equal(since, WINDOW_START);
    assert.equal(until, NOW);
  });

  test("makes no write: the chore's only Redis import is the ledger read accessor and it never publishes", () => {
    const src = readFileSync(new URL("../src/scheduler/chores/usage-fit-report.ts", import.meta.url), "utf8");
    const redisImports = [...src.matchAll(/from "\.\.\/\.\.\/redis\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(redisImports, ["otel-usage.ts"]);
    assert.doesNotMatch(src, /\b(publish|xadd|\.set\(|addIssueLabel|stampSlot)\b/);
  });

  test("reads the meter before the ledger", async () => {
    const calls: string[] = [];
    await runUsageFitReport({
      now: () => NOW,
      readMeter: async () => {
        calls.push("meter");
        return meter(40);
      },
      listOtelUsage: async () => {
        calls.push("ledger");
        return [];
      },
      emit: () => {},
    });
    assert.deepEqual(calls, ["meter", "ledger"]);
  });

  test("a throwing meter read degrades to meter-unavailable and still completes", async () => {
    const emitted: FitResult[] = [];
    const ok = await runUsageFitReport({
      now: () => NOW,
      readMeter: async () => {
        throw new Error("boom");
      },
      listOtelUsage: async () => [],
      emit: (f) => emitted.push(f),
    });
    assert.equal(ok, true);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].reason, "meter-unavailable");
    assert.equal(emitted[0].fitMicrosPerPercent, null);
  });

  test("the default meter read goes through the injected cached eligibility reader with the run clock", async () => {
    let seenNow = -1;
    const emitted: FitResult[] = [];
    await runUsageFitReport({
      now: () => NOW,
      readEligibility: async (n) => {
        seenNow = n;
        return eligibility({ percentLast7d: 40, weeklyResetAnchor: new Date(WINDOW_START).toISOString() });
      },
      listOtelUsage: async () => [row("a", NOW - 1, 4_000_000)],
      emit: (f) => emitted.push(f),
    });
    assert.equal(seenNow, NOW);
    assert.equal(emitted[0].fitMicrosPerPercent, 100_000);
  });

  test("a failing ledger read returns false without throwing", async () => {
    const ok = await runUsageFitReport({
      now: () => NOW,
      readMeter: async () => meter(40),
      listOtelUsage: async () => {
        throw new Error("redis down");
      },
    });
    assert.equal(ok, false);
  });
});

function eligibility(over: Record<string, unknown>, meterUnavailable = false): EligibilityReading {
  return {
    input: { usageSource: "oauth", percentLast7d: 10, weeklyResetAnchor: null, scopedWeekly: undefined, ...over },
    meterUnavailable,
  } as unknown as EligibilityReading;
}

describe("meterFromEligibility", () => {
  test("maps an oauth reading to utilization, window start and scoped limits", () => {
    const scopedWeekly = { Fable: { utilization: 5 } };
    const m = meterFromEligibility(
      eligibility({ percentLast7d: 33, weeklyResetAnchor: new Date(WINDOW_START).toISOString(), scopedWeekly }),
    );
    assert.deepEqual(m, { utilization: 33, windowStartMs: WINDOW_START, scopedWeekly });
  });

  test("meterUnavailable yields null", () => {
    assert.equal(meterFromEligibility(eligibility({}, true)), null);
  });

  test("a non-oauth usage source yields null", () => {
    assert.equal(meterFromEligibility(eligibility({ usageSource: "transcript" })), null);
  });

  test("a null weekly percent yields null", () => {
    assert.equal(meterFromEligibility(eligibility({ percentLast7d: null })), null);
  });

  test("a missing or unparseable reset anchor yields windowStartMs null", () => {
    assert.equal(meterFromEligibility(eligibility({ weeklyResetAnchor: null }))?.windowStartMs, null);
    assert.equal(meterFromEligibility(eligibility({ weeklyResetAnchor: "not-a-date" }))?.windowStartMs, null);
  });
});

describe("usageFitReportDue", () => {
  test("due before any run, not due inside the period after a run, due again at the period boundary", async () => {
    const cadence = { lastRunMs: null as number | null };
    assert.equal(usageFitReportDue(NOW, cadence), true);
    await runUsageFitReport({ now: () => NOW, cadence, readMeter: async () => null, listOtelUsage: async () => [], emit: () => {} });
    assert.equal(cadence.lastRunMs, NOW);
    assert.equal(usageFitReportDue(NOW + USAGE_FIT_REPORT_PERIOD_MS - 1, cadence), false);
    assert.equal(usageFitReportDue(NOW + USAGE_FIT_REPORT_PERIOD_MS, cadence), true);
  });

  test("checking the guard does not consume the period", () => {
    const cadence = { lastRunMs: null as number | null };
    usageFitReportDue(NOW, cadence);
    assert.equal(cadence.lastRunMs, null);
  });
});
