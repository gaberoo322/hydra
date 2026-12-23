/**
 * Global concurrency cap and cross-line order (ADR-0048 Decision 5, #6068): the
 * pure arbiter in scripts/autopilot/decide_allocation.py, table-tested directly.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { AllocationSnapshotSchema, type AllocationSnapshot } from "../src/schemas/allocation-query.ts";
import { ORCHESTRATOR_LINE } from "../src/schemas/allocation.ts";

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
  const free = (alloc: unknown, a: number, b: number, c: number) =>
    py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(alloc))}))
print(json.dumps(da.free_slots(alloc, plan_reaped_in_flight=${a}, occupied_pipeline_slots=${b}, plan_redispatched=${c})))`);

  test("a reaped non-overhead dispatch frees its slot for this turn", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 5 }), CSB({ inFlight: 3 })]), 2, 0, 0), [6, 2]);
  });

  test("occupied pipeline slots floor the snapshot's in-flight count", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 1 })]), 0, 4, 0), [4, 4]);
  });

  test("escalation and instant-death re-dispatches count toward in-flight", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 2 })]), 0, 0, 3), [5, 3]);
  });

  test("a full cap leaves zero free and never goes negative", () => {
    assert.deepEqual(free(field([ORCH({ inFlight: 12 })]), 0, 0, 0), [12, 0]);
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
print(json.dumps(da.free_slots(a, plan_reaped_in_flight=0, occupied_pipeline_slots=0, plan_redispatched=0)))`);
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
