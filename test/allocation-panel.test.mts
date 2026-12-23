/**
 * Allocation panel (issue #6069, ADR-0048 Decision 6): the display model the
 * Health panel and Builder Health's tile render, and the more-than-1-hour
 * unmetered alert. The dashboard ships no JSX test runner, so the panel's
 * behaviour is driven through its pure model.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { allocationView, orchestratorLineTile, trustPayload, UNKNOWN_VALUE } from "../dashboard/src/lib/allocation-view.ts";
import { ORCHESTRATOR_LINE } from "../src/allocation/ledger.ts";
import { NOTIFICATION_EVENT_TYPES as E } from "../src/event-bus-vocabulary.ts";
import { logger } from "../src/logger.ts";
import { formatAlertMessage } from "../src/notification/alert-grammar.ts";
import { resolveAlert, resolveDisposition, rowOf } from "../src/operator-channel/page-list.ts";
import type { UnmeteredEpisode } from "../src/redis/allocation.ts";
import { emitTickUnmeteredAlert, UNMETERED_ALERT_AFTER_MS } from "../src/scheduler/tick-unmetered-alert.ts";
import {
  AllocationSnapshotSchema,
  UNMETERED_REASONS,
  type AllocationLineState,
  type AllocationSnapshot,
} from "../src/schemas/allocation-query.ts";

const NOW = 1_800_000_000_000;

const line = (over: Partial<AllocationLineState> & { line: string }): AllocationLineState => ({
  setShare: 0,
  lifecycle: "active",
  active: false,
  expectedMicros: 0,
  actualMicros: 0,
  actualShare: 0,
  deficitMicros: 0,
  normalizedDeficit: 0,
  inFlight: 0,
  slotWaitP50Ms: null,
  slotWaitP95Ms: null,
  paused: false,
  ...over,
});

const { paused: _none, ...orchestrator } = line({
  line: ORCHESTRATOR_LINE,
  setShare: 25,
  lifecycle: null,
  active: true,
  expectedMicros: 250_000_000,
  actualMicros: 400_000_000,
  actualShare: 0.4,
  deficitMicros: -150_000_000,
  normalizedDeficit: -0.6,
  inFlight: 3,
  slotWaitP50Ms: 42_000,
  slotWaitP95Ms: 1_260_000,
});

const METERED: AllocationSnapshot = AllocationSnapshotSchema.parse({
  asOfMs: NOW,
  windowMs: 7 * 24 * 60 * 60 * 1000,
  metered: true,
  unmeteredReason: null,
  lastUsageMs: NOW - 1000,
  unmeteredSinceMs: null,
  concurrencyCap: 8,
  lines: [
    orchestrator,
    line({
      line: "acme",
      setShare: 75,
      paused: true,
      expectedMicros: 750_000_000,
      actualMicros: 600_000_000,
      actualShare: 0.6,
      normalizedDeficit: 0.2,
      inFlight: 2,
    }),
    line({ line: "globex", lifecycle: "active" }),
    line({ line: "initech", lifecycle: "onboarding", paused: null }),
  ],
  overhead: { totalMicros: 250_000_000, byReason: {}, byTarget: { globex: 1_000_000, acme: 2_500_000, idle: 0 } },
  nonAnthropic: { micros: 0, requests: 0 },
});

/** The object the server sends while unmetered: every measured field is zero. */
const UNMETERED: AllocationSnapshot = {
  ...METERED,
  metered: false,
  unmeteredReason: "ledger-empty",
  lastUsageMs: null,
  lines: METERED.lines.map((l) => ({ ...l, expectedMicros: 0, actualMicros: 0, actualShare: 0, normalizedDeficit: 0 })),
  overhead: { totalMicros: 0, byReason: {}, byTarget: {} },
};

function viewOf(data: AllocationSnapshot) {
  const view = allocationView(data);
  assert.ok(view);
  return view;
}
const rowNamed = (data: AllocationSnapshot, name: string) => {
  const row = viewOf(data).rows.find((r) => r.line === name);
  assert.ok(row);
  return row;
};

describe("allocationView — metered", () => {
  test("every payload line is a row, in payload order", () => {
    assert.deepEqual(viewOf(METERED).rows.map((r) => r.line), METERED.lines.map((l) => l.line));
  });

  test("a row shows the server's shares, cost, deficit, in-flight count and slot wait", () => {
    const { set, actual, cost, deficit, inFlight, slotWait } = rowNamed(METERED, ORCHESTRATOR_LINE);
    assert.deepEqual(
      { set, actual, cost, deficit, inFlight, slotWait },
      { set: "25%", actual: "40%", cost: "$400.00", deficit: "60% over", inFlight: "3", slotWait: "42s / 21m" },
    );
  });

  test("a positive deficit reads as under-served", () => {
    assert.equal(rowNamed(METERED, "acme").deficit, "20% under");
  });

  test("the deficit is the server's figure even when the other fields disagree with it", () => {
    const lines = [{ ...orchestrator, normalizedDeficit: 0.33 }];
    assert.equal(rowNamed({ ...METERED, lines }, ORCHESTRATOR_LINE).deficit, "33% under");
  });

  test("a line nothing was expected of has an unknown deficit, not 0%", () => {
    assert.equal(rowNamed(METERED, "globex").deficit, UNKNOWN_VALUE);
  });

  test("null slot-wait percentiles are unknown", () => {
    assert.equal(rowNamed(METERED, "acme").slotWait, UNKNOWN_VALUE);
  });

  test("an active Target at 0% is Mothballed and an onboarding one is not", () => {
    assert.deepEqual([rowNamed(METERED, "globex").lifecycle, rowNamed(METERED, "initech").lifecycle], ["Mothballed", "onboarding"]);
  });

  for (const setShare of [75, 0]) {
    test(`a Target at ${setShare}% whose lifecycle could not be read is unknown`, () => {
      const lines = [line({ line: "acme", setShare, lifecycle: null })];
      assert.equal(rowNamed({ ...METERED, lines }, "acme").lifecycle, "unknown");
    });
  }

  test("the orchestrator line, which has no lifecycle, is always on", () => {
    assert.equal(rowNamed(METERED, ORCHESTRATOR_LINE).lifecycle, "always on");
  });

  test("a share above zero that would round to 0% reads <1%", () => {
    const lines = [{ ...orchestrator, actualShare: 0.004 }];
    assert.equal(rowNamed({ ...METERED, lines }, ORCHESTRATOR_LINE).actual, "<1%");
  });

  test("a charged payload has no reason to withhold the actual shares", () => {
    assert.equal(viewOf(METERED).noActual, null);
  });

  test("the pause flag keeps paused, not paused, unread and not-applicable apart", () => {
    assert.deepEqual(viewOf(METERED).rows.map((r) => r.paused), [undefined, true, false, null]);
  });

  test("cap occupancy sums the lines' in-flight dispatches", () => {
    const view = viewOf(METERED);
    assert.deepEqual([view.inFlightTotal, view.concurrencyCap], [5, 8]);
  });

  test("overhead is a share of lines plus overhead, broken down by Target largest first", () => {
    assert.deepEqual(viewOf(METERED).overhead, {
      cost: "$250.00",
      share: "20%",
      byTarget: [{ target: "acme", cost: "$2.50" }, { target: "globex", cost: "$1.00" }],
    });
  });
});

/** Metered, but every charge so far is overhead: each line's share is 0 of nothing. */
const OVERHEAD_ONLY: AllocationSnapshot = { ...UNMETERED, metered: true, unmeteredReason: null, overhead: METERED.overhead };

describe("allocationView — metered with no line charged", () => {
  test("no line has an actual share and the bar says why", () => {
    const view = viewOf(OVERHEAD_ONLY);
    assert.deepEqual(view.rows.map((r) => [r.actual, r.actualShare]), view.rows.map(() => [UNKNOWN_VALUE, null]));
    assert.equal(view.noActual, "no charged usage yet");
  });

  test("overhead is still measured", () => {
    assert.deepEqual([viewOf(OVERHEAD_ONLY).overhead.cost, viewOf(OVERHEAD_ONLY).overhead.share], ["$250.00", "100%"]);
  });
});

describe("allocationView — in-flight counts whose read failed", () => {
  const unread: AllocationSnapshot = { ...METERED, inFlightKnown: false, lines: METERED.lines.map((l) => ({ ...l, inFlight: 0 })) };

  test("the counts and the slots in use are unknown, not zero", () => {
    assert.equal(rowNamed(unread, ORCHESTRATOR_LINE).inFlight, UNKNOWN_VALUE);
    assert.equal(viewOf(unread).inFlightTotal, null);
  });
});

describe("allocationView — unmetered", () => {
  test("actual, cost and deficit are unknown while set shares and in-flight counts stay", () => {
    const { set, actual, actualShare, cost, deficit, inFlight } = rowNamed(UNMETERED, ORCHESTRATOR_LINE);
    assert.deepEqual(
      { set, actual, actualShare, cost, deficit, inFlight },
      { set: "25%", actual: UNKNOWN_VALUE, actualShare: null, cost: UNKNOWN_VALUE, deficit: UNKNOWN_VALUE, inFlight: "3" },
    );
  });

  test("overhead is unknown", () => {
    assert.deepEqual(viewOf(UNMETERED).overhead, { cost: UNKNOWN_VALUE, share: UNKNOWN_VALUE, byTarget: [] });
  });

  test("the recorded start is shown", () => {
    assert.equal(viewOf({ ...UNMETERED, unmeteredSinceMs: NOW - 5000 }).unmeteredSince, new Date(NOW - 5000).toISOString());
  });

  test("with no recorded start none is invented, even when a last usage time is known", () => {
    assert.equal(viewOf({ ...UNMETERED, unmeteredReason: "registry-unreadable", lastUsageMs: NOW, unmeteredSinceMs: null }).unmeteredSince, null);
  });

  for (const unmeteredReason of UNMETERED_REASONS) {
    test(`the cause ${unmeteredReason} has its own words`, () => {
      const others = UNMETERED_REASONS.filter((r) => r !== unmeteredReason).map((r) => viewOf({ ...UNMETERED, unmeteredReason: r }).reason);
      const { reason } = viewOf({ ...UNMETERED, unmeteredReason });
      assert.ok(reason);
      assert.equal(others.includes(reason), false);
    });
  }
});

describe("trustPayload — what the shared trust seam sees", () => {
  test("a metered payload is proven and carries its as-of", () => {
    assert.deepEqual(trustPayload(METERED), { generatedAt: new Date(NOW).toISOString(), sourcesOk: true });
  });

  test("an unmetered payload is unproven", () => {
    assert.equal(trustPayload(UNMETERED)?.sourcesOk, false);
  });

  test("a malformed payload is unproven and has no view", () => {
    const malformed = { asOfMs: NOW, metered: true } as never;
    assert.equal(allocationView(malformed), null);
    assert.equal(trustPayload(malformed)?.sourcesOk, false);
  });

  test("no payload stays no payload", () => {
    assert.equal(trustPayload(null), null);
  });
});

describe("orchestratorLineTile — Builder Health's actual vs set", () => {
  test("metered shows the actual share against the set share", () => {
    assert.deepEqual(orchestratorLineTile(METERED), { value: "40%", sub: "set 25% · 7d" });
  });

  test("unmetered shows no actual and says why", () => {
    assert.deepEqual(orchestratorLineTile(UNMETERED), { value: UNKNOWN_VALUE, sub: "unmetered · set 25%" });
  });

  test("metered with no line charged shows no actual and says why", () => {
    assert.deepEqual(orchestratorLineTile(OVERHEAD_ONLY), { value: UNKNOWN_VALUE, sub: "no charged usage yet · set 25%" });
  });

  test("no payload is unavailable, never 0%", () => {
    assert.deepEqual(orchestratorLineTile(null), { value: UNKNOWN_VALUE, sub: "unavailable" });
  });
});

describe("emitTickUnmeteredAlert — one alert past 1 hour", () => {
  /** An episode store over one variable, a bus that records, and a movable clock. */
  function harness(over: { publish?: () => Promise<unknown> } = {}) {
    const state = { metered: false, nowMs: NOW, episode: null as UnmeteredEpisode | null, published: [] as any[] };
    const bus = {
      publish: async (_stream: string, event: unknown) => {
        if (over.publish) await over.publish();
        state.published.push(event);
      },
    };
    const deps = {
      now: () => state.nowMs,
      readAllocation: async () => ({ metered: state.metered, unmeteredReason: state.metered ? null : ("ledger-empty" as const) }),
      episode: {
        get: async () => state.episode,
        open: async (sinceMs: number) => void (state.episode = { sinceMs, alerted: false }),
        markAlerted: async () => void (state.episode!.alerted = true),
        close: async () => void (state.episode = null),
      },
    };
    const tickAt = async (offsetMs: number) => {
      state.nowMs = NOW + offsetMs;
      await emitTickUnmeteredAlert(bus, deps);
    };
    return { state, tickAt, bus, deps };
  }

  test("the first unmetered tick records the start", async () => {
    const h = harness();
    await h.tickAt(0);
    assert.deepEqual(h.state.episode, { sinceMs: NOW, alerted: false });
  });

  test("exactly 1 hour unmetered raises nothing", async () => {
    const h = harness();
    await h.tickAt(0);
    await h.tickAt(UNMETERED_ALERT_AFTER_MS);
    assert.deepEqual(h.state.published, []);
  });

  test("past 1 hour raises the alert with its cause and start", async () => {
    const h = harness();
    await h.tickAt(0);
    await h.tickAt(UNMETERED_ALERT_AFTER_MS + 1);
    assert.deepEqual(
      h.state.published.map((e) => [e.type, e.payload.reason, e.payload.since]),
      [[E.ALLOCATION_UNMETERED, "ledger-empty", NOW]],
    );
  });

  test("a continuing episode is not alerted twice", async () => {
    const h = harness();
    await h.tickAt(0);
    await h.tickAt(UNMETERED_ALERT_AFTER_MS + 1);
    await h.tickAt(2 * UNMETERED_ALERT_AFTER_MS);
    assert.equal(h.state.published.length, 1);
  });

  test("a metered tick ends the episode, so the next one gets its own hour", async () => {
    const h = harness();
    await h.tickAt(0);
    h.state.metered = true;
    await h.tickAt(1000);
    assert.equal(h.state.episode, null);
    h.state.metered = false;
    await h.tickAt(2000);
    await h.tickAt(UNMETERED_ALERT_AFTER_MS + 1500);
    assert.deepEqual(h.state.published, []);
  });

  test("a failed publish is logged and retried on the next tick", async (t) => {
    const logged = t.mock.method(logger, "error", () => {});
    let fail = true;
    const h = harness({
      publish: async () => {
        if (fail) throw new Error("bus down");
      },
    });
    await h.tickAt(0);
    await h.tickAt(UNMETERED_ALERT_AFTER_MS + 1);
    assert.equal(logged.mock.callCount(), 1);
    fail = false;
    await h.tickAt(UNMETERED_ALERT_AFTER_MS + 2);
    assert.equal(h.state.published.length, 1);
  });

  test("a bus without publish records nothing", async () => {
    const h = harness();
    await emitTickUnmeteredAlert({}, h.deps);
    assert.equal(h.state.episode, null);
  });

  test("the event raises a dashboard warning and never a page", () => {
    const row = rowOf(E.ALLOCATION_UNMETERED);
    assert.ok(row);
    assert.deepEqual([resolveAlert(row), row.alertSeverity, resolveDisposition(row)], [true, "warning", "brief"]);
  });

  test("the alert message states the cause and how long", () => {
    const message = formatAlertMessage({
      type: E.ALLOCATION_UNMETERED,
      payload: { reason: "ledger-empty", durationMs: 2 * UNMETERED_ALERT_AFTER_MS },
    });
    assert.match(message, /ledger-empty/);
    assert.match(message, /2h/);
  });
});
