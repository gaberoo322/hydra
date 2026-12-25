/**
 * Global concurrency cap and cross-line order (ADR-0048 Decision 5, #6068): the
 * pure arbiter in scripts/autopilot/decide_allocation.py, table-tested directly,
 * then its wiring into decide.py, tested through the CLI.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { ActiveLinesBodySchema, AllocationSnapshotSchema, type AllocationSnapshot } from "../src/schemas/allocation-query.ts";
import { ORCHESTRATOR_LINE } from "../src/schemas/allocation.ts";
import { decideSpawn, ledgerState, makeTmp, runDecideReadBack, writeDecideInputs } from "./_helpers/decide-harness.mts";
import { withTurnSnapshot } from "./_helpers/turn-snapshot-state.mts";

const AUTOPILOT = join(resolve(import.meta.dirname, ".."), "scripts", "autopilot");

/** Run a Python snippet inside scripts/autopilot; the result is JSON on stdout. */
function py(code: string): any {
  const r = spawnSync("python3", ["-c", code], { cwd: AUTOPILOT, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

interface LineSpec {
  line: string;
  setShare: number;
  normalizedDeficit: number;
  inFlight: number;
}

function field(lines: LineSpec[], over: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    value: { metered: true, unmeteredReason: null, concurrencyCap: 8, lines, ...over },
  };
}

/** One candidate dispatch in emission order: slot key, line, and whether its class is overhead. */
type Prop = [key: string, line: string, overhead?: boolean];

/** Arbitrate `proposals` against `alloc` with `free` slots (null: no cap). */
function arbitrate(alloc: unknown, proposals: Prop[], free: number | null) {
  return py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(alloc))}))
props = [da.Proposal(*p) for p in json.loads(${JSON.stringify(JSON.stringify(proposals))})]
r = da.arbitrate(alloc, props, ${free === null ? "None" : free})
print(json.dumps({"admitted": list(r.admitted), "held": list(r.held), "lineOrder": list(r.line_order), "marker": r.marker}))
`);
}

const ORCH = (over: Partial<LineSpec> = {}): LineSpec => ({ line: ORCHESTRATOR_LINE, setShare: 25, normalizedDeficit: 0, inFlight: 0, ...over });
const CSB = (over: Partial<LineSpec> = {}): LineSpec => ({ line: "csb", setShare: 75, normalizedDeficit: 0, inFlight: 0, ...over });

describe("read_allocation", () => {
  test("a missing allocation key reads as None so decide stays inert", () => {
    assert.equal(py(`import decide_allocation as da, json; print(json.dumps(da.read_allocation(None)))`), null);
  });

  test("an invalid allocation file reads as unusable with the reason", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": True, "value": {"metered": False, "concurrencyCap": None, "unmeteredReason": "allocation-invalid", "lines": []}})
print(json.dumps([a.usable, a.reason]))`);
    assert.deepEqual(r, [false, "allocation-invalid"]);
  });

  test("a degraded allocation field and a malformed one are unusable and never raise", () => {
    const r = py(`
import json, decide_allocation as da
out = [da.read_allocation({"ok": False, "reason": "fetch-failed"}), da.read_allocation("nope"), da.read_allocation({"ok": True, "value": {"metered": True, "concurrencyCap": 8, "lines": "x"}})]
print(json.dumps([[a.usable, a.reason] for a in out]))`);
    assert.deepEqual(r, [
      [false, "fetch-failed"],
      [false, "malformed"],
      [false, "malformed"],
    ]);
  });
});

describe("free_slots", () => {
  const free = (alloc: unknown, a: number, b: number, c: number, carried = 0) =>
    py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(alloc))}))
print(json.dumps(da.free_slots(alloc, plan_reaped_in_flight=${a}, occupied_pipeline_slots=${b}, carried_pipeline_slots=${carried}, plan_redispatched=${c})))`);

  test("a reaped non-overhead dispatch frees its slot for this turn", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 5 }), CSB({ inFlight: 3 })]), 2, 0, 0), [6, 2]);
  });

  test("occupied pipeline slots floor the snapshot's in-flight count", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 1 })]), 0, 4, 0), [4, 4]);
  });

  test("escalation and instant-death re-dispatches count toward in-flight", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 2 })]), 0, 0, 3), [5, 3]);
  });

  test("reaps come off the snapshot count before the occupied-slot floor applies", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 6 })]), 2, 3, 0), [4, 4]);
    assert.deepEqual(free(field([ORCH({ inFlight: 6 })]), 5, 3, 0), [3, 5]);
  });

  test("a full cap leaves zero free and never goes negative", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 12 })]), 0, 0, 0), [12, 0]);
  });

  test("carried pipeline slots add to the live-run count instead of folding into its floor", () => {
    // S=2 signal + P=1 live pipeline (snapshot sum 3), C=2 carried: 5 in flight, not max(3, 1+2).
    assert.deepEqual(free(field([ORCH({ inFlight: 3 })]), 0, 1, 0, 2), [5, 3]);
  });

  test("a negative carried count clamps to zero", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 3 })]), 0, 1, 0, -4), [3, 5]);
  });
});

describe("in-flight count with carried slots", () => {
  const slot = (task: string, source?: string) => ({ skill: "hydra-dev", task_id: task, started: "t", started_epoch: 1, ...(source ? { _source: source } : {}) });
  /** `_allocation_free_slots` over a ledger, an allocation with `inFlight` live dispatches, and a Plan of `actions`. */
  const inFlight = (slots: Record<string, unknown>, snapshotInFlight: number, actions: unknown[] = []) =>
    py(`
import json, decide, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(field([ORCH({ inFlight: snapshotInFlight })])))}))
state = {"slots": json.loads(${JSON.stringify(JSON.stringify(slots))})}
actions = json.loads(${JSON.stringify(JSON.stringify(actions))})
reaped = {a["slot"] for a in actions if a["type"] == "reap"}
print(json.dumps(decide._allocation_free_slots(alloc, state, actions, reaped)))`);
  const carriedSlots = { dev_orch: slot("a", "inflight-seed"), qa_orch: slot("b", "inflight-seed"), research_orch: slot("c") };

  test("carried pipeline slots add to the live count when signal dispatches fill the snapshot sum", () => {
    assert.deepEqual(inFlight(carriedSlots, 3), [5, 3]);
  });

  test("reaping a carried slot lowers only the carried count", () => {
    const reap = [{ type: "reap", slot: "qa_orch", task_id: "b" }];
    assert.deepEqual(inFlight(carriedSlots, 3, reap), [4, 4]);
  });

  test("reaping a live pipeline slot still comes off the snapshot sum", () => {
    const reap = [{ type: "reap", slot: "research_orch", task_id: "c" }];
    assert.deepEqual(inFlight(carriedSlots, 3, reap), [4, 4]);
  });

  test("the inflight-seed predicate is false for a missing, malformed or unmarked record", () => {
    const r = py(`
import json, run_ledger as rl
print(json.dumps([rl.is_inflight_seed(None), rl.is_inflight_seed("x"), rl.is_inflight_seed({}), rl.is_inflight_seed({"_source": "slot_events"}), rl.is_inflight_seed({"_source": "inflight-seed"})]))`);
    assert.deepEqual(r, [false, false, false, false, true]);
  });
});

describe("arbitrate — metered order", () => {
  const props: Prop[] = [
    ["dev_orch", ORCHESTRATOR_LINE],
    ["dev_target@csb", "csb"],
    ["research_orch", ORCHESTRATOR_LINE],
  ];

  test("with the cap full the line with the largest normalized deficit gets the next free slot", () => {
    const r = arbitrate(field([ORCH({ normalizedDeficit: -0.2 }), CSB({ normalizedDeficit: 0.4 })]), props, 1);
    assert.deepEqual(r.admitted, ["dev_target@csb"]);
    assert.deepEqual(r.held, ["dev_orch", "research_orch"]);
  });

  test("equal deficits keep emission order, and one line's proposals keep their class order", () => {
    const r = arbitrate(field([ORCH(), CSB()]), props, 2);
    assert.deepEqual(r.admitted, ["dev_orch", "dev_target@csb"]);
    assert.deepEqual(r.held, ["research_orch"]);
  });

  test("an over-share line is admitted into a free slot when no under-share line holds a proposal", () => {
    const r = arbitrate(field([ORCH({ normalizedDeficit: -0.9 }), CSB({ normalizedDeficit: 0.5 })]), [["dev_orch", ORCHESTRATOR_LINE]], 1);
    assert.deepEqual(r.admitted, ["dev_orch"]);
    assert.deepEqual(r.held, []);
  });

  test("more free slots than proposals holds nothing", () => {
    const r = arbitrate(field([ORCH(), CSB()]), props, 8);
    assert.equal(r.held.length, 0);
    assert.equal(r.admitted.length, 3);
  });

  test("zero free slots holds every proposal", () => {
    const r = arbitrate(field([ORCH(), CSB()]), props, 0);
    assert.deepEqual(r.admitted, []);
    assert.equal(r.held.length, 3);
  });

  test("the line order ranks held lines by deficit, not by emission order", () => {
    const r = arbitrate(
      field([ORCH({ normalizedDeficit: 0.9 }), CSB({ normalizedDeficit: -0.5 }), CSB({ line: "other", normalizedDeficit: 0.2 })]),
      [["dev_target@csb", "csb"], ["dev_target@other", "other"], ["dev_orch", ORCHESTRATOR_LINE]],
      1,
    );
    assert.deepEqual(r.held, ["dev_target@csb", "dev_target@other"]);
    assert.deepEqual(r.lineOrder, [ORCHESTRATOR_LINE, "other", "csb"]);
  });

  test("a metered arbitration owes no reason marker", () => {
    assert.equal(arbitrate(field([ORCH(), CSB()]), props, 1).marker, null);
  });
});

describe("arbitrate — unmetered weighted round-robin", () => {
  const unmetered = (lines: LineSpec[]) => field(lines, { metered: false, unmeteredReason: "ledger-empty" });

  test("free slots split in proportion to set share and name the unmetered reason", () => {
    const props: Prop[] = [
      ["a1", ORCHESTRATOR_LINE],
      ["a2", ORCHESTRATOR_LINE],
      ["b1", "csb"],
      ["b2", "csb"],
      ["b3", "csb"],
      ["b4", "csb"],
    ];
    const r = arbitrate(unmetered([ORCH(), CSB()]), props, 4);
    assert.deepEqual(r.admitted.sort(), ["a1", "b1", "b2", "b3"]);
    assert.equal(r.marker, "allocation-unmetered:ledger-empty");
  });

  test("the line with fewer in-flight dispatches per share is served first", () => {
    const r = arbitrate(unmetered([ORCH({ inFlight: 3 }), CSB({ inFlight: 0 })]), [["a", ORCHESTRATOR_LINE], ["b", "csb"]], 1);
    assert.deepEqual(r.admitted, ["b"]);
  });

  test("equal cost ties go to the earlier proposal", () => {
    const r = arbitrate(unmetered([ORCH({ setShare: 50 }), CSB({ setShare: 50 })]), [["a", ORCHESTRATOR_LINE], ["b", "csb"]], 1);
    assert.deepEqual(r.admitted, ["a"]);
  });
});

describe("mothballed lines and the line of a class", () => {
  test("a Target line at 0% or absent from the file is mothballed; the orchestrator line never is", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(field([ORCH(), CSB({ setShare: 0 })])))}))
print(json.dumps([da.is_mothballed(a, "csb"), da.is_mothballed(a, "unlisted"), da.is_mothballed(a, da.ORCHESTRATOR_LINE)]))`);
    assert.deepEqual(r, [true, true, false]);
  });

  test("an unusable allocation mothballs no Target line", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": False, "reason": "degraded"})
print(json.dumps([a.usable, da.is_mothballed(a, "csb")]))`);
    assert.deepEqual(r, [false, false]);
  });

  test("an _orch class is charged to the orchestrator line and a _target class to its lane's Target", () => {
    const r = py(`
import json, taxonomy as t, decide_allocation as da
rows = t.load_taxonomy()
print(json.dumps([da.line_of("dev_orch", None, rows), da.line_of("dev_target", "csb", rows)]))`);
    assert.deepEqual(r, [ORCHESTRATOR_LINE, "csb"]);
  });
});

describe("slot-wait bookkeeping", () => {
  const step = (open: Record<string, number>, now: number, props: Prop[], admitted: string[]) =>
    py(`
import json, decide_allocation as da
props = [da.Proposal(*p) for p in json.loads(${JSON.stringify(JSON.stringify(props))})]
o, s = da.slot_wait_step(json.loads(${JSON.stringify(JSON.stringify(open))}), ${now}, props, json.loads(${JSON.stringify(JSON.stringify(admitted))}))
print(json.dumps([o, s]))`);

  test("a line whose proposals are all held opens a wait at now", () => {
    assert.deepEqual(step({}, 1000, [["a", "csb"]], []), [{ csb: 1000 }, []]);
  });

  test("a line already waiting keeps its first-held time while still held", () => {
    assert.deepEqual(step({ csb: 900 }, 1000, [["a", "csb"]], []), [{ csb: 900 }, []]);
  });

  test("an admitted proposal closes the wait with one sample in milliseconds", () => {
    assert.deepEqual(step({ csb: 900 }, 1000, [["a", "csb"]], ["a"]), [{}, [{ line: "csb", waitMs: 100000 }]]);
  });

  test("a line with one admitted and one held proposal closes its wait and opens none", () => {
    const props: Prop[] = [["a", "csb"], ["b", "csb"]];
    assert.deepEqual(step({ csb: 900 }, 1000, props, ["b"]), [{}, [{ line: "csb", waitMs: 100000 }]]);
    assert.deepEqual(step({}, 1000, props, ["a"]), [{}, []]);
  });

  test("a line with no proposal drops its open wait and records no sample", () => {
    assert.deepEqual(step({ csb: 900 }, 1000, [["a", ORCHESTRATOR_LINE]], ["a"]), [{}, []]);
  });

  const heldBesideOverhead: Prop[] = [["dev_orch", ORCHESTRATOR_LINE], ["health", ORCHESTRATOR_LINE, true]];

  test("an admitted overhead proposal does not close the open wait of its line's held work", () => {
    assert.deepEqual(step({ [ORCHESTRATOR_LINE]: 100 }, 1000, heldBesideOverhead, ["health"]), [{ [ORCHESTRATOR_LINE]: 100 }, []]);
  });

  test("a line's held work opens a wait even when its overhead proposal is admitted", () => {
    assert.deepEqual(step({}, 1000, heldBesideOverhead, ["health"]), [{ [ORCHESTRATOR_LINE]: 1000 }, []]);
  });

  test("a non-finite turn time opens no wait, takes no sample and keeps a held line's wait", () => {
    const r = py(`
import json, decide_allocation as da
props = [da.Proposal("a", "held"), da.Proposal("b", "new"), da.Proposal("c", "served")]
print(json.dumps([da.slot_wait_step({"held": 900, "served": 900}, now, props, ["c"]) for now in (float("nan"), float("inf"), 10**400, None)]))`);
    assert.deepEqual(r, Array(4).fill([{ held: 900 }, []]));
  });

  test("a negative open-wait time is ignored, so it cannot yield an oversized sample", () => {
    assert.deepEqual(step({ csb: -1e300 }, 1000, [["a", "csb"]], ["a"]), [{}, []]);
  });

  test("a line admitted on its first turn records no sample", () => {
    assert.deepEqual(step({}, 1000, [["a", "csb"]], ["a"]), [{}, []]);
  });
});

describe("arbitrate — overhead bypass and unusable allocation", () => {
  test("an overhead proposal is admitted outside the free slots and never held", () => {
    const r = arbitrate(field([ORCH(), CSB()]), [["dev_orch", ORCHESTRATOR_LINE], ["health", ORCHESTRATOR_LINE, true]], 0);
    assert.deepEqual(r.admitted, ["health"]);
    assert.deepEqual(r.held, ["dev_orch"]);
  });

  test("an overhead proposal does not consume a free slot or enter the line order", () => {
    const r = arbitrate(
      field([ORCH({ normalizedDeficit: 0.1 }), CSB({ normalizedDeficit: 0.5 })]),
      [["health", "overhead-only", true], ["dev_orch", ORCHESTRATOR_LINE], ["dev_target@csb", "csb"]],
      1,
    );
    assert.deepEqual(r.admitted, ["health", "dev_target@csb"]);
    assert.deepEqual(r.held, ["dev_orch"]);
    assert.deepEqual(r.lineOrder, ["csb", ORCHESTRATOR_LINE]);
  });

  test("a non-overhead proposal is still held by a zero cap", () => {
    const r = arbitrate(field([ORCH()]), [["dev_orch", ORCHESTRATOR_LINE]], 0);
    assert.deepEqual([r.admitted, r.held], [[], ["dev_orch"]]);
  });

  test("an unusable allocation admits every proposal in emission order and names its reason", () => {
    const r = arbitrate({ ok: false, reason: "allocation-invalid" }, [["a", "csb"], ["b", ORCHESTRATOR_LINE]], 0);
    assert.deepEqual([r.admitted, r.held, r.marker], [["a", "b"], [], "allocation-unusable:allocation-invalid"]);
  });

  test("a turn with no proposal, or only overhead, still names why the allocation is degraded", () => {
    const unmetered = field([ORCH()], { metered: false, unmeteredReason: "ledger-empty" });
    assert.deepEqual(
      [arbitrate({ ok: false, reason: "degraded" }, [], null), arbitrate(unmetered, [], 1), arbitrate(unmetered, [["health", ORCHESTRATOR_LINE, true]], 1)].map((r) => r.marker),
      ["allocation-unusable:degraded", "allocation-unmetered:ledger-empty", "allocation-unmetered:ledger-empty"],
    );
  });

  test("free_slots on an unusable allocation reports no cap", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": False, "reason": "degraded"})
print(json.dumps(da.free_slots(a, plan_reaped_in_flight=0, occupied_pipeline_slots=0, carried_pipeline_slots=0, plan_redispatched=0)))`);
    assert.deepEqual(r, [0, null]);
  });

  test("a non-finite open-wait time is ignored instead of raising", () => {
    const r = py(`
import json, decide_allocation as da
props = [da.Proposal("a", "csb")]
o, s = da.slot_wait_step({"csb": float("inf")}, 1000, props, ["a"])
print(json.dumps([o, s]))`);
    assert.deepEqual(r, [{}, []]);
  });

  test("an int beyond float range as an open-wait time is ignored instead of raising", () => {
    const r = py(`
import json, decide_allocation as da
props = [da.Proposal("a", "csb")]
o, s = da.slot_wait_step({"csb": 10**400}, 1000, props, ["a"])
print(json.dumps([o, s]))`);
    assert.deepEqual(r, [{}, []]);
  });
});

describe("read_allocation — malformed values", () => {
  /** Read each allocation, given as raw JSON text so NaN, Infinity and huge ints survive, as [usable, reason]. */
  const readRaw = (texts: string[]) =>
    py(`
import json, decide_allocation as da
out = [da.read_allocation(json.loads(t)) for t in json.loads(${JSON.stringify(JSON.stringify(texts))})]
print(json.dumps([[a.usable, a.reason] for a in out]))`);
  const HUGE = `1${"0".repeat(400)}`;
  const VALID = JSON.stringify(field([CSB({ inFlight: 1 })]));

  /** VALID with `key` set to each raw JSON value, then with `key` missing. */
  const variants = (key: string, raws: string[]) => {
    const member = new RegExp(`"${key}":[^,}]+,?`);
    assert.match(VALID, member);
    const without = VALID.replace(member, "").replace(",}", "}");
    return [...raws.map((raw) => VALID.replace(new RegExp(`"${key}":[^,}]+`), `"${key}":${raw}`)), without];
  };
  const rejects = (key: string, raws: string[]) => {
    const texts = variants(key, raws);
    assert.deepEqual(
      readRaw(texts).map((got: unknown, i: number) => [raws[i] ?? "missing", got]),
      texts.map((_, i) => [raws[i] ?? "missing", [false, "malformed"]]),
    );
  };

  test("the snapshot the malformed cases are derived from is usable", () => {
    assert.deepEqual(readRaw([VALID]), [[true, ""]]);
  });

  test("a malformed or missing setShare makes the allocation unusable", () => {
    rejects("setShare", ['"75"', "null", "true", "75.0", "-1", "101", "NaN", "Infinity", HUGE]);
  });

  test("a malformed or missing normalizedDeficit makes the allocation unusable", () => {
    rejects("normalizedDeficit", ['"0.5"', "null", "false", "NaN", "-Infinity", HUGE]);
  });

  test("a malformed or missing inFlight makes the allocation unusable", () => {
    rejects("inFlight", ['"8"', "null", "true", "8.0", "-1", "NaN", "Infinity", HUGE]);
  });

  test("a malformed or missing concurrencyCap makes the allocation unusable", () => {
    rejects("concurrencyCap", ['"8"', "true", "8.0", "0", "-1", HUGE]);
  });

  test("a malformed or missing metered flag makes the allocation unusable", () => {
    rejects("metered", ['"true"', "null", "1"]);
  });

  test("a repeated line makes the allocation unusable instead of hiding the first entry's in-flight count", () => {
    assert.deepEqual(readRaw([JSON.stringify(field([CSB({ inFlight: 8 }), CSB()]))]), [[false, "malformed"]]);
  });
});

describe("read_allocation — snapshots the emitter produces", () => {
  const line = (over: Partial<AllocationSnapshot["lines"][number]>): AllocationSnapshot["lines"][number] => ({
    line: "csb", setShare: 75, lifecycle: "active", active: true, expectedMicros: 0, actualMicros: 0, actualShare: 0,
    deficitMicros: 0, normalizedDeficit: 0, inFlight: 0, slotWaitP50Ms: null, slotWaitP95Ms: null, ...over,
  });
  const snapshot = (over: Partial<AllocationSnapshot>): AllocationSnapshot =>
    AllocationSnapshotSchema.parse({
      asOfMs: 1798060131439, windowMs: 604800000, lastUsageMs: null, metered: false, unmeteredReason: "ledger-empty", concurrencyCap: 8, lines: [],
      overhead: { totalMicros: 0, byReason: { "overhead-class": 0 }, byTarget: {} }, nonAnthropic: { micros: 0, requests: 0 }, ...over,
    });
  const read = (value: AllocationSnapshot) =>
    py(`
import json, decide_allocation as da
a = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify({ ok: true, value }))}))
print(json.dumps([a.usable, a.metered, a.unmetered_reason, a.cap, [list(l) for l in a.lines.values()]]))`);

  test("an unmetered snapshot with dispatches in flight is usable", () => {
    const value = snapshot({ lines: [line({ line: ORCHESTRATOR_LINE, setShare: 25, lifecycle: null, active: false, inFlight: 4 }), line({ active: false, inFlight: 3 })] });
    assert.deepEqual(read(value), [true, false, "ledger-empty", 8, [[ORCHESTRATOR_LINE, 25, 0, 4], ["csb", 75, 0, 3]]]);
  });

  test("a metered snapshot with fractional and negative deficits and an unfunded Target is usable", () => {
    const value = snapshot({
      metered: true,
      unmeteredReason: null,
      lastUsageMs: 1798060000000,
      lines: [
        line({ line: ORCHESTRATOR_LINE, setShare: 25, lifecycle: null, expectedMicros: 300, actualMicros: 400, actualShare: 1 / 3, deficitMicros: -100, normalizedDeficit: -100 / 300, inFlight: 2 }),
        line({ expectedMicros: 900, actualMicros: 800, actualShare: 2 / 3, deficitMicros: 100, normalizedDeficit: 100 / 900, inFlight: 1, slotWaitP50Ms: 1500, slotWaitP95Ms: 9000 }),
        line({ line: "newcomer", setShare: 0, lifecycle: "onboarding", active: false }),
      ],
    });
    assert.deepEqual(read(value), [true, true, null, 8, [[ORCHESTRATOR_LINE, 25, -100 / 300, 2], ["csb", 75, 100 / 900, 1], ["newcomer", 0, 0, 0]]]);
  });
});

describe("arbitrate — metered ranking of lines receiving nothing", () => {
  const props: Prop[] = [
    ["dev_target@ghost", "ghost"],
    ["dev_target@zero", "zero"],
    ["dev_orch", ORCHESTRATOR_LINE],
  ];

  test("an absent line and a 0%-share line rank after an under-share line", () => {
    const r = arbitrate(
      field([ORCH({ normalizedDeficit: -0.3 }), CSB({ line: "zero", setShare: 0, normalizedDeficit: 0.9 })]),
      props,
      1,
    );
    assert.deepEqual(r.admitted, ["dev_orch"]);
    assert.deepEqual(r.held, ["dev_target@ghost", "dev_target@zero"]);
  });

  test("funded lines with a zero deficit outrank an absent line and keep emission order among themselves", () => {
    const r = arbitrate(field([ORCH(), CSB()]), [["dev_target@ghost", "ghost"], ["dev_target@csb", "csb"], ["dev_orch", ORCHESTRATOR_LINE]], 3);
    assert.deepEqual(r.admitted, ["dev_target@csb", "dev_orch", "dev_target@ghost"]);
  });
});

describe("arbitrate — an allocation with no orchestrator entry", () => {
  const lines = [CSB({ normalizedDeficit: -0.3 }), CSB({ line: "zero", setShare: 0, normalizedDeficit: 0.9 })];
  const props: Prop[] = [
    ["dev_target@zero", "zero"],
    ["dev_target@csb", "csb"],
    ["dev_orch", ORCHESTRATOR_LINE],
  ];

  test("metered: the orchestrator ranks at a zero deficit, ahead of an over-share line and a mothballed one", () => {
    const r = arbitrate(field(lines), props, 3);
    assert.deepEqual(r.admitted, ["dev_orch", "dev_target@csb", "dev_target@zero"]);
  });

  test("unmetered: the orchestrator is served before a busy funded line and a mothballed one", () => {
    const busy = [CSB({ inFlight: 2 }), CSB({ line: "zero", setShare: 0 })];
    const r = arbitrate(field(busy, { metered: false, unmeteredReason: "ledger-empty" }), props, 3);
    assert.deepEqual(r.admitted, ["dev_orch", "dev_target@csb", "dev_target@zero"]);
  });

  test("unmetered: an orchestrator entry at a 0% share is still served before a mothballed line", () => {
    const r = arbitrate(
      field([ORCH({ setShare: 0 }), CSB({ line: "zero", setShare: 0 })], { metered: false, unmeteredReason: "ledger-empty" }),
      [["dev_target@zero", "zero"], ["dev_orch", ORCHESTRATOR_LINE]],
      1,
    );
    assert.deepEqual(r.admitted, ["dev_orch"]);
  });
});

// ---------------------------------------------------------------------------
// decide.py under the cap: the snapshot carries `allocation` and a `targets` map.
// ---------------------------------------------------------------------------

const NOW = 1_798_000_000;
const CAP = 8;
const ORCH_WORK = { orch_work_available: true };
const DEV_WORK = { target_board_work_available: true };
const A = (over: Partial<LineSpec> = {}): LineSpec => ({ line: "alpha", setShare: 40, normalizedDeficit: 0, inFlight: 0, ...over });
const B = (over: Partial<LineSpec> = {}): LineSpec => ({ line: "beta", setShare: 35, normalizedDeficit: 0, inFlight: 0, ...over });
/** Lines whose orchestrator entry leaves exactly `free` slots of the cap. */
const withFree = (free: number, a: Partial<LineSpec> = {}, b: Partial<LineSpec> = {}, orch: Partial<LineSpec> = {}) =>
  field([ORCH({ inFlight: CAP - free, ...orch }), A(a), B(b)]);

interface Fleet {
  orch?: Record<string, unknown>;
  alpha?: Record<string, unknown>;
  beta?: Record<string, unknown>;
}

/** A ledger over a two-Target fleet; `allocation: undefined` leaves the field off the snapshot. */
function capState(allocation: unknown, fleet: Fleet = {}, over: Record<string, unknown> = {}): any {
  const state = withTurnSnapshot(
    // The weekly scout and the never-fired backfill floor would add dispatches no case asks for.
    ledgerState({ signals: fleet.orch ?? {}, started_epoch: NOW - 60, signal_last_fired: { discover_orch: NOW, architecture_orch: NOW, scout_orch: NOW, retro_orch: NOW }, ...over }),
  );
  const entry = (signals: Record<string, unknown> = {}) => ({ signals, paused: false, risk_surface: { ok: true, surfaceRepoRelative: ["app/src/"] } });
  state.turn_snapshot.targets = { alpha: entry(fleet.alpha), beta: entry(fleet.beta) };
  if (allocation !== undefined) state.turn_snapshot.allocation = allocation;
  return state;
}

const decideAt = (state: any, events: any[] = []) => runDecideReadBack(state, null, events, { now: NOW });
const planAt = (state: any, events: any[] = []) => decideAt(state, events).plan;
/** The Plan's dispatches as slot keys, in Plan order. */
const dispatched = (plan: any): string[] =>
  plan.actions.filter((a: any) => a.type === "dispatch").map((a: any) => (a.targetId ? `${a.slot}@${a.targetId}` : a.slot));
const decisionsFor = (plan: any, cls: string): { outcome: string; reason: string }[] =>
  plan.events.filter((e: any) => e.event === "dispatch_decision" && e.class === cls).map((e: any) => ({ outcome: e.outcome, reason: e.reason }));
const EVERY_LINE: Fleet = { orch: ORCH_WORK, alpha: DEV_WORK, beta: DEV_WORK };

describe("decide without a usable allocation", () => {
  test("a snapshot with no allocation field plans with no allocation debug, marker or ledger write", () => {
    const { plan, stateAfter } = decideAt(capState(undefined, EVERY_LINE));
    assert.deepEqual(dispatched(plan).sort(), ["dev_orch", "dev_target@alpha", "dev_target@beta"]);
    assert.equal("allocation" in plan.debug, false);
    assert.deepEqual(plan.reasons.filter((r: string) => r.startsWith("allocation-")), []);
    assert.deepEqual(stateAfter.allocation_slot_wait, {});
  });

  test("an allocation without a targets map leaves the unnamed legacy lane's Plan unchanged, even at a full cap", () => {
    const legacy = (allocation?: unknown) => {
      const state = capState(allocation, { orch: { ...ORCH_WORK, ...DEV_WORK } });
      delete state.turn_snapshot.targets;
      return planAt(state);
    };
    const plan = legacy(withFree(0));
    assert.deepEqual(dispatched(plan), ["dev_orch", "dev_target"]);
    assert.deepEqual(plan, legacy());
  });

  for (const [name, allocation, reason] of [
    ["a degraded field", { ok: false, reason: "fetch-failed" }, "fetch-failed"],
    ["an invalid allocation file", { ok: true, value: { metered: false, unmeteredReason: "allocation-invalid", concurrencyCap: null, lines: [] } }, "allocation-invalid"],
  ] as const) {
    test(`${name} changes nothing but one reason marker`, () => {
      const open = decideAt(capState(undefined, EVERY_LINE));
      const got = decideAt(capState(allocation, EVERY_LINE));
      const marker = `allocation-unusable:${reason}`;
      assert.deepEqual(got.plan.reasons.filter((r: string) => r === marker), [marker]);
      assert.deepEqual({ ...got.plan, reasons: got.plan.reasons.filter((r: string) => r !== marker) }, open.plan);
      const { turn_snapshot: _a, ...before } = open.stateAfter;
      const { turn_snapshot: _b, ...after } = got.stateAfter;
      assert.deepEqual(after, before);
    });
  }
});

describe("decide under the global concurrency cap", () => {
  test("a cap that does not bind changes only plan.debug.allocation", () => {
    const { debug: { allocation, ...debug }, ...rest } = planAt(capState(field([ORCH(), A(), B()]), EVERY_LINE));
    const open = planAt(capState(undefined, EVERY_LINE));
    assert.deepEqual({ ...rest, debug }, open);
    assert.deepEqual(allocation.held, []);
  });

  test("the one free slot goes to the line furthest behind", () => {
    const plan = planAt(capState(withFree(1, { normalizedDeficit: -0.1 }, { normalizedDeficit: 0.4 }), EVERY_LINE));
    assert.deepEqual(dispatched(plan), ["dev_target@beta"]);
  });

  test("a signal class of the line furthest behind beats a pipeline class of an over-share line", () => {
    const fleet: Fleet = { orch: ORCH_WORK, alpha: { needs_triage_target: true, target_needs_triage_items: [11] } };
    const plan = planAt(capState(withFree(1, { normalizedDeficit: 0.4 }, {}, { normalizedDeficit: -0.4 }), fleet));
    assert.deepEqual(dispatched(plan), ["sweep_target@alpha"]);
  });

  test("an over-share line takes a free slot when no other line has work", () => {
    const plan = planAt(capState(withFree(1, { normalizedDeficit: 0.9 }, {}, { normalizedDeficit: -0.9 }), { orch: ORCH_WORK }));
    assert.deepEqual(dispatched(plan), ["dev_orch"]);
  });

  test("an unmetered allocation serves the line with the least in flight per share, names why, and never pauses", () => {
    const alloc = field([ORCH({ inFlight: 4 }), A({ inFlight: 3 }), B()], { metered: false, unmeteredReason: "ledger-empty" });
    const plan = planAt(capState(alloc, EVERY_LINE));
    assert.deepEqual(dispatched(plan), ["dev_target@beta"]);
    assert.deepEqual(plan.reasons.filter((r: string) => r.startsWith("allocation-")), ["allocation-unmetered:ledger-empty"]);
    assert.deepEqual(plan.actions.filter((a: any) => a.type !== "dispatch"), []);
  });

  test("an overhead class dispatches at a full cap", () => {
    const plan = planAt(capState(withFree(0), { ...EVERY_LINE, orch: { ...ORCH_WORK, health_fail: true } }));
    assert.deepEqual(dispatched(plan), ["health"]);
  });

  test("an overhead class with nothing to do keeps its own reason at a full cap", () => {
    const [health] = decisionsFor(planAt(capState(withFree(0), EVERY_LINE)), "health");
    assert.doesNotMatch(health.reason, /concurrency cap/);
  });

  test("a held class records a budget decision naming the cap, and the debug block names what was held", () => {
    const plan = planAt(capState(withFree(1, { normalizedDeficit: 0.4 }), EVERY_LINE));
    const [orch] = decisionsFor(plan, "dev_orch");
    assert.equal(orch.outcome, "budget");
    assert.match(orch.reason, /global concurrency cap/);
    assert.deepEqual(plan.debug.allocation, {
      metered: true,
      unmeteredReason: null,
      cap: CAP,
      inFlightNow: CAP - 1,
      free: 1,
      lineOrder: ["alpha", ORCHESTRATOR_LINE, "beta"],
      admitted: ["dev_target@alpha"],
      held: ["dev_orch", "dev_target@beta"],
      activeLines: [ORCHESTRATOR_LINE, "alpha", "beta"],
      slotWaits: [],
    });
  });

  test("a cap refusal stamps allocation_held true for a held slot and false for a class with nothing to run", () => {
    const plan = planAt(capState(withFree(1, { normalizedDeficit: 0.4 }), EVERY_LINE));
    const heldFor = (cls: string) =>
      plan.events.filter((e: any) => e.event === "dispatch_decision" && e.class === cls && /concurrency cap/.test(e.reason)).map((e: any) => e.allocation_held);
    assert.deepEqual(heldFor("dev_orch"), ["true"]);
    assert.deepEqual(heldFor("research_orch"), ["false"]);
  });

  test("a decision that is no allocation refusal carries no allocation_held key", () => {
    const plan = planAt(capState(withFree(1, { normalizedDeficit: 0.4 }), EVERY_LINE));
    const stamped = plan.events.filter((e: any) => "allocation_held" in e && !/concurrency cap|0% usage share/.test(e.reason));
    assert.deepEqual(stamped, []);
  });

  test("a class refused for its own reason keeps that reason at a full cap", () => {
    const plan = planAt(capState(withFree(0), EVERY_LINE, { burned_classes: ["research_orch"] }));
    assert.match(decisionsFor(plan, "research_orch")[0].reason, /burned/);
  });

  test("holding the backfill class the probe picked does not let its staggered sibling dispatch", () => {
    const cooled = { discover_orch: NOW - 7200, architecture_orch: NOW - 7200, scout_orch: NOW, retro_orch: NOW, cleanup_orch: NOW, skill_prune: NOW };
    const state = (alloc: unknown) => capState(alloc, { orch: { orch_backfill_idle: true } }, { signal_last_fired: cooled });
    const open = planAt(state(field([ORCH(), A(), B()])));
    assert.deepEqual(dispatched(open), ["discover_orch"]);
    assert.equal(decisionsFor(open, "architecture_orch")[0].outcome, "stagger");
    const full = planAt(state(withFree(0)));
    assert.deepEqual(dispatched(full), []);
    assert.match(decisionsFor(full, "architecture_orch")[0].reason, /global concurrency cap/);
  });
});

describe("decide counts what is in flight now", () => {
  const slot = (taskId: string) => ({ skill: "s", task_id: taskId, started: "t0", started_epoch: NOW - 60, dispatch_id: `d-${taskId}` });
  const completion = (key: string, taskId: string) => ({ type: "completion", slot: key, task_id: taskId, total_tokens: 1 });

  test("a slot this Plan reaps refills in the same turn", () => {
    const state = () => capState(withFree(0), { alpha: DEV_WORK }, { slots: { "research_target@alpha": slot("t1") } });
    assert.deepEqual(dispatched(planAt(state())), []);
    const plan = planAt(state(), [completion("research_target@alpha", "t1")]);
    assert.deepEqual(dispatched(plan), ["dev_target@alpha"]);
    assert.equal(plan.debug.allocation.free, 1);
  });

  test("one task reported by both the stop hook and the harness frees one slot, not two", () => {
    const stop = { fields: { event: "subagent_stop", slot: "research_target@alpha", status: "success", task_id: "t1", ts_epoch: NOW - 5 } };
    const state = capState(withFree(0), { alpha: DEV_WORK, beta: DEV_WORK }, { slots: { "research_target@alpha": slot("t1") }, slot_events: [stop] });
    const plan = planAt(state, [completion("research_target@alpha", "t1")]);
    assert.equal(plan.actions.filter((a: any) => a.type === "reap").length, 2);
    assert.equal(plan.debug.allocation.inFlightNow, CAP - 1);
  });

  test("reaping an overhead dispatch frees no slot of the cap", () => {
    const plan = planAt(capState(withFree(0), { alpha: DEV_WORK }), [completion("health", "h1")]);
    assert.equal(plan.debug.allocation.free, 0);
  });

  test("occupied pipeline slots hold the cap when the snapshot counts nothing in flight; reaped and signal entries do not", () => {
    const slots = { "dev_target@alpha": slot("t1"), "research_target@beta": slot("t2"), qa_orch: slot("t3"), research_orch: null, sweep_orch: slot("t4") };
    const alloc = field([ORCH(), A(), B()]);
    assert.equal(planAt(capState(alloc, {}, { slots })).debug.allocation.inFlightNow, 3);
    assert.equal(planAt(capState(alloc, {}, { slots }), [completion("qa_orch", "t3")]).debug.allocation.inFlightNow, 2);
  });

  test("an escalation re-dispatch is never held, counts as in flight, and is not dispatched twice", () => {
    const stop = { fields: { event: "subagent_stop", slot: "cleanup_orch", status: "no_op", task_id: "t1", ts_epoch: NOW - 5 } };
    const fleet: Fleet = { orch: { ...ORCH_WORK, orch_backfill_idle: true }, alpha: DEV_WORK };
    const plan = planAt(capState(withFree(0), fleet, { slot_events: [stop] }));
    assert.deepEqual(dispatched(plan), ["cleanup_orch"]);
    assert.equal(plan.debug.allocation.inFlightNow, CAP);
    assert.match(decisionsFor(plan, "cleanup_orch")[0].reason, /already re-dispatched by escalation/);
    assert.deepEqual(plan.debug.allocation.activeLines, [ORCHESTRATOR_LINE, "alpha"]);
  });

  test("a line whose only activity is an escalation re-dispatch is recorded as active", () => {
    const stop = { fields: { event: "subagent_stop", slot: "cleanup_orch", status: "no_op", task_id: "t1", ts_epoch: NOW - 5 } };
    const plan = planAt(capState(field([ORCH(), A(), B()]), {}, { slot_events: [stop] }));
    assert.deepEqual(dispatched(plan), ["cleanup_orch"]);
    assert.deepEqual(plan.debug.allocation.activeLines, [ORCHESTRATOR_LINE]);
  });

  const escalatedDevOrch = (free: number) => {
    const stop = { fields: { event: "subagent_stop", slot: "dev_orch", status: "failure", task_id: "t1", ts_epoch: NOW - 5 } };
    return decideAt(capState(withFree(free), { orch: ORCH_WORK }, { slots: { dev_orch: null }, slot_events: [stop] }));
  };
  const devOrchDispatches = (plan: any) => plan.actions.filter((a: any) => a.type === "dispatch" && a.slot === "dev_orch");

  test("an escalated pipeline class gets exactly one dispatch when a slot is free", () => {
    const sent = devOrchDispatches(escalatedDevOrch(1).plan);
    assert.deepEqual(sent.map((a: any) => a.prompt_args?.prior_attempt_status), ["failure"]);
  });

  test("an escalated pipeline class gets no second dispatch at a full cap, and is not held", () => {
    const { plan } = escalatedDevOrch(0);
    assert.deepEqual(devOrchDispatches(plan).map((a: any) => a.prompt_args?.prior_attempt_status), ["failure"]);
    assert.deepEqual(plan.debug.allocation.held, []);
  });

  test("an escalated pipeline class opens no slot-wait for its skipped duplicate", () => {
    const { plan, stateAfter } = escalatedDevOrch(0);
    assert.deepEqual(plan.debug.allocation.slotWaits, []);
    assert.deepEqual(stateAfter.allocation_slot_wait, {});
  });
});

describe("decide and mothballed lines", () => {
  test("a Target at a 0% share, or absent from the allocation, gets no dispatch while free slots remain", () => {
    for (const lines of [[ORCH(), A({ setShare: 0 }), B()], [ORCH(), B()]]) {
      const plan = planAt(capState(field(lines), EVERY_LINE));
      assert.deepEqual(dispatched(plan), ["dev_orch", "dev_target@beta"]);
      const refused = decisionsFor(plan, "dev_target").find((d) => d.outcome === "budget");
      assert.match(refused?.reason ?? "", /0% usage share/);
      assert.deepEqual(plan.debug.allocation.activeLines, [ORCHESTRATOR_LINE, "beta"]);
    }
  });
});

describe("decide stamps mothballed refusals as unheld", () => {
  test("a 0% Target's refusal carries allocation_held false", () => {
    const plan = planAt(capState(field([ORCH(), A({ setShare: 0 }), B()]), EVERY_LINE));
    const refusals = plan.events.filter((e: any) => e.class === "dev_target" && /0% usage share/.test(e.reason));
    assert.deepEqual(refusals.map((e: any) => e.allocation_held), ["false"]);
  });
});

describe("a held dispatch leaves no trace in the ledger", () => {
  const STAMPED = [
    "signal_last_fired", "zero_yield_backoff", "dev_target_resume_inflight", "dev_resume_pending",
    "target_triage_item_stamps", "target_stale_item_stamps", "target_blocked_item_stamps", "orch_triage_item_stamps",
  ] as const;
  const quiet = { discover_orch: NOW, architecture_orch: NOW, scout_orch: NOW, retro_orch: NOW, cleanup_orch: NOW, skill_prune: NOW };
  const over = { signal_last_fired: quiet, dev_resume_pending: [{ anchor: "issue-7", branch: "b7" }] };
  const target = {
    ...DEV_WORK,
    target_dev_resume_pick: { issue: 176, pr: 57, branch: "feature/resume-176" },
    target_board_research_due: true,
    experiment_target_due: true,
    target_backfill_idle: true,
    needs_triage_target: true,
    target_needs_triage_items: [11],
    target_stale_in_progress_items: [12],
    target_blocked_items: [13],
  };
  const busy: Fleet = { orch: { needs_triage_orch: true, orch_needs_triage_items: [21] }, alpha: target, beta: target };
  /** The ledger after the turn, less the turn's own input, the slot-wait record, and (for the no-work turn) the queued resume. */
  const ledger = (after: any) => {
    const { turn_snapshot: _s, allocation_slot_wait: _w, ...rest } = after;
    return rest;
  };

  test("a turn that held every proposal ends with the same state as a turn where those classes had no work", () => {
    const held = decideAt(capState(withFree(0), busy, over));
    assert.deepEqual(dispatched(held.plan), []);
    // dev_orch reads its work from the queued resume itself, so "no work" for it is a burned class.
    const idle = decideAt(capState(withFree(0), {}, { ...over, burned_classes: ["dev_orch"] }));
    assert.deepEqual(idle.plan.debug.allocation.held, []);
    assert.deepEqual({ ...ledger(held.stateAfter), burned_classes: ["dev_orch"] }, ledger(idle.stateAfter));
  });

  test("the same turn with free slots does write every one of those stamps", () => {
    const { stateAfter } = decideAt(capState(field([ORCH(), A(), B()], { concurrencyCap: 64 }), busy, over));
    const before = capState(undefined, busy, over);
    const untouched = STAMPED.filter((k) => JSON.stringify(stateAfter[k] ?? {}) === JSON.stringify(before[k] ?? {}));
    assert.deepEqual(untouched, []);
  });

  test("only the admitted Target's stamps are written when the cap splits one class", () => {
    const due = { target_board_research_due: true };
    const { plan, stateAfter } = decideAt(capState(withFree(1, {}, { normalizedDeficit: 0.4 }), { alpha: due, beta: due }));
    assert.deepEqual(dispatched(plan), ["research_target@beta"]);
    assert.equal(stateAfter.signal_last_fired["research_target@beta"], NOW);
    assert.equal("research_target@alpha" in stateAfter.signal_last_fired, false);
  });
});

describe("a turn with held work is not an idle turn", () => {
  test("a cap full of signal dispatches waits a heartbeat instead of ending the run", () => {
    const plan = planAt(capState(withFree(0), EVERY_LINE));
    assert.deepEqual(plan.actions.map((a: any) => a.type), ["wait"]);
    assert.match(plan.actions[0].reason, /global concurrency cap/);
    assert.equal(plan.debug.idle_fallback, "cap-held-wait");
  });

  test("a full cap with no work held still drains to terminate", () => {
    const plan = planAt(capState(withFree(0)));
    assert.deepEqual(plan.actions.map((a: any) => [a.type, a.cause]), [["terminate", "idle"]]);
  });
});

describe("slot-wait across turns", () => {
  test("a held line opens a wait in the ledger; its admission closes it into one sample", () => {
    const first = decideAt(capState(withFree(0), { alpha: DEV_WORK }));
    assert.deepEqual(first.stateAfter.allocation_slot_wait, { alpha: NOW });
    const opened = { allocation_slot_wait: { alpha: NOW - 90 } };
    const still = decideAt(capState(withFree(0), { alpha: DEV_WORK }, opened));
    assert.deepEqual(still.stateAfter.allocation_slot_wait, opened.allocation_slot_wait);
    const served = decideAt(capState(withFree(1), { alpha: DEV_WORK }, opened));
    assert.deepEqual(served.stateAfter.allocation_slot_wait, {});
    assert.deepEqual(served.plan.debug.allocation.slotWaits, [{ line: "alpha", waitMs: 90_000 }]);
  });
});

describe("active_lines", () => {
  test("names lines with work in flight, a proposal or a dispatch, once each, and never an overhead-only one", () => {
    const r = py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(field([ORCH(), A({ inFlight: 2 }), B(), CSB({ line: "idle", setShare: 0 })])))}))
props = [da.Proposal("health", da.ORCHESTRATOR_LINE, True), da.Proposal("dev_target@beta", "beta")]
print(json.dumps(da.active_lines(alloc, props, ["unlisted", "beta"])))`);
    assert.deepEqual(r, ["alpha", "beta", "unlisted"]);
  });
});

describe("the per-turn allocation record main() posts", () => {
  /** Spawn decide against a server answering `code`; resolves to the requests it got and the run. */
  async function posts(state: any, env: Record<string, string> = {}, code = 200) {
    const requests: { method?: string; url?: string; body: any }[] = [];
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body: JSON.parse(raw) });
        res.writeHead(code, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const t = makeTmp();
    try {
      writeDecideInputs(t, state);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const spec = decideSpawn(t, { now: NOW, env: { HYDRA_API_BASE: base, HYDRA_AUTOPILOT_RUN_END_POST: "", ...env } });
      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
        const child = spawn("python3", spec.args, { env: spec.env });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (status) => done({ status, stdout, stderr }));
      });
      assert.equal(run.status, 0, run.stderr);
      return { requests, plan: JSON.parse(run.stdout), stderr: run.stderr };
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
  const served = () => capState(withFree(1), { alpha: DEV_WORK }, { allocation_slot_wait: { alpha: NOW - 90 } });

  test("an engaged turn posts its active lines and closed slot-waits once, in the shape the route accepts", async () => {
    const { requests } = await posts(served());
    assert.deepEqual(requests.map((r) => [r.method, r.url]), [["POST", "/api/allocation/turns"]]);
    const body = { activeLines: [ORCHESTRATOR_LINE, "alpha"], slotWaits: [{ line: "alpha", waitMs: 90_000 }] };
    assert.deepEqual(requests[0].body, body);
    assert.deepEqual(ActiveLinesBodySchema.parse(requests[0].body), body);
  });

  test("a turn with no allocation, no run_id, or the CLI posts switched off posts nothing", async () => {
    assert.deepEqual((await posts(capState(undefined, { alpha: DEV_WORK }))).requests, []);
    assert.deepEqual((await posts({ ...served(), run_id: "" })).requests, []);
    assert.deepEqual((await posts(served(), { HYDRA_AUTOPILOT_RUN_END_POST: "off" })).requests, []);
  });

  test("a terminating turn posts its run end but no allocation record", async () => {
    const { requests, plan } = await posts(capState(withFree(0)));
    assert.ok(plan.debug.allocation, "the turn was engaged");
    assert.deepEqual(requests.map((r) => r.url), ["/api/autopilot/run-end"]);
  });

  /** Run the CLI with every urlopen replaced by one that reports its URL and fails, so nothing leaves the process. */
  const runWithBase = (state: any, base: string) => {
    const t = makeTmp();
    try {
      writeFileSync(
        join(t.dir, "sitecustomize.py"),
        "import sys, urllib.request\n" +
          "def _blocked(req, timeout=None):\n" +
          "    print('urlopen', req.full_url, file=sys.stderr)\n" +
          "    raise OSError('blocked by the test')\n" +
          "urllib.request.urlopen = _blocked\n",
      );
      writeDecideInputs(t, state);
      const spec = decideSpawn(t, { now: NOW, env: { PYTHONPATH: t.dir, HYDRA_API_BASE: base, HYDRA_AUTOPILOT_RUN_END_POST: "" } });
      const r = spawnSync("python3", spec.args, { env: spec.env, encoding: "utf-8" });
      assert.equal(r.status, 0, r.stderr);
      return { plan: JSON.parse(r.stdout), stderr: r.stderr };
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  };
  const drained = () => capState(withFree(0));

  test("an empty API base reads as unset for both posts, and the Plan is still printed", () => {
    const turn = runWithBase(served(), "");
    assert.deepEqual(dispatched(turn.plan), ["dev_target@alpha"]);
    assert.match(turn.stderr, /^urlopen http:\/\/localhost:4000\/api\/allocation\/turns$/m);
    assert.match(runWithBase(drained(), "").stderr, /^urlopen http:\/\/localhost:4000\/api\/autopilot\/run-end$/m);
  });

  test("an API base with no scheme is logged for both posts, and the Plan is still printed", () => {
    const turn = runWithBase(served(), "no-scheme");
    assert.deepEqual(dispatched(turn.plan), ["dev_target@alpha"]);
    assert.match(turn.stderr, /allocation turn POST to no-scheme\/api\/allocation\/turns failed .*unknown url type/);
    const end = runWithBase(drained(), "no-scheme");
    assert.deepEqual(end.plan.actions.map((a: any) => a.type), ["terminate"]);
    assert.match(end.stderr, /run-end POST failed .*unknown url type/);
  });

  test("a refused post is logged with the turn's identity and the Plan is still printed", async () => {
    const { requests, plan, stderr } = await posts(served(), {}, 500);
    assert.equal(requests.length, 1);
    assert.deepEqual(dispatched(plan), ["dev_target@alpha"]);
    assert.match(stderr, /allocation turn POST to .* failed \(run_id=\S+ turn=\d+\)/);
  });
});
