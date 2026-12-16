/**
 * GET /api/targets regression tests (issue #6076, ADR-0048 Decision 6).
 *
 * The route is a whitelist projection of the Target Registry plus the two
 * values the dashboard resolver needs (the Orchestrator repo and the single
 * active Target's id). No Express server: the handler is called directly (the
 * test/api-versions.test.mts pattern) over a throwaway registry file.
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTargetsRouter, buildTargetsResponse } from "../src/api/targets.ts";
import { loadTargetRegistry, resolveCurrentTarget, TARGET_LIFECYCLES } from "../src/target-registry.ts";

let dir: string;
const ORCH_REPO = "acme/orchestrator";

function registryFile(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
}

function entry(id: string, lifecycle: string, port: number): string {
  return [
    `  - id: ${id}`,
    `    repo: acme/${id}`,
    `    workspace: /srv/secret-host-path/${id}`,
    "    baseBranch: main",
    `    webUrl: http://localhost:${port}`,
    `    ciRunner: runner-${id}`,
    `    lifecycle: ${lifecycle}`,
  ].join("\n");
}

function depsFor(path: string) {
  return {
    loadRegistry: () => loadTargetRegistry(path),
    resolveCurrent: () => resolveCurrentTarget(path),
    orchestratorRepo: () => ORCH_REPO,
  };
}

function callRoute(deps: ReturnType<typeof depsFor>) {
  const router: any = createTargetsRouter(deps);
  const layer = router.stack.find((l: any) => l.route && l.route.path === "/targets");
  assert.ok(layer, "GET /targets must be mounted");
  const res: any = { _status: 200, _body: null };
  res.status = (c: number) => ((res._status = c), res);
  res.json = (b: any) => ((res._body = b), res);
  layer.route.stack[0].handle({ method: "GET", query: {}, params: {}, body: {} }, res);
  return res;
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "api-targets-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/targets", () => {
  test("serves every entry (retired included) as exactly id, repo, lifecycle", () => {
    const p = registryFile(
      "all.yaml",
      `targets:\n${entry("alpha", "active", 3001)}\n${entry("beta", "retired", 3002)}\n${entry("gamma", "onboarding", 3003)}\n`,
    );
    const res = callRoute(depsFor(p));
    assert.equal(res._status, 200);
    assert.equal(res._body.ok, true);
    assert.equal(res._body.orchestratorRepo, ORCH_REPO);
    assert.deepEqual(res._body.targets, [
      { id: "alpha", repo: "acme/alpha", lifecycle: "active" },
      { id: "beta", repo: "acme/beta", lifecycle: "retired" },
      { id: "gamma", repo: "acme/gamma", lifecycle: "onboarding" },
    ]);
    for (const row of res._body.targets) {
      assert.deepEqual(Object.keys(row).sort(), ["id", "lifecycle", "repo"]);
      assert.ok((TARGET_LIFECYCLES as readonly string[]).includes(row.lifecycle));
    }
    assert.equal(JSON.stringify(res._body).includes("secret-host-path"), false, "host paths never leave the server");
  });

  test("currentTargetId is the single active Target's id", () => {
    const p = registryFile(
      "one-active.yaml",
      `targets:\n${entry("alpha", "active", 3001)}\n${entry("beta", "retired", 3002)}\n`,
    );
    assert.equal(callRoute(depsFor(p))._body.currentTargetId, "alpha");
  });

  test("currentTargetId is null when several Targets are active", () => {
    const p = registryFile(
      "two-active.yaml",
      `targets:\n${entry("alpha", "active", 3001)}\n${entry("beta", "active", 3002)}\n`,
    );
    const res = callRoute(depsFor(p));
    assert.equal(res._body.ok, true);
    assert.equal(res._body.currentTargetId, null);
    assert.equal(res._body.targets.length, 2);
  });

  test("currentTargetId is null when no Target is active", () => {
    const p = registryFile("none-active.yaml", `targets:\n${entry("beta", "retired", 3002)}\n`);
    assert.equal(callRoute(depsFor(p))._body.currentTargetId, null);
  });

  test("an unreadable registry answers 200 degraded with the code, never a 500", () => {
    const res = callRoute(depsFor(join(dir, "missing.yaml")));
    assert.equal(res._status, 200);
    assert.deepEqual(res._body, {
      ok: false,
      degraded: true,
      code: "registry-unreadable",
      orchestratorRepo: ORCH_REPO,
      currentTargetId: null,
      targets: [],
    });
  });

  test("an invalid registry answers degraded with registry-invalid", () => {
    const p = registryFile("bad.yaml", "targets:\n  - id: Not A Slug\n");
    const body = buildTargetsResponse(depsFor(p));
    assert.equal(body.ok, false);
    assert.ok(body.code === "registry-invalid" || body.code === "registry-unparseable");
    assert.deepEqual(body.targets, []);
  });

  test("a throwing seam degrades instead of 500ing", () => {
    const deps = {
      ...depsFor(join(dir, "missing.yaml")),
      loadRegistry: () => {
        throw new Error("boom");
      },
    };
    const res = callRoute(deps as any);
    assert.equal(res._status, 200);
    assert.equal(res._body.ok, false);
    assert.equal(res._body.code, "targets-projection-failed");
  });
});
