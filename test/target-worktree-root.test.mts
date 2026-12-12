/**
 * The Target worktree root seam (issue #6020, src/target/worktree-root.ts).
 * The print-target-facts field/export built on it is covered in
 * target-playbook-capability-branches.test.mts.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  targetWorktreeRoot,
  resolveTargetWorktreeRoot,
} from "../src/target/worktree-root.ts";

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
