/**
 * experiment_target design-concept invariants (issue #5829, QA round 1):
 * INV-9 cost-gate membership, INV-1/INV-10 Orchestrator vocabulary drift guard,
 * INV-5 operator-only surface guard kept in the playbook. Decide-side
 * re-fire / priority pins live in decide-signal-classes.test.mts.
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
  for (const f of files) {
    test(`${f} has no banned Target vocabulary`, () => {
      const text = read(f);
      for (const re of banned) assert.ok(!re.test(text), `${f} matches ${re}`);
    });
  }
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
  test("intersects the diff with TARGET_RISK_SURFACE_JSON and aborts before pushing on overlap", () => {
    assert.match(playbook, /before EVERY push/);
    assert.match(playbook, /git diff --name-only origin\/main\.\.\.HEAD/);
    assert.match(playbook, /TARGET_RISK_SURFACE_JSON/);
    assert.match(playbook, /abort without pushing/);
  });
  test("the dispatch task text also forbids overlapping the Target surface", () => {
    assert.match(read("scripts/autopilot/render-dispatch.py"), /never push a diff that overlaps the Target Manifest surface/);
  });
});
