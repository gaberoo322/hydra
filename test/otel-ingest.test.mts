/**
 * OTLP logs ingest + per-request usage ledger (issue #6058, epic #6055).
 *
 * Covers: the pure normaliser / allow-list extractor (src/schemas/otel.ts), the
 * Redis accessor (src/redis/otel-usage.ts: dedupe, TTL, windowed read), and the
 * fail-closed route over a real Express app (src/api.ts mount incl. the 4mb
 * path-scoped body limit).
 */
import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import Redis from "ioredis";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

const { normalizeAgentId, extractApiRequests, OtlpLogsExportBodySchema, OTEL_RETENTION_DAYS } = await import(
  "../src/schemas/otel.ts"
);
const { recordOtelUsage, listOtelUsage, otelUsageDayKey } = await import("../src/redis/otel-usage.ts");
const { createApi } = await import("../src/api.ts");
const { keysMatch } = await import("../src/api/otel.ts");
const { InvalidArgumentError } = await import("../src/errors.ts");

const AGENT = "a3f2c1b4d5e6f7a80";
const DAY_MS = 24 * 60 * 60 * 1000;

function strAttr(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}
function intAttr(key: string, n: number) {
  return { key, value: { intValue: String(n) } };
}
function nanos(ms: number): string {
  return (BigInt(ms) * 1_000_000n).toString();
}

function apiRequest(opts: {
  agent?: string;
  parent?: string;
  request?: string;
  ts?: number;
  eventName?: string;
  counts?: [number, number, number, number];
  extra?: Array<{ key: string; value: object }>;
}) {
  const [i, o, cr, cc] = opts.counts ?? [10, 20, 300, 40];
  const attributes = [
    strAttr("event.name", opts.eventName ?? "api_request"),
    ...(opts.agent ? [strAttr("agent_id", opts.agent)] : []),
    ...(opts.parent ? [strAttr("parent_agent_id", opts.parent)] : []),
    ...(opts.request ? [strAttr("request_id", opts.request)] : []),
    strAttr("model", "claude-sonnet-4-5"),
    intAttr("input_tokens", i),
    intAttr("output_tokens", o),
    intAttr("cache_read_tokens", cr),
    intAttr("cache_creation_tokens", cc),
    { key: "cost_usd", value: { doubleValue: 0.0123 } },
    ...(opts.extra ?? []),
  ];
  return { timeUnixNano: nanos(opts.ts ?? Date.now()), attributes };
}

function exportBody(records: unknown[], resourceAttrs: unknown[] = []) {
  return { resourceLogs: [{ resource: { attributes: resourceAttrs }, scopeLogs: [{ logRecords: records }] }] };
}

let testRedis: any;
async function cleanOtelKeys() {
  if (!testRedis) testRedis = new Redis(process.env.REDIS_URL as string);
  const keys = await testRedis.keys("hydra:otel:*");
  if (keys.length > 0) await testRedis.del(...keys);
}

after(() => {
  testRedis?.disconnect();
});

describe("normalizeAgentId", () => {
  test("bare hex passes through unlabelled", () => {
    assert.deepEqual(normalizeAgentId(AGENT), { agentId: AGENT, labelled: false });
  });
  test("labelled variant folds into its base a<hex>", () => {
    assert.deepEqual(normalizeAgentId("acompact-3f2c1b4d5e6f7a80"), {
      agentId: "a3f2c1b4d5e6f7a80",
      labelled: true,
    });
  });
  test("neither bare hex nor labelled is ignored", () => {
    assert.equal(normalizeAgentId("main-session"), null);
    assert.equal(normalizeAgentId(""), null);
    assert.equal(normalizeAgentId("ZZZ"), null);
  });
});

describe("extractApiRequests", () => {
  const now = Date.now();
  const parse = (records: unknown[]) => OtlpLogsExportBodySchema.parse(exportBody(records));

  test("extracts the allow-listed row from an api_request record", () => {
    const { rows, ignored } = extractApiRequests(
      parse([apiRequest({ agent: AGENT, parent: "a1111111111111111", request: "req_1", ts: now })]),
      now,
    );
    assert.equal(ignored, 0);
    assert.deepEqual(rows, [
      {
        requestId: "req_1",
        tsMs: now,
        model: "claude-sonnet-4-5",
        input: 10,
        output: 20,
        cacheRead: 300,
        cacheCreation: 40,
        costUsdMicros: 12300,
        agentId: AGENT,
        parentAgentId: "a1111111111111111",
      },
    ]);
  });

  test("non-api_request records are dropped and counted ignored", () => {
    const { rows, ignored } = extractApiRequests(
      parse([
        apiRequest({ request: "r1", eventName: "tool_result" }),
        apiRequest({ agent: AGENT, request: "r2", eventName: "claude_code.api_request" }),
      ]),
      now,
    );
    assert.equal(ignored, 1);
    assert.deepEqual(rows.map((r) => r.requestId), ["r2"]);
  });

  test("an api_request recognised by its body string is kept", () => {
    const rec = { ...apiRequest({ request: "rb" }), body: { stringValue: "claude_code.api_request" } };
    rec.attributes = rec.attributes.filter((a) => a.key !== "event.name");
    assert.equal(extractApiRequests(parse([rec]), now).rows.length, 1);
  });

  test("a record with no request_id, or an over-long one, is ignored", () => {
    const { rows, ignored } = extractApiRequests(
      parse([apiRequest({ agent: AGENT }), apiRequest({ agent: AGENT, request: "x".repeat(129) })]),
      now,
    );
    assert.equal(rows.length, 0);
    assert.equal(ignored, 2);
  });

  test("an agentless event is kept with null agentId and parentAgentId", () => {
    const { rows } = extractApiRequests(parse([apiRequest({ request: "req_main" })]), now);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agentId, null);
    assert.equal(rows[0].parentAgentId, null);
  });

  test("an unparseable agent_id is stored as null, never the raw string", () => {
    const { rows } = extractApiRequests(parse([apiRequest({ agent: "not-an-agent", request: "r1" })]), now);
    assert.equal(rows[0].agentId, null);
  });

  test("cost_usd_micros wins over cost_usd; absent cost is 0", () => {
    const withMicros = apiRequest({ request: "r1", extra: [intAttr("cost_usd_micros", 777)] });
    const noCost = apiRequest({ request: "r2" });
    noCost.attributes = noCost.attributes.filter((a) => a.key !== "cost_usd");
    const { rows } = extractApiRequests(parse([withMicros, noCost]), now);
    assert.equal(rows[0].costUsdMicros, 777);
    assert.equal(rows[1].costUsdMicros, 0);
  });

  test("a timestamp outside [now - retention, now + 1d] is ignored; observedTimeUnixNano is the fallback", () => {
    const tooOld = apiRequest({ request: "old", ts: now - (OTEL_RETENTION_DAYS + 1) * DAY_MS });
    const tooNew = apiRequest({ request: "future", ts: now + 2 * DAY_MS });
    const noTime = { ...apiRequest({ request: "none" }), timeUnixNano: undefined };
    const observed = { ...apiRequest({ request: "obs" }), timeUnixNano: undefined, observedTimeUnixNano: nanos(now) };
    const { rows, ignored } = extractApiRequests(parse([tooOld, tooNew, noTime, observed]), now);
    assert.equal(ignored, 3);
    assert.deepEqual(rows.map((r) => r.requestId), ["obs"]);
  });

  test("a record with unknown envelope fields still parses (passthrough)", () => {
    const rec = { ...apiRequest({ request: "r1" }), severityNumber: 9, traceId: "abc" };
    assert.equal(OtlpLogsExportBodySchema.safeParse(exportBody([rec])).success, true);
  });
});

describe("otel-usage accessor", () => {
  beforeEach(async () => {
    await cleanOtelKeys();
  });
  after(async () => {
    await cleanOtelKeys();
  });

  const now = Date.now();
  const base = {
    requestId: "r1",
    tsMs: now,
    model: "m",
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheCreation: 4,
    costUsdMicros: 5,
    agentId: AGENT,
    parentAgentId: null,
  };

  test("dedupes on request_id: the second write is deduped and the first row wins", async () => {
    assert.equal(await recordOtelUsage(base), "accepted");
    assert.equal(await recordOtelUsage({ ...base, input: 999 }), "deduped");
    const rows = await listOtelUsage(now - 1000, now + 1000);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input, 1);
  });

  test("every key carries a TTL no longer than retention past the event day", async () => {
    await recordOtelUsage(base);
    const keys = await testRedis.keys("hydra:otel:*");
    assert.ok(keys.length > 0);
    for (const k of keys) {
      const ttl = await testRedis.ttl(k);
      assert.ok(ttl > 0 && ttl <= (OTEL_RETENTION_DAYS + 1) * 24 * 3600, `${k} ttl=${ttl}`);
    }
  });

  test("an old event's key expires on the event day's schedule, not the write time's", async () => {
    const old = now - 20 * DAY_MS;
    await recordOtelUsage({ ...base, tsMs: old });
    const ttl = await testRedis.ttl(otelUsageDayKey(old));
    assert.ok(ttl <= (OTEL_RETENTION_DAYS - 19) * 24 * 3600, `ttl=${ttl}`);
  });

  test("windowed read returns only rows inside [since, until), oldest first", async () => {
    await recordOtelUsage({ ...base, requestId: "a", tsMs: now - 2 * DAY_MS });
    await recordOtelUsage({ ...base, requestId: "b", tsMs: now - 1000 });
    await recordOtelUsage({ ...base, requestId: "c", tsMs: now });
    const rows = await listOtelUsage(now - 3 * DAY_MS, now);
    assert.deepEqual(rows.map((r) => r.requestId), ["a", "b"]);
  });

  test("non-safe-integer counts are rejected with InvalidArgumentError before any write", async () => {
    await assert.rejects(recordOtelUsage({ ...base, input: 1e300 }), (e: any) => e instanceof InvalidArgumentError);
    await assert.rejects(recordOtelUsage({ ...base, costUsdMicros: -1 }), (e: any) => e instanceof InvalidArgumentError);
    assert.deepEqual(await testRedis.keys("hydra:otel:*"), []);
  });
});

describe("POST /api/otel/v1/logs", () => {
  let server: any;
  let baseUrl = "";
  let prevKey: string | undefined;

  before(async () => {
    prevKey = process.env.HYDRA_OTEL_INGEST_KEY;
    const bus: any = { publisher: { ping: async () => "PONG" }, publish: async () => "1-0", readRecent: async () => [] };
    const app = createApi(bus);
    await new Promise<void>((res) => {
      server = app.listen(0, () => res());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    await cleanOtelKeys();
    process.env.HYDRA_OTEL_INGEST_KEY = "secret-key";
  });
  after(async () => {
    server?.close();
    if (prevKey === undefined) delete process.env.HYDRA_OTEL_INGEST_KEY;
    else process.env.HYDRA_OTEL_INGEST_KEY = prevKey;
    await cleanOtelKeys();
  });

  function post(body: unknown, key: string | null = "secret-key") {
    return fetch(`${baseUrl}/api/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key === null ? {} : { "x-hydra-otel-key": key }) },
      body: JSON.stringify(body),
    });
  }
  const stored = () => listOtelUsage(Date.now() - 2 * DAY_MS, Date.now() + 2 * DAY_MS);

  test("env key unset -> 503 otel-ingest-disabled and writes nothing", async () => {
    delete process.env.HYDRA_OTEL_INGEST_KEY;
    const res = await post(exportBody([apiRequest({ agent: AGENT, request: "r1" })]));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "otel-ingest-disabled");
    assert.deepEqual(await stored(), []);
  });

  test("missing or mismatched header -> 401 otel-ingest-unauthorized, before schema parse", async () => {
    for (const key of [null, "wrong"]) {
      const res = await post({ resourceLogs: "not-an-array" }, key);
      assert.equal(res.status, 401);
      assert.equal((await res.json()).code, "otel-ingest-unauthorized");
    }
    assert.deepEqual(await stored(), []);
  });

  test("malformed body -> 400 schema-validation-failed and writes nothing", async () => {
    const res = await post({ resourceLogs: "not-an-array" });
    assert.equal(res.status, 400);
    const j = await res.json();
    assert.equal(j.code, "schema-validation-failed");
    assert.ok(Array.isArray(j.issues));
    assert.deepEqual(await stored(), []);
  });

  test("the retired traces route is gone", async () => {
    const res = await fetch(`${baseUrl}/api/otel/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hydra-otel-key": "secret-key" },
      body: "{}",
    });
    assert.equal(res.status, 404);
  });

  test("a duplicate request_id (same or separate POST) stores one row", async () => {
    const body = exportBody([
      apiRequest({ agent: AGENT, request: "r1" }),
      apiRequest({ agent: AGENT, request: "r1" }),
      apiRequest({ request: "r2" }),
      apiRequest({ request: "t1", eventName: "tool_result" }),
    ]);
    const first = await post(body);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, accepted: 2, ignored: 1, deduped: 1 });
    const again = await post(body);
    assert.deepEqual(await again.json(), { ok: true, accepted: 0, ignored: 1, deduped: 3 });
    assert.equal((await stored()).length, 2);
  });

  test("identity attributes on the record and the resource never reach the stored value", async () => {
    const identity = [
      strAttr("user.email", "someone@example.com"),
      strAttr("user.id", "uid-SECRET-1"),
      strAttr("user.account_uuid", "acct-uuid-SECRET-2"),
      strAttr("user.account_id", "acct-id-SECRET-3"),
      strAttr("organization.id", "org-SECRET-4"),
      strAttr("session.id", "sess-SECRET-5"),
    ];
    const res = await post(exportBody([apiRequest({ agent: AGENT, request: "r1", extra: identity })], identity));
    assert.equal(res.status, 200);
    const keys = await testRedis.keys("hydra:otel:*");
    assert.ok(keys.length > 0);
    let raw = "";
    for (const k of keys) raw += JSON.stringify(await testRedis.hgetall(k)) + k;
    for (const needle of ["user.email", "someone@example.com", "SECRET", "user.id", "account_uuid", "organization.id", "session.id"]) {
      assert.ok(!raw.includes(needle), `stored value leaked ${needle}`);
    }
  });

  test("an agentless event is stored with a null agentId", async () => {
    await post(exportBody([apiRequest({ request: "req_main" })]));
    const rows = await stored();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agentId, null);
  });

  test("an out-of-window timestamp is ignored and writes nothing", async () => {
    const res = await post(exportBody([apiRequest({ request: "old", ts: Date.now() - 40 * DAY_MS })]));
    assert.deepEqual(await res.json(), { ok: true, accepted: 0, ignored: 1, deduped: 0 });
    assert.deepEqual(await testRedis.keys("hydra:otel:*"), []);
  });

  test("unauthenticated malformed body is rejected by the key guard before parsing", async () => {
    const res = await fetch(`${baseUrl}/api/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 401); // body-parser would have answered 400
    delete process.env.HYDRA_OTEL_INGEST_KEY;
    const res2 = await fetch(`${baseUrl}/api/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(res2.status, 503);
  });

  test("a body over 4mb is 413'd; other routes keep the 100kb default", async () => {
    const big = await post({ pad: "x".repeat(4 * 1024 * 1024 + 1024) });
    assert.equal(big.status, 413);
    const other = await fetch(`${baseUrl}/api/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(150 * 1024) }),
    });
    assert.equal(other.status, 413);
  });

  test("a Redis failure in the ledger write surfaces as 500 (isolateAggregator)", async () => {
    await testRedis.set(otelUsageDayKey(Date.now()), "not-a-hash"); // HSETNX -> WRONGTYPE
    const res = await post(exportBody([apiRequest({ agent: AGENT, request: "r1" })]));
    assert.equal(res.status, 500);
  });

  test("a body over the 100kb default is not 413'd (path-scoped 4mb limit)", async () => {
    const records = Array.from({ length: 400 }, (_, i) => apiRequest({ agent: AGENT, request: `bulk-${i}` }));
    const payload = exportBody(records);
    assert.ok(JSON.stringify(payload).length > 100 * 1024);
    const res = await post(payload);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accepted, 400);
  });
});

describe("keysMatch", () => {
  test("constant-time compare handles differing lengths without throwing", () => {
    assert.equal(keysMatch("a", "a"), true);
    assert.equal(keysMatch("a", "abc"), false);
  });
});

describe("retired trace-span ingest", () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|mts)$/.test(name)) out.push(p);
    }
    return out;
  }

  test("nothing under src/ or scripts/ imports the deleted otel-spans accessor or comparison script", () => {
    const root = resolve(import.meta.dirname, "..");
    const files = [...walk(join(root, "src")), ...walk(join(root, "scripts"))];
    const offenders = files.filter((f) => /redis\/otel-spans|otel-ledger-compare/.test(readFileSync(f, "utf8")));
    assert.deepEqual(offenders, []);
  });
});
