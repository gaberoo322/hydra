/**
 * Per-(class, Target) slot addressing and the Target-paused admission gate
 * (ADR-0048 D1, #6067): the slot-key helper, the stamp / render lookup by slot key,
 * the pause gate and its independent plan invariant. Each case drives the Python
 * module at its own interface and reads the names it asserts from that module.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DIR = join(REPO_ROOT, "scripts", "autopilot");

function py(body: string): any {
  const code =
    `import json, sys, importlib.util\nsys.path.insert(0, ${JSON.stringify(DIR)})\n` +
    `def load(name, file):\n` +
    `    spec = importlib.util.spec_from_file_location(name, ${JSON.stringify(DIR + "/")} + file)\n` +
    `    m = importlib.util.module_from_spec(spec); sys.modules[name] = m; spec.loader.exec_module(m); return m\n` +
    body;
  const r = spawnSync("python3", ["-I", "-c", code], { encoding: "utf8", env: { ...process.env, HYDRA_AUTOPILOT_STATE: "/nonexistent-state.json" } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop() as string);
}

const PLAN_TWO_TARGETS =
  `plan = {"actions": [` +
  `{"type": "dispatch", "slot": "dev_target", "skill": "hydra-target-build", "targetId": "alpha"},` +
  `{"type": "dispatch", "slot": "dev_target", "skill": "hydra-target-build", "targetId": "beta"}]}\n`;

describe("slot key (taxonomy.slot_key / split_slot_key)", () => {
  test("a _target class on a named Target is <class>@<targetId>, and it splits back", () => {
    const r = py(
      `import taxonomy\n` +
        `k = taxonomy.slot_key("dev_target", "alpha")\n` +
        `print(json.dumps({"key": k, "sep": taxonomy.SLOT_KEY_SEP, "split": taxonomy.split_slot_key(k)}))`,
    );
    assert.equal(r.key, `dev_target${r.sep}alpha`);
    assert.deepEqual(r.split, ["dev_target", "alpha"]);
  });

  test("the bare class names the legacy lane, an _orch class and a bare key's split", () => {
    const r = py(
      `import taxonomy\n` +
        `print(json.dumps({"legacy": taxonomy.slot_key("dev_target"), "orch": taxonomy.slot_key("dev_orch", "alpha"), "split": taxonomy.split_slot_key("dev_target")}))`,
    );
    assert.equal(r.legacy, "dev_target");
    assert.equal(r.orch, "dev_orch");
    assert.deepEqual(r.split, ["dev_target", null]);
  });

  test("two same-class dispatches in one turn never share a dispatch token", () => {
    const r = py(
      `import taxonomy\n` +
        `a = taxonomy.dispatch_token("abcdef01", 3, "dev_target", "alpha"); b = taxonomy.dispatch_token("abcdef01", 3, "dev_target", "beta")\n` +
        `print(json.dumps({"a": a, "b": b, "legacy": taxonomy.dispatch_token("abcdef01", 3, "dev_target")}))`,
    );
    assert.notEqual(r.a, r.b);
    assert.equal(r.legacy, "abcdef01-t3-dev_target");
  });

  test("the dev_target token pattern matches the legacy and the named form from one definition", () => {
    const r = py(
      `import re, taxonomy\n` +
        `rx = re.compile("^" + taxonomy.dispatch_token_pattern("dev_target") + "$")\n` +
        `print(json.dumps([bool(rx.match(taxonomy.dispatch_token("abcdef01", 3, "dev_target"))), bool(rx.match(taxonomy.dispatch_token("abcdef01", 3, "dev_target", "alpha"))), bool(rx.match("abcdef01-t3-dev_orch"))]))`,
    );
    assert.deepEqual(r, [true, true, false]);
  });

  test("decide's synthesised worktree branch carries the Target id on a named dispatch only", () => {
    const r = py(
      `decide = load("decide", "decide.py")\n` +
        `st = {"run_id": "abcdef01-2345", "turn": 3}\n` +
        `print(json.dumps([decide._synthesize_worktree_branch(st, "dev_target"), decide._synthesize_worktree_branch(st, "dev_target", "alpha")]))`,
    );
    assert.equal(r[0], "worktree-agent-abcdef01-t3-dev_target");
    assert.equal(r[1], "worktree-agent-abcdef01-t3-dev_target-alpha");
  });
});

describe("Target pause is an admission gate (INV-15)", () => {
  const ADMIT =
    `import admission\n` +
    `def verdict(**over):\n` +
    `    kw = dict(dispatch_blocked=False, shed_classes=set(), slots={}, freed_slots=set(), scope="all", burned_classes=set(), orch_share_exceeded=False, rows=[{"name": "dev_target", "scope": "target"}])\n` +
    `    kw.update(over)\n` +
    `    return admission.admit("dev_target", **kw).gate\n`;

  test("a paused Target's dispatch is refused with the target-paused gate", () => {
    const r = py(ADMIT + `print(json.dumps([verdict(target_paused=True), admission.GATE_TARGET_PAUSED]))`);
    assert.equal(r[0], r[1]);
  });

  test("an unpaused Target is admitted", () => {
    const r = py(ADMIT + `print(json.dumps(verdict(target_paused=False)))`);
    assert.equal(r, null);
  });

  test("the usage hard stop outranks the Target pause, and the pause outranks slot busy", () => {
    const r = py(
      ADMIT +
        `print(json.dumps([verdict(target_paused=True, dispatch_blocked=True) == admission.GATE_USAGE_DISPATCH_BLOCKED, ` +
        `verdict(target_paused=True, slots={"dev_target": {"task_id": "x"}}) == admission.GATE_TARGET_PAUSED]))`,
    );
    assert.deepEqual(r, [true, true]);
  });

  test("decide records the refusal as an idle dispatch_decision and names the class in debug.target_paused", () => {
    const r = py(
      `decide = load("decide", "decide.py")\nimport admission\n` +
        `out = decide._RuleOutput()\n` +
        `decide._record_admission_refusal(out, {"run_id": "abcdef01-2345", "turn": 1}, 1000, "dev_target", admission.GATE_TARGET_PAUSED, "all", burned_reason="x")\n` +
        `ev = out.events[-1]\n` +
        `print(json.dumps({"outcome": ev.get("outcome"), "in_set": ev.get("outcome") in decide.DISPATCH_DECISION_OUTCOMES, "debug": out.debug.get("target_paused")}))`,
    );
    assert.equal(r.outcome, "idle");
    assert.equal(r.in_set, true);
    assert.deepEqual(r.debug, ["dev_target"]);
  });
});

describe("assert_invariants refuses a dispatch for a paused Target (INV-15)", () => {
  const CHECK =
    `ai = load("ai", "assert_invariants.py")\n` +
    `def verdict(targets, target_id="alpha"):\n` +
    `    state = {"turn_snapshot": {"targets": targets}}\n` +
    `    act = {"type": "dispatch", "slot": "dev_target"}\n` +
    `    if target_id: act["targetId"] = target_id\n` +
    `    try:\n        ai.check_inv011([act], state)\n    except ai.InvariantError as e:\n        return e.code\n` +
    `    return None\n`;

  test("a paused Target's dispatch raises the Target-pause invariant while a running one passes", () => {
    const r = py(
      CHECK +
        `print(json.dumps([verdict({"alpha": {"paused": True}}), verdict({"alpha": {"paused": False}, "beta": {"paused": True}})]))`,
    );
    assert.equal(r[0], "INV-011");
    assert.equal(r[1], null);
  });

  test("a Target the snapshot does not list reads as paused (fail closed)", () => {
    const r = py(CHECK + `print(json.dumps(verdict({"beta": {"paused": False}})))`);
    assert.equal(r, "INV-011");
  });

  test("an unreadable pause value (non-boolean) reads as paused", () => {
    const r = py(CHECK + `print(json.dumps(verdict({"alpha": {"paused": "no"}})))`);
    assert.equal(r, "INV-011");
  });

  test("a legacy dispatch carrying no targetId is not subject to the Target pause", () => {
    const r = py(CHECK + `print(json.dumps(verdict({"alpha": {"paused": True}}, target_id=None)))`);
    assert.equal(r, null);
  });
});

describe("stamp-slot and render-dispatch address a dispatch by slot key (INV-10)", () => {
  const STAMP = `ss = load("ss", "stamp-slot.py")\n` + PLAN_TWO_TARGETS;

  test("<class>@<targetId> selects that Target's action; the other Target's is untouched", () => {
    const r = py(
      STAMP +
        `import taxonomy\n` +
        `a = ss.find_dispatch(plan, taxonomy.slot_key("dev_target", "beta"))\n` +
        `print(json.dumps(a["targetId"]))`,
    );
    assert.equal(r, "beta");
  });

  test("a bare class two plan dispatches share is refused and nothing is stamped", () => {
    const r = py(
      STAMP +
        `state = {"run_id": "abcdef012345", "turn": 2, "slots": {}}\n` +
        `try:\n    ss.stamp(state, plan, "dev_target", "tid", "sonnet", 1000); code = "stamped"\n` +
        `except ss.AmbiguousSlotError:\n    code = "ambiguous"\n` +
        `print(json.dumps({"code": code, "slots": state["slots"]}))`,
    );
    assert.equal(r.code, "ambiguous");
    assert.deepEqual(r.slots, {});
  });

  test("a bare class one plan dispatch names still resolves as before", () => {
    const r = py(
      `ss = load("ss", "stamp-slot.py")\n` +
        `plan = {"actions": [{"type": "dispatch", "slot": "dev_target", "skill": "hydra-target-build"}]}\n` +
        `print(json.dumps(ss.find_dispatch(plan, "dev_target")["slot"]))`,
    );
    assert.equal(r, "dev_target");
  });

  test("two Targets stamp two distinct slots into an empty state.slots, each naming its Target and its own dispatch id", () => {
    const r = py(
      STAMP +
        `import taxonomy\n` +
        `state = {"run_id": "abcdef012345", "turn": 2, "slots": {}}\n` +
        `ka, kb = taxonomy.slot_key("dev_target", "alpha"), taxonomy.slot_key("dev_target", "beta")\n` +
        `ss.stamp(state, plan, ka, "t1", "sonnet", 1000); ss.stamp(state, plan, kb, "t2", "sonnet", 1000)\n` +
        `print(json.dumps({"keys": sorted(state["slots"]), "ka": ka, "kb": kb, "a": state["slots"][ka], "b": state["slots"][kb], "signal": state.get("signal_last_fired")}))`,
    );
    assert.deepEqual(r.keys, [r.ka, r.kb].sort());
    assert.equal(r.a.target, "alpha");
    assert.equal(r.b.target, "beta");
    assert.notEqual(r.a.dispatch_id, r.b.dispatch_id);
    assert.ok(r.a.dispatch_id.endsWith("-alpha"));
    assert.equal(r.signal, null, "a pipeline class is never stamped as a signal");
  });

  test("a legacy dispatch is stamped under the bare class with no target field", () => {
    const r = py(
      `ss = load("ss", "stamp-slot.py")\n` +
        `plan = {"actions": [{"type": "dispatch", "slot": "dev_target", "skill": "hydra-target-build"}]}\n` +
        `state = {"run_id": "abcdef012345", "turn": 2, "slots": {}}\n` +
        `ss.stamp(state, plan, "dev_target", "t1", "sonnet", 1000)\n` +
        `print(json.dumps({"keys": list(state["slots"]), "rec": state["slots"]["dev_target"]}))`,
    );
    assert.deepEqual(r.keys, ["dev_target"]);
    assert.equal("target" in r.rec, false);
    assert.equal(r.rec.dispatch_id, "worktree-agent-abcdef01-t2-dev_target");
  });

  test("a signal class stamps signal_last_fired from the taxonomy kind, not from key presence", () => {
    const r = py(
      `ss = load("ss", "stamp-slot.py")\n` +
        `plan = {"actions": [{"type": "dispatch", "slot": "sweep_orch", "skill": "hydra-sweep"}]}\n` +
        `state = {"run_id": "abcdef012345", "turn": 2, "slots": {}}\n` +
        `ss.stamp(state, plan, "sweep_orch", "t1", "sonnet", 1000)\n` +
        `print(json.dumps({"slots": state["slots"], "fired": state["signal_last_fired"]}))`,
    );
    assert.deepEqual(r.slots, {});
    assert.deepEqual(r.fired, { sweep_orch: 1000 });
  });

  test("the slot record's target field is a declared SLOT_FIELDS row", () => {
    const r = py(`import run_ledger\nprint(json.dumps([f["name"] for f in run_ledger.SLOT_FIELDS]))`);
    assert.ok(r.includes("target"));
  });

  test("a rendered named-Target prompt names the Target id and --target <id>; a legacy prompt names neither", () => {
    const r = py(
      `rd = load("rd", "render-dispatch.py")\nimport decide_base as db\n` +
        `blocks = {k: "[" + k + "]" for k in ("self_guard", "default_guard", "never_dev_orch", "never_dev_target", "never_qa_orch")}\n` +
        `def prompt(extra):\n` +
        `    a = db.make_dispatch("dev_target", "hydra-target-build", intent=db.TargetFresh()); a["isolation"] = "self"; a.update(extra)\n` +
        `    return rd.render_prompt("dev_target", a, {"run_id": "abcdef012345", "turn": 2}, blocks, "hydra-target-build", None)\n` +
        `print(json.dumps({"named": prompt({"targetId": "alpha"}), "legacy": prompt({})}))`,
    );
    assert.match(r.named, /--target alpha/);
    assert.match(r.named, /CYCLE_ID=`abcdef01-t2-dev_target-alpha`/);
    assert.doesNotMatch(r.legacy, /--target/);
  });
});
