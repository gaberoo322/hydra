/**
 * Drift guard: experiment_target design-concept invariants (cost-gate membership,
 * Orchestrator vocabulary, operator-only surface guard prose). Decide-side
 * re-fire and priority pins live in decide-signal-classes.test.mts.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FIVE_HOUR_THROTTLE_T1_CLASSES, PACING_SHEDDABLE_CLASSES } from "../src/cost/eligibility.ts";

const ROOT = resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("experiment_target cost-gate membership (INV-9)", () => {
  test("is shed at the 5h T1 tier but NOT in the pacing-shed list", () => {
    assert.ok(FIVE_HOUR_THROTTLE_T1_CLASSES.includes("experiment_target"));
    assert.ok(!PACING_SHEDDABLE_CLASSES.includes("experiment_target"));
  });
  test("sibling research_target keeps its T1 membership", () => {
    assert.ok(FIVE_HOUR_THROTTLE_T1_CLASSES.includes("research_target"));
  });
});

describe("Orchestrator carries no Target domain vocabulary (INV-1, INV-10)", () => {
  const files = [
    "scripts/autopilot/decide.py",
    "scripts/autopilot/decide_base.py",
    "scripts/autopilot/decide_selectors/experiment.py",
    "scripts/autopilot/render-dispatch.py",
    "scripts/target/experiment-escalations.ts",
    "src/autopilot/turn-snapshot/target-experiment.ts",
    "src/schemas/target-experiment-status.ts",
  ];
  const banned = [/strategy\/grid/i, /backtest/i, /hold-out/i, /admission packet/i, /\bpaper\b/i];
  const budgetNumbers = [/\b2 in[- ]flight\b/i, /\b10 looks?\b/i, /\b500 grid points?\b/i, /\b3\/15\b/, /\b15 retirements?\b/i];
  for (const f of files) {
    test(`${f} has no banned Target vocabulary`, () => {
      const text = read(f);
      for (const re of banned) assert.ok(!re.test(text), `${f} matches ${re}`);
    });
  }
  for (const f of files) {
    test(`${f} carries no Target loop-budget numbers`, () => {
      const text = read(f);
      for (const re of budgetNumbers) assert.ok(!re.test(text), `${f} matches ${re}`);
    });
  }
  test("sibling guard: the budget patterns match a budget-number sample but not an unrelated count", () => {
    const sample = "2 in flight, 10 looks, 500 grid points, 3/15 retirements";
    assert.ok(budgetNumbers.every((re) => re.test(sample)));
    assert.ok(!budgetNumbers.some((re) => re.test("2 slots in the table, 10 retries per hour")));
  });
  test("classes.json experiment_target notes carry no banned vocabulary", () => {
    const row = JSON.parse(read("scripts/autopilot/classes.json")).classes.find((c: any) => c.name === "experiment_target");
    for (const re of banned) assert.ok(!re.test(row.notes), `notes match ${re}`);
  });
  test("sibling guard: the banned patterns do match a Target-vocabulary sample", () => {
    assert.ok(banned.every((re) => re.test("Strategy/grid backtest hold-out admission packet paper")));
  });
});

describe("operator-only surface guard stays in the experiment playbook (INV-5)", () => {
  const playbook = read("docs/operator-playbooks/hydra-target-experiment.md");
  test("the one push command runs the guard script and pushes only when it clears", () => {
    assert.match(playbook, /before EVERY push/);
    assert.match(playbook, /experiment-surface-guard\.ts --target "\$\{TARGET_NAME:\?[^}]*\}" --repo "\$\{TARGET_WT:\?\}" && git -C "\$\{TARGET_WT:\?\}" push/);
    assert.match(playbook, /abort without pushing/);
    assert.equal(playbook.match(/git (?:-C \S+ )?push/g)?.length, 1, "no second push path bypasses the guard");
  });
  test("the dispatch task text also forbids overlapping the Target surface", () => {
    assert.match(read("scripts/autopilot/render-dispatch.py"), /never push a diff that overlaps the Target Manifest surface/);
  });
});

describe("step mode orders the status read, the red own PR repair and the reconcile (INV-3, INV-4, INV-7)", () => {
  const stepMode = read("docs/operator-playbooks/hydra-target-experiment.md").split("## mode: step")[1].split("## Commit, guard, push")[0];
  const step = (n: number) => stepMode.split("\n").find((l) => l.startsWith(`${n}. `)) ?? "";
  test("the status read comes first and stops only on an explicit pause", () => {
    assert.match(step(2), /Read the status/);
    assert.match(step(2), /only if it says `paused: true`/);
    assert.match(step(2), /unreachable or non-version-1 status never blocks the repair/);
    assert.match(step(3), /Fix a red own PR forward/);
  });
  test("an unusable status stops only the new step, after the red own PR repair", () => {
    assert.match(step(4), /Stop if the status was unusable/);
  });
  test("the red own PR repair goes through isolation and the guarded push before the final reconcile", () => {
    assert.match(step(3), /\*\*Isolate\*\*.*\*\*Commit, guard, push\*\*.*\*\*Reconcile again\*\*, and stop/);
    assert.match(step(8), /\*\*Commit, guard, push\*\*/);
  });
  test("the ordinary step still reconciles again after the work is done", () => {
    assert.match(step(7), /\*\*Do the step\.\*\*/);
    assert.match(step(9), /\*\*Reconcile again\*\*/);
  });
});
