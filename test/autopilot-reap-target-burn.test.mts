/**
 * A soft-cap burn is keyed per Target (design-concept #6067 INV-5): reaping one
 * Target's runaway `dev_target` burns its slot key only, so another Target's
 * lane still dispatches; legacy and orchestrator reaps keep the bare class.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const REAP = join(REPO_ROOT, "scripts", "autopilot", "reap.py");

// A closed port — the cycle-record POST fails fast and must be swallowed.
const DEAD_API_BASE = "http://127.0.0.1:1";

const SOFT_CAP = 400_000;

interface Paths {
  dir: string;
  state: string;
  log: string;
}

function makeTmp(): Paths {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-reap-target-burn-"));
  return { dir, state: join(dir, "state.json"), log: join(dir, "nightly.log") };
}

function writeState(path: string, patch: Record<string, unknown>): void {
  const base: Record<string, unknown> = {
    started_epoch: Math.floor(Date.now() / 1000),
    limits: {
      token_budget: 2_000_000,
      subagent_max_tokens: SOFT_CAP,
      subagent_hard_max_tokens: 800_000,
    },
    cumulative_tokens: 0,
    dispatches: 0,
    idle_turns: 0,
    burned_classes: [],
    reaped_task_ids: [],
    slots: {
      dev_orch: {
        skill: "hydra-dev",
        started_epoch: Math.floor(Date.now() / 1000),
        task_id: "tSeg",
        branch: "worktree-agent-seg-t0-dev_orch",
      },
      qa_orch: null,
      research_orch: null,
    },
    signal_last_fired: {},
    failure_log: [],
  };
  writeFileSync(path, JSON.stringify({ ...base, ...patch }));
}

function runCompletion(
  args: string[],
  paths: Paths,
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("python3", [REAP, "completion", ...args], {
    env: {
      ...process.env,
      HYDRA_API_BASE: DEAD_API_BASE,
      // Pin the alternate env vars dispatch.sh's `hydra` CLI / curl fallback
      // reads so the cycle-record POST can never leak to the live :4000.
      HYDRA_BASE_URL: DEAD_API_BASE,
      HYDRA_API: DEAD_API_BASE,
      HYDRA_AUTOPILOT_STATE: paths.state,
      HYDRA_AUTOPILOT_LOG: paths.log,
      // Keep the worktree-GC side-effect out of the test.
      HYDRA_REAP_WORKTREE_GC: "0",
      // Issue #4985: a fake task_id has no worktree, which reap would now read
      // as a no-work dev_orch (`empty`). Point the no-work probe at a
      // nonexistent root (=> unknown => `completed`) so this suite keeps
      // isolating the soft-cap classification.
      HYDRA_AUTOPILOT_REPO_ROOT: join(paths.dir, "no-such-repo-root"),
    },
    encoding: "utf-8",
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function readState(paths: Paths): Record<string, unknown> {
  return JSON.parse(readFileSync(paths.state, "utf-8"));
}

function runLog(paths: Paths): string {
  return existsSync(paths.log) ? readFileSync(paths.log, "utf-8") : "";
}


function slot(taskId: string) {
  return { skill: "hydra-target-build", started_epoch: Math.floor(Date.now() / 1000), task_id: taskId, branch: `worktree-agent-${taskId}` };
}

describe("reap soft-cap burn key", () => {
  test("a soft-cap runaway on a named Target's pipeline slot burns that Target's slot key, not the bare class", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { slots: { "dev_target@alpha": slot("tAlpha"), "dev_target@beta": slot("tBeta") } });
      const r = runCompletion(["dev_target@alpha", "tAlpha", String(SOFT_CAP + 1), "hydra-target-build"], tmp);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readState(tmp).burned_classes, ["dev_target@alpha"]);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("a soft-cap runaway on a legacy bare dev_target slot still burns the bare class", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { slots: { dev_target: slot("tLegacy") } });
      const r = runCompletion(["dev_target", "tLegacy", String(SOFT_CAP + 1), "hydra-target-build"], tmp);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readState(tmp).burned_classes, ["dev_target"]);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});
