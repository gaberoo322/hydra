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

const { recordActiveLines, listActiveLineTurns, recordSlotWaits, listSlotWaits, slotWaitsDayKey, activeLinesDayKey, activeLinesExpireAtSec, ACTIVE_LINE_RETENTION_DAYS, DAY_MS } =
  await import("../src/redis/allocation.ts");
const { createAllocationRouter } = await import("../src/api/allocation.ts");

// Fixture turns sit on the current UTC day. The accessor sets each day key's
// expiry from the turn's date, and Redis drops a key whose expiry has passed, so
// a turn on a fixed calendar date stops being stored once its retention runs out.
const TODAY = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const T0 = TODAY + DAY_MS / 2;
let testRedis: any;
const redis = () => (testRedis ??= new Redis(process.env.REDIS_URL as string));

beforeEach(async () => {
  const keys = [...(await redis().keys("hydra:allocation:active-lines:day:*")), ...(await redis().keys("hydra:allocation:slot-waits:day:*"))];
  if (keys.length > 0) await redis().del(...keys);
});
after(async () => {
  await redis().quit();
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

describe("slot-wait sample accessor", () => {
  test("samples are listed oldest first within [since, until) with their line and wait", async () => {
    await recordSlotWaits(T0 + 10, [{ line: "csb", waitMs: 5000 }]);
    await recordSlotWaits(T0, [{ line: "orchestrator", waitMs: 1000 }, { line: "csb", waitMs: 2000 }]);
    assert.deepEqual(await listSlotWaits(T0, T0 + 11), [
      { turnMs: T0, line: "orchestrator", waitMs: 1000 },
      { turnMs: T0, line: "csb", waitMs: 2000 },
      { turnMs: T0 + 10, line: "csb", waitMs: 5000 },
    ]);
    assert.deepEqual((await listSlotWaits(T0 + 1, T0 + 11)).map((r) => r.waitMs), [5000]);
  });

  test("storing the same turn's samples twice keeps the first", async () => {
    assert.equal(await recordSlotWaits(T0, [{ line: "csb", waitMs: 1 }]), 1);
    assert.equal(await recordSlotWaits(T0, [{ line: "csb", waitMs: 999 }]), 0);
    assert.deepEqual((await listSlotWaits(T0, T0 + 1)).map((r) => r.waitMs), [1]);
  });

  test("the day key carries the active-line record's expiry", async () => {
    await recordSlotWaits(T0, [{ line: "csb", waitMs: 1 }]);
    assert.equal(Number(await redis().expiretime(slotWaitsDayKey(T0))), activeLinesExpireAtSec(T0));
  });
});

describe("POST /api/allocation/turns", () => {
  test("slot-wait samples in the body are stored beside the turn", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", createAllocationRouter({ now: () => T0 }));
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
      const res = await fetch(`${base}/allocation/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLines: ["csb"], slotWaits: [{ line: "csb", waitMs: 4000 }] }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await listSlotWaits(T0, T0 + 1), [{ turnMs: T0, line: "csb", waitMs: 4000 }]);
    } finally {
      server.close();
    }
  });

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
