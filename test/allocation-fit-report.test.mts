import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeFit, fitWindowStartMs, FIT_WINDOW_MS, type FitMeter } from "../src/allocation/fit-report.ts";
import { runUsageFitReport } from "../src/scheduler/chores/usage-fit-report.ts";
import type { ApiRequestRow } from "../src/schemas/otel.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const RESET = new Date(NOW + 2 * 24 * 60 * 60 * 1000).toISOString();
const WINDOW_START = Date.parse(RESET) - FIT_WINDOW_MS;

function row(id: string, tsMs: number, costUsdMicros: number, model: string | null = "claude-opus-5-5"): ApiRequestRow {
  return { requestId: id, tsMs, model, input: 1, output: 1, cacheRead: 0, cacheCreation: 0, costUsdMicros, agentId: null, parentAgentId: null };
}

function meter(utilization: number, extra: Partial<FitMeter> = {}): FitMeter {
  return { sevenDay: { utilization, resetsAt: RESET }, ...extra };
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

  test("a meter with no parseable reset time yields reason window-unknown", () => {
    const m: FitMeter = { sevenDay: { utilization: 40, resetsAt: null } };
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
    const m = meter(80, { scopedWeekly: { Fable: { utilization: 20, resetsAt: RESET } } });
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

  test("makes no write: only the ledger read and the meter read are touched", async () => {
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
    });
    assert.deepEqual(calls, ["meter", "ledger"]);
  });

  test("a throwing meter read degrades to meter-unavailable and still completes", async () => {
    const ok = await runUsageFitReport({
      now: () => NOW,
      readMeter: async () => {
        throw new Error("boom");
      },
      listOtelUsage: async () => [],
    });
    assert.equal(ok, true);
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
