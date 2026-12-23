/**
 * Direction docs come from the active Target's `.hydra/direction/` (ADR-0048 D2,
 * issue #6073): outcomes, goals, roadmap and priorities resolve through the
 * Target Registry, read fresh, with no fallback to `config/direction/`.
 */
import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TARGET_REGISTRY_PATH_ENV, __resetTargetRegistryForTests } from "../src/target-registry.ts";
import { DIRECTION_DIR, resolveDirectionPath } from "../src/target/direction.ts";
import { loadOutcomes } from "../src/outcomes.ts";
import { loadProjectGoals } from "../src/project-goals.ts";
import { getCurrentMilestoneProgress } from "../src/config/roadmap.ts";
import { createRecommendationsRouter } from "../src/api/recommendations.ts";
import { CONFIG_SECTIONS } from "../src/api/config-io.ts";

const OUTCOMES_YAML = `outcomes:
  - name: widget-pnl
    kind: terminal
    direction: up
    source: file
    query: metrics/widget-pnl.txt
    baseline: 0
    target: 10
    noise_epsilon: 0.1
`;

let root: string;
let workspace: string;
let saved: string | undefined;

function writeRegistry(lifecycleLines: string[]): void {
  const entries = lifecycleLines
    .map(
      (lc, i) => `  - id: widget${i}
    repo: acme/widget${i}
    workspace: ${join(root, i === 0 ? "ws" : `ws${i}`)}
    baseBranch: main
    ciRunner: runner
    lifecycle: ${lc}`,
    )
    .join("\n");
  const file = join(root, "targets.yaml");
  writeFileSync(file, `targets:\n${entries}\n`);
  process.env[TARGET_REGISTRY_PATH_ENV] = file;
  __resetTargetRegistryForTests();
}

function putDirection(doc: string, body: string): void {
  const dir = join(workspace, DIRECTION_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, doc), body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "direction-from-target-"));
  workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  saved = process.env[TARGET_REGISTRY_PATH_ENV];
});

afterEach(() => {
  if (saved === undefined) delete process.env[TARGET_REGISTRY_PATH_ENV];
  else process.env[TARGET_REGISTRY_PATH_ENV] = saved;
  __resetTargetRegistryForTests();
  rmSync(root, { recursive: true, force: true });
});

describe("resolveDirectionPath", () => {
  test("resolves <workspace>/.hydra/direction/<doc> for the active Target", () => {
    writeRegistry(["active"]);
    assert.deepEqual(resolveDirectionPath("priorities.md"), { ok: true, path: join(workspace, DIRECTION_DIR, "priorities.md") });
  });

  test("an explicit Target id resolves that Target, not the active one", () => {
    writeRegistry(["active", "onboarding"]);
    assert.deepEqual(resolveDirectionPath("vision.md", "widget1"), {
      ok: true,
      path: join(root, "ws1", DIRECTION_DIR, "vision.md"),
    });
  });

  test("no active Target returns the registry's no-active-target code", () => {
    writeRegistry(["onboarding"]);
    const r = resolveDirectionPath("outcomes.yaml");
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "no-active-target");
  });

  test("an unknown Target id returns unknown-target", () => {
    writeRegistry(["active"]);
    const r = resolveDirectionPath("outcomes.yaml", "nope");
    assert.equal(r.ok === false && r.code, "unknown-target");
  });
});

describe("direction readers read the active Target's .hydra/direction", () => {
  test("loadOutcomes returns the Target's outcomes", async () => {
    writeRegistry(["active"]);
    putDirection("outcomes.yaml", OUTCOMES_YAML);
    const r = await loadOutcomes();
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok && r.outcomes.map((o) => o.name), ["widget-pnl"]);
  });

  test("loadOutcomes reads fresh: an edit between calls is visible", async () => {
    writeRegistry(["active"]);
    putDirection("outcomes.yaml", OUTCOMES_YAML);
    assert.equal((await loadOutcomes()).ok && (await loadOutcomes()).ok, true);
    putDirection("outcomes.yaml", OUTCOMES_YAML.replace("widget-pnl", "widget-pnl-2"));
    const r = await loadOutcomes();
    assert.deepEqual(r.ok && r.outcomes.map((o) => o.name), ["widget-pnl-2"]);
  });

  test("loadOutcomes with no active Target is ok:false, never an empty set", async () => {
    writeRegistry(["onboarding"]);
    const r = await loadOutcomes();
    assert.equal(r.ok, false);
    assert.match(r.ok === false ? r.errors.join("\n") : "", /no-active-target/);
  });

  test("loadOutcomes with a missing outcomes.yaml in an active Target is ok:false", async () => {
    writeRegistry(["active"]);
    const r = await loadOutcomes();
    assert.equal(r.ok, false);
    assert.match(r.ok === false ? r.errors.join("\n") : "", /direction-outcomes-missing/);
  });

  test("loadOutcomes with an explicit missing filePath keeps the ENOENT-to-empty seam", async () => {
    const r = await loadOutcomes(join(root, "absent.yaml"));
    assert.deepEqual(r, { ok: true, outcomes: [] });
  });

  test("an unresolvable Target is logged through the logger seam, never console.error", async () => {
    writeRegistry(["onboarding"]);
    const calls: unknown[][] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => { calls.push(args); };
    try {
      await loadOutcomes();
      await loadProjectGoals();
      await getCurrentMilestoneProgress();
    } finally {
      console.error = orig;
    }
    assert.equal(calls.length, 0);
  });

  test("loadProjectGoals reads the Target's goals.md, and is null with no active Target", async () => {
    writeRegistry(["active"]);
    putDirection("goals.md", "# Goals\n\n## Vision\nShip widgets\n");
    assert.notEqual(await loadProjectGoals(), null);
    writeRegistry(["onboarding"]);
    assert.equal(await loadProjectGoals(), null);
  });

  test("getCurrentMilestoneProgress reads the Target's roadmap.md, and is null with no active Target", async () => {
    writeRegistry(["active"]);
    putDirection("roadmap.md", "## M1\nstatus: active\n- [x] one\n- [ ] two\n");
    const progress = await getCurrentMilestoneProgress();
    assert.equal(progress?.name, "M1");
    assert.equal(progress?.done, 1);
    writeRegistry(["onboarding"]);
    assert.equal(await getCurrentMilestoneProgress(), null);
  });

  test("the recommendations route flags a BLOCKED priority from the Target's priorities.md", async () => {
    writeRegistry(["active"]);
    putDirection("priorities.md", "## 1) [BLOCKED] Wire payouts\n  - Blocked on operator: Stripe key\n");
    const router = createRecommendationsRouter({ getSchedulerStatus: async () => ({ running: true }) as any });
    const layer = (router as any).stack.find((l: any) => l.route?.path === "/recommendations");
    let body: any;
    await layer.route.stack[layer.route.stack.length - 1].handle({}, { json: (b: any) => (body = b), status: () => ({ json: (b: any) => (body = b) }) });
    const recs = Array.isArray(body) ? body : body.recommendations;
    assert.ok(JSON.stringify(recs).includes("Wire payouts"), JSON.stringify(body));
  });

  test("a populated config/direction/ beside the Target is never read", async () => {
    writeRegistry(["active"]);
    const cfg = join(root, "config", "direction");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "outcomes.yaml"), OUTCOMES_YAML);
    const saveCfg = process.env.HYDRA_CONFIG_PATH;
    process.env.HYDRA_CONFIG_PATH = join(root, "config");
    try {
      const r = await loadOutcomes();
      assert.equal(r.ok, false);
    } finally {
      if (saveCfg === undefined) delete process.env.HYDRA_CONFIG_PATH;
      else process.env.HYDRA_CONFIG_PATH = saveCfg;
    }
  });
});

describe("the config API never exposes direction docs", () => {
  test("the config section registry has no direction section", () => {
    assert.equal("direction" in CONFIG_SECTIONS, false);
  });
});
