/**
 * Regression test: getContext() returns a structured LearningContext with
 * per-source diagnostic blocks, and .toPrompt() reproduces the legacy
 * `\n\n`-joined prompt string.
 *
 * The composition is over Pattern Memory + Reflections only (see CONTEXT.md
 * — Knowledge Base sits at a different seam queried by subagents directly).
 * Test exercises the pure shape; doesn't require Redis-resident reflections
 * to be present (the three-block layout holds even when every block misses).
 *
 * Issue #1454 removed the dead global-reflections block; the OpenViking
 * retirement removed the knowledge-base block (#804). getContext() now
 * composes three blocks (agent-memory, per-anchor-reflections,
 * by-file-reflections), all Redis-native.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

// Issue #2497: import getContext from the learning-composition DOMAIN module,
// not the HTTP route file. The composition domain was extracted out of
// src/api/learning.ts so tests (and any non-HTTP consumer) can reach it without
// entangling with the Express router. The route file still re-exports these
// symbols for back-compat, but the domain module is the canonical test surface.
const learning = await import("../src/learning/composition.ts");
const { closeRedisConnections } = await import("../src/redis/connection.ts");
const { resolveGithubRepo } = await import("./_helpers/orchestrator-repo.mts");

describe("getContext returns a structured LearningContext", () => {
  test("three blocks in canonical order, every block has a status", async (t) => {
    let ctx;
    try {
      ctx = await learning.getContext("planner", {
        type: "codebase-health",
        repo: resolveGithubRepo(),
        reference: "context-trace test — should never match a real anchor",
      });
    } catch (err: any) {
      if (err?.code === "ECONNREFUSED") {
        t.skip("Redis unavailable on REDIS_URL — skipping");
        return;
      }
      throw err;
    }

    // Issue #1454 removed the dead global-reflections block; the OpenViking
    // retirement removed the #804 knowledge-base block — three blocks remain.
    assert.equal(ctx.blocks.length, 3, "three sources contribute one block each");
    assert.deepEqual(
      ctx.blocks.map((b: any) => b.source),
      [
        "agent-memory",
        "per-anchor-reflections",
        "by-file-reflections",
      ],
      "block order is the prompt order — agent-memory first, by-file-reflections last",
    );
    // Issue #2198: the within-bundle drop-priority machinery (the
    // LEARNING_DROP_PRIORITY table that fed the retired in-process budgeter)
    // was removed when learning.ts collapsed to a diagnostic-only composer.
    // Blocks no longer carry a `dropPriority`, and the trace's HTTP response
    // never put it on the wire, so nothing observable changed.
    for (const block of ctx.blocks) {
      assert.ok(
        ["hit", "miss", "error"].includes(block.status),
        `block ${block.source} status must be hit/miss/error, got ${block.status}`,
      );
      // Issue #804: every block carries a numeric itemCount; 0 for miss/error.
      assert.equal(typeof block.itemCount, "number", `block ${block.source} carries a numeric itemCount`);
      if (block.status === "miss") {
        assert.equal(block.content, "", "miss blocks carry no content");
        assert.equal(block.itemCount, 0, "miss blocks carry itemCount 0");
        assert.equal(block.error, undefined, "miss blocks carry no error");
      }
      if (block.status === "error") {
        assert.equal(block.content, "", "error blocks carry no content");
        assert.equal(block.itemCount, 0, "error blocks carry itemCount 0");
        assert.equal(typeof block.error, "string", "error blocks carry an error message");
      }
    }
  });

  test("toPrompt() concatenates hit blocks with \\n\\n and omits miss/error", async (t) => {
    let ctx;
    try {
      ctx = await learning.getContext("planner", {
        type: "codebase-health",
        repo: resolveGithubRepo(),
        reference: "context-trace test — should never match a real anchor",
      });
    } catch (err: any) {
      if (err?.code === "ECONNREFUSED") {
        t.skip("Redis unavailable on REDIS_URL — skipping");
        return;
      }
      throw err;
    }

    const prompt = ctx.toPrompt();
    const hitBlocks = ctx.blocks.filter((b: any) => b.status === "hit");
    const expected = hitBlocks.map((b: any) => b.content).join("\n\n");
    assert.equal(prompt, expected, "toPrompt() must equal hits joined by \\n\\n");

    // Prompt MUST NOT include miss/error block content (there is none) and
    // MUST NOT include the source names — those are diagnostic, not prompt.
    for (const block of ctx.blocks) {
      if (block.status !== "hit") continue;
      assert.ok(
        !prompt.includes(`source: ${block.source}`),
        "diagnostic metadata must not leak into the prompt",
      );
    }
  });

  test("missing or empty agent name still returns three blocks", async (t) => {
    // The function shouldn't throw on weird-but-non-crashing inputs; it
    // should return a structured trace where each source decided what
    // to do. The contract is "three blocks, one per source" (issue #1454
    // removed global-reflections; the OpenViking retirement removed the #804
    // knowledge-base block).
    let ctx;
    try {
      ctx = await learning.getContext("", {
        type: "codebase-health",
        repo: resolveGithubRepo(),
        reference: "context-trace test — empty agent",
      });
    } catch (err: any) {
      if (err?.code === "ECONNREFUSED") {
        t.skip("Redis unavailable on REDIS_URL — skipping");
        return;
      }
      throw err;
    }

    assert.equal(ctx.blocks.length, 3);
  });

  // Issue #2141: getContext now accepts an optional `deps` bag of the
  // primitive source-loaders. Injecting stubs drives a realistic HIT scenario
  // (non-empty agent-memory + non-empty per-anchor-reflections) WITHOUT a live
  // Redis connection — exercising the production composition logic (the
  // formatMemoryForPrompt adaptation in the agent-memory thunk, the count===0
  // gate + backfill-then-read ordering in the per-anchor thunk) on stubs. These
  // are NESTED in this describe block deliberately: a sibling top-level block
  // would run after this block's after()-style closeRedisConnections() teardown
  // and fail with "Connection is closed".
  test("injected stubs drive a Redis-free hit scenario through the composition seam", async () => {
    const ctx = await learning.getContext(
      "planner",
      { type: "codebase-health", repo: resolveGithubRepo(), reference: "issue-2141-stub", files: ["src/learning.ts"] },
      {
        // Non-empty raw memory → formatMemoryForPrompt's line-fallback yields a
        // real agent-memory HIT (itemCount = number of "- " lines kept).
        loadAgentMemory: async () => "- prefer the deps-bag idiom\n- never inject the whole thunk",
        // per-anchor HIT: non-empty content, count 1.
        loadAnchorReflections: async (_repo: string) => ({ content: "PRIOR ATTEMPT: stubbed reflection", count: 1 }),
        // by-file MISSes (empty content).
        loadAnchorReflectionsByFile: async () => ({ content: "", count: 0 }),
      },
    );

    const bySource = new Map(ctx.blocks.map((b: any) => [b.source, b]));

    const agentMemory = bySource.get("agent-memory");
    assert.equal(agentMemory.status, "hit", "injected non-empty agent-memory → hit");
    assert.ok(agentMemory.content.includes("prefer the deps-bag idiom"),
      "agent-memory block carries the injected memory, formatted for the prompt");
    assert.equal(agentMemory.itemCount, 2, "two memory lines → itemCount 2 (count-from-data)");

    const perAnchor = bySource.get("per-anchor-reflections");
    assert.equal(perAnchor.status, "hit", "injected per-anchor reflection → hit");
    assert.equal(perAnchor.content, "PRIOR ATTEMPT: stubbed reflection");
    assert.equal(perAnchor.itemCount, 1, "per-anchor itemCount carried from the read's count");

    assert.equal(bySource.get("by-file-reflections").status, "miss", "empty by-file stub → miss");

    // toPrompt() joins exactly the two HIT contents with "\n\n", in block order.
    assert.equal(
      ctx.toPrompt(),
      `${agentMemory.content}\n\nPRIOR ATTEMPT: stubbed reflection`,
      "toPrompt() concatenates only the two hit blocks with \\n\\n",
    );
  });

  // Issue #2141: a partial deps bag overrides only the named field; the rest
  // default to the real implementations. With no Redis the defaulted loaders
  // miss/error rather than throwing out of getContext, but the INJECTED
  // agent-memory loader still drives a deterministic HIT — proving the
  // `deps?.field ?? realImpl` default is per-field, not all-or-nothing.
  test("partial deps bag overrides one loader and defaults the rest", async (t) => {
    let ctx;
    try {
      ctx = await learning.getContext(
        "planner",
        { type: "codebase-health", repo: resolveGithubRepo(), reference: "issue-2141-partial — should never match a real anchor" },
        { loadAgentMemory: async () => "- only this loader is injected" },
      );
    } catch (err: any) {
      if (err?.code === "ECONNREFUSED") {
        t.skip("Redis unavailable on REDIS_URL — skipping");
        return;
      }
      throw err;
    }

    assert.equal(ctx.blocks.length, 3, "still three blocks regardless of partial deps");
    const agentMemory = ctx.blocks.find((b: any) => b.source === "agent-memory");
    assert.equal(agentMemory?.status, "hit", "injected loader produces a hit");
    assert.ok(agentMemory?.content.includes("only this loader is injected"));
  });

  // Issue #2198: the hit/miss/error envelope mapping (previously exercised via
  // the now-removed generic `loadBlock`) is covered through getContext's stub
  // path above — the injected-stubs test drives a real hit + two misses, and an
  // error block is produced whenever a defaulted Redis-backed source throws.
  // The standalone `loadBlock` describe was dropped with the abstraction.

  test("after() — close Redis connections", () => {
    closeRedisConnections();
  });
});

// ---------------------------------------------------------------------------
// GET /learning/context-trace — 400 route-level coverage (issue #4563:
// schemaValidationError() adoption at the missing-required-params site).
//
// New top-level describe (not nested under the suite above, which owns its
// own Redis-connection lifecycle) — the 400 branch returns before any Redis
// I/O, so this needs no connection setup/teardown of its own.
// ---------------------------------------------------------------------------
describe("GET /learning/context-trace route — 400 on missing required params", () => {
  function mockReq(query: any = {}): any {
    return { method: "GET", url: "/", headers: {}, query, params: {}, body: {} };
  }

  function mockRes(): any {
    const res: any = {
      _status: 200,
      _body: null,
      status(code: number) { res._status = code; return res; },
      json(body: any) { res._body = body; return res; },
      send(body: any) { res._body = body; return res; },
    };
    return res;
  }

  function findHandler(router: any, method: string, path: string): Function | null {
    for (const layer of router.stack) {
      if (layer.route && layer.route.path === path) {
        const handlers = layer.route.methods;
        if (handlers[method.toLowerCase()]) {
          const stack = layer.route.stack;
          return stack[stack.length - 1].handle;
        }
      }
    }
    return null;
  }

  test("400s with schema-validation-failed when agent/reference/type are missing", async () => {
    const { createLearningRouter } = await import("../src/api/learning.ts");
    const router = createLearningRouter();
    const handler = findHandler(router, "GET", "/learning/context-trace")!;
    const req = mockReq({});
    const res = mockRes();
    await handler(req, res);
    assert.equal(res._status, 400);
    assert.equal(res._body.error, "agent, reference, and type query params are required");
    assert.equal(res._body.code, "schema-validation-failed");
    assert.ok(Array.isArray(res._body.issues) && res._body.issues.length > 0);
  });
});
