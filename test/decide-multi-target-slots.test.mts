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
