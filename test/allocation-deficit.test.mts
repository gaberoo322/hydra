/**
 * Allocation deficit (issue #6065, ADR-0048 Decisions 5-6): the one pure
 * `computeAllocation`, its impure assembler, `GET /api/allocation`,
 * `POST /api/allocation/turns`, and the Turn Snapshot passthrough that carries
 * the route's body.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";

const { computeAllocation, LEDGER_STALL_AFTER_MS } = await import("../src/allocation/deficit.ts");
const { emitTickUnmeteredAlert, UNMETERED_ALERT_AFTER_MS } = await import("../src/scheduler/tick-unmetered-alert.ts");
const { readAllocation } = await import("../src/allocation/snapshot.ts");
const { ORCHESTRATOR_LINE } = await import("../src/allocation/ledger.ts");
const { CLASS_STATS_MIN_SAMPLE, CLASS_STATS_WINDOW_MS } = await import("../src/autopilot/class-stats-math.ts");
const { DEFAULT_GITHUB_REPO } = await import("../src/github/repo-handle.ts");
const { createAllocationRouter } = await import("../src/api/allocation.ts");
const { AllocationSnapshotSchema } = await import("../src/schemas/allocation-query.ts");
const { PASSTHROUGH_COLLECTORS } = await import("../src/autopilot/turn-snapshot/passthrough.ts");

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const TARGET_REPO = "gaberoo322/csb";

let seq = 0;
const aid = (n: number) => `a${n.toString(16).padStart(16, "0")}`;

function event(agentId: string, micros: number, tsMs: number) {
  seq += 1;
  return {
    requestId: `req_${seq}`,
    tsMs,
    model: "claude-sonnet-4-5" as string | null,
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheCreation: 0,
    costUsdMicros: micros,
    agentId,
    parentAgentId: null as string | null,
  };
}

function record(agentId: string, line: string, extra: Record<string, unknown> = {}) {
  return {
    agentId,
    dispatchId: `branch-${agentId}`,
    class: line === ORCHESTRATOR_LINE ? "dev_orch" : "dev_target",
    anchorRepo: line === ORCHESTRATOR_LINE ? DEFAULT_GITHUB_REPO : TARGET_REPO,
    targetId: line === ORCHESTRATOR_LINE ? null : line,
    anchor: null as string | null,
    runId: "run1",
    stampedMs: NOW - 6 * DAY,
    ...extra,
  };
}

const file = (lines: Array<[string, number]>) => ({
  ok: true as const,
  allocation: { concurrencyCap: 8, lines: lines.map(([line, share]) => ({ line, share })) },
});
const registry = (targets: Array<[string, "onboarding" | "active" | "retired"]>) => ({
  ok: true as const,
  targets: targets.map(([id, lifecycle]) => ({ id, lifecycle })),
});

const ORCH = aid(1);
const CSB = aid(2);
const records = [record(ORCH, ORCHESTRATOR_LINE), record(CSB, "csb")];
const usage = (events: ReturnType<typeof event>[], recs = records, open: string[] = []) => ({
  ok: true as const,
  events,
  records: recs,
  openAgentIds: new Set(open),
});

const lineOf = (snap: ReturnType<typeof computeAllocation>, line: string) => {
  const found = snap.lines.find((l) => l.line === line);
  assert.ok(found, `line ${line} is listed`);
  return found;
};

describe("computeAllocation — expected share and deficit", () => {
  test("two active lines weighted 25/75 split a turn's usage 25/75 and an idle 0-weight line accrues no deficit", () => {
    const snap = computeAllocation({
      nowMs: NOW,
      allocation: file([[ORCHESTRATOR_LINE, 25], ["csb", 75], ["lab", 0]]),
      registry: registry([["csb", "active"], ["lab", "active"]]),
      usage: usage([event(ORCH, 100, NOW - 2 * DAY), event(CSB, 100, NOW - 2 * DAY)]),
      turns: [{ turnMs: NOW - 3 * DAY, lines: [ORCHESTRATOR_LINE, "csb", "lab"] }],
    });
    const orch = lineOf(snap, ORCHESTRATOR_LINE);
    const csb = lineOf(snap, "csb");
    const lab = lineOf(snap, "lab");
    assert.equal(orch.expectedMicros, 50);
    assert.equal(csb.expectedMicros, 150);
    assert.equal(orch.deficitMicros, -50);
    assert.equal(csb.deficitMicros, 50);
    assert.equal(orch.deficitMicros + csb.deficitMicros, 0);
    assert.equal(lab.active, false);
    assert.equal(lab.expectedMicros, 0);
    assert.equal(lab.deficitMicros, 0);
    assert.equal(lab.normalizedDeficit, 0);
  });

  test("a line absent from three days of records and then active has the deficit its active turns alone give", () => {
    const common = {
      nowMs: NOW,
      allocation: file([[ORCHESTRATOR_LINE, 50], ["csb", 50]]),
      registry: registry([["csb", "active"]]),
      usage: usage([
        event(CSB, 700, NOW - 5 * DAY), // csb drains while idle: not part of any turn it was active in
        event(ORCH, 300, NOW - 5 * DAY),
        event(ORCH, 100, NOW - 2 * DAY),
        event(CSB, 20, NOW - 2 * DAY),
      ]),
    };
    const activeTurns = [{ turnMs: NOW - 3 * DAY, lines: [ORCHESTRATOR_LINE, "csb"] }];
    const withIdleHistory = computeAllocation({
      ...common,
      turns: [
        { turnMs: NOW - 6 * DAY, lines: [ORCHESTRATOR_LINE] },
        { turnMs: NOW - 4 * DAY, lines: [ORCHESTRATOR_LINE] },
        ...activeTurns,
      ],
    });
    const activeOnly = computeAllocation({ ...common, turns: activeTurns });
    const idle = lineOf(withIdleHistory, "csb");
    const alone = lineOf(activeOnly, "csb");
    assert.equal(alone.deficitMicros, 40, "120 split 60/60 against 20 charged");
    assert.equal(idle.deficitMicros, alone.deficitMicros);
    assert.equal(idle.expectedMicros, alone.expectedMicros);
    assert.equal(idle.actualMicros, 720, "the idle-time drain still counts toward the 7-day charge");
  });

  test("a recorded 0% line and a recorded onboarding Target are never active", () => {
    const snap = computeAllocation({
      nowMs: NOW,
      allocation: file([[ORCHESTRATOR_LINE, 90], ["fresh", 10], ["zero", 0]]),
      registry: registry([["fresh", "onboarding"], ["zero", "active"]]),
      usage: usage([event(ORCH, 100, NOW - DAY)]),
      turns: [{ turnMs: NOW - 2 * DAY, lines: [ORCHESTRATOR_LINE, "fresh", "zero"] }],
    });
    assert.equal(lineOf(snap, "fresh").active, false);
    assert.equal(lineOf(snap, "zero").active, false);
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).active, true);
    assert.equal(lineOf(snap, "fresh").expectedMicros, 0);
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).expectedMicros, 100);
  });

  test("the in-flight top-up lands in the last interval", () => {
    const peers = Array.from({ length: CLASS_STATS_MIN_SAMPLE }, (_, i) => aid(100 + i));
    const open = aid(99);
    const recs = [
      ...peers.map((p) => record(p, ORCHESTRATOR_LINE, { stampedMs: NOW - 2 * DAY })),
      record(open, ORCHESTRATOR_LINE, { stampedMs: NOW - LEDGER_STALL_AFTER_MS / 2 }),
      record(CSB, "csb"),
    ];
    const events = peers.map((p) => event(p, 1000, NOW - 2 * DAY));
    const turns = [
      { turnMs: NOW - 3 * DAY, lines: [ORCHESTRATOR_LINE] },
      { turnMs: NOW - 60 * 60 * 1000, lines: [ORCHESTRATOR_LINE, "csb"] },
    ];
    const common = { nowMs: NOW, allocation: file([[ORCHESTRATOR_LINE, 50], ["csb", 50]]), registry: registry([["csb", "active"]]), turns };
    const withOpen = computeAllocation({ ...common, usage: usage(events, recs, [open]) });
    const withoutOpen = computeAllocation({ ...common, usage: usage(events, recs, []) });
    assert.equal(lineOf(withOpen, ORCHESTRATOR_LINE).deficitMicros, -500, "median 1000 charged to orch, split 50/50 in the last interval");
    assert.equal(lineOf(withOpen, "csb").deficitMicros, 500);
    assert.equal(lineOf(withoutOpen, ORCHESTRATOR_LINE).deficitMicros, 0);
  });
});

describe("computeAllocation — degraded inputs", () => {
  const base = {
    nowMs: NOW,
    allocation: file([[ORCHESTRATOR_LINE, 100]]),
    registry: registry([]),
    turns: [{ turnMs: NOW - DAY, lines: [ORCHESTRATOR_LINE] }],
  };

  test("an empty usage window gives metered false, reason ledger-empty, and every line at its set share with zeros", () => {
    const snap = computeAllocation({ ...base, usage: usage([]) });
    assert.equal(snap.metered, false);
    assert.equal(snap.unmeteredReason, "ledger-empty");
    assert.equal(snap.lastUsageMs, null);
    const orch = lineOf(snap, ORCHESTRATOR_LINE);
    assert.deepEqual([orch.setShare, orch.actualMicros, orch.expectedMicros, orch.deficitMicros, orch.normalizedDeficit], [100, 0, 0, 0, 0]);
  });

  test("open dispatches count as in flight while the ledger is empty, with deficit and expected still 0", () => {
    const snap = computeAllocation({ ...base, usage: usage([], records, [ORCH]) });
    assert.equal(snap.unmeteredReason, "ledger-empty");
    const orch = lineOf(snap, ORCHESTRATOR_LINE);
    assert.deepEqual([orch.inFlight, orch.expectedMicros, orch.deficitMicros], [1, 0, 0]);
  });

  test("an unreadable ledger is not metered and does not throw", () => {
    const snap = computeAllocation({ ...base, usage: { ok: false } });
    assert.equal(snap.unmeteredReason, "ledger-unreadable");
    assert.equal(snap.metered, false);
  });

  test("an unreadable registry is not metered", () => {
    const snap = computeAllocation({ ...base, registry: { ok: false }, usage: usage([event(ORCH, 5, NOW - 1000)]) });
    assert.equal(snap.unmeteredReason, "registry-unreadable");
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).active, false);
  });

  test("a failed allocation load gives metered false, reason allocation-invalid and no lines", () => {
    const snap = computeAllocation({ ...base, allocation: { ok: false, code: "allocation-invalid", errors: ["x"] }, usage: usage([]) });
    assert.equal(snap.metered, false);
    assert.equal(snap.unmeteredReason, "allocation-invalid");
    assert.deepEqual(snap.lines, []);
    assert.equal(snap.concurrencyCap, null);
  });

  test("every Target the file omits is listed at share 0 unless retired", () => {
    const snap = computeAllocation({
      ...base,
      registry: registry([["beta", "onboarding"], ["alpha", "active"], ["gone", "retired"]]),
      usage: usage([event(ORCH, 5, NOW - 1000)]),
    });
    assert.deepEqual(snap.lines.map((l) => [l.line, l.setShare]), [[ORCHESTRATOR_LINE, 100], ["alpha", 0], ["beta", 0]]);
  });

  test("windowMs reports CLASS_STATS_WINDOW_MS", () => {
    const snap = computeAllocation({ ...base, usage: usage([event(ORCH, 5, NOW - 1000)]) });
    assert.equal(snap.windowMs, CLASS_STATS_WINDOW_MS);
  });

  test("the window is [nowMs - window, nowMs): an event at the lower edge counts, one before it and one at nowMs do not", () => {
    const snap = computeAllocation({
      nowMs: NOW,
      allocation: file([[ORCHESTRATOR_LINE, 50], ["csb", 50]]),
      registry: registry([["csb", "active"]]),
      usage: usage([
        event(ORCH, 10, NOW - CLASS_STATS_WINDOW_MS),
        event(ORCH, 1000, NOW - CLASS_STATS_WINDOW_MS - 1),
        event(ORCH, 2000, NOW),
      ]),
      // The seed record sits before the window start and still governs its first interval.
      turns: [{ turnMs: NOW - CLASS_STATS_WINDOW_MS - DAY, lines: [ORCHESTRATOR_LINE, "csb"] }],
    });
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).expectedMicros, 5);
    assert.equal(lineOf(snap, "csb").expectedMicros, 5);
  });

  test("usage before the first recorded turn contributes nothing", () => {
    const snap = computeAllocation({
      nowMs: NOW,
      allocation: file([[ORCHESTRATOR_LINE, 50], ["csb", 50]]),
      registry: registry([["csb", "active"]]),
      usage: usage([event(ORCH, 100, NOW - 3 * DAY)]),
      turns: [{ turnMs: NOW - DAY, lines: [ORCHESTRATOR_LINE, "csb"] }],
    });
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).expectedMicros, 0);
  });
});

describe("computeAllocation — stalled ledger", () => {
  const stallBase = {
    nowMs: NOW,
    allocation: file([[ORCHESTRATOR_LINE, 100]]),
    registry: registry([]),
    turns: [{ turnMs: NOW - DAY, lines: [ORCHESTRATOR_LINE] }],
  };
  const lastEventMs = NOW - 3 * 60 * 60 * 1000;
  const events = () => [event(ORCH, 100, lastEventMs)];

  test("a dispatch recorded after the newest usage event and a full grace period ago reads as ledger-stalled", () => {
    const stalled = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: NOW - LEDGER_STALL_AFTER_MS });
    const snap = computeAllocation({ ...stallBase, usage: usage(events(), [stalled], [ORCH]) });
    assert.equal(snap.metered, false);
    assert.equal(snap.unmeteredReason, "ledger-stalled");
    assert.equal(snap.lastUsageMs, lastEventMs);
    const orch = lineOf(snap, ORCHESTRATOR_LINE);
    assert.deepEqual([orch.expectedMicros, orch.actualMicros, orch.deficitMicros, orch.inFlight], [0, 0, 0, 1]);
    AllocationSnapshotSchema.parse(snap);
  });

  test("old usage with no newer dispatch stays metered", () => {
    const older = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: lastEventMs - DAY });
    const snap = computeAllocation({ ...stallBase, usage: usage(events(), [older]) });
    assert.equal(snap.metered, true);
    assert.equal(snap.unmeteredReason, null);
  });

  test("a dispatch newer than the newest event but inside the grace period stays metered", () => {
    const fresh = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: NOW - LEDGER_STALL_AFTER_MS + 1 });
    const snap = computeAllocation({ ...stallBase, usage: usage(events(), [fresh]) });
    assert.equal(snap.metered, true);
  });

  test("a usage event newer than the dispatch restores metered", () => {
    const stalled = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: NOW - 2 * 60 * 60 * 1000 });
    const recovered = [...events(), event(ORCH, 100, NOW - 60 * 1000)];
    const snap = computeAllocation({ ...stallBase, usage: usage(recovered, [stalled]) });
    assert.equal(snap.metered, true);
  });

  test("an empty window with newer dispatches stays ledger-empty", () => {
    const stalled = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: NOW - 2 * 60 * 60 * 1000 });
    const snap = computeAllocation({ ...stallBase, usage: usage([], [stalled]) });
    assert.equal(snap.unmeteredReason, "ledger-empty");
  });

  test("a stalled ledger whose window still holds events opens an episode and alerts once past the alert threshold", async () => {
    const stalled = record(ORCH, ORCHESTRATOR_LINE, { stampedMs: NOW - LEDGER_STALL_AFTER_MS });
    const published: any[] = [];
    let episode: { sinceMs: number; alerted: boolean } | null = null;
    let clock = NOW;
    const readDeps = fakeDeps({
      now: () => clock,
      loadAllocation: () => file([[ORCHESTRATOR_LINE, 100]]),
      loadRegistry: () => ({ ok: true as const, targets: [] }),
      listOtelUsage: async () => events(),
      listDispatchAgents: async () => [stalled],
      listActiveLineTurns: async () => [{ turnMs: NOW - DAY, lines: [ORCHESTRATOR_LINE] }],
    });
    const tickDeps = {
      now: () => clock,
      readAllocation: () => readAllocation(readDeps),
      episode: {
        get: async () => episode,
        open: async (sinceMs: number) => void (episode = { sinceMs, alerted: false }),
        markAlerted: async () => void (episode!.alerted = true),
        close: async () => void (episode = null),
      },
    };
    const bus = { publish: async (_s: string, e: unknown) => void published.push(e) };
    await emitTickUnmeteredAlert(bus, tickDeps);
    assert.equal(episode !== null, true);
    assert.equal(published.length, 0);
    clock = NOW + UNMETERED_ALERT_AFTER_MS + 1;
    await emitTickUnmeteredAlert(bus, tickDeps);
    assert.equal(published.length, 1);
    assert.equal(published[0].payload.reason, "ledger-stalled");
  });
});

function fakeDeps(over: Record<string, unknown> = {}) {
  return {
    now: () => NOW,
    loadAllocation: () => file([[ORCHESTRATOR_LINE, 25], ["csb", 75]]),
    loadRegistry: () => ({ ok: true as const, targets: [{ id: "csb", lifecycle: "active" as const }] }),
    listOtelUsage: async () => [event(ORCH, 100, NOW - 2 * DAY), event(CSB, 100, NOW - 2 * DAY)],
    listDispatchAgents: async () => records,
    listActiveSubagentDispatches: async () => [],
    listActiveLineTurns: async () => [{ turnMs: NOW - 3 * DAY, lines: [ORCHESTRATOR_LINE, "csb"] }],
    listSlotWaits: async () => [],
    ...over,
  } as never;
}

describe("computeAllocation — slot-wait percentiles", () => {
  const waitBase = {
    nowMs: NOW,
    allocation: file([[ORCHESTRATOR_LINE, 50], ["csb", 50]]),
    registry: registry([["csb", "active"]]),
    usage: usage([]),
    turns: [],
  };

  test("a line's slot-wait p50 and p95 are nearest-rank over its in-window samples; a line with none reads null", () => {
    const waits = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((waitMs, i) => ({ turnMs: NOW - DAY - i, line: ORCHESTRATOR_LINE, waitMs }));
    const snap = computeAllocation({ ...waitBase, slotWaits: waits });
    const orch = lineOf(snap, ORCHESTRATOR_LINE);
    assert.deepEqual([orch.slotWaitP50Ms, orch.slotWaitP95Ms], [500, 1000]);
    const csb = lineOf(snap, "csb");
    assert.deepEqual([csb.slotWaitP50Ms, csb.slotWaitP95Ms], [null, null]);
  });

  test("a sample outside the 7-day window is ignored", () => {
    const snap = computeAllocation({
      ...waitBase,
      slotWaits: [{ turnMs: NOW - CLASS_STATS_WINDOW_MS - 1, line: ORCHESTRATOR_LINE, waitMs: 9000 }],
    });
    assert.equal(lineOf(snap, ORCHESTRATOR_LINE).slotWaitP50Ms, null);
  });
});

describe("readAllocation — the assembler", () => {
  test("a throwing slot-wait read leaves the percentiles null and the object schema-valid", async () => {
    const snap = await readAllocation(
      fakeDeps({
        listSlotWaits: async () => {
          throw new Error("redis down");
        },
      }),
    );
    assert.equal(snap.lines.every((l) => l.slotWaitP50Ms === null), true);
    AllocationSnapshotSchema.parse(snap);
  });

  test("a throwing usage read gives metered false with reason ledger-unreadable and no exception", async () => {
    const snap = await readAllocation(
      fakeDeps({
        listOtelUsage: async () => {
          throw new Error("redis down");
        },
      }),
    );
    assert.equal(snap.metered, false);
    assert.equal(snap.unmeteredReason, "ledger-unreadable");
  });

  test("a throwing allocation load gives metered false", async () => {
    const snap = await readAllocation(
      fakeDeps({
        loadAllocation: () => {
          throw new Error("disk");
        },
      }),
    );
    assert.equal(snap.metered, false);
    assert.equal(snap.unmeteredReason, "allocation-invalid");
  });

  test("the newest turn record older than 8 days still seeds the window's first interval", async () => {
    const seed = { turnMs: NOW - 8.5 * DAY, lines: [ORCHESTRATOR_LINE, "csb"] };
    const snap = await readAllocation(
      fakeDeps({ listActiveLineTurns: async (sinceMs: number, untilMs: number) => [seed].filter((t) => t.turnMs >= sinceMs && t.turnMs < untilMs) }),
    );
    assert.equal(snap.lines.find((l) => l.line === "csb")?.expectedMicros, 150);
  });

  test("a healthy read is metered and validates against the strict response schema", async () => {
    const snap = await readAllocation(fakeDeps());
    assert.equal(snap.metered, true);
    assert.equal(AllocationSnapshotSchema.safeParse(snap).success, true);
  });
});

async function withServer<T>(router: express.Router, fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  } finally {
    server.close();
  }
}

describe("allocation routes and snapshot", () => {
  test("the route and the Turn Snapshot return byte-identical allocation objects for the same inputs", async () => {
    const router = createAllocationRouter({ deps: fakeDeps() });
    await withServer(router, async (base) => {
      const body = await (await fetch(`${base}/allocation`)).text();
      const hydra = { get: async () => ({ kind: "ok" as const, body }) };
      const out = await PASSTHROUGH_COLLECTORS.allocation.collect({ hydra } as never);
      assert.equal(out.value.ok, true);
      assert.equal(JSON.stringify(out.value.ok ? out.value.value : null), body);
    });
  });

  test("the snapshot degrades, never carries, a body that fails the strict schema", async () => {
    const hydra = { get: async () => ({ kind: "ok" as const, body: JSON.stringify({ metered: true }) }) };
    const out = await PASSTHROUGH_COLLECTORS.allocation.collect({ hydra } as never);
    assert.equal(out.value.ok, false);
  });

  test("GET answers 200 with a degraded object when the allocation file is unusable", async () => {
    const router = createAllocationRouter({ deps: fakeDeps({ loadAllocation: () => ({ ok: false, code: "allocation-invalid", errors: ["x"] }) }) });
    await withServer(router, async (base) => {
      const res = await fetch(`${base}/allocation`);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).metered, false);
    });
  });

  test("POST /allocation/turns rejects a malformed slotWaits sample with 400", async () => {
    await withServer(createAllocationRouter({ deps: fakeDeps() }), async (base) => {
      for (const slotWaits of [[{ line: "orchestrator", waitMs: -1 }], [{ line: "orchestrator" }], [{ line: "Bad Line", waitMs: 5 }]]) {
        const res = await fetch(`${base}/allocation/turns`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ activeLines: [], slotWaits }),
        });
        assert.equal(res.status, 400, JSON.stringify(slotWaits));
      }
    });
  });

  test("POST /allocation/turns rejects a bad body with 400 schema-validation-failed", async () => {
    await withServer(createAllocationRouter({ deps: fakeDeps() }), async (base) => {
      for (const body of [{ activeLines: ["Not A Slug"] }, { activeLines: "orchestrator" }, { activeLines: [], extra: 1 }]) {
        const res = await fetch(`${base}/allocation/turns`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal((await res.json()).code, "schema-validation-failed");
      }
    });
  });
});
