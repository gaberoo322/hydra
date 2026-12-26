/**
 * The live tier lookup client (`scripts/lib/tier-lookup.ts`) and the
 * `POST /api/tier` route it calls, over real HTTP against the assembled app
 * with Node's default header limits. Hermetic: `/api/tier` never reaches Redis.
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "hydra-tier-lookup-test-"));
mkdirSync(join(FAKE_ROOT, "dashboard", "dist"), { recursive: true });
writeFileSync(join(FAKE_ROOT, "dashboard", "dist", "index.html"), "<!doctype html>");
process.env.HYDRA_ROOT = FAKE_ROOT;

const { createApi } = await import("../src/api.ts");
const { classifyChange } = await import("../src/tier-classifier.ts");
const { apiHttp, lookupTier } = await import("../scripts/lib/tier-lookup.ts");
const { renderTierLine, tierLineFor } = await import("../scripts/ci/pr-tier-line.ts");

const stubEventBus: any = { publisher: { ping: async () => "PONG" }, publish: async () => "1-0", readRecent: async () => [] };

/** 300 paths of about 60 characters each. */
const BIG_CHANGE = Array.from({ length: 300 }, (_, i) => `test/fixtures/turn-snapshot/fixture-${String(i).padStart(4, "0")}-padding-padding.json`);

describe("POST /api/tier and the lookup client", () => {
  let server: any;
  let baseUrl: string;

  before(async () => {
    const app = createApi(stubEventBus);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  after(() => {
    server?.close();
    rmSync(FAKE_ROOT, { recursive: true, force: true });
  });

  test("a 300-path change resolves to a numeric tier through the client while the GET form is rejected with 431", async () => {
    const get = await fetch(`${baseUrl}/api/tier?files=${encodeURIComponent(BIG_CHANGE.join(","))}`);
    assert.equal(get.status, 431, "premise: the GET form overflows the header limit");
    const r = await lookupTier(BIG_CHANGE, apiHttp(baseUrl));
    assert.equal(r.kind, "ok");
    assert.equal(r.kind === "ok" ? r.tier : null, classifyChange(BIG_CHANGE).tier);
  });

  test("POST returns exactly the body the GET form returns for the same paths", async () => {
    const files = ["src/gate.ts", "dashboard/src/App.tsx", "README.md"];
    const viaGet = await (await fetch(`${baseUrl}/api/tier?files=${encodeURIComponent(files.join(","))}`)).json();
    const post = await fetch(`${baseUrl}/api/tier`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }) });
    assert.equal(post.status, 200);
    assert.deepEqual(await post.json(), viaGet);
  });

  test("POST accepts an empty file list and classifies the empty change set", async () => {
    const post = await fetch(`${baseUrl}/api/tier`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files: [] }) });
    assert.equal(post.status, 200);
    assert.deepEqual(await post.json(), classifyChange([]));
  });

  test("POST rejects a malformed body with 400 schema-validation-failed", async () => {
    for (const body of [{}, { files: "a.ts" }, { files: [""] }, { files: [1] }, { files: [], extra: true }]) {
      const post = await fetch(`${baseUrl}/api/tier`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(post.status, 400, JSON.stringify(body));
      assert.equal(((await post.json()) as { code: string }).code, "schema-validation-failed", JSON.stringify(body));
    }
  });

  test("POST accepts a body past the 100kb global JSON limit", async () => {
    const huge = Array.from({ length: 4000 }, (_, i) => `docs/very/long/directory/name/for/padding/file-${i}-${"x".repeat(40)}.md`);
    assert.ok(JSON.stringify({ files: huge }).length > 200_000);
    assert.equal((await lookupTier(huge, apiHttp(baseUrl))).kind, "ok");
  });

  test("the client reports a lookup the server rejected with its HTTP status, never as unreachable", async () => {
    const r = await lookupTier(["a.ts"], async () => ({ status: 431, body: "" }));
    assert.deepEqual(r, { kind: "rejected", status: 431 });
  });

  test("the client treats a 200 without a numeric tier as rejected", async () => {
    const r = await lookupTier(["a.ts"], async () => ({ status: 200, body: JSON.stringify({ tier: "3" }) }));
    assert.deepEqual(r, { kind: "rejected", status: 200 });
  });

  test("the client reports no HTTP response as unreachable and makes exactly one request", async () => {
    let calls = 0;
    const r = await lookupTier(["a.ts"], async () => { calls += 1; return null; });
    assert.deepEqual(r, { kind: "unreachable" });
    assert.equal(calls, 1, "no fallback to another form or source");
  });

  test("the client against a closed port is unreachable", async () => {
    const closed = await new Promise<number>((resolve) => {
      const probe = createApi(stubEventBus).listen(0, () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
    assert.deepEqual(await lookupTier(["a.ts"], apiHttp(`http://127.0.0.1:${closed}`)), { kind: "unreachable" });
  });
});

describe("hydra-dev child-flow tier line", () => {
  test("an ok lookup prints the Tier line and adds no label", () => {
    assert.deepEqual(renderTierLine({ kind: "ok", tier: 3, reason: "core src" }), { outcome: "ok", tierLine: "Tier: 3 (core src)", labelFlag: "" });
  });

  test("a rejected lookup prints Tier unknown naming the HTTP status and adds needs-triage", () => {
    const r = renderTierLine({ kind: "rejected", status: 431 });
    assert.match(r.tierLine, /^Tier: unknown \(.*HTTP 431/);
    assert.equal(r.labelFlag, "--label needs-triage");
  });

  test("an unreachable lookup prints Tier unknown and adds needs-triage", () => {
    const r = renderTierLine({ kind: "unreachable" });
    assert.match(r.tierLine, /^Tier: unknown \(.*unreachable/);
    assert.equal(r.labelFlag, "--label needs-triage");
  });

  test("a 300-path change gets a numeric Tier line through the child-flow script", async () => {
    const app = createApi(stubEventBus);
    const srv: any = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const line = await tierLineFor(BIG_CHANGE, apiHttp(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`));
      assert.equal(line.outcome, "ok");
      assert.match(line.tierLine, /^Tier: \d /);
      assert.equal(line.labelFlag, "");
    } finally {
      srv.close();
    }
  });
});
