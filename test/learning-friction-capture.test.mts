/**
 * Regression test for issue #512 — friction-capture endpoint + namespace
 * isolation + threshold-cross escalation hook.
 *
 * What this test proves:
 *   1. captureSubagentFriction records into `hydra:friction:{skill}:patterns`
 *      (the friction namespace), NOT into `hydra:memory:{agent}:patterns`.
 *   2. Idempotent on (skill, cue) — second call with same cue increments
 *      hit count instead of duplicating.
 *   3. Friction patterns DO NOT promote to `config/feedback/to-{agent}.md`
 *      (those files are only for the planner/executor lesson set).
 *   4. The escalation hook fires on threshold-cross. With
 *      HYDRA_ESCALATION_DISABLED=1, the hook is short-circuited but the
 *      pattern itself is still promoted.
 *   5. Invalid skill / cue / workaround are rejected.
 *
 * Tests run against Redis DB 1 to avoid colliding with production state.
 */

import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379/1";
process.env.REDIS_URL = REDIS_URL;
process.env.HYDRA_ESCALATION_DISABLED = "1"; // never spawn real gh during tests

let tempConfigRoot: string;
let originalRegistryPath: string | undefined;
let originalConfigPath: string | undefined;
let redis: any;

let resetRegistry: () => void = () => {};

/** A Target Registry file with one entry per `<id>:<lifecycle>` spec. */
function registryYaml(specs: string[]): string {
  const entries = specs.map((spec, i) => {
    const [id, lifecycle] = spec.split(":");
    return [
      `  - id: ${id}`,
      `    repo: acme/${id}`,
      `    workspace: /tmp/${id}`,
      "    baseBranch: main",
      `    webUrl: http://localhost:${4100 + i}`,
      `    ciRunner: runner-${id}`,
      `    lifecycle: ${lifecycle}`,
    ].join("\n");
  });
  return `targets:\n${entries.join("\n")}\n`;
}

let captureSubagentFriction: typeof import("../src/pattern-memory/subagent-capture.ts").captureSubagentFriction;

async function loadFrictionPatterns(skill: string): Promise<any[]> {
  const raw = await redis.get(`hydra:friction:${skill}:patterns`);
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}

async function loadMemoryPatterns(agent: string): Promise<any[]> {
  const raw = await redis.get(`hydra:memory:${agent}:patterns`);
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}

async function cleanKeys() {
  const keys = await redis.keys("hydra:*");
  if (keys.length > 0) await redis.del(...keys);
}

describe("subagent friction capture (issue #512)", () => {
  before(async () => {
    tempConfigRoot = await mkdtemp(join(tmpdir(), "hydra-friction-capture-"));
    await mkdir(join(tempConfigRoot, "feedback"), { recursive: true });
    for (const agent of ["planner", "executor", "skeptic"]) {
      await writeFile(
        join(tempConfigRoot, "feedback", `to-${agent}.md`),
        `# Feedback for ${agent}\n\nInitial content.\n`,
      );
    }
    originalConfigPath = process.env.HYDRA_CONFIG_PATH;
    process.env.HYDRA_CONFIG_PATH = tempConfigRoot;

    // A registry with exactly one ACTIVE Target (alpha), one onboarding (beta) and
    // one retired (gamma), so a Target skill that names no id resolves to alpha.
    originalRegistryPath = process.env.HYDRA_TARGET_REGISTRY_PATH;
    await writeFile(join(tempConfigRoot, "targets.yaml"), registryYaml(["alpha:active", "beta:onboarding", "gamma:retired"]));
    process.env.HYDRA_TARGET_REGISTRY_PATH = join(tempConfigRoot, "targets.yaml");
    resetRegistry();

    redis = new Redis(REDIS_URL);
    const mod = await import("../src/pattern-memory/subagent-capture.ts");
    captureSubagentFriction = mod.captureSubagentFriction;
    resetRegistry = (await import("../src/target-registry.ts")).__resetTargetRegistryForTests;
    resetRegistry();
  });

  beforeEach(async () => {
    await cleanKeys();
    for (const agent of ["planner", "executor", "skeptic"]) {
      await writeFile(
        join(tempConfigRoot, "feedback", `to-${agent}.md`),
        `# Feedback for ${agent}\n\nInitial content.\n`,
      );
    }
  });

  after(async () => {
    if (redis) { await cleanKeys(); redis.disconnect(); }
    if (originalRegistryPath === undefined) delete process.env.HYDRA_TARGET_REGISTRY_PATH;
    else process.env.HYDRA_TARGET_REGISTRY_PATH = originalRegistryPath;
    resetRegistry();
    if (originalConfigPath === undefined) delete process.env.HYDRA_CONFIG_PATH;
    else process.env.HYDRA_CONFIG_PATH = originalConfigPath;
    await rm(tempConfigRoot, { recursive: true, force: true });
  });

  test("records into hydra:friction:{skill}:patterns — NOT the memory namespace", async () => {
    const result = await captureSubagentFriction({
      skill: "hydra-dev",
      cue: "stale-local-master-ref",
      workaround: "used origin/master for diff base",
      context: "git rev-parse origin/master",
    });

    assert.ok(result.ok);
    assert.equal(result.skill, "hydra-dev");
    assert.equal(result.category, "stale-local-master-ref");

    const friction = await loadFrictionPatterns("hydra-dev");
    assert.equal(friction.length, 1);
    assert.equal(friction[0].category, "stale-local-master-ref");
    assert.equal(friction[0].hitCount, 1);
    assert.equal(friction[0].source, "subagent");
    assert.equal(friction[0].action, "used origin/master for diff base");

    // Friction MUST NOT leak into planner/executor memory.
    assert.equal((await loadMemoryPatterns("planner")).length, 0);
    assert.equal((await loadMemoryPatterns("executor")).length, 0);
    assert.equal((await loadMemoryPatterns("hydra-dev")).length, 0);
  });

  test("idempotent on (skill, cue) — second call increments hit count", async () => {
    await captureSubagentFriction({
      skill: "hydra-dev",
      cue: "orchestrator-watchdog-units-not-in-repo",
      workaround: "first workaround",
      context: "scripts/deploy.sh",
    });
    await captureSubagentFriction({
      skill: "hydra-dev",
      cue: "orchestrator-watchdog-units-not-in-repo",
      workaround: "second workaround",
      context: "scripts/deploy.sh again",
    });
    const friction = await loadFrictionPatterns("hydra-dev");
    assert.equal(friction.length, 1);
    assert.equal(friction[0].hitCount, 2);
    // Examples roll: newest first.
    assert.ok(friction[0].examples[0].includes("again"));
  });

  test("different skills land in different namespaces", async () => {
    await captureSubagentFriction({
      skill: "hydra-dev",
      cue: "same-cue",
      workaround: "w",
      context: "c",
    });
    await captureSubagentFriction({
      skill: "hydra-target-build",
      cue: "same-cue",
      workaround: "w",
      context: "c",
    });
    assert.equal((await loadFrictionPatterns("hydra-dev")).length, 1);
    assert.equal((await loadFrictionPatterns("hydra-target-build@alpha")).length, 1);
  });

  test("threshold-cross does NOT write to feedback file (friction stays out of to-{agent}.md)", async () => {
    const feedbackPath = join(tempConfigRoot, "feedback", "to-planner.md");
    const feedbackPath2 = join(tempConfigRoot, "feedback", "to-executor.md");

    for (let i = 0; i < 3; i++) {
      await captureSubagentFriction({
        skill: "hydra-dev",
        cue: "hook-registration-location-unspecified",
        workaround: "chose sibling .settings.json",
        context: ".claude/hooks/",
        cycleId: `cycle-${i}`,
      });
    }
    const friction = await loadFrictionPatterns("hydra-dev");
    assert.equal(friction[0].hitCount, 3);
    assert.equal(friction[0].promoted, true);

    const planner = await readFile(feedbackPath, "utf-8");
    const executor = await readFile(feedbackPath2, "utf-8");
    assert.equal(planner.includes("Auto-Promoted Rules"), false,
      "friction MUST NOT write to to-planner.md");
    assert.equal(executor.includes("Auto-Promoted Rules"), false,
      "friction MUST NOT write to to-executor.md");
  });

  test("threshold-cross fires escalation hook (mocked via HYDRA_ESCALATION_DISABLED)", async () => {
    // With escalation disabled, the hook returns "skipped" without
    // spawning gh — so this test verifies the wiring (promoted=true) without
    // depending on a real GitHub call.
    for (let i = 0; i < 3; i++) {
      await captureSubagentFriction({
        skill: "hydra-target-build",
        cue: "scheduler-stop-semantics-test-flake",
        workaround: `attempt ${i}`,
        context: "test/scheduler-stop-semantics.test.mts",
        cycleId: `c-${i}`,
      });
    }
    const friction = await loadFrictionPatterns("hydra-target-build@alpha");
    assert.equal(friction[0].promoted, true);
    assert.equal(friction[0].hitsAtPromotion, 3);
  });

  test("invalid skill throws", async () => {
    await assert.rejects(
      () => captureSubagentFriction({
        skill: "not-a-skill" as any,
        cue: "x",
        workaround: "w",
        context: "c",
      }),
      /invalid skill/,
    );
  });

  test("empty cue throws", async () => {
    await assert.rejects(
      () => captureSubagentFriction({
        skill: "hydra-dev",
        cue: "   ",
        workaround: "w",
        context: "c",
      }),
      /cue is required/,
    );
  });

  test("empty workaround throws", async () => {
    await assert.rejects(
      () => captureSubagentFriction({
        skill: "hydra-dev",
        cue: "x",
        workaround: "",
        context: "c",
      }),
      /workaround is required/,
    );
  });

  describe("Target dimension (ADR-0048 D8)", () => {
    const body = (over: Record<string, unknown> = {}) => ({
      skill: "hydra-target-build" as const,
      cue: "target-cue",
      workaround: "w",
      context: "c",
      ...over,
    });

    async function ledger(): Promise<Record<string, string>> {
      const { redisKeys } = await import("../src/redis/keys.ts");
      return redis.hgetall(redisKeys.frictionCueTargetHits());
    }

    test("a Target skill naming a Target records under <skill>@<id> and never the bare key", async () => {
      const result = await captureSubagentFriction(body({ target: "beta" }));
      assert.ok(result.ok);
      assert.equal(result.store, "hydra-target-build@beta");
      assert.equal((await loadFrictionPatterns("hydra-target-build@beta")).length, 1);
      assert.equal((await loadFrictionPatterns("hydra-target-build")).length, 0);
    });

    test("a Target skill naming no Target resolves the single active Target", async () => {
      const result = await captureSubagentFriction(body());
      assert.ok(result.ok);
      assert.equal(result.targetId, "alpha");
      assert.equal((await loadFrictionPatterns("hydra-target-build@alpha")).length, 1);
    });

    test("an orchestrator-scope skill keeps the bare key and never touches the ledger", async () => {
      const result = await captureSubagentFriction({ skill: "hydra-dev", cue: "orch-cue", workaround: "w", context: "c" });
      assert.ok(result.ok);
      assert.equal(result.targetId, null);
      assert.equal((await loadFrictionPatterns("hydra-dev")).length, 1);
      assert.deepEqual(await ledger(), {});
    });

    test("each accepted Target capture bumps the ledger once, by canonical cue", async () => {
      const { canonicalizeCue } = await import("../src/pattern-memory/cue-policy.ts");
      const alias = "edit-tool-ghost-writes-to-main-checkout-not-worktree";
      assert.notEqual(canonicalizeCue(alias), alias, "fixture cue must be an alias of another cue");
      await captureSubagentFriction(body({ cue: alias, target: "alpha" }));
      await captureSubagentFriction(body({ cue: canonicalizeCue(alias), target: "alpha" }));
      assert.deepEqual(await ledger(), { [`alpha:${canonicalizeCue(alias)}`]: "2" });
    });

    for (const [name, target, code] of [
      ["an unknown Target", "nope", "unknown-target"],
      ["a retired Target", "gamma", "retired-target"],
    ] as const) {
      test(`${name} is refused with its registry code and records nothing`, async () => {
        const result = await captureSubagentFriction(body({ target }));
        assert.equal(result.ok, false);
        assert.equal(result.ok === false && result.code, code);
        assert.deepEqual(await redis.keys("hydra:*"), []);
      });
    }

    test("two active Targets and no named Target is refused as ambiguous, not pooled", async () => {
      await writeFile(join(tempConfigRoot, "two.yaml"), registryYaml(["alpha:active", "beta:active"]));
      process.env.HYDRA_TARGET_REGISTRY_PATH = join(tempConfigRoot, "two.yaml");
      resetRegistry();
      try {
        const result = await captureSubagentFriction(body());
        assert.equal(result.ok === false && result.code, "ambiguous-active-target");
        assert.deepEqual(await redis.keys("hydra:*"), []);
      } finally {
        process.env.HYDRA_TARGET_REGISTRY_PATH = join(tempConfigRoot, "targets.yaml");
        resetRegistry();
      }
    });

    test("a Target id sent with an orchestrator-scope skill is refused as not applicable", async () => {
      const result = await captureSubagentFriction({ skill: "hydra-dev", cue: "c", workaround: "w", context: "c", target: "alpha" });
      assert.equal(result.ok === false && result.code, "target-not-applicable");
      assert.deepEqual(await redis.keys("hydra:*"), []);
    });

    test("Target-scope skills come from the dispatch-class taxonomy", async () => {
      const { isTargetScopeSkill } = await import("../src/pattern-memory/subagent-capture.ts");
      const { DISPATCH_CLASSES } = await import("../src/taxonomy/classes.ts");
      for (const row of DISPATCH_CLASSES) {
        assert.equal(isTargetScopeSkill(row.skill), DISPATCH_CLASSES.some((r) => r.skill === row.skill && r.scope === "target"));
      }
      assert.equal(isTargetScopeSkill("hydra-target-build"), true);
      assert.equal(isTargetScopeSkill("hydra-dev"), false);
    });

    describe("HTTP route", () => {
      let server: import("node:http").Server;
      let base = "";

      before(async () => {
        const { default: express } = await import("express");
        const { createPatternMemoryRouter } = await import("../src/api/pattern-memory.ts");
        const app = express();
        app.use(express.json());
        app.use("/api", createPatternMemoryRouter());
        await new Promise<void>((resolve) => {
          server = app.listen(0, "127.0.0.1", () => resolve());
        });
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
      });

      after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });

      async function post(payload: Record<string, unknown>) {
        const res = await fetch(`${base}/memory/subagent-friction`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cue: "route-cue", workaround: "w", context: "c", ...payload }),
        });
        return { status: res.status, json: (await res.json()) as any };
      }

      for (const [name, payload, code] of [
        ["an unknown Target", { skill: "hydra-target-build", target: "nope" }, "unknown-target"],
        ["a retired Target", { skill: "hydra-target-build", target: "gamma" }, "retired-target"],
        ["a Target id on an orchestrator-scope skill", { skill: "hydra-dev", target: "alpha" }, "target-not-applicable"],
      ] as const) {
        test(`${name} answers 400 with the registry code and records nothing`, async () => {
          const { status, json } = await post(payload);
          assert.equal(status, 400);
          assert.equal(json.code, code);
          assert.deepEqual(await redis.keys("hydra:friction:*"), []);
        });
      }

      test("an accepted Target capture answers 200 and is listed under its per-Target store by friction-patterns", async () => {
        const accepted = await post({ skill: "hydra-target-build", target: "alpha" });
        assert.equal(accepted.status, 200);
        const listed = await (await fetch(`${base}/learning/friction-patterns`)).json() as any;
        assert.equal(listed["hydra-target-build@alpha"].length, 1);
        assert.equal(listed.totalPatterns, 1);
      });

      test("an orchestrator-scope capture answers 200 under its bare store", async () => {
        const accepted = await post({ skill: "hydra-dev" });
        assert.equal(accepted.status, 200);
        const listed = await (await fetch(`${base}/learning/friction-patterns`)).json() as any;
        assert.equal(listed["hydra-dev"].length, 1);
      });
    });

    test("an escalation intent from a Target store carries the Target id and the composed store name", async () => {
      const { recordPattern } = await import("../src/pattern-memory/agent-memory.ts");
      const { PROMOTION_THRESHOLD } = await import("../src/pattern-memory/constants.ts");
      const seen: any[] = [];
      for (let i = 0; i < PROMOTION_THRESHOLD; i++) {
        await recordPattern("hydra-target-build@alpha", "chronic-cue", {
          action: "a",
          example: "e",
          cycleId: `c-${i}`,
          namespace: "friction",
          targetId: "alpha",
          escalate: async (input) => (seen.push(input), null),
        });
      }
      const fired = seen.filter(Boolean);
      assert.equal(fired.length, 1);
      assert.equal(fired[0].targetId, "alpha");
      assert.deepEqual(fired[0].skills, ["hydra-target-build@alpha"]);
    });
  });
});
