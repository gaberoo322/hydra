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
import { ledgerState, runDecide, runDecideReadBack } from "./_helpers/decide-harness.mts";
import { TARGET_SIGNAL_KEYS } from "../src/schemas/turn-snapshot.ts";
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

/** Run `reap.py completion <args>` against `state` on disk; returns the slots it left and its stdout. */
function reapCompletion(state: Record<string, unknown>, args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "multi-target-reap-"));
  dirs.push(dir);
  const statePath = join(dir, "state.json");
  const logPath = join(dir, "nightly.log");
  writeFileSync(statePath, JSON.stringify(state));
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

  const reap = (slots: Record<string, unknown>, args: string[]) =>
    reapCompletion(
      ledgerState({
        run_id: RUN_ID,
        turn: 4,
        limits: { token_budget: 2_000_000, subagent_max_tokens: 400_000, subagent_hard_max_tokens: 800_000 },
        slots,
      }),
      args,
    );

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
    `    kw = dict(dispatch_blocked=False, shed_classes=set(), slots={}, freed_slots=set(), burned_classes=set())\n` +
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
        `decide._record_admission_refusal(out, {"run_id": "abcdef01-2345", "turn": 1}, 1000, "dev_target", admission.GATE_TARGET_PAUSED, burned_reason="x")\n` +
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

// ---------------------------------------------------------------------------
// Per-Target decision lanes (#6067, ADR-0048 D1): decide() runs every `_target`
// class once per Target in the snapshot's `targets` map.
// ---------------------------------------------------------------------------

const WORK = { target_board_work_available: true, target_wip_saturated: false };
const RESEARCH_DUE = { target_board_research_due: true };
const entry = (signals: Record<string, unknown>, paused: unknown = false) => ({
  signals,
  paused,
  risk_surface: { ok: true, surfaceRepoRelative: ["web/src/"] },
});

/** A ledger whose Turn Snapshot carries `targets` (and, when given, the flat Target signals a legacy read sees). */
function fleetState(targets: Record<string, unknown> | undefined, flat: Record<string, unknown> = {}, over: Record<string, unknown> = {}): any {
  const state = withTurnSnapshot(ledgerState({ signals: flat, ...over }));
  if (targets !== undefined) state.turn_snapshot.targets = targets;
  return state;
}

const dispatches = (plan: any, slot: string): any[] => plan.actions.filter((a: any) => a.type === "dispatch" && a.slot === slot);
const targetsOf = (plan: any, slot: string): (string | undefined)[] => dispatches(plan, slot).map((a) => a.targetId);

describe("decide runs each _target class once per Target (INV-3, INV-4, INV-20)", () => {
  test("two Targets each get their own dev_target dispatch in one Plan, with distinct dispatch ids", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK), beta: entry(WORK) }), null);
    assert.deepEqual(targetsOf(plan, "dev_target").sort(), ["alpha", "beta"]);
    const ids = dispatches(plan, "dev_target").map((a) => a.worktreeBranch);
    assert.equal(new Set(ids).size, 2);
    for (const a of dispatches(plan, "dev_target")) assert.ok(String(a.worktreeBranch).endsWith(`-${a.targetId}`), a.worktreeBranch);
  });

  test("a Target's own facts decide its dispatch: a Target with no work gets none even when the flat signals say work", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK), beta: entry({ target_board_work_available: false }) }, WORK), null);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["alpha"]);
  });

  test("an orchestrator class never carries a targetId", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK) }, { orch_work_available: true }), null);
    const orch = plan.actions.filter((a: any) => a.type === "dispatch" && /_orch$/.test(a.slot));
    assert.ok(orch.length > 0, "fixture must dispatch an orchestrator class");
    for (const a of orch) assert.equal("targetId" in a, false, JSON.stringify(a));
  });

  test("an empty targets map runs no _target class", () => {
    const plan = runDecide(fleetState({}, WORK), null);
    assert.deepEqual(dispatches(plan, "dev_target"), []);
  });

  test("the pipeline loop stays class-major: every dev_target dispatch precedes every research_target dispatch", () => {
    const plan = runDecide(fleetState({ alpha: entry({ ...WORK, ...RESEARCH_DUE }), beta: entry({ ...WORK, ...RESEARCH_DUE }) }), null);
    const order = plan.actions.filter((a: any) => a.type === "dispatch").map((a: any) => a.slot);
    const lastDev = order.lastIndexOf("dev_target");
    const firstResearch = order.indexOf("research_target");
    assert.ok(lastDev >= 0 && firstResearch > lastDev, order.join(","));
  });
});

describe("per-Target isolation (INV-5, INV-6, INV-7)", () => {
  test("an occupied dev_target slot of one Target never blocks another Target", () => {
    const slots = { "dev_target@alpha": { skill: "hydra-target-build", task_id: "t1", started: "t0", started_epoch: 1, dispatch_id: "x" } };
    const plan = runDecide(fleetState({ alpha: entry(WORK), beta: entry(WORK) }, {}, { slots }), null);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["beta"]);
  });

  test("an occupied bare dev_target slot is unattributed and blocks every Target", () => {
    const slots = { dev_target: { skill: "hydra-target-build", task_id: "t1", started: "t0", started_epoch: 1, dispatch_id: "x" } };
    const plan = runDecide(fleetState({ alpha: entry(WORK), beta: entry(WORK) }, {}, { slots }), null);
    assert.deepEqual(dispatches(plan, "dev_target"), []);
  });

  test("a null bare dev_target slot is inert", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK) }, {}, { slots: { dev_target: null } }), null);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["alpha"]);
  });

  test("a re-fire stamp recorded for one Target is never read when deciding another", () => {
    const now = Math.floor(Date.now() / 1000);
    const state = fleetState({ alpha: entry(RESEARCH_DUE), beta: entry(RESEARCH_DUE) }, {}, { signal_last_fired: { "research_target@alpha": now } });
    const plan = runDecide(state, null);
    assert.deepEqual(targetsOf(plan, "research_target"), ["beta"]);
  });

  test("a dispatch stamps its Target's own slot-key re-fire entry and no bare one", () => {
    const { stateAfter } = runDecideReadBack(fleetState({ alpha: entry(RESEARCH_DUE) }), null);
    assert.ok(stateAfter.signal_last_fired["research_target@alpha"] > 0);
    assert.equal(stateAfter.signal_last_fired.research_target, 0);
  });

  test("a Target's resume pin records its own dev_target_resume_inflight entry", () => {
    const pick = { ...WORK, target_dev_resume_pick: { issue: 176, pr: 57, branch: "feature/resume-176" } };
    const { plan, stateAfter } = runDecideReadBack(fleetState({ alpha: entry(pick), beta: entry(WORK) }), null);
    assert.equal(dispatches(plan, "dev_target").length, 2);
    const rec = stateAfter.dev_target_resume_inflight.alpha;
    assert.equal(rec.branch, "feature/resume-176");
    assert.ok(rec.token.endsWith("-dev_target-alpha"), rec.token);
    assert.equal("beta" in stateAfter.dev_target_resume_inflight, false);
  });

  test("a burned Target slot key blocks that Target and not another", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK), beta: entry(WORK) }, {}, { burned_classes: ["dev_target@alpha"] }), null);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["beta"]);
  });
});

describe("per-Target streaks, item stamps and lane write-back (INV-5, INV-6)", () => {
  test("new evidence resets only its own Target's zero-yield streak", () => {
    const now = Math.floor(Date.now() / 1000);
    const backoff = { streak: 3, last_fired: now, fingerprint: "r=1|p=" };
    const sets = (ready: number[]) => entry({ ...WORK, target_ready_issue_numbers: ready, target_open_pr_numbers: [] });
    const state = fleetState({ alpha: sets([2]), beta: sets([1]) }, {}, {
      zero_yield_backoff: { "dev_target@alpha": backoff, "dev_target@beta": backoff },
    });
    const { plan, stateAfter } = runDecideReadBack(state, null);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["alpha"]);
    assert.equal(stateAfter.zero_yield_backoff["dev_target@alpha"].streak, 1);
    assert.deepEqual(stateAfter.zero_yield_backoff["dev_target@beta"], backoff);
  });

  const ORCH_SETS = { orch_work_available: true, orch_ready_issue_numbers: [2], orch_open_pr_numbers: [] };
  const ORCH_BACKOFF = (now: number) => ({ dev_orch: { streak: 5, last_fired: now - 60, fingerprint: "r=1|p=" } });

  test("a changed Orchestrator set resets the dev_orch streak against the real state on an empty fleet", () => {
    const now = Math.floor(Date.now() / 1000);
    const { plan, stateAfter } = runDecideReadBack(fleetState({}, ORCH_SETS, { zero_yield_backoff: ORCH_BACKOFF(now) }), null);
    assert.equal(dispatches(plan, "dev_orch").length, 1);
    assert.equal(stateAfter.zero_yield_backoff.dev_orch.streak, 1, "reset to 0 then the dispatch stamps 1");
  });

  test("a changed Orchestrator set resets the dev_orch streak on a named fleet, leaving every Target streak alone", () => {
    const now = Math.floor(Date.now() / 1000);
    const alphaBackoff = { streak: 3, last_fired: now, fingerprint: "r=1|p=" };
    const state = fleetState({ alpha: entry({ ...WORK, target_ready_issue_numbers: [1], target_open_pr_numbers: [] }) }, ORCH_SETS, {
      zero_yield_backoff: { ...ORCH_BACKOFF(now), "dev_target@alpha": alphaBackoff },
    });
    const { plan, stateAfter } = runDecideReadBack(state, null);
    assert.equal(dispatches(plan, "dev_orch").length, 1);
    assert.equal(stateAfter.zero_yield_backoff.dev_orch.streak, 1);
    assert.deepEqual(stateAfter.zero_yield_backoff["dev_target@alpha"], alphaBackoff);
  });

  test("a sweep reads, stamps and prunes only its own Target's item stamps", () => {
    const now = Math.floor(Date.now() / 1000);
    const triage = entry({ needs_triage_target: true, target_needs_triage_items: [11] });
    const state = fleetState({ alpha: triage, beta: triage }, {}, {
      target_triage_item_stamps: { "alpha#11": now - 60, "alpha#99": 5, "beta#7": 5 },
    });
    const { plan, stateAfter } = runDecideReadBack(state, null);
    assert.deepEqual(targetsOf(plan, "sweep_target"), ["beta"]);
    const { "beta#11": betaStamp, ...rest } = stateAfter.target_triage_item_stamps;
    assert.ok(betaStamp >= now, String(betaStamp));
    assert.deepEqual(rest, { "alpha#11": now - 60, "alpha#99": 5 });
  });

  const commitAfter = (mutate: string) =>
    py(`
import json, decide_lanes
real = {"signal_last_fired": {"sweep_orch": 1, "research_target@alpha": 2, "experiment_target@alpha": 3}}
rows = [{"name": n, "scope": "target"} for n in ("research_target", "experiment_target")]
lane = decide_lanes.Lanes(dict(real, turn_snapshot={"targets": {"alpha": {}}}), rows).for_target("alpha")
real = lane.real
real["signal_last_fired"]["sweep_orch"] = 50
${mutate}
lane.commit()
print(json.dumps(real["signal_last_fired"]))
`);

  test("a lane commit leaves a newer orchestrator-class stamp in place", () => {
    assert.deepEqual(commitAfter(`lane.state["signal_last_fired"]["research_target"] = 9`), {
      sweep_orch: 50,
      "research_target@alpha": 9,
      "experiment_target@alpha": 3,
    });
  });

  test("a lane commit writes back its Target's removed stamp", () => {
    assert.deepEqual(commitAfter(`del lane.state["signal_last_fired"]["research_target"]`), {
      sweep_orch: 50,
      "experiment_target@alpha": 3,
    });
  });
});

describe("a paused Target drains (INV-15, INV-16)", () => {
  test("a paused Target gets no dispatch from any rule while another Target still dispatches", () => {
    const plan = runDecide(fleetState({ alpha: entry({ ...WORK, ...RESEARCH_DUE }, true), beta: entry({ ...WORK, ...RESEARCH_DUE }) }), null);
    const forAlpha = plan.actions.filter((a: any) => a.type === "dispatch" && a.targetId === "alpha");
    assert.deepEqual(forAlpha, []);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["beta"]);
    assert.deepEqual(targetsOf(plan, "research_target"), ["beta"]);
  });

  test("the refusal names the paused Target's slot key in plan.debug.target_paused", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK, true) }), null);
    assert.ok(plan.debug.target_paused.includes("dev_target@alpha"), JSON.stringify(plan.debug.target_paused));
    assert.ok(plan.debug.target_paused.includes("sweep_target@alpha"), "the signal rule's refusals join the pipeline rule's");
  });

  test("an unreadable pause value reads as paused", () => {
    const plan = runDecide(fleetState({ alpha: entry(WORK, "no"), beta: entry(WORK, null) }), null);
    assert.deepEqual(dispatches(plan, "dev_target"), []);
  });

  test("the usage hard stop stops every Target", () => {
    const state = fleetState({ alpha: entry(WORK), beta: entry(WORK) }, {}, { usage_eligibility: { allow: false, reasons: {} } });
    const plan = runDecide(state, null);
    assert.deepEqual(plan.actions.filter((a: any) => a.type === "dispatch"), []);
  });

  test("a Fable instant death on a Target's slot is replayed for that Target, with its own dispatch id", () => {
    const branch = "worktree-agent-4dfd1dc9-t3-dev_target-alpha";
    const state = fleetState({ alpha: entry({}), beta: entry({}) }, {}, {
      run_id: RUN_ID,
      turn: 3,
      slots: { "dev_target@alpha": { skill: "hydra-target-build", task_id: "abc123", started: "t0", started_epoch: 1, dispatch_id: branch } },
      last_dispatch_by_class: {
        "dev_target@alpha": { turn: 2, skill: "hydra-target-build", prompt_args: { attempt: 1 }, intent: { kind: "TargetFresh", anchor: "issue-9" }, worktreeBranch: branch },
      },
    });
    const death = { type: "completion", slot: "dev_target", task_id: "abc123", total_tokens: 0, tool_uses: 0, duration_ms: 800, notice: "You're out of usage credits" };
    const plan = runDecide(state, null, [death]);
    assert.deepEqual(targetsOf(plan, "dev_target"), ["alpha"]);
    assert.equal(dispatches(plan, "dev_target")[0].prompt_args.escalate_model, "opus");
  });

  const unslottedReplay = (targets: Record<string, unknown>, slots: Record<string, unknown>) => {
    const branch = "worktree-agent-4dfd1dc9-t3-dev_target-alpha";
    const state = fleetState(targets, {}, {
      run_id: RUN_ID,
      turn: 3,
      slots,
      last_dispatch_by_class: { "dev_target@alpha": { turn: 2, skill: "hydra-target-build", prompt_args: {}, intent: { kind: "TargetFresh", anchor: "issue-9" }, worktreeBranch: branch } },
    });
    const death = { type: "completion", slot: "dev_target@alpha", task_id: "abc123", total_tokens: 0, tool_uses: 0, duration_ms: 800, notice: "You're out of usage credits" };
    return runDecide(state, null, [death]);
  };
  const suppressedBy = (plan: any) => plan.reasons.filter((r: string) => r.startsWith("instant-death-replay-suppressed:dev_target@alpha:"));

  test("an instant-death replay is suppressed while a bare-keyed slot is occupied", () => {
    const busy = { skill: "hydra-target-build", task_id: "other", started: "t0", started_epoch: 1, dispatch_id: "x" };
    const plan = unslottedReplay({ alpha: entry({}) }, { dev_target: busy });
    assert.deepEqual(dispatches(plan, "dev_target"), []);
    assert.equal(suppressedBy(plan).length, 1, JSON.stringify(plan.reasons));
  });

  test("an instant-death replay for a Target the snapshot no longer lists is suppressed", () => {
    const plan = unslottedReplay({ beta: entry({}) }, {});
    assert.deepEqual(dispatches(plan, "dev_target"), []);
    assert.equal(suppressedBy(plan).length, 1, JSON.stringify(plan.reasons));
  });

  test("an instant-death replay for a paused Target is suppressed", () => {
    const branch = "worktree-agent-4dfd1dc9-t3-dev_target-alpha";
    const state = fleetState({ alpha: entry({}, true) }, {}, {
      run_id: RUN_ID,
      turn: 3,
      slots: { "dev_target@alpha": { skill: "hydra-target-build", task_id: "abc123", started: "t0", started_epoch: 1, dispatch_id: branch } },
      last_dispatch_by_class: { "dev_target@alpha": { turn: 2, skill: "hydra-target-build", prompt_args: {}, intent: { kind: "TargetFresh", anchor: "issue-9" }, worktreeBranch: branch } },
    });
    const death = { type: "completion", slot: "dev_target@alpha", task_id: "abc123", total_tokens: 0, tool_uses: 0, duration_ms: 800, notice: "You're out of usage credits" };
    const plan = runDecide(state, null, [death]);
    assert.deepEqual(dispatches(plan, "dev_target"), []);
    assert.ok(plan.reasons.some((r: string) => r.startsWith("instant-death-replay-suppressed:dev_target@alpha")), JSON.stringify(plan.reasons));
  });
});

describe("a signal-class completion carrying the bare class joins its Target's dispatch (INV-10)", () => {
  const branch = "worktree-agent-4dfd1dc9-t3-sweep_target-alpha";
  const action = { type: "dispatch", slot: "sweep_target", targetId: "alpha", skill: "hydra-target-sweep", worktreeBranch: branch };
  const stampedLedger = () =>
    py(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("stamp_slot", "stamp-slot.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
record = {"turn": 3, "skill": "hydra-target-sweep", "prompt_args": {"escalate_model": "fable"}, "worktreeBranch": "${branch}"}
state = {"run_id": "${RUN_ID}", "turn": 3, "slots": {}, "last_dispatch_by_class": {"sweep_target@alpha": record}}
m.stamp(state, {"actions": [json.loads(${JSON.stringify(JSON.stringify(action))})]}, "sweep_target@alpha", "abc123", "fable", now=1000)
print(json.dumps(state["last_dispatch_by_class"]))
`) as Record<string, unknown>;
  const replayOf = (taskId: string) => {
    const state = fleetState({ alpha: entry({}), beta: entry({}) }, {}, { run_id: RUN_ID, turn: 3, last_dispatch_by_class: stampedLedger() });
    const death = { type: "completion", slot: "sweep_target", task_id: taskId, total_tokens: 0, tool_uses: 0, duration_ms: 800, notice: "You're out of usage credits" };
    return runDecide(state, null, [death]);
  };

  test("a Fable instant death is replayed on opus for the Target that dispatched it", () => {
    const plan = replayOf("abc123");
    assert.deepEqual(targetsOf(plan, "sweep_target"), ["alpha"], JSON.stringify(plan.reasons));
    assert.equal(dispatches(plan, "sweep_target")[0].prompt_args.escalate_model, "opus");
  });

  test("a task id no Target dispatch was stamped with replays nothing", () => {
    assert.deepEqual(dispatches(replayOf("zzz999"), "sweep_target"), []);
  });
});

describe("one-Target plan parity with the legacy lane (INV-19)", () => {
  const facts = { ...WORK, ...RESEARCH_DUE, needs_triage_target: true, target_needs_triage_items: [11, 12] };
  const shape = (plan: any) =>
    plan.actions
      .filter((a: any) => a.type === "dispatch")
      .map(({ slot, skill, prompt_args, intent }: any) => ({ slot, skill, prompt_args, intent }))
      .sort((a: any, b: any) => a.slot.localeCompare(b.slot));

  test("a snapshot naming exactly one Target dispatches the same set as the legacy lane for the same facts", () => {
    const legacy = runDecide(fleetState(undefined, facts), null);
    const named = runDecide(fleetState({ csb: entry(facts) }, facts), null);
    assert.ok(shape(legacy).length > 1, "fixture must dispatch several classes");
    assert.deepEqual(shape(named), shape(legacy));
    for (const a of legacy.actions.filter((x: any) => x.type === "dispatch")) assert.equal("targetId" in a, false);
  });

  test("the comparison diverges when the Target's own facts differ from the legacy facts", () => {
    const legacy = runDecide(fleetState(undefined, facts), null);
    const mutated = runDecide(fleetState({ csb: entry({ ...facts, target_board_work_available: false }) }, facts), null);
    assert.notDeepEqual(shape(mutated), shape(legacy));
  });
});

describe("per-Target ledger keys survive and validate", () => {
  const LEDGER = `import json, run_ledger\n`;
  test("item-stamp keys accept the <targetId>#<issue> form and drop other shapes", () => {
    const out = py(
      LEDGER +
        `f = run_ledger._norm_item_stamps\nctx = {"now": 2000}\n` +
        `print(json.dumps(f({"12": 100, "alpha#13": 100, "#14": 100, "alpha#x": 100, "alpha#15": 0}, ctx)))`,
    );
    assert.deepEqual(out, { "12": 100, "alpha#13": 100 });
  });

  test("a carried class keeps its per-Target stamp across a relaunch and an uncarried class re-arms", () => {
    const out = py(
      LEDGER +
        `ctx = run_ledger._carry_ctx(run_ledger.load_classes(), 2000)\n` +
        `carried = ctx["carry_classes"][0]\n` +
        `prior = {carried + "@alpha": 77, "discover_target@alpha": 88}\n` +
        `res = run_ledger._norm_signal_last_fired(prior, ctx)\n` +
        `print(json.dumps({"kept": res.get(carried + "@alpha"), "rearmed": "discover_target@alpha" in res}))`,
    ) as { kept: number; rearmed: boolean };
    assert.equal(out.kept, 77);
    assert.equal(out.rearmed, false);
  });

  test("the Python per-Target signal list is the TS TARGET_SIGNAL_KEYS", () => {
    const out = py(`import json, decide_lanes\nprint(json.dumps(list(decide_lanes.TARGET_SIGNAL_KEYS)))`);
    assert.deepEqual(out, [...TARGET_SIGNAL_KEYS]);
  });
});

describe("assert_invariants addresses slots by key (INV-002, INV-003)", () => {
  const CHECK =
    `ai = load("ai", "assert_invariants.py")\n` +
    `def verdict(fn, actions, state):\n` +
    `    try:\n        getattr(ai, fn)(actions, state)\n    except ai.InvariantError as e:\n        return e.code\n    return None\n` +
    `occ = {"task_id": "x"}\n` +
    `d = lambda t: {"type": "dispatch", "slot": "dev_target", "targetId": t}\n`;

  test("a Target dispatch into its own occupied slot key is refused while another Target's passes", () => {
    const r = pyLoad(
      CHECK + `st = {"slots": {"dev_target@alpha": occ}}\n` + `print(json.dumps([verdict("check_inv002", [d("alpha")], st), verdict("check_inv002", [d("beta")], st)]))`,
    );
    assert.deepEqual(r, ["INV-002", null]);
  });

  const reapThenDispatch = (slots: string) =>
    pyLoad(
      CHECK +
        `reap = {"type": "reap", "slot": "dev_target", "task_id": "x"}\n` +
        `print(json.dumps(verdict("check_inv002", [reap, d("alpha")], {"slots": ${slots}})))`,
    );

  test("a bare reap frees its Target's slot although the bare class key is seeded null", () => {
    assert.equal(reapThenDispatch(`{"dev_target": None, "dev_target@alpha": occ}`), null);
  });

  test("a bare reap of an occupied bare slot frees no Target slot held by another task", () => {
    assert.equal(reapThenDispatch(`{"dev_target": occ, "dev_target@alpha": {"task_id": "y"}}`), "INV-002");
  });

  test("two same-class dispatches for different Targets in one plan are not a double-fill", () => {
    const r = pyLoad(CHECK + `print(json.dumps(verdict("check_inv002", [d("alpha"), d("beta")], {"slots": {}})))`);
    assert.equal(r, null);
  });

  test("an occupied bare slot blocks a named-Target dispatch", () => {
    const r = pyLoad(CHECK + `print(json.dumps(verdict("check_inv002", [d("alpha")], {"slots": {"dev_target": occ}})))`);
    assert.equal(r, "INV-002");
  });

  test("a burned slot key refuses its Target only", () => {
    const r = pyLoad(
      CHECK + `st = {"burned_classes": ["dev_target@alpha"]}\n` + `print(json.dumps([verdict("check_inv003", [d("alpha")], st), verdict("check_inv003", [d("beta")], st)]))`,
    );
    assert.deepEqual(r, ["INV-003", null]);
  });
});

describe("a real named-Target stamp is addressed alike by claim, admission and reap", () => {
  const STAMP_TASK = "stampedTask1";
  const LIMITS = { token_budget: 2_000_000, subagent_max_tokens: 400_000, subagent_hard_max_tokens: 800_000 };

  /** The state after stamp-slot.py's `stamp` ran for a dev_target@alpha action; nothing hand-builds the slot. */
  function stampedAlpha(): { state: Record<string, any>; key: string } {
    const before = ledgerState({ run_id: RUN_ID, turn: 4, limits: LIMITS });
    before.turn_snapshot = { targets: { alpha: {}, beta: {} } };
    return py(`
import importlib.util, json, taxonomy
spec = importlib.util.spec_from_file_location("stamp_slot", "stamp-slot.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
state = json.loads(${JSON.stringify(JSON.stringify(before))})
act = ${JSON.stringify(devTarget("alpha"))}
m.stamp(state, {"actions": [act]}, "dev_target@alpha", "${STAMP_TASK}", "sonnet", 1000)
print(json.dumps({"state": state, "key": taxonomy.slot_key("dev_target", "alpha")}))
`) as { state: Record<string, any>; key: string };
  }

  /** Run claim_skip_reason on the stamped state with `dropBare` removing the seeded bare-class slot key. */
  function claimReason(arg: (key: string) => string, dropBare: boolean): string | null {
    const { state, key } = stampedAlpha();
    if (dropBare) delete state.slots["dev_target"];
    return py(`
import importlib.util, json
spec = importlib.util.spec_from_file_location("stamp_slot", "stamp-slot.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
state = json.loads(${JSON.stringify(JSON.stringify(state))})
act = ${JSON.stringify(devTarget("alpha"))}
print(json.dumps(m.claim_skip_reason(state, act, "${arg(key)}")))
`) as string | null;
  }

  test("claim treats the stamped Target's dispatch as target-scope for the slot key", () => {
    assert.equal(claimReason((key) => key, true), "target-scope");
  });

  test("claim reads ownership from the action's Target, so a bare class with no seeded slot key is target-scope", () => {
    assert.equal(claimReason(() => "dev_target", true), "target-scope");
  });

  test("admission sees the stamped slot busy in its own Target's lane view and free in another's", () => {
    const { state } = stampedAlpha();
    const out = py(`
import json, admission, decide_lanes, taxonomy
state = json.loads(${JSON.stringify(JSON.stringify(state))})
lanes = decide_lanes.Lanes(state, taxonomy.load_taxonomy())
def verdict(target):
    v = admission.admit("dev_target", dispatch_blocked=False, shed_classes=(), freed_slots=(), burned_classes=(),
                        slots=lanes.for_target(target).state["slots"])
    return [v.admitted, v.gate]
print(json.dumps({"alpha": verdict("alpha"), "beta": verdict("beta"), "busy": admission.GATE_SLOT_BUSY}))
`) as { alpha: [boolean, string | null]; beta: [boolean, string | null]; busy: string };
    assert.deepEqual(out.alpha, [false, out.busy]);
    assert.equal(out.beta[0], true);
  });

  test("reap frees exactly the key the stamp wrote and no other slot key", () => {
    const { state, key } = stampedAlpha();
    assert.notEqual(state.slots[key], null, "the stamp must have written the slot key");
    const others = Object.entries(state.slots as Record<string, unknown>).filter(([k]) => k !== key);
    const out = reapCompletion(state, [key, STAMP_TASK, "1000", "hydra-target-build"]);
    assert.equal(out.slots[key], null);
    assert.deepEqual(
      Object.entries(out.slots).filter(([k]) => k !== key),
      others,
    );
  });
});

describe("is_pipeline_class default rows come from the cached taxonomy", () => {
  test("two default-rows calls load classes.json at most once and explicit rows bypass the cache", () => {
    const out = py(`
import json, taxonomy
taxonomy._TAXONOMY_CACHE.clear()
calls = []
real = taxonomy.load_taxonomy
def counting(*a, **k):
    calls.append(1)
    return real(*a, **k)
taxonomy.load_taxonomy = counting
taxonomy.is_pipeline_class("dev_orch"); taxonomy.is_pipeline_class("dev_orch")
cached_loads = len(calls)
explicit = taxonomy.is_pipeline_class("dev_orch", [])
print(json.dumps({"cachedLoads": cached_loads, "explicit": explicit, "loadsAfterExplicit": len(calls)}))
`) as { cachedLoads: number; explicit: boolean; loadsAfterExplicit: number };
    assert.ok(out.cachedLoads <= 1, `load_taxonomy ran ${out.cachedLoads} times`);
    assert.equal(out.explicit, false);
    assert.equal(out.loadsAfterExplicit, out.cachedLoads);
  });
});

describe("synthesize_dispatch_name turn token", () => {
  const nameFor = (literal: string) =>
    py(`
import json, taxonomy as t
print(json.dumps(t.synthesize_dispatch_name("${RUN_ID}", ${literal}, "dev_orch")))
`) as string;

  test("a float turn gives turn token t0", () => {
    assert.equal(nameFor("7.0"), "worktree-agent-4dfd1dc9-t0-dev_orch");
  });

  test("a bool turn gives turn token t0", () => {
    assert.equal(nameFor("True"), "worktree-agent-4dfd1dc9-t0-dev_orch");
  });

  test("a +7 string turn gives turn token t0", () => {
    assert.equal(nameFor('"+7"'), "worktree-agent-4dfd1dc9-t0-dev_orch");
  });
});

describe("taxonomy slot-key helpers", () => {
  test("slot_class returns the class part of a key and of a bare class", () => {
    const out = py(`
import json, taxonomy as t
print(json.dumps([t.slot_class("dev_target@alpha"), t.slot_class("dev_orch")]))
`) as string[];
    assert.deepEqual(out, ["dev_target", "dev_orch"]);
  });

  test("is_target_id is true only for a non-empty string and never raises", () => {
    const out = py(`
import json, taxonomy as t
print(json.dumps([t.is_target_id("alpha"), t.is_target_id(""), t.is_target_id(None), t.is_target_id(7), t.is_target_id(["a"])]))
`) as boolean[];
    assert.deepEqual(out, [true, false, false, false, false]);
  });
});
