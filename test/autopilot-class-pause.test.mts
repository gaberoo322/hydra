/**
 * The operator-only class pause (issue #5936): the Redis accessor
 * (src/redis/autopilot-class-pause.ts) and its route
 * (`GET/POST /autopilot/class-pause/:class` in src/api/autopilot-control.ts).
 * The Turn Snapshot fold and the decide.py guard are pinned beside their
 * subjects.
 */

import { after, afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";

import { UNREADABLE_REASON, clearClassPause, getClassPause, setClassPause } from "../src/redis/autopilot-class-pause.ts";
import { clearTargetPause, getTargetPause, setTargetPause } from "../src/redis/target-pause.ts";
import { __resetTargetRegistryForTests, TARGET_REGISTRY_PATH_ENV } from "../src/target-registry.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAutopilotPaused } from "../src/redis/autopilot-pause.ts";
import { redisKeys } from "../src/redis/keys.ts";
import { ClassPauseStateSchema } from "../src/autopilot/control-schemas.ts";
import { createAutopilotControlRouter } from "../src/api/autopilot-control.ts";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379/1";
process.env.REDIS_URL = REDIS_URL;
const KEY = redisKeys.autopilotClassPause("experiment_target");

let redis: Redis;

/** Invoke one route of the real router; resolves with the status and body it answered. */
async function call(method: "get" | "post", cls: string, body: unknown = {}, query: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const router: any = createAutopilotControlRouter();
  const layer = router.stack.find((l: any) => l.route?.path === "/autopilot/class-pause/:class" && l.route.methods[method]);
  assert.ok(layer, `${method} /autopilot/class-pause/:class is not mounted`);
  const out = { status: 200, body: null as any };
  const res: any = {
    status(code: number) { out.status = code; return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  await layer.route.stack.at(-1).handle({ params: { class: cls }, body, query }, res);
  return out;
}

describe("operator class pause (issue #5936)", () => {
  beforeEach(async () => {
    redis ??= new Redis(REDIS_URL);
    await redis.del(KEY, redisKeys.autopilotPaused());
  });

  after(async () => {
    await redis?.del(KEY);
  });

  test("an absent key is not paused", async () => {
    assert.deepEqual(await getClassPause("experiment_target"), { paused: false });
  });

  test("set stores one JSON blob with a reason and no TTL; clear removes the key", async () => {
    const before = Date.now();
    const set = await setClassPause("experiment_target", "waiting on a data repair");
    assert.ok(set.since >= before);
    assert.deepEqual(JSON.parse((await redis.get(KEY)) as string), set);
    assert.equal(await redis.ttl(KEY), -1);
    assert.deepEqual(await getClassPause("experiment_target"), set);
    assert.equal((await getAutopilotPaused()).paused, false, "the global Autopilot pause is untouched");

    await clearClassPause("experiment_target");
    assert.equal(await redis.get(KEY), null);
    await clearClassPause("experiment_target");
  });

  for (const [name, blob] of [
    ["unparseable text", "{not json"],
    ["a record with no reason", JSON.stringify({ paused: true, since: 1 })],
    ["a not-paused blob nothing writes", JSON.stringify({ paused: "no" })],
  ] as const) {
    test(`a corrupt record (${name}) reads as PAUSED and still satisfies the response schema`, async () => {
      await redis.set(KEY, blob);
      const state = await getClassPause("experiment_target");
      assert.equal(state.paused, true);
      assert.match((state as { reason: string }).reason, /unreadable/);
      assert.ok(ClassPauseStateSchema.safeParse(state).success);
    });
  }

  test("the route round-trips: POST pause with a reason, GET it, POST resume", async () => {
    const posted = await call("post", "experiment_target", { paused: true, reason: "  operator ruling  " });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.reason, "operator ruling");
    assert.deepEqual((await call("get", "experiment_target")).body, posted.body);
    assert.deepEqual((await call("post", "experiment_target", { paused: false })).body, { paused: false });
    assert.deepEqual((await call("get", "experiment_target")).body, { paused: false });
  });

  for (const [name, body] of [
    ["a pause with no reason", { paused: true }],
    ["a blank reason", { paused: true, reason: "   " }],
    ["a reason over 500 characters", { paused: true, reason: "x".repeat(501) }],
    ["a resume carrying a reason", { paused: false, reason: "x" }],
    ["an unknown field", { paused: true, reason: "x", by: "me" }],
    ["a non-boolean paused", { paused: "yes", reason: "x" }],
  ] as const) {
    test(`${name} is a 400 schema-validation-failed and writes nothing`, async () => {
      const out = await call("post", "experiment_target", body);
      assert.equal(out.status, 400);
      assert.equal(out.body.code, "schema-validation-failed");
      assert.equal(await redis.get(KEY), null);
    });
  }

  test("a class outside the pausable set, a real one included, is 400 class-not-pausable and writes nothing", async () => {
    for (const cls of ["dev_target", "nonsense"]) {
      for (const method of ["get", "post"] as const) {
        const out = await call(method, cls, { paused: true, reason: "x" });
        assert.equal(out.status, 400, `${method} ${cls}`);
        assert.equal(out.body.code, "class-not-pausable");
      }
      assert.equal(await redis.get(`hydra:autopilot:class-pause:${cls}`), null);
    }
  });
});

const ALPHA_KEY = redisKeys.autopilotClassPause("experiment_target", "alpha");
const BETA_KEY = redisKeys.autopilotClassPause("experiment_target", "beta");

describe("per-Target class pause (#6067)", () => {
  beforeEach(async () => {
    redis ??= new Redis(REDIS_URL);
    await redis.del(KEY, ALPHA_KEY, BETA_KEY);
  });

  after(async () => {
    await redis?.del(KEY, ALPHA_KEY, BETA_KEY);
  });

  test("a Target's own pause holds that Target only and leaves the class-wide key alone", async () => {
    const set = await setClassPause("experiment_target", "alpha is wedged", "alpha");
    assert.deepEqual(JSON.parse((await redis.get(ALPHA_KEY)) as string), set);
    assert.equal(await redis.get(KEY), null, "no class-wide key is written");
    assert.deepEqual(await getClassPause("experiment_target", "alpha"), set);
    assert.deepEqual(await getClassPause("experiment_target", "beta"), { paused: false });
    assert.deepEqual(await getClassPause("experiment_target"), { paused: false }, "the class-wide read never sees a per-Target key");
  });

  test("a class-wide pause already in Redis keeps holding every Target", async () => {
    const wide = await setClassPause("experiment_target", "operator ruling");
    assert.deepEqual(await getClassPause("experiment_target", "alpha"), wide);
    assert.deepEqual(await getClassPause("experiment_target", "beta"), wide);
  });

  test("a Target with both keys set reports its own reason", async () => {
    await setClassPause("experiment_target", "class-wide reason");
    const own = await setClassPause("experiment_target", "own reason", "alpha");
    assert.deepEqual(await getClassPause("experiment_target", "alpha"), own);
  });

  test("clearing one Target's pause removes only that key", async () => {
    await setClassPause("experiment_target", "x", "alpha");
    await setClassPause("experiment_target", "x", "beta");
    await clearClassPause("experiment_target", "alpha");
    assert.equal(await redis.get(ALPHA_KEY), null);
    assert.notEqual(await redis.get(BETA_KEY), null);
  });

  test("a corrupt per-Target record reads as paused", async () => {
    await redis.set(ALPHA_KEY, "{not json");
    const state = await getClassPause("experiment_target", "alpha");
    assert.equal(state.paused, true);
    assert.match((state as { reason: string }).reason, /unreadable/);
  });

  test("the route scopes a pause by ?target= and rejects a malformed target as 400 schema-validation-failed", async () => {
    const posted = await call("post", "experiment_target", { paused: true, reason: "r" }, { target: "alpha" });
    assert.equal(posted.status, 200);
    assert.deepEqual((await call("get", "experiment_target", {}, { target: "alpha" })).body, posted.body);
    assert.deepEqual((await call("get", "experiment_target", {}, { target: "beta" })).body, { paused: false });
    assert.deepEqual((await call("get", "experiment_target")).body, { paused: false });
    for (const method of ["get", "post"] as const) {
      const out = await call(method, "experiment_target", { paused: true, reason: "r" }, { target: "Bad Id" });
      assert.equal(out.status, 400, method);
      assert.equal(out.body.code, "schema-validation-failed", method);
    }
    await call("post", "experiment_target", { paused: false }, { target: "alpha" });
    assert.equal(await redis.get(ALPHA_KEY), null);
  });
});

describe("Target pause (#6067)", () => {
  const TARGET_KEY = (id: string) => redisKeys.autopilotTargetPause(id);
  let dir: string;
  let prevRegistry: string | undefined;

  /** Invoke one route of the real router. */
  async function callTarget(method: "get" | "post", targetId: string, body: unknown = {}): Promise<{ status: number; body: any }> {
    const router: any = createAutopilotControlRouter();
    const layer = router.stack.find((l: any) => l.route?.path === "/autopilot/target-pause/:targetId" && l.route.methods[method]);
    assert.ok(layer, `${method} /autopilot/target-pause/:targetId is not mounted`);
    const out = { status: 200, body: null as any };
    const res: any = {
      status(code: number) { out.status = code; return res; },
      json(b: unknown) { out.body = b; return res; },
    };
    await layer.route.stack.at(-1).handle({ params: { targetId }, body, query: {} }, res);
    return out;
  }

  beforeEach(async () => {
    redis ??= new Redis(REDIS_URL);
    await redis.del(TARGET_KEY("alpha"), TARGET_KEY("beta"), TARGET_KEY("old"), TARGET_KEY("ghost"), redisKeys.autopilotPaused());
    dir = mkdtempSync(join(tmpdir(), "hydra-target-pause-"));
    prevRegistry = process.env[TARGET_REGISTRY_PATH_ENV];
    const row = (id: string, lifecycle: string, port: number) =>
      `  - id: ${id}\n    repo: acme/${id}\n    workspace: ${dir}/${id}\n    baseBranch: main\n    webUrl: http://localhost:${port}\n    ciRunner: runner-${id}\n    lifecycle: ${lifecycle}\n`;
    const path = join(dir, "registry.yaml");
    writeFileSync(path, `targets:\n${row("alpha", "active", 4101)}${row("beta", "onboarding", 4102)}${row("old", "retired", 4103)}`);
    process.env[TARGET_REGISTRY_PATH_ENV] = path;
    __resetTargetRegistryForTests();
  });

  afterEach(async () => {
    if (prevRegistry === undefined) delete process.env[TARGET_REGISTRY_PATH_ENV];
    else process.env[TARGET_REGISTRY_PATH_ENV] = prevRegistry;
    __resetTargetRegistryForTests();
    rmSync(dir, { recursive: true, force: true });
    await redis?.del(TARGET_KEY("alpha"), TARGET_KEY("beta"), TARGET_KEY("old"), TARGET_KEY("ghost"));
  });

  test("an absent key is not paused", async () => {
    assert.deepEqual(await getTargetPause("alpha"), { paused: false });
  });

  test("set stores one JSON blob with a reason and no TTL; clear removes only that Target's key", async () => {
    const before = Date.now();
    const set = await setTargetPause("alpha", "frozen for a repo migration");
    assert.ok(set.since >= before);
    assert.deepEqual(JSON.parse((await redis.get(TARGET_KEY("alpha"))) as string), set);
    assert.equal(await redis.ttl(TARGET_KEY("alpha")), -1);
    await setTargetPause("beta", "other");
    await clearTargetPause("alpha");
    assert.equal(await redis.get(TARGET_KEY("alpha")), null);
    assert.notEqual(await redis.get(TARGET_KEY("beta")), null);
    await clearTargetPause("alpha");
  });

  test("a Target pause is independent of the Autopilot pause and the class pause", async () => {
    await setTargetPause("alpha", "x");
    assert.equal((await getAutopilotPaused()).paused, false);
    assert.deepEqual(await getClassPause("experiment_target", "alpha"), { paused: false });
    await setClassPause("experiment_target", "y", "alpha");
    await clearTargetPause("alpha");
    assert.equal((await getClassPause("experiment_target", "alpha")).paused, true, "clearing the Target pause leaves the class pause");
    await clearClassPause("experiment_target", "alpha");
  });

  for (const [name, blob] of [
    ["unparseable text", "{not json"],
    ["a record with no reason", JSON.stringify({ paused: true, since: 1 })],
  ] as const) {
    test(`a corrupt record (${name}) reads as PAUSED and still satisfies the response schema`, async () => {
      await redis.set(TARGET_KEY("alpha"), blob);
      const state = await getTargetPause("alpha");
      assert.equal(state.paused, true);
      assert.match((state as { reason: string }).reason, /unreadable/);
      assert.ok(ClassPauseStateSchema.safeParse(state).success);
    });
  }

  test("a corrupt Target record reports the one shared unreadable reason, same as the class pause", async () => {
    await redis.set(TARGET_KEY("alpha"), "{not json");
    const state = await getTargetPause("alpha");
    assert.equal((state as { reason: string }).reason, UNREADABLE_REASON);
    assert.equal(state.paused, true);
  });

  test("the route round-trips: POST pause, GET it, POST resume", async () => {
    const posted = await callTarget("post", "alpha", { paused: true, reason: "  operator ruling  " });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.reason, "operator ruling");
    assert.deepEqual((await callTarget("get", "alpha")).body, posted.body);
    assert.deepEqual((await callTarget("post", "alpha", { paused: false })).body, { paused: false });
    assert.deepEqual((await callTarget("get", "alpha")).body, { paused: false });
  });

  test("pausing an unknown, retired or malformed id is a 400 that writes nothing; an onboarding Target can be paused", async () => {
    for (const [id, code] of [
      ["ghost", "unknown-target"],
      ["old", "retired-target"],
      ["Bad Id", "schema-validation-failed"],
    ] as const) {
      const out = await callTarget("post", id, { paused: true, reason: "x" });
      assert.equal(out.status, 400, id);
      assert.equal(out.body.code, code, id);
      assert.equal(await redis.get(TARGET_KEY(id)), null, id);
    }
    assert.equal((await callTarget("post", "beta", { paused: true, reason: "x" })).status, 200);
  });

  test("a pause can always be lifted: clearing a retired or unknown id is accepted", async () => {
    await redis.set(TARGET_KEY("old"), JSON.stringify({ paused: true, reason: "x", since: 1 }));
    assert.deepEqual((await callTarget("post", "old", { paused: false })).body, { paused: false });
    assert.equal(await redis.get(TARGET_KEY("old")), null);
    assert.equal((await callTarget("post", "ghost", { paused: false })).status, 200);
  });

  for (const [name, body] of [
    ["a pause with no reason", { paused: true }],
    ["a resume carrying a reason", { paused: false, reason: "x" }],
    ["an unknown field", { paused: true, reason: "x", by: "me" }],
  ] as const) {
    test(`${name} is a 400 schema-validation-failed and writes nothing`, async () => {
      const out = await callTarget("post", "alpha", body);
      assert.equal(out.status, 400);
      assert.equal(out.body.code, "schema-validation-failed");
      assert.equal(await redis.get(TARGET_KEY("alpha")), null);
    });
  }
});

// The three suites share one connection; closed once, after all of them.
after(() => {
  redis?.disconnect();
});
