/**
 * scripts/target/experiment-surface-guard.ts (issue #5829, INV-5): the guard
 * between commit and push, run against real throwaway git repositories.
 */

import test, { describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { guardOperatorSurface, type SurfaceRead } from "../scripts/target/experiment-surface-guard.ts";
import { writeTargetRegistry } from "./_helpers/target-registry.mts";

const SCRIPT = resolve(import.meta.dirname, "..", "scripts/target/experiment-surface-guard.ts");
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "surface-guard-"));
  made.push(dir);
  return dir;
};

// A hermetic git: no inherited repository variables, no user or system config.
const gitEnv = { PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv, encoding: "utf8" });

const put = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

const commit = (dir: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c");
};

/** A repo whose `origin/main` holds one guarded and one ordinary file. */
function repo(): string {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "work");
  put(dir, "gate/rules.txt", "one\ntwo\nthree\n");
  put(dir, "limits.txt", "limits\n");
  put(dir, "app/code.txt", "code\n");
  commit(dir);
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  return dir;
}

const surface = (): SurfaceRead => ({ ok: true, surface: ["gate/", "limits.txt"] });

describe("guardOperatorSurface", () => {
  test("a committed change outside the surface is clear", async () => {
    const dir = repo();
    put(dir, "app/code.txt", "changed\n");
    commit(dir);
    assert.deepEqual(await guardOperatorSurface(dir, surface), { ok: true, changed: 1 });
  });

  test("a committed surface edit is refused, by directory and by exact file", async () => {
    const dir = repo();
    put(dir, "gate/rules.txt", "edited\n");
    put(dir, "limits.txt", "edited\n");
    commit(dir);
    assert.deepEqual(await guardOperatorSurface(dir, surface), { ok: false, code: "surface-overlap", matched: ["gate/rules.txt", "limits.txt"] });
  });

  test("an uncommitted or untracked file refuses the run instead of passing unseen", async () => {
    const edited = repo();
    put(edited, "gate/rules.txt", "edited\n");
    assert.deepEqual(await guardOperatorSurface(edited, surface), { ok: false, code: "dirty-tree" });
    const untracked = repo();
    put(untracked, "gate/new.txt", "new\n");
    assert.deepEqual(await guardOperatorSurface(untracked, surface), { ok: false, code: "dirty-tree" });
  });

  test("renaming a surface file out of the surface is still an overlap", async () => {
    const dir = repo();
    git(dir, "mv", "gate/rules.txt", "app/rules.txt");
    commit(dir);
    assert.deepEqual(await guardOperatorSurface(dir, surface), { ok: false, code: "surface-overlap", matched: ["gate/rules.txt"] });
  });

  test("an empty or unreadable surface list refuses", async () => {
    const dir = repo();
    for (const read of [{ ok: true, surface: [] }, { ok: true, surface: [" "] }, { ok: false, error: "no manifest" }] as const) {
      assert.deepEqual(await guardOperatorSurface(dir, () => read), { ok: false, code: "surface-unreadable" }, JSON.stringify(read));
    }
  });

  test("a range git cannot read refuses", async () => {
    const dir = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    assert.deepEqual(await guardOperatorSurface(dir, surface), { ok: false, code: "git-failed" });
  });
});

describe("experiment-surface-guard CLI", () => {
  const run = (workspace: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, ...args], {
      env: { ...gitEnv, HYDRA_TARGET_REGISTRY_PATH: writeTargetRegistry([{ id: "alpha", workspace }]) },
      encoding: "utf8",
    });
  const workspaceWithSurface = () => {
    const dir = tmp();
    const command = "true";
    put(dir, ".hydra/manifest.json", JSON.stringify({
      version: 1,
      verify: { install: command, test: command, typecheck: command, build: command, appSubdir: "" },
      riskCritical: { surface: ["gate/"], mutationKillFloor: 0 },
    }));
    return dir;
  };

  test("reads the surface from the Target manifest and exits non-zero on overlap", () => {
    const dir = repo();
    put(dir, "gate/rules.txt", "edited\n");
    commit(dir);
    const res = run(workspaceWithSurface(), "--repo", dir);
    assert.equal(res.status, 1, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: false, code: "surface-overlap", matched: ["gate/rules.txt"] });
  });

  test("exits zero on a clear range, one without a manifest, two without --repo", () => {
    const dir = repo();
    put(dir, "app/code.txt", "changed\n");
    commit(dir);
    const clear = run(workspaceWithSurface(), "--repo", dir);
    assert.equal(clear.status, 0, clear.stderr);
    assert.equal(run(tmp(), "--repo", dir).status, 1);
    assert.equal(run(workspaceWithSurface()).status, 2);
  });
});
