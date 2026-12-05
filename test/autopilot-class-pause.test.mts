/**
 * The operator-only class pause (issue #5936): the Redis accessor
 * (src/redis/autopilot-class-pause.ts) and its route
 * (`GET/POST /autopilot/class-pause/:class` in src/api/autopilot-control.ts).
 * The Turn Snapshot fold and the decide.py guard are pinned beside their
 * subjects.
 */

import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";

import { clearClassPause, getClassPause, setClassPause } from "../src/redis/autopilot-class-pause.ts";
import { getAutopilotPaused } from "../src/redis/autopilot-pause.ts";
import { redisKeys } from "../src/redis/keys.ts";
import { ClassPauseStateSchema } from "../src/autopilot/control-schemas.ts";
import { createAutopilotControlRouter } from "../src/api/autopilot-control.ts";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379/1";
process.env.REDIS_URL = REDIS_URL;
const KEY = redisKeys.autopilotClassPause("experiment_target");

let redis: Redis;

/** Invoke one route of the real router; resolves with the status and body it answered. */
async function call(method: "get" | "post", cls: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const router: any = createAutopilotControlRouter();
  const layer = router.stack.find((l: any) => l.route?.path === "/autopilot/class-pause/:class" && l.route.methods[method]);
  assert.ok(layer, `${method} /autopilot/class-pause/:class is not mounted`);
  const out = { status: 200, body: null as any };
  const res: any = {
    status(code: number) { out.status = code; return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  await layer.route.stack.at(-1).handle({ params: { class: cls }, body }, res);
  return out;
}

describe("operator class pause (issue #5936)", () => {
  beforeEach(async () => {
    redis ??= new Redis(REDIS_URL);
    await redis.del(KEY, redisKeys.autopilotPaused());
  });

  after(async () => {
    if (redis) {
      await redis.del(KEY);
      redis.disconnect();
    }
  });

  test("an absent key is not paused", async () => {
    assert.deepEqual(await getClassPause("experiment_target"), { paused: false });
  });

  test("set stores one JSON blob with a reason and no TTL; clear removes the key", async () => {
    const before = Date.now();
    const set = await setClassPause("experiment_target", "waiting on a data repair");
    assert.ok(set.since >= before);
    assert.equal(KEY, "hydra:autopilot:class-pause:experiment_target");
    assert.deepEqual(JSON.parse((await redis.get(KEY)) as string), set);
    assert.equal(await redis.ttl(KEY), -1);
    assert.deepEqual(await getClassPause("experiment_target"), set);
    assert.equal((await getAutopilotPaused()).paused, false, "the global Autopilot pause is untouched");

    await clearClassPause("experiment_target");
    assert.equal(await redis.exists(KEY), 0);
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
      assert.equal(await redis.exists(KEY), 0);
    });
  }

  test("a class outside the pausable set, a real one included, is 400 class-not-pausable and writes nothing", async () => {
    for (const cls of ["dev_target", "nonsense"]) {
      for (const method of ["get", "post"] as const) {
        const out = await call(method, cls, { paused: true, reason: "x" });
        assert.equal(out.status, 400, `${method} ${cls}`);
        assert.equal(out.body.code, "class-not-pausable");
      }
      assert.equal(await redis.exists(`hydra:autopilot:class-pause:${cls}`), 0);
    }
  });
});
