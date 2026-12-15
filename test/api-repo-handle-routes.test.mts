/**
 * INV-11 (#6057): the optional `repo` field on the reflections GET, the
 * dispatch-PR POST and the reflection-record POST — malformed -> 400
 * `schema-validation-failed`; a valid handle reaches the domain layer
 * (qualified key), and absent means the Orchestrator repo.
 *
 * Uses Redis DB 1 — never touches production (DB 0).
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

const { createReflectionsRouter } = await import("../src/api/reflections.ts");
const { createAutopilotLifecycleRouter } = await import("../src/api/autopilot-lifecycle.ts");
const { createBuilderHealthRouter } = await import("../src/api/builder-health.ts");
const { getAnchorReflections } = await import("../src/redis/reflections.ts");
const { resolveGithubRepo } = await import("../src/github/repo-handle.ts");
const { closeRedisConnections } = await import("../src/redis/connection.ts");

const TARGET = "someone/target-repo";
const ANCHOR = "issue-6057-route-repo";
const recorded: Array<{ repo: string; body: Record<string, unknown> }> = [];

let server: any;
let base: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api", createReflectionsRouter());
  app.use("/api", createAutopilotLifecycleRouter());
  app.use(
    "/api",
    createBuilderHealthRouter({
      recordDispatchPr: (async (repo: string, body: Record<string, unknown>) => {
        recorded.push({ repo, body });
        return { ok: true, prNumber: 1, openedAtMs: 1 };
      }) as any,
    }),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeRedisConnections();
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("repo field on reflections GET / dispatch-pr / reflection-record (INV-11)", () => {
  test("GET /reflections rejects a malformed repo with 400 schema-validation-failed", async () => {
    const res = await fetch(`${base}/api/reflections?anchor=${ANCHOR}&repo=not-a-handle`);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as any).code, "schema-validation-failed");
  });

  test("GET /reflections accepts a well-formed repo and omitted repo", async () => {
    const withRepo = await fetch(`${base}/api/reflections?anchor=${ANCHOR}&repo=${TARGET}`);
    assert.equal(withRepo.status, 200);
    const without = await fetch(`${base}/api/reflections?anchor=${ANCHOR}`);
    assert.equal(without.status, 200);
  });

  test("POST dispatch-pr rejects a malformed repo with 400 and records nothing", async () => {
    recorded.length = 0;
    const r = await post("/builder-health/dispatch-pr", { prNumber: 5, repo: "a/b/c" });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, "schema-validation-failed");
    assert.equal(recorded.length, 0);
  });

  test("POST dispatch-pr passes a valid repo through, and defaults to the Orchestrator repo when absent", async () => {
    recorded.length = 0;
    assert.equal((await post("/builder-health/dispatch-pr", { prNumber: 5, repo: TARGET })).status, 200);
    assert.equal((await post("/builder-health/dispatch-pr", { prNumber: 6 })).status, 200);
    assert.equal(recorded[0].repo, TARGET);
    assert.equal(recorded[1].repo, resolveGithubRepo());
    assert.equal("repo" in recorded[0].body, false, "repo is stripped from the link body");
  });

  test("POST reflection-record rejects a malformed repo with 400 schema-validation-failed", async () => {
    const r = await post("/autopilot/reflection-record", {
      anchorRef: ANCHOR, outcome: "qa-fail", reason: "x", repo: "no-slash",
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, "schema-validation-failed");
  });

  test("POST reflection-record lands a qualified repo under that repo only, absent repo under the Orchestrator", async () => {
    const anchor = `${ANCHOR}-${Date.now()}`;
    const t = await post("/autopilot/reflection-record", {
      anchorRef: anchor, outcome: "qa-fail", reason: "target reason", repo: TARGET,
    });
    assert.equal(t.status, 200);
    assert.ok((await getAnchorReflections(TARGET, anchor)).length > 0);
    assert.equal((await getAnchorReflections("someone/other-repo", anchor)).length, 0);

    const o = await post("/autopilot/reflection-record", {
      anchorRef: `${anchor}-o`, outcome: "qa-fail", reason: "orch reason",
    });
    assert.equal(o.status, 200);
    assert.ok((await getAnchorReflections(resolveGithubRepo(), `${anchor}-o`)).length > 0);
    assert.equal((await getAnchorReflections(TARGET, `${anchor}-o`)).length, 0);
  });
});

describe("one repo-handle pattern (STD-DESIGN-NO-REIMPLEMENT)", () => {
  test("a handle RepoHandleSchema accepts parses as qualified in both index-member parsers; a bare ref stays legacy", async () => {
    const { RepoHandleSchema } = await import("../src/schemas/common.ts");
    const { parseDesignConceptIndexMember } = await import("../src/redis/design-concept.ts");
    const { parseAutopilotPrIndexMember } = await import("../src/redis/autopilot-runs.ts");
    for (const handle of ["gaberoo322/hydra", "a.b-c_d/e.f-g_h"]) {
      assert.equal(RepoHandleSchema.safeParse(handle).success, true);
      assert.equal(parseDesignConceptIndexMember(`${handle}#issue-9`).repo, handle);
      assert.equal(parseAutopilotPrIndexMember(`${handle}#9`).repo, handle);
    }
    assert.equal(RepoHandleSchema.safeParse("no-slash").success, false);
    assert.equal(parseDesignConceptIndexMember("issue-9").repo, resolveGithubRepo());
    assert.equal(parseAutopilotPrIndexMember("9").repo, resolveGithubRepo());
  });
});
