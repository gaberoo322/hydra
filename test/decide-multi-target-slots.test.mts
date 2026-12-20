/**
 * Multi-Target slot addressing (ADR-0048 Decision 1, issue #6152): the slot-key
 * helper in taxonomy.py, the per-Target dispatch id, and how stamp-slot.py and
 * render-dispatch.py address a plan action by slot key.
 */
import test, { describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ledgerState } from "./_helpers/decide-harness.mts";
import { withTurnSnapshot } from "./_helpers/turn-snapshot-state.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const AUTOPILOT = join(REPO_ROOT, "scripts", "autopilot");
const RUN_ID = "4dfd1dc9-e7ae-4729-af27-ab7fac74ef29";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Run a Python snippet inside scripts/autopilot (stdlib modules importable); the result is JSON on stdout. */
function py(code: string, env: Record<string, string> = {}): unknown {
  const r = spawnSync("python3", ["-c", code], { cwd: AUTOPILOT, encoding: "utf-8", env: { ...process.env, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

const devTarget = (targetId?: string): Record<string, unknown> => ({
  type: "dispatch",
  slot: "dev_target",
  skill: "hydra-target-build",
  isolation: "self",
  intent: { kind: "TargetFresh" },
  worktreeBranch: `worktree-agent-4dfd1dc9-t4-dev_target${targetId ? `-${targetId}` : ""}`,
  ...(targetId ? { targetId } : {}),
});

function cli(script: string, args: string[], actions: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), "multi-target-slots-"));
  dirs.push(dir);
  const statePath = join(dir, "state.json");
  const planPath = join(dir, "plan.json");
  const stateBefore = withTurnSnapshot(ledgerState({ run_id: RUN_ID, turn: 4, usage_eligibility: { allow: true, reasons: {} } }));
  writeFileSync(statePath, JSON.stringify(stateBefore));
  writeFileSync(planPath, JSON.stringify({ turn: 4, run_id: RUN_ID, actions }));
  const r = spawnSync("python3", [join(AUTOPILOT, script), ...args], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...process.env, HYDRA_AUTOPILOT_STATE: statePath, HYDRA_AUTOPILOT_PLAN: planPath },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", statePath, stateBefore };
}

describe("slot key helper (taxonomy.py)", () => {
  test("compose and split round-trip a named Target and a bare class", () => {
    const out = py(`
import json, taxonomy as t
named = t.slot_key("dev_target", "csb")
print(json.dumps({"named": named, "split": t.split_slot_key(named), "bare": t.slot_key("dev_orch"), "bareSplit": t.split_slot_key("dev_orch"), "sep": t.SLOT_KEY_SEPARATOR}))
`) as { named: string; split: string[]; bare: string; bareSplit: string[]; sep: string };
    assert.equal(out.named, `dev_target${out.sep}csb`);
    assert.deepEqual(out.split, ["dev_target", "csb"]);
    assert.equal(out.bare, "dev_orch");
    assert.deepEqual(out.bareSplit, ["dev_orch", null]);
  });

  test("a named-Target dispatch name carries the Target id; the legacy lane name is unchanged", () => {
    const out = py(`
import json, taxonomy as t
print(json.dumps({"named": t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", 4, "dev_target", "csb"),
                  "legacy": t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", 4, "dev_target")}))
`) as { named: string; legacy: string };
    assert.equal(out.legacy, "worktree-agent-4dfd1dc9-t4-dev_target");
    assert.equal(out.named, "worktree-agent-4dfd1dc9-t4-dev_target-csb");
  });

  test("two same-class dispatches for different Targets in one turn never share a dispatch id", () => {
    const out = py(`
import json, taxonomy as t
a = t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", 4, "dev_target", "alpha")
b = t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", 4, "dev_target", "beta")
print(json.dumps([a, b]))
`) as string[];
    assert.notEqual(out[0], out[1]);
  });
});

describe("dispatch-name helpers", () => {
  test("a numeric-string turn is coerced like the legacy derivation; a junk turn falls to 0", () => {
    const out = py(`
import json, taxonomy as t
print(json.dumps([t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", "7", "dev_orch"),
                  t.synthesize_dispatch_name("4dfd1dc9-e7ae-4729-af27-ab7fac74ef29", "x", "dev_orch")]))
`) as string[];
    assert.deepEqual(out, ["worktree-agent-4dfd1dc9-t7-dev_orch", "worktree-agent-4dfd1dc9-t0-dev_orch"]);
  });

  test("the QA builder token accepts a per-Target dev_target dispatch id and the legacy one", () => {
    const out = py(`
import json
import decide
f = decide._qa_target_builder_token
print(json.dumps([f({"worktreeBranch": "worktree-agent-4dfd1dc9-t4-dev_target-alpha"}), f({"worktreeBranch": "worktree-agent-4dfd1dc9-t4-dev_target"}), f({"worktreeBranch": "claude-cycle-2026"})]))
`) as (string | null)[];
    assert.deepEqual(out, ["4dfd1dc9-t4-dev_target-alpha", "4dfd1dc9-t4-dev_target", null]);
  });
});

describe("stamp-slot.py addresses the action by slot key", () => {
  const stampProbe = (planActions: Record<string, unknown>[], key: string, stateSlots: Record<string, unknown> = {}) =>
    py(
      `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("stamp_slot", "stamp-slot.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
state = {"run_id": "${RUN_ID}", "turn": 4, "slots": json.loads(sys.argv[1])}
plan = {"actions": json.loads(sys.argv[2])}
rec = m.stamp(state, plan, sys.argv[3], "abc123", "sonnet", now=1000)
print(json.dumps({"state": state, "record": rec}))
`.replace("sys.argv[1]", JSON.stringify(JSON.stringify(stateSlots)))
        .replace("sys.argv[2]", JSON.stringify(JSON.stringify(planActions)))
        .replace("sys.argv[3]", JSON.stringify(key)),
    ) as { state: { slots: Record<string, Record<string, unknown> | null> }; record: Record<string, unknown> };

  test("a named-Target stamp fills only that Target's slot key and records the Target id", () => {
    const out = stampProbe([devTarget("alpha"), devTarget("beta")], "dev_target@alpha");
    assert.deepEqual(Object.keys(out.state.slots), ["dev_target@alpha"]);
    assert.equal(out.record.target, "alpha");
    assert.equal(out.state.slots["dev_target@alpha"]?.dispatch_id, "worktree-agent-4dfd1dc9-t4-dev_target-alpha");
  });

  test("a bare-class stamp of a single legacy action keeps the bare slot key and records no Target", () => {
    const out = stampProbe([devTarget()], "dev_target", { dev_target: null });
    assert.deepEqual(Object.keys(out.state.slots), ["dev_target"]);
    assert.equal("target" in out.record, false);
  });

  test("a named-Target stamp fills a slot even though its key is absent from state.slots", () => {
    const out = stampProbe([devTarget("alpha")], "dev_target@alpha", {});
    assert.ok(out.state.slots["dev_target@alpha"], "a named Target has no pre-seeded key, so the taxonomy kind decides");
  });

  test("a bare-class stamp whose key is absent from state.slots is a signal stamp, not a slot", () => {
    const out = stampProbe([devTarget()], "dev_target", {});
    assert.deepEqual(Object.keys(out.state.slots), []);
    assert.ok(out.record.signal_last_fired, "the unnamed lane keeps the key-in-state.slots decision");
  });

  test("a named-Target action without worktreeBranch derives a per-Target dispatch id", () => {
    const { worktreeBranch: _drop, ...bare } = devTarget("alpha");
    const out = stampProbe([bare], "dev_target@alpha");
    assert.equal(out.state.slots["dev_target@alpha"]?.dispatch_id, `worktree-agent-4dfd1dc9-t4-dev_target-alpha`);
  });

  test("a legacy action without worktreeBranch derives the unsuffixed dispatch id", () => {
    const { worktreeBranch: _drop, ...bare } = devTarget();
    const out = stampProbe([bare], "dev_target", { dev_target: null });
    assert.equal(out.state.slots["dev_target"]?.dispatch_id, "worktree-agent-4dfd1dc9-t4-dev_target");
  });

  test("the claim skip reason and recorder argv resolve a slot key to its class and Target", () => {
    const out = py(
      `
import importlib.util, json
spec = importlib.util.spec_from_file_location("stamp_slot", "stamp-slot.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
act = {"slot": "dev_target", "targetId": "alpha", "intent": {"kind": "TargetFresh"}}
argv = m.build_record_argv(act, "abc123", "dev_target@alpha", "${RUN_ID}", 4)
dev = {"slot": "dev_orch", "intent": {"kind": "Fresh"}, "anchor": "issue-7"}
print(json.dumps({
  "named": m.claim_skip_reason({"slots": {}}, act, "dev_target@alpha"),
  "bareAbsent": m.claim_skip_reason({"slots": {}}, dev, "dev_orch"),
  "barePresent": m.claim_skip_reason({"slots": {"dev_orch": None}}, dev, "dev_orch"),
  "cls": argv[argv.index("--class") + 1], "target": argv[argv.index("--target") + 1]}))
`,
    ) as { named: string | null; bareAbsent: string | null; barePresent: string | null; cls: string; target: string };
    assert.equal(out.named, "target-scope");
    assert.equal(out.bareAbsent, "signal-class");
    assert.notEqual(out.barePresent, "signal-class");
    assert.equal(out.cls, "dev_target");
    assert.equal(out.target, "alpha");
  });

  test("a bare class naming two actions exits non-zero and writes nothing", () => {
    const r = cli("stamp-slot.py", ["dev_target", "abc123", "sonnet"], [devTarget("alpha"), devTarget("beta")]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /name one as dev_target@<targetId>.*nothing written/);
    assert.deepEqual(JSON.parse(spawnSync("cat", [r.statePath], { encoding: "utf-8" }).stdout), r.stateBefore);
  });

  test("claim on an ambiguous bare class is refused", () => {
    const r = cli("stamp-slot.py", ["claim", "dev_target"], [devTarget("alpha"), devTarget("beta")]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /nothing claimed/);
  });
});

describe("render-dispatch.py addresses the action by slot key", () => {
  test("a named-Target prompt names the Target id and the literal --target flag", () => {
    const r = cli("render-dispatch.py", ["dev_target@beta"], [devTarget("alpha"), devTarget("beta")]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.slot, "dev_target");
    assert.equal(out.target, "beta");
    assert.match(out.prompt, /--target beta/);
    assert.doesNotMatch(out.prompt, /--target alpha/);
  });

  test("a legacy-lane prompt carries no Target line", () => {
    const r = cli("render-dispatch.py", ["dev_target"], [devTarget()]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal("target" in out, false);
    assert.doesNotMatch(out.prompt, /--target/);
  });

  test("a bare class naming two actions exits non-zero and renders nothing", () => {
    const r = cli("render-dispatch.py", ["dev_target"], [devTarget("alpha"), devTarget("beta")]);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /name one as dev_target@<targetId>/);
  });
});

describe("reap.py completion addresses the slot by key", () => {
  const occupied = (taskId: string, target?: string): Record<string, unknown> => ({
    skill: "hydra-target-build",
    started_epoch: Math.floor(Date.now() / 1000) - 60,
    task_id: taskId,
    dispatch_id: `worktree-agent-4dfd1dc9-t4-dev_target${target ? `-${target}` : ""}`,
    ...(target ? { target } : {}),
  });

  const reap = (slots: Record<string, unknown>, args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "multi-target-reap-"));
    dirs.push(dir);
    const statePath = join(dir, "state.json");
    const logPath = join(dir, "nightly.log");
    writeFileSync(
      statePath,
      JSON.stringify(
        ledgerState({
          run_id: RUN_ID,
          turn: 4,
          limits: { token_budget: 2_000_000, subagent_max_tokens: 400_000, subagent_hard_max_tokens: 800_000, scope: "all" },
          slots,
        }),
      ),
    );
    const r = spawnSync("python3", [join(AUTOPILOT, "reap.py"), "completion", ...args], {
      cwd: dir,
      encoding: "utf-8",
      env: {
        ...process.env,
        HYDRA_AUTOPILOT_STATE: statePath,
        HYDRA_AUTOPILOT_LOG: logPath,
        HYDRA_API_BASE: "http://127.0.0.1:1",
        HYDRA_AUTOPILOT_REDIS_CLI: "true",
        HYDRA_REAP_WORKTREE_GC: "0",
        HYDRA_AUTOPILOT_GH_CLI: "false",
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const after = py(`import json\nprint(json.dumps(json.load(open(${JSON.stringify(statePath)}))))`) as { slots: Record<string, unknown> };
    return { slots: after.slots, stdout: r.stdout ?? "" };
  };

  test("a slot key frees only that Target's slot and the run-log line names the Target", () => {
    const out = reap(
      { "dev_target@alpha": occupied("tA", "alpha"), "dev_target@beta": occupied("tB", "beta") },
      ["dev_target@alpha", "tA", "1000", "hydra-target-build"],
    );
    assert.equal(out.slots["dev_target@alpha"], null);
    assert.notEqual(out.slots["dev_target@beta"], null);
    assert.match(out.stdout, /slot_complete class=dev_target .* target=alpha/);
  });

  test("a bare class falls back to the one Target slot stamped with the completing task id", () => {
    const out = reap(
      { "dev_target@alpha": occupied("tA", "alpha"), "dev_target@beta": occupied("tB", "beta") },
      ["dev_target", "tB", "1000", "hydra-target-build"],
    );
    assert.equal(out.slots["dev_target@beta"], null);
    assert.notEqual(out.slots["dev_target@alpha"], null);
    assert.match(out.stdout, /slot_complete class=dev_target .* target=beta/);
  });

  test("a key whose slot holds a different task id is refused and frees nothing", () => {
    const out = reap({ "dev_target@alpha": occupied("tA", "alpha") }, ["dev_target@alpha", "tOther", "1000", "hydra-target-build"]);
    assert.notEqual(out.slots["dev_target@alpha"], null);
    assert.doesNotMatch(out.stdout, /slot_complete/);
  });

  test("a legacy bare slot is freed as before and its run-log line carries no Target", () => {
    const out = reap({ dev_target: occupied("tL") }, ["dev_target", "tL", "1000", "hydra-target-build"]);
    assert.equal(out.slots.dev_target, null);
    assert.match(out.stdout, /slot_complete class=dev_target /);
    assert.doesNotMatch(out.stdout, /target=/);
  });
});

describe("inflight seed keys a Target dispatch by slot key", () => {
  const dispatch = (sessionId: string, skill = "hydra-target-build") => ({
    sessionId,
    skill,
    dispatchId: `worktree-agent-${sessionId}`,
    startedAt: "2026-12-20T00:00:00.000Z",
  });

  test("the TS slot-key separator is the one taxonomy.py defines", async () => {
    const { SLOT_KEY_SEPARATOR } = await import("../src/autopilot/slot-key.ts");
    const out = py(`import json, taxonomy as t\nprint(json.dumps(t.SLOT_KEY_SEPARATOR))`);
    assert.equal(SLOT_KEY_SEPARATOR, out);
  });

  test("two Targets' dev_target dispatches each seed their own slot key", async () => {
    const { deriveInflightSlotSeed } = await import("../src/autopilot/run-lifecycle-state.ts");
    const { composeSlotKey } = await import("../src/autopilot/slot-key.ts");
    const seed = deriveInflightSlotSeed(
      [dispatch("aaa1"), dispatch("bbb2")],
      new Map([["aaa1", "alpha"], ["bbb2", "beta"]]),
    );
    assert.deepEqual(Object.keys(seed).sort(), [composeSlotKey("dev_target", "alpha"), composeSlotKey("dev_target", "beta")].sort());
    assert.equal(seed[composeSlotKey("dev_target", "alpha")]?.target, "alpha");
  });

  test("a Target dispatch with no resolvable Target id seeds the bare class key", async () => {
    const { deriveInflightSlotSeed } = await import("../src/autopilot/run-lifecycle-state.ts");
    const seed = deriveInflightSlotSeed([dispatch("ccc3")], new Map());
    assert.deepEqual(Object.keys(seed), ["dev_target"]);
    assert.equal(seed.dev_target?.target, undefined);
  });

  test("only one seed is kept per slot key, the newest-first dispatch winning", async () => {
    const { deriveInflightSlotSeed } = await import("../src/autopilot/run-lifecycle-state.ts");
    const seed = deriveInflightSlotSeed([dispatch("new1"), dispatch("old2")], new Map([["new1", "alpha"], ["old2", "alpha"]]));
    assert.equal(Object.keys(seed).length, 1);
    assert.equal(Object.values(seed)[0]?.task_id, "new1");
  });

  test("an orchestrator dispatch is never keyed by a Target even when the map names its agent", async () => {
    const { deriveInflightSlotSeed } = await import("../src/autopilot/run-lifecycle-state.ts");
    const seed = deriveInflightSlotSeed([dispatch("ddd4", "hydra-dev")], new Map([["ddd4", "alpha"]]));
    assert.deepEqual(Object.keys(seed), ["dev_orch"]);
  });
});

describe("decide.py slot_history names the Target", () => {
  const historyOf = (slots: Record<string, unknown>, task: string, eventSlot = "dev_target") =>
    py(`
import json, decide
state = {"slots": json.loads(${JSON.stringify(JSON.stringify(slots))}), "slot_events": [{"event": "subagent_stop", "slot": ${JSON.stringify(eventSlot)}, "status": "success", "task_id": ${JSON.stringify(task)}, "ts_epoch": 5}]}
decide._rule_slot_events(state, 100)
print(json.dumps(state["slot_history"]))
`) as Record<string, unknown>[];

  test("a completion of a Target's slot records that Target in slot_history", () => {
    const [entry] = historyOf({ "dev_target@alpha": { task_id: "tA" }, "dev_target@beta": { task_id: "tB" } }, "tB");
    assert.equal(entry?.target, "beta");
  });

  test("an event already carrying a slot key records its Target in slot_history", () => {
    const [entry] = historyOf({ "dev_target@alpha": { task_id: "tA" } }, "tA", "dev_target@alpha");
    assert.equal(entry?.target, "alpha");
  });

  test("a legacy bare slot completion leaves the slot_history entry without a target", () => {
    const [entry] = historyOf({ dev_target: { task_id: "tL" } }, "tL");
    assert.equal("target" in (entry ?? {}), false);
  });
});

describe("taxonomy.slot_for_task", () => {
  const find = (cls: string, task: string) =>
    py(`
import json, taxonomy as t
slots = {"dev_target@alpha": {"task_id": "tA"}, "dev_target@beta": {"task_id": "tB"}, "dev_orch": {"task_id": "tO"}}
print(json.dumps(t.slot_for_task(slots, ${JSON.stringify(cls)}, ${JSON.stringify(task)})))
`) as string | null;

  test("finds the Target slot stamped with the task", () => {
    assert.equal(find("dev_target", "tB"), "dev_target@beta");
  });

  test("a bare-keyed slot, another class's task, or an empty task id match nothing", () => {
    assert.equal(find("dev_orch", "tO"), null);
    assert.equal(find("dev_target", "tO"), null);
    assert.equal(find("dev_target", ""), null);
  });
});

/** Python snippet runner with a `load(name, file)` helper for modules whose file name is not importable. */
function pyLoad(body: string): any {
  const prelude =
    `import json, sys, importlib.util\n` +
    `def load(name, file):\n` +
    `    spec = importlib.util.spec_from_file_location(name, ${JSON.stringify(AUTOPILOT + "/")} + file)\n` +
    `    m = importlib.util.module_from_spec(spec); sys.modules[name] = m; spec.loader.exec_module(m); return m\n`;
  return py(prelude + body, { HYDRA_AUTOPILOT_STATE: "/nonexistent-state.json" });
}

describe("Target pause is an admission gate (INV-15)", () => {
  const ADMIT =
    `import admission\n` +
    `def verdict(**over):\n` +
    `    kw = dict(dispatch_blocked=False, shed_classes=set(), slots={}, freed_slots=set(), scope="all", burned_classes=set(), orch_share_exceeded=False, rows=[{"name": "dev_target", "scope": "target"}])\n` +
    `    kw.update(over)\n` +
    `    return admission.admit("dev_target", **kw).gate\n`;

  test("a paused Target's dispatch is refused with the target-paused gate", () => {
    const r = pyLoad(ADMIT + `print(json.dumps([verdict(target_paused=True), admission.GATE_TARGET_PAUSED]))`);
    assert.equal(r[0], r[1]);
  });

  test("an unpaused Target is admitted", () => {
    const r = pyLoad(ADMIT + `print(json.dumps(verdict(target_paused=False)))`);
    assert.equal(r, null);
  });

  test("the usage hard stop outranks the Target pause, and the pause outranks slot busy", () => {
    const r = pyLoad(
      ADMIT +
        `print(json.dumps([verdict(target_paused=True, dispatch_blocked=True) == admission.GATE_USAGE_DISPATCH_BLOCKED, ` +
        `verdict(target_paused=True, slots={"dev_target": {"task_id": "x"}}) == admission.GATE_TARGET_PAUSED]))`,
    );
    assert.deepEqual(r, [true, true]);
  });

  test("decide records the refusal as an idle dispatch_decision and names the class in debug.target_paused", () => {
    const r = pyLoad(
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
    const r = pyLoad(
      CHECK +
        `print(json.dumps([verdict({"alpha": {"paused": True}}), verdict({"alpha": {"paused": False}, "beta": {"paused": True}})]))`,
    );
    assert.equal(r[0], "INV-011");
    assert.equal(r[1], null);
  });

  test("a Target the snapshot does not list reads as paused (fail closed)", () => {
    const r = pyLoad(CHECK + `print(json.dumps(verdict({"beta": {"paused": False}})))`);
    assert.equal(r, "INV-011");
  });

  test("an unreadable pause value (non-boolean) reads as paused", () => {
    const r = pyLoad(CHECK + `print(json.dumps(verdict({"alpha": {"paused": "no"}})))`);
    assert.equal(r, "INV-011");
  });

  test("a legacy dispatch carrying no targetId is not subject to the Target pause", () => {
    const r = pyLoad(CHECK + `print(json.dumps(verdict({"alpha": {"paused": True}}, target_id=None)))`);
    assert.equal(r, null);
  });
});
