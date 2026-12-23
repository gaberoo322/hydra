/**
 * Global concurrency cap and cross-line order (ADR-0048 Decision 5, #6068): the
 * pure arbiter in scripts/autopilot/decide_allocation.py, table-tested directly.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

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

/** Arbitrate `proposals` (slot key -> line, in emission order) against `alloc` with `free` slots. */
function arbitrate(alloc: unknown, proposals: Array<[string, string]>, free: number) {
  return py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(alloc))}))
props = [da.Proposal(k, l) for k, l in json.loads(${JSON.stringify(JSON.stringify(proposals))})]
r = da.arbitrate(alloc, props, ${free})
print(json.dumps({"admitted": list(r.admitted), "held": list(r.held), "lineOrder": list(r.line_order), "marker": r.marker}))
`);
}

const ORCH = (over: Partial<LineSpec> = {}): LineSpec => ({ line: "orchestrator", setShare: 25, normalizedDeficit: 0, inFlight: 0, ...over });
const CSB = (over: Partial<LineSpec> = {}): LineSpec => ({ line: "csb", setShare: 75, normalizedDeficit: 0, inFlight: 0, ...over });

describe("read_allocation", () => {
  test("a missing allocation key reads as None so decide stays inert", () => {
    assert.equal(py(`import decide_allocation as da, json; print(json.dumps(da.read_allocation(None)))`), null);
  });

  test("an invalid allocation file reads as unusable with the reason", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": True, "value": {"concurrencyCap": None, "unmeteredReason": "allocation-invalid", "lines": []}})
print(json.dumps([a.usable, a.reason]))`);
    assert.deepEqual(r, [false, "allocation-invalid"]);
  });

  test("a degraded allocation field and a malformed one are unusable and never raise", () => {
    const r = py(`
import json, decide_allocation as da
out = [da.read_allocation({"ok": False, "reason": "fetch-failed"}), da.read_allocation("nope"), da.read_allocation({"ok": True, "value": {"concurrencyCap": 8, "lines": "x"}})]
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
  const props: Array<[string, string]> = [
    ["dev_orch", "orchestrator"],
    ["dev_target@csb", "csb"],
    ["research_orch", "orchestrator"],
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
    const r = arbitrate(field([ORCH({ normalizedDeficit: -0.9 }), CSB({ normalizedDeficit: 0.5 })]), [["dev_orch", "orchestrator"]], 1);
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
      [["dev_target@csb", "csb"], ["dev_target@other", "other"], ["dev_orch", "orchestrator"]],
      1,
    );
    assert.deepEqual(r.held, ["dev_target@csb", "dev_target@other"]);
    assert.deepEqual(r.lineOrder, ["orchestrator", "other", "csb"]);
  });

  test("a metered arbitration owes no reason marker", () => {
    assert.equal(arbitrate(field([ORCH(), CSB()]), props, 1).marker, null);
  });
});

describe("arbitrate — unmetered weighted round-robin", () => {
  const unmetered = (lines: LineSpec[]) => field(lines, { metered: false, unmeteredReason: "ledger-empty" });

  test("free slots split in proportion to set share and name the unmetered reason", () => {
    const props: Array<[string, string]> = [
      ["a1", "orchestrator"],
      ["a2", "orchestrator"],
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
    const r = arbitrate(unmetered([ORCH({ inFlight: 3 }), CSB({ inFlight: 0 })]), [["a", "orchestrator"], ["b", "csb"]], 1);
    assert.deepEqual(r.admitted, ["b"]);
  });

  test("equal cost ties go to the earlier proposal", () => {
    const r = arbitrate(unmetered([ORCH({ setShare: 50 }), CSB({ setShare: 50 })]), [["a", "orchestrator"], ["b", "csb"]], 1);
    assert.deepEqual(r.admitted, ["a"]);
  });
});

describe("mothballed lines and the line of a class", () => {
  test("a Target line at 0% or absent from the file is mothballed; the orchestrator line never is", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(field([ORCH(), CSB({ setShare: 0 })])))}))
print(json.dumps([da.is_mothballed(a, "csb"), da.is_mothballed(a, "unlisted"), da.is_mothballed(a, "orchestrator")]))`);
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
    assert.deepEqual(r, ["orchestrator", "csb"]);
  });
});

describe("slot-wait bookkeeping", () => {
  const step = (open: Record<string, number>, now: number, props: Array<[string, string]>, admitted: string[]) =>
    py(`
import json, decide_allocation as da
props = [da.Proposal(k, l) for k, l in json.loads(${JSON.stringify(JSON.stringify(props))})]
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
    assert.deepEqual(step({ csb: 900 }, 1000, [["a", "orchestrator"]], ["a"]), [{}, []]);
  });

  test("a line admitted on its first turn records no sample", () => {
    assert.deepEqual(step({}, 1000, [["a", "csb"]], ["a"]), [{}, []]);
  });
});

describe("arbitrate — overhead bypass and unusable allocation", () => {
  const run = (alloc: unknown, props: Array<[string, string, boolean]>, free: number | null) =>
    py(`
import json, decide_allocation as da
alloc = da.read_allocation(json.loads(${JSON.stringify(JSON.stringify(alloc))}))
props = [da.Proposal(k, l, o) for k, l, o in json.loads(${JSON.stringify(JSON.stringify(props))})]
r = da.arbitrate(alloc, props, ${free === null ? "None" : free})
print(json.dumps({"admitted": list(r.admitted), "held": list(r.held), "lineOrder": list(r.line_order), "marker": r.marker}))
`);

  test("an overhead proposal is admitted outside the free slots and never held", () => {
    const r = run(field([ORCH(), CSB()]), [["dev_orch", "orchestrator", false], ["health", "orchestrator", true]], 0);
    assert.deepEqual(r.admitted, ["health"]);
    assert.deepEqual(r.held, ["dev_orch"]);
  });

  test("an overhead proposal does not consume a free slot or enter the line order", () => {
    const r = run(
      field([ORCH({ normalizedDeficit: 0.1 }), CSB({ normalizedDeficit: 0.5 })]),
      [["health", "csb", true], ["dev_orch", "orchestrator", false], ["dev_target@csb", "csb", false]],
      1,
    );
    assert.deepEqual(r.admitted, ["health", "dev_target@csb"]);
    assert.deepEqual(r.held, ["dev_orch"]);
  });

  test("a non-overhead proposal is still held by a zero cap", () => {
    const r = run(field([ORCH()]), [["dev_orch", "orchestrator", false]], 0);
    assert.deepEqual([r.admitted, r.held], [[], ["dev_orch"]]);
  });

  test("an unusable allocation admits every proposal in emission order with no marker", () => {
    const r = run({ ok: false, reason: "allocation-invalid" }, [["a", "csb", false], ["b", "orchestrator", false]], 0);
    assert.deepEqual([r.admitted, r.held, r.marker], [["a", "b"], [], null]);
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

describe("read_allocation — huge numbers", () => {
  test("an int beyond float range in a line's share reads as the default instead of raising", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": True, "value": {"metered": True, "unmeteredReason": None, "concurrencyCap": 8, "lines": [{"line": "csb", "setShare": 10**400, "normalizedDeficit": 10**400, "inFlight": 0}]}})
print(json.dumps(a is not None))`);
    assert.equal(r, true);
  });

  test("a finite share still reads through unchanged", () => {
    const r = py(`
import json, decide_allocation as da
a = da.read_allocation({"ok": True, "value": {"metered": True, "unmeteredReason": None, "concurrencyCap": 8, "lines": [{"line": "csb", "setShare": 75, "normalizedDeficit": 0.5, "inFlight": 0}]}})
print(json.dumps([a.lines["csb"].set_share, a.lines["csb"].normalized_deficit]))`);
    assert.deepEqual(r, [75, 0.5]);
  });
});

describe("arbitrate — metered ranking of lines receiving nothing", () => {
  const props: Array<[string, string]> = [
    ["dev_target@ghost", "ghost"],
    ["dev_target@zero", "zero"],
    ["dev_orch", "orchestrator"],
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

  test("a funded line with a zero deficit still outranks nothing-lines and keeps emission order among funded ties", () => {
    const r = arbitrate(field([ORCH(), CSB()]), [["dev_target@csb", "csb"], ["dev_orch", "orchestrator"]], 2);
    assert.deepEqual(r.admitted, ["dev_target@csb", "dev_orch"]);
  });
});

describe("arbitrate — an allocation with no orchestrator entry", () => {
  const lines = [CSB({ normalizedDeficit: -0.3 }), CSB({ line: "zero", setShare: 0, normalizedDeficit: 0.9 })];
  const props: Array<[string, string]> = [
    ["dev_target@zero", "zero"],
    ["dev_target@csb", "csb"],
    ["dev_orch", "orchestrator"],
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
      [["dev_target@zero", "zero"], ["dev_orch", "orchestrator"]],
      1,
    );
    assert.deepEqual(r.admitted, ["dev_orch"]);
  });
});
