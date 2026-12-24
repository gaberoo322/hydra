/**
 * Startup cleanup of the Target checkouts (src/target/startup-cleanup.ts): which
 * checkouts it touches, which branches it deletes, and that no failure stops the boot.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { cleanTargetCheckouts, type StartupCleanupDeps } from "../src/target/startup-cleanup.ts";
import { fixtureTarget } from "./_helpers/target-registry.mts";

const ALPHA = fixtureTarget({ id: "alpha", workspace: "/srv/a", baseBranch: "trunk" });
const BETA = fixtureTarget({ id: "beta", workspace: "/srv/b", baseBranch: "main" });

/** Deps over a fake git: `branches[cwd]` is the `git branch --list` output; `failing[cwd]` makes every git call there fail. */
function fakeDeps(over: Partial<StartupCleanupDeps> & { branches?: Record<string, string>; failing?: string; throwing?: string } = {}) {
  const calls: string[] = [];
  const { branches = {}, failing, throwing, ...rest } = over;
  const deps: StartupCleanupDeps = {
    gitExec: async (args, opts) => {
      const cwd = String(opts?.cwd);
      calls.push(`${cwd}: ${args.join(" ")}`);
      if (cwd === throwing) throw new RangeError("spawn blew up");
      if (cwd === failing) return { ok: false, code: "gh-nonzero-exit" } as never;
      return { ok: true, data: { stdout: args[0] === "branch" && args[1] === "--list" ? (branches[cwd] ?? "") : "", stderr: "" } };
    },
    listActive: () => ({ ok: true, targets: [ALPHA, BETA] }),
    pruneWorktrees: async () => {
      calls.push("prune worktrees");
      return 0;
    },
    ...rest,
  };
  return { deps, calls };
}

describe("cleanTargetCheckouts", () => {
  test("each active Target is put on ITS base branch, after the worktree prune", async () => {
    const { deps, calls } = fakeDeps();
    await cleanTargetCheckouts(deps);
    assert.deepEqual(calls, [
      "prune worktrees",
      "/srv/a: checkout trunk",
      "/srv/a: branch --list feature/*",
      "/srv/b: checkout main",
      "/srv/b: branch --list feature/*",
    ]);
  });

  test("stale feature branches are deleted, git's current-branch and worktree markers stripped", async () => {
    const { deps, calls } = fakeDeps({ branches: { "/srv/a": "  feature/one\n+ feature/two\n* feature/three" } });
    await cleanTargetCheckouts(deps);
    assert.deepEqual(
      calls.filter((c) => c.includes("branch -D")),
      ["/srv/a: branch -D feature/one", "/srv/a: branch -D feature/two", "/srv/a: branch -D feature/three"],
    );
  });

  test("one Target's failing or throwing git does not stop the next Target", async () => {
    for (const over of [{ failing: "/srv/a" }, { throwing: "/srv/a" }]) {
      const { deps, calls } = fakeDeps({ ...over, branches: { "/srv/b": "  feature/stale" } });
      await cleanTargetCheckouts(deps);
      assert.ok(calls.includes("/srv/b: branch -D feature/stale"), JSON.stringify(over));
    }
  });

  test("a failing worktree prune still sweeps the branches", async () => {
    const { deps, calls } = fakeDeps({
      pruneWorktrees: async () => {
        throw new RangeError("prune blew up");
      },
      branches: { "/srv/a": "  feature/stale" },
    });
    await cleanTargetCheckouts(deps);
    assert.ok(calls.includes("/srv/a: branch -D feature/stale"));
  });

  test("a registry that does not load touches no checkout", async () => {
    const { deps, calls } = fakeDeps({ listActive: () => ({ ok: false, code: "registry-unreadable", errors: ["gone"] }) });
    await cleanTargetCheckouts(deps);
    assert.deepEqual(calls, []);
  });
});
