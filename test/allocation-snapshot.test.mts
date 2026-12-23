/**
 * Allocation assembler — which dispatch rows count as in flight (issue #6176),
 * the per-line pause flag and the unmetered start (issue #6069, ADR-0048 Decision 6). Runs `readAllocation` over injected deps only.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

const { readAllocation } = await import("../src/allocation/snapshot.ts");
const { AllocationSnapshotSchema } = await import("../src/schemas/allocation-query.ts");
const { ORCHESTRATOR_LINE } = await import("../src/allocation/ledger.ts");
const { CLASS_STATS_MIN_SAMPLE } = await import("../src/autopilot/class-stats-math.ts");
const { WATCHDOG_SUBAGENT_SHIELD_CEILING_S, WATCHDOG_WEDGE_KILL_THRESHOLD_S } = await import("../src/autopilot/stale-thresholds.ts");
const { DEFAULT_GITHUB_REPO } = await import("../src/github/repo-handle.ts");
const { logger } = await import("../src/logger.ts");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const HOUR = 60 * 60 * 1000;
const LIVE_PID = 111;
const DEAD_PID = 222;
/** What a completed dispatch cost here, so an in-flight one is charged this median instead of its actual. */
const MEDIAN = 1000;
const ACTUAL = 10;

const aid = (n: number) => `a${n.toString(16).padStart(16, "0")}`;
const SUBJECT = aid(500);
const OTHER = aid(501);

const event = (agentId: string, micros: number) => ({
  requestId: `req_${agentId}`,
  tsMs: NOW - HOUR,
  model: null,
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheCreation: 0,
  costUsdMicros: micros,
  agentId,
  parentAgentId: null,
});
const record = (agentId: string) => ({
  agentId,
  class: "dev_orch",
  dispatchId: `branch-${agentId}`,
  anchor: null,
  runId: "run-1",
  anchorRepo: DEFAULT_GITHUB_REPO,
  targetId: null,
  stampedMs: NOW - HOUR,
});

const completed = Array.from({ length: CLASS_STATS_MIN_SAMPLE }, (_, i) => aid(i + 1));

/** A run hash with no end record, a live pid and a heartbeat one minute old. */
const runRow = (over: Record<string, string> = {}): Record<string, string> => ({
  run_id: "run-1",
  status: "running",
  pid: String(LIVE_PID),
  started_epoch: String(NOW_S - 12 * 3600),
  last_heartbeat_epoch: String(NOW_S - 60),
  ...over,
});

async function readLine(
  runs: Record<string, Record<string, string>>,
  dispatches: Array<{ sessionId: string; runId?: string }> = [{ sessionId: SUBJECT, runId: "run-1" }],
  over: Record<string, unknown> = {},
) {
  const snap = await readAllocation({
    now: () => NOW,
    loadAllocation: () => ({ ok: true, allocation: { concurrencyCap: 8, lines: [{ line: ORCHESTRATOR_LINE, share: 100 }] } }),
    loadRegistry: () => ({ ok: true, targets: [] }),
    listOtelUsage: async () => [...completed.map((id) => event(id, MEDIAN)), event(SUBJECT, ACTUAL)],
    listDispatchAgents: async () => [...completed, SUBJECT, OTHER].map(record),
    listActiveSubagentDispatches: async () => dispatches,
    getAutopilotRun: async (runId: string) => runs[runId] ?? {},
    isPidAlive: (pid: number) => pid === LIVE_PID,
    listActiveLineTurns: async () => [],
    listSlotWaits: async () => [],
    ...over,
  } as never);
  const line = snap.lines.find((l) => l.line === ORCHESTRATOR_LINE);
  assert.ok(line);
  return { inFlight: line.inFlight, actualMicros: line.actualMicros };
}

const SETTLED = { inFlight: 0, actualMicros: completed.length * MEDIAN + ACTUAL };
const IN_FLIGHT = { inFlight: 1, actualMicros: completed.length * MEDIAN + MEDIAN };

describe("readAllocation — a dispatch is in flight only while its run is live", () => {
  test("a row whose run is live is in flight and charged the class median", async () => {
    assert.deepEqual(await readLine({ "run-1": runRow() }), IN_FLIGHT);
  });

  test("a row whose run has ended is settled at its actual usage", async () => {
    assert.deepEqual(await readLine({ "run-1": runRow({ status: "ended", term_reason: "idle" }) }), SETTLED);
  });

  test("a row whose run died without an end record is settled", async () => {
    assert.deepEqual(await readLine({ "run-1": runRow({ pid: String(DEAD_PID) }) }), SETTLED);
  });

  test("a row whose run has a live pid but no recent heartbeat and no end record is settled", async () => {
    const stale = runRow({ last_heartbeat_epoch: String(NOW_S - WATCHDOG_SUBAGENT_SHIELD_CEILING_S) });
    assert.deepEqual(await readLine({ "run-1": stale }), SETTLED);
  });

  test("a live run quiet for longer than the wedge-kill threshold stays in flight", async () => {
    const quiet = runRow({ last_heartbeat_epoch: String(NOW_S - WATCHDOG_WEDGE_KILL_THRESHOLD_S - 1) });
    assert.deepEqual(await readLine({ "run-1": quiet }), IN_FLIGHT);
  });

  test("a row naming a run with no record is settled", async () => {
    assert.deepEqual(await readLine({}), SETTLED);
  });

  test("a row with no run id is settled even while a run is live", async () => {
    assert.deepEqual(await readLine({ "run-1": runRow() }, [{ sessionId: SUBJECT }]), SETTLED);
  });

  test("only the rows of the live run count when live and ended runs both left rows", async () => {
    const rows = [{ sessionId: OTHER, runId: "run-0" }, { sessionId: SUBJECT, runId: "run-1" }];
    const runs = { "run-0": runRow({ run_id: "run-0", status: "ended", term_reason: "idle" }), "run-1": runRow() };
    assert.deepEqual(await readLine(runs, rows), IN_FLIGHT);
  });

  test("an unreadable run state is logged and leaves no dispatch in flight, a readable live run's included", async (t) => {
    const logged = t.mock.method(logger, "error", () => {});
    const failure = new Error("redis down");
    const rows = [{ sessionId: SUBJECT, runId: "run-1" }, { sessionId: OTHER, runId: "run-2" }];
    const line = await readLine({}, rows, {
      getAutopilotRun: async (runId: string) => {
        if (runId === "run-2") throw failure;
        return runRow();
      },
    });
    assert.deepEqual(line, SETTLED);
    assert.deepEqual(logged.mock.calls.map((c) => (c.arguments[0] as { err?: unknown }).err), [failure]);
  });
});

describe("readAllocation — pause flag and unmetered start", () => {
  const T1 = NOW - 2 * HOUR;
  const read = (over: Record<string, unknown> = {}) =>
    readAllocation({
      now: () => NOW,
      loadAllocation: () => ({
        ok: true,
        allocation: { concurrencyCap: 8, lines: [{ line: ORCHESTRATOR_LINE, share: 40 }, { line: "acme", share: 60 }] },
      }),
      loadRegistry: () => ({ ok: true, targets: [{ id: "acme", lifecycle: "active" }, { id: "globex", lifecycle: "active" }] }),
      listOtelUsage: async () => [],
      listDispatchAgents: async () => [],
      listActiveSubagentDispatches: async () => [],
      getAutopilotRun: async () => ({}),
      isPidAlive: () => false,
      listActiveLineTurns: async () => [],
      listSlotWaits: async () => [],
      getTargetPause: async (id: string) => ({ paused: id === "acme" }),
      getUnmeteredEpisode: async () => ({ sinceMs: T1 }),
      ...over,
    } as never);
  const pauses = (snap: Awaited<ReturnType<typeof read>>) => snap.lines.map((l) => [l.line, l.paused]);

  test("each Target line carries its own pause and the orchestrator line carries none", async () => {
    const snap = await read();
    assert.deepEqual(pauses(snap), [[ORCHESTRATOR_LINE, undefined], ["acme", true], ["globex", false]]);
    AllocationSnapshotSchema.parse(snap);
  });

  test("an unreadable pause is logged and reads null for that line only", async (t) => {
    const logged = t.mock.method(logger, "error", () => {});
    const snap = await read({
      getTargetPause: async (id: string) => {
        if (id === "acme") throw new Error("redis down");
        return { paused: false };
      },
    });
    assert.deepEqual(pauses(snap), [[ORCHESTRATOR_LINE, undefined], ["acme", null], ["globex", false]]);
    assert.equal(logged.mock.callCount(), 1);
  });

  test("an unmetered object carries the recorded start of the episode", async () => {
    assert.equal((await read()).unmeteredSinceMs, T1);
  });

  test("an unmetered object with no recorded episode carries a null start", async () => {
    assert.equal((await read({ getUnmeteredEpisode: async () => null })).unmeteredSinceMs, null);
  });

  test("an unreadable episode is logged and gives a null start", async (t) => {
    const logged = t.mock.method(logger, "error", () => {});
    const snap = await read({
      getUnmeteredEpisode: async () => {
        throw new Error("redis down");
      },
    });
    assert.equal(snap.unmeteredSinceMs, null);
    assert.equal(logged.mock.callCount(), 1);
  });

  const rows = [{ sessionId: SUBJECT, runId: "run-1" }];
  const failing = async () => {
    throw new Error("redis down");
  };

  test("in-flight counts are known when every read behind them succeeded", async () => {
    assert.equal((await read()).inFlightKnown, true);
  });

  for (const [name, over] of [
    ["dispatch-row", { listActiveSubagentDispatches: failing }],
    ["run-state", { listActiveSubagentDispatches: async () => rows, getAutopilotRun: failing }],
    ["usage", { listOtelUsage: failing }],
  ] as const) {
    test(`a failed ${name} read marks the in-flight counts unknown and keeps them numeric`, async (t) => {
      t.mock.method(logger, "error", () => {});
      const snap = await read(over);
      assert.equal(snap.inFlightKnown, false);
      assert.deepEqual(snap.lines.map((l) => l.inFlight), [0, 0, 0]);
      AllocationSnapshotSchema.parse(snap);
    });
  }

  test("a metered object carries no start even while an episode is still recorded", async () => {
    const snap = await read({ listOtelUsage: async () => [event(SUBJECT, ACTUAL)], listDispatchAgents: async () => [record(SUBJECT)] });
    assert.equal(snap.metered, true);
    assert.equal(snap.unmeteredSinceMs, null);
  });
});
