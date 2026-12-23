/**
 * Active-line record accessor (issue #6065, ADR-0048 Decision 5) against a real
 * Redis on DB 1, plus `POST /api/allocation/turns` end to end.
 */
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import Redis from "ioredis";
import type { AddressInfo } from "node:net";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

const { recordActiveLines, listActiveLineTurns, activeLinesDayKey, activeLinesExpireAtSec, ACTIVE_LINE_RETENTION_DAYS, DAY_MS } =
  await import("../src/redis/allocation.ts");
const { getUnmeteredEpisode, openUnmeteredEpisode, markUnmeteredAlerted, closeUnmeteredEpisode } = await import("../src/redis/allocation.ts");
const { recordSlotWaits, listSlotWaits, slotWaitsDayKey } = await import("../src/redis/allocation.ts");
const { createAllocationRouter } = await import("../src/api/allocation.ts");

// Fixture turns sit on the current UTC day. The accessor sets each day key's
// expiry from the turn's date, and Redis drops a key whose expiry has passed, so
// a turn on a fixed calendar date stops being stored once its retention runs out.
const TODAY = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const T0 = TODAY + DAY_MS / 2;
let testRedis: any;
const redis = () => (testRedis ??= new Redis(process.env.REDIS_URL as string));

beforeEach(async () => {
  const keys = [
    ...(await redis().keys("hydra:allocation:active-lines:day:*")),
    ...(await redis().keys("hydra:allocation:slot-waits:day:*")),
    ...(await redis().keys("hydra:allocation:unmetered")),
  ];
  if (keys.length > 0) await redis().del(...keys);
});
after(async () => {
  await redis().quit();
});

describe("unmetered episode accessor", () => {
  test("an opened episode reads its start un-alerted, then alerted once marked", async () => {
    await openUnmeteredEpisode(T0);
    assert.deepEqual(await getUnmeteredEpisode(), { sinceMs: T0, alerted: false });
    await markUnmeteredAlerted(T0 + 1);
    assert.deepEqual(await getUnmeteredEpisode(), { sinceMs: T0, alerted: true });
  });

  test("a closed episode reads null and the next one opens un-alerted", async () => {
    await openUnmeteredEpisode(T0);
    await markUnmeteredAlerted(T0 + 1);
    await closeUnmeteredEpisode();
    assert.equal(await getUnmeteredEpisode(), null);
    await openUnmeteredEpisode(T0 + 2);
    assert.deepEqual(await getUnmeteredEpisode(), { sinceMs: T0 + 2, alerted: false });
  });

  test("an undecodable start reads as no episode, and opening replaces it whole", async () => {
    await redis().hset("hydra:allocation:unmetered", "sinceMs", "not-a-time", "alertedMs", "1");
    assert.equal(await getUnmeteredEpisode(), null);
    await openUnmeteredEpisode(T0);
    assert.deepEqual(await getUnmeteredEpisode(), { sinceMs: T0, alerted: false });
  });
});

describe("active-line record accessor", () => {
  test("the first write for a turn wins and a second reports deduped", async () => {
    assert.equal(await recordActiveLines({ turnMs: T0, lines: ["orchestrator"] }), "recorded");
    assert.equal(await recordActiveLines({ turnMs: T0, lines: ["csb"] }), "deduped");
    assert.deepEqual(await listActiveLineTurns(T0, T0 + 1), [{ turnMs: T0, lines: ["orchestrator"] }]);
  });

  test("the day key expires at the end of the turn's UTC day plus the retention", async () => {
    await recordActiveLines({ turnMs: T0, lines: ["orchestrator"] });
    const expireAt = Number(await redis().expiretime(activeLinesDayKey(T0)));
    const dayEnd = (Math.floor(T0 / DAY_MS) + 1) * DAY_MS;
    assert.equal(expireAt, activeLinesExpireAtSec(T0));
    assert.equal(expireAt, (dayEnd + ACTIVE_LINE_RETENTION_DAYS * DAY_MS) / 1000);
  });

  test("a list spanning a UTC day boundary returns both days oldest first and honours [since, until)", async () => {
    const late = TODAY + DAY_MS - 60_000;
    const early = TODAY + DAY_MS + 60_000;
    await recordActiveLines({ turnMs: early, lines: ["csb"] });
    await recordActiveLines({ turnMs: late, lines: ["orchestrator"] });
    assert.deepEqual((await listActiveLineTurns(late, early + 1)).map((t) => t.turnMs), [late, early]);
    assert.deepEqual((await listActiveLineTurns(late + 1, early + 1)).map((t) => t.turnMs), [early]);
    assert.deepEqual((await listActiveLineTurns(late, early)).map((t) => t.turnMs), [late]);
  });
});

describe("POST /api/allocation/turns", () => {
  test("a valid body answers 200, stamps the server clock and stores the turn", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", createAllocationRouter({ now: () => T0 }));
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
      const res = await fetch(`${base}/allocation/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLines: ["orchestrator", "csb"], turnMs: 5 }),
      });
      // A client-supplied turnMs is not part of the body schema.
      assert.equal(res.status, 400);
      const ok = await fetch(`${base}/allocation/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLines: ["orchestrator", "csb"] }),
      });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.turnMs, T0);
      assert.equal(body.outcome, "recorded");
      assert.deepEqual(await listActiveLineTurns(T0, T0 + 1), [{ turnMs: T0, lines: ["orchestrator", "csb"] }]);
    } finally {
      server.close();
    }
  });
});

describe("slot-wait sample accessor", () => {
  test("samples round-trip by window and the first write per (turn, line) wins", async () => {
    assert.equal(await recordSlotWaits(T0, [{ line: "orchestrator", waitMs: 1500 }, { line: "csb", waitMs: 40 }]), 2);
    assert.equal(await recordSlotWaits(T0, [{ line: "orchestrator", waitMs: 9999 }]), 0);
    const all = await listSlotWaits(T0, T0 + 1);
    assert.deepEqual(
      all.map((s) => [s.line, s.waitMs]).sort(),
      [["csb", 40], ["orchestrator", 1500]],
    );
    assert.deepEqual(await listSlotWaits(T0 + 1, T0 + 2), []);
  });

  test("the day key carries the same expiry as the active-line record", async () => {
    await recordSlotWaits(T0, [{ line: "orchestrator", waitMs: 5 }]);
    const ttl = await redis().expiretime(slotWaitsDayKey(T0));
    assert.equal(ttl, activeLinesExpireAtSec(T0));
    assert.ok(ACTIVE_LINE_RETENTION_DAYS > 0);
  });

  test("a negative waitMs is refused with invalid-argument before any write", async () => {
    await assert.rejects(recordSlotWaits(T0, [{ line: "orchestrator", waitMs: -1 }]), (err: { code?: string }) => err.code === "invalid-argument");
    assert.deepEqual(await listSlotWaits(T0, T0 + 1), []);
  });

  test("POST /allocation/turns stores the posted slotWaits beside the active lines", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", createAllocationRouter({ now: () => T0 }));
    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/allocation/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLines: ["orchestrator"], slotWaits: [{ line: "orchestrator", waitMs: 777 }] }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).slotWaitsStored, 1);
      assert.deepEqual((await listSlotWaits(T0, T0 + 1)).map((s) => s.waitMs), [777]);
    } finally {
      server.close();
    }
  });
});
