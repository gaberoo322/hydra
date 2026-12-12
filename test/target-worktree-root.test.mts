/**
 * The Target worktree root seam (issue #6020, src/target/worktree-root.ts) and
 * the `worktreeRoot` field / `TARGET_WORKTREE_ROOT` export print-target-facts
 * derives from it.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  targetWorktreeRoot,
  resolveTargetWorktreeRoot,
} from "../src/target/worktree-root.ts";
import { renderShell, type TargetFacts } from "../scripts/target/print-target-facts.ts";

const okManifest = (appSubdir: string) =>
  ({ ok: true, manifest: { verify: { appSubdir } } }) as any;

describe("targetWorktreeRoot (pure join)", () => {
  test("an empty appSubdir is the identity: <workspace>/.worktrees/", () => {
    assert.equal(targetWorktreeRoot("/srv/t", ""), "/srv/t/.worktrees/");
  });

  test("a non-empty appSubdir nests the worktrees dir under it", () => {
    assert.equal(targetWorktreeRoot("/srv/t", "web"), "/srv/t/web/.worktrees/");
  });

  test("stray slashes never double up and the result ends in one slash", () => {
    assert.equal(targetWorktreeRoot("/srv/t/", "/web/"), "/srv/t/web/.worktrees/");
    assert.equal(targetWorktreeRoot("/srv/t//", ""), "/srv/t/.worktrees/");
  });
});

describe("resolveTargetWorktreeRoot", () => {
  test("joins the workspace with the manifest's verify.appSubdir", () => {
    const r = resolveTargetWorktreeRoot("/srv/t", () => okManifest("web"));
    assert.deepEqual(r, { ok: true, root: "/srv/t/web/.worktrees/" });
  });

  test("a manifest failure is a result object carrying the errors", () => {
    const r = resolveTargetWorktreeRoot("/srv/t", () => ({ ok: false, errors: ["[target-manifest] bad"] }));
    assert.deepEqual(r, { ok: false, errors: ["[target-manifest] bad"] });
  });

  test("a throwing loader folds to a failure result and never throws", () => {
    const r = resolveTargetWorktreeRoot("/srv/t", () => {
      throw new Error("disk on fire");
    });
    assert.equal(r.ok, false);
  });
});

describe("print-target-facts TARGET_WORKTREE_ROOT export", () => {
  const facts = (worktreeRoot: string | null): TargetFacts => ({
    name: "t",
    githubRepo: "o/t",
    workspace: "/srv/t",
    serviceName: "t.service",
    webUrl: "http://localhost:1",
    manifestRoot: "/srv/t",
    worktreeRoot,
    manifest: {
      ok: true,
      appSubdir: "",
      surface: [],
      surfaceRepoRelative: [],
      verify: { install: "i", test: "t", typecheck: "c", build: "b", lint: "" },
    },
  });

  test("the shell render exports the worktree root", () => {
    const out = renderShell(facts("/srv/t/.worktrees/"));
    assert.ok(out?.includes("export TARGET_WORKTREE_ROOT='/srv/t/.worktrees/'"));
  });
});
