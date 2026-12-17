/** Dispatch-agent record accessor (src/redis/dispatch-agents.ts, issue #6063). */
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

const { recordDispatchAgent, listDispatchAgents, dispatchAgentsDayKey, dispatchAgentsExpireAtSec } = await import(
  "../src/redis/dispatch-agents.ts"
);
const { OTEL_RETENTION_DAYS } = await import("../src/schemas/otel.ts");
const { InvalidArgumentError } = await import("../src/errors.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const STAMPED = Date.UTC(2026, 11, 10, 12, 0, 0);
const AGENT = "a3f2c1b4d5e6f7a80";

const rec = (extra: Record<string, unknown> = {}) => ({
  agentId: AGENT,
  dispatchId: "wb",
  class: "dev_orch",
  anchorRepo: "gaberoo322/hydra",
  targetId: null,
  anchor: "issue-1",
  runId: "run1",
  stampedMs: STAMPED,
  ...extra,
});

let testRedis: any;
beforeEach(async () => {
  testRedis ??= new Redis(process.env.REDIS_URL as string);
  const keys = await testRedis.keys("hydra:dispatch-agents:*");
  if (keys.length > 0) await testRedis.del(...keys);
});
after(() => {
  testRedis?.disconnect();
});

describe("dispatch-agent accessor", () => {
  test("a recorded dispatch round-trips through listDispatchAgents", async () => {
    assert.equal(await recordDispatchAgent(rec()), "recorded");
    assert.deepEqual(await listDispatchAgents(STAMPED - DAY_MS, STAMPED + DAY_MS), [rec()]);
  });

  test("a labelled agent id is stored under its normalised base id", async () => {
    await recordDispatchAgent(rec({ agentId: "acompact-3f2c1b4d5e6f7a80" }));
    assert.equal((await listDispatchAgents(0, STAMPED + DAY_MS))[0].agentId, AGENT);
  });

  test("the first write for an agent id wins", async () => {
    await recordDispatchAgent(rec({ class: "dev_orch" }));
    assert.equal(await recordDispatchAgent(rec({ class: "qa_orch" })), "deduped");
    assert.equal((await listDispatchAgents(0, STAMPED + DAY_MS))[0].class, "dev_orch");
  });

  test("the day hash carries a TTL ending a day after the OTel retention window", async () => {
    await recordDispatchAgent(rec());
    const ttlAt = await testRedis.expiretime(dispatchAgentsDayKey(STAMPED));
    assert.equal(ttlAt, dispatchAgentsExpireAtSec(STAMPED));
    const dayEnd = (Math.floor(STAMPED / DAY_MS) + 1) * DAY_MS;
    assert.equal(ttlAt * 1000, dayEnd + (OTEL_RETENTION_DAYS + 1) * DAY_MS);
  });

  test("an id normalizeAgentId rejects writes nothing and throws invalid-argument", async () => {
    await assert.rejects(recordDispatchAgent(rec({ agentId: "main-session" })), (err: any) => {
      assert.ok(err instanceof InvalidArgumentError);
      assert.equal(err.code, "invalid-argument");
      return true;
    });
    assert.deepEqual(await listDispatchAgents(0, STAMPED + DAY_MS), []);
  });
});
