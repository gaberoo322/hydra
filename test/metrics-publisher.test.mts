/**
 * Regression tests for the metrics publisher (issue #315).
 *
 * Bug class this guards against:
 *   - Non-finite values (NaN, Infinity) silently written -> file adapter
 *     returns null and the outcome is permanently unobservable.
 *   - Missing `metrics/` directory crashing the publisher (it has to
 *     mkdir it on first cycle).
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isTargetMetricCandidateQuery,
  publishAllTargetOutcomeMetrics,
  publishTargetOutcomeMetrics,
  writeMetricFile,
} from "../src/metrics/publish.ts";
import { useTargetRegistry, useTargetRegistryPath } from "./_helpers/target-registry.mts";
import { getOutcomeValue, type Outcome } from "../src/outcomes.ts";
import {
  createTargetOutcomesPublishState,
  runTargetOutcomesPublish,
} from "../src/scheduler/chores/target-outcomes-publish.ts";
import type { TargetOutcomesFleetResult, TargetOutcomesPublishResult } from "../src/metrics/publish.ts";
import { logger } from "../src/logger.ts";

let tmpDir: string;

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "hydra-metrics-pub-test-"));
});

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

describe("writeMetricFile — basic IO", () => {
  test("writes a finite share value with trailing newline", async () => {
    const filePath = join(tmpDir, "share.txt");
    const ok = await writeMetricFile(0.42, filePath);
    assert.equal(ok, true);
    const raw = await readFile(filePath, "utf-8");
    // Number(raw.trim()) must round-trip — that's what the outcomes file
    // adapter does (src/outcomes.ts readFileAdapter).
    assert.equal(Number(raw.trim()), 0.42);
    assert.ok(raw.endsWith("\n"), "trailing newline expected");
  });

  test("creates parent directories when missing", async () => {
    // Nested path that does not yet exist — first-cycle scenario.
    const filePath = join(tmpDir, "deep", "nested", "share.txt");
    const ok = await writeMetricFile(0.18, filePath);
    assert.equal(ok, true);
    const st = await stat(filePath);
    assert.ok(st.isFile());
    assert.equal(Number((await readFile(filePath, "utf-8")).trim()), 0.18);
  });

  test("overwrites previous value on subsequent writes", async () => {
    const filePath = join(tmpDir, "rolling.txt");
    assert.equal(await writeMetricFile(0.1, filePath), true);
    assert.equal(await writeMetricFile(0.3, filePath), true);
    const raw = await readFile(filePath, "utf-8");
    assert.equal(Number(raw.trim()), 0.3);
  });

  test("refuses to write non-finite values (NaN / Infinity)", async () => {
    const filePath = join(tmpDir, "bad.txt");
    assert.equal(await writeMetricFile(Number.NaN, filePath), false);
    assert.equal(await writeMetricFile(Number.POSITIVE_INFINITY, filePath), false);
    // File should not exist after refused writes.
    await assert.rejects(stat(filePath), /ENOENT/);
  });
});

describe("round-trip — writer + outcomes file adapter", () => {
  // Core regression: writing a known share value and reading it back
  // through getOutcomeValue() yields the same number. This is the
  // acceptance criterion: "Regression test: writing a known share value
  // and reading it back returns the same number through the outcome
  // adapter." (issue #315)
  test("written share is readable via outcomes file adapter", async () => {
    const filePath = join(tmpDir, "roundtrip.txt");
    const written = 0.275;
    assert.equal(await writeMetricFile(written, filePath), true);

    const outcome: Outcome = {
      name: "sample-share",
      kind: "leading",
      direction: "up",
      source: "file",
      // Absolute path so resolveFilePath() doesn't append HYDRA_ROOT.
      query: filePath,
      baseline: 0,
      target: 0.25,
      noise_epsilon: 0.01,
      holdback: "include",
    };
    const reading = await getOutcomeValue(outcome);
    assert.ok(reading, "outcomes file adapter should return a reading, not null");
    assert.equal(reading!.value, written);
    assert.ok(typeof reading!.ts === "string" && reading!.ts.length > 0);
  });

  test("zero share is a valid reading (not null, not error)", async () => {
    // When no cycles have recorded yet, share is 0. Writing 0 must still
    // produce a parseable file — the file adapter treats 0 as a real value
    // and reports it honestly. The alternative — refusing to write — was
    // the bug this issue exists to fix.
    const filePath = join(tmpDir, "zero.txt");
    assert.equal(await writeMetricFile(0, filePath), true);

    const outcome: Outcome = {
      name: "x",
      kind: "leading",
      direction: "up",
      source: "file",
      query: filePath,
      baseline: 0,
      target: 0.25,
      noise_epsilon: 0,
      holdback: "include",
    };
    const reading = await getOutcomeValue(outcome);
    assert.ok(reading, "zero must be readable");
    assert.equal(reading!.value, 0);
  });
});

// ---------------------------------------------------------------------------
// Target outcomes publisher (issue #4477)
// ---------------------------------------------------------------------------

function fileOutcome(name: string, query: string): Outcome {
  return {
    name,
    kind: "leading",
    direction: "up",
    source: "file",
    query,
    baseline: 0,
    target: 1,
    noise_epsilon: 0,
    holdback: "include",
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fetch stub that records every call and returns `respond()`. */
function recordingFetch(respond: () => Response | Promise<Response>) {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return respond();
  }) as typeof fetch;
  return { calls, impl };
}

/** Capture logger.error / logger.warn / logger.info calls during `fn` (msg + first arg). */
async function withCapturedLogs<T>(fn: () => Promise<T>) {
  const logs: { level: string; msg: string; obj: any }[] = [];
  const l = logger as any;
  const orig = { error: l.error, warn: l.warn, info: l.info };
  for (const level of ["error", "warn", "info"] as const) {
    l[level] = (obj: unknown, msg: string) => {
      logs.push({ level, msg: String(msg), obj });
    };
  }
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    l.error = orig.error;
    l.warn = orig.warn;
    l.info = orig.info;
  }
}

/**
 * Issue #4499 fail-loud contract (design-concept INV-1/INV-2): a whole-sample
 * failure must emit exactly ONE error log at the fault site,
 * `[metrics-publisher]`-prefixed, whose structured fields mirror the returned
 * failure result.
 */
function assertOnePublisherError(
  logs: { level: string; msg: string; obj: any }[],
  res: Extract<TargetOutcomesPublishResult, { ok: false }>,
) {
  const errors = logs.filter((l) => l.level === "error");
  assert.equal(errors.length, 1, `exactly one error log expected, got: ${JSON.stringify(errors)}`);
  assert.ok(
    errors[0].msg.startsWith("[metrics-publisher]"),
    `msg must start with [metrics-publisher]: ${errors[0].msg}`,
  );
  assert.equal(errors[0].obj?.reason, res.reason);
  assert.equal(errors[0].obj?.detail, res.detail);
  assert.equal(errors[0].obj?.url, res.url);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    /* intentional: ENOENT is the "absent" answer this helper exists to return */
    return false;
  }
}

describe("publishTargetOutcomeMetrics — Target /api/outcomes to metrics files (issue #4477)", () => {
  let root: string;
  const outcomes = [
    fileOutcome("alpha-rate", "metrics/sample/alpha/rate.txt"),
    fileOutcome("beta-count", "metrics/sample/beta/count.txt"),
  ];
  const load = async () => ({ ok: true as const, outcomes });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "hydra-target-outcomes-"));
  });
  after(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("happy path writes each declared outcome to its query path", async () => {
    const dir = await mkdtemp(join(root, "happy-"));
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": 12.5, "beta-count": 3, extra: 9 }));
    const res = await publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir });
    assert.equal(res.ok, true);
    assert.deepEqual(f.calls, ["http://t.test/api/outcomes"]);
    if (res.ok) assert.deepEqual(res.written, ["alpha-rate", "beta-count"]);
    assert.equal(Number((await readFile(join(dir, "metrics/sample/alpha/rate.txt"), "utf-8")).trim()), 12.5);
    assert.equal(Number((await readFile(join(dir, "metrics/sample/beta/count.txt"), "utf-8")).trim()), 3);
    // Response-only names never create files.
    assert.equal(await exists(join(dir, "metrics/extra.txt")), false);
  });

  test("null value writes nothing and leaves any prior file untouched", async () => {
    const dir = await mkdtemp(join(root, "null-"));
    const prior = join(dir, "metrics/sample/alpha/rate.txt");
    await mkdir(join(dir, "metrics/sample/alpha"), { recursive: true });
    await writeFile(prior, "7\n", "utf-8");
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": null, "beta-count": null }));
    const res = await publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.nulls, ["alpha-rate", "beta-count"]);
      assert.deepEqual(res.written, []);
    }
    assert.equal(await readFile(prior, "utf-8"), "7\n");
    assert.equal(await exists(join(dir, "metrics/sample/beta/count.txt")), false);
  });

  test("unreachable Target (fetch throws) writes nothing and returns fetch-failed", async () => {
    const dir = await mkdtemp(join(root, "unreach-"));
    const impl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: impl, root: dir }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "fetch-failed");
      assertOnePublisherError(logs, res);
    }
    assert.equal(await exists(join(dir, "metrics")), false);
  });

  test("non-200 response writes nothing and returns non-200", async () => {
    const dir = await mkdtemp(join(root, "non200-"));
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": 1 }, 503));
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "non-200");
      assertOnePublisherError(logs, res);
    }
    assert.equal(await exists(join(dir, "metrics")), false);
  });

  test("malformed body (unparseable, array, null, primitive) is malformed-response and writes nothing", async () => {
    for (const raw of ["not json{", "[1,2]", "null", "42"]) {
      const dir = await mkdtemp(join(root, "malformed-"));
      const f = recordingFetch(() => jsonResponse(raw));
      const { result: res, logs } = await withCapturedLogs(() =>
        publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir }),
      );
      assert.equal(res.ok, false, `body ${raw} must fail`);
      if (!res.ok) {
        assert.equal(res.reason, "malformed-response", `body ${raw}`);
        assertOnePublisherError(logs, res);
      }
      assert.equal(await exists(join(dir, "metrics")), false);
    }
  });

  test("a declared outcome missing from the response is recorded as missing, not written", async () => {
    const dir = await mkdtemp(join(root, "missing-"));
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": 2 }));
    const res = await publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.written, ["alpha-rate"]);
      assert.deepEqual(res.missing, ["beta-count"]);
    }
    assert.equal(await exists(join(dir, "metrics/sample/beta/count.txt")), false);
  });

  test("non-number / non-finite values are invalid and never written", async () => {
    const dir = await mkdtemp(join(root, "invalid-"));
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": "12", "beta-count": { v: 1 } }));
    const { result: res } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({ loadOutcomes: load, baseUrl: "http://t.test", fetchImpl: f.impl, root: dir }),
    );
    assert.equal(res.ok, true);
    if (res.ok) assert.deepEqual(res.invalid, ["alpha-rate", "beta-count"]);
    assert.equal(await exists(join(dir, "metrics")), false);
  });

  test("empty candidate set makes no HTTP request and logs no failure", async () => {
    const dir = await mkdtemp(join(root, "empty-"));
    const f = recordingFetch(() => jsonResponse({}));
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({
        loadOutcomes: async () => ({
          ok: true as const,
          outcomes: [fileOutcome("outside-metrics", "config/value.txt")],
        }),
        baseUrl: "http://t.test",
        fetchImpl: f.impl,
        root: dir,
      }),
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.candidates, 0);
      assert.equal(res.fetched, false);
    }
    assert.equal(f.calls.length, 0, "no fetch when there are no candidates");
    assert.equal(logs.filter((l) => l.level === "error").length, 0);
  });

  test("outcomes load failure writes nothing and makes no request", async () => {
    const f = recordingFetch(() => jsonResponse({}));
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({
        loadOutcomes: async () => ({ ok: false as const, errors: ["bad yaml"] }),
        baseUrl: "http://t.test",
        fetchImpl: f.impl,
        root,
      }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "outcomes-load-failed");
      assertOnePublisherError(logs, res);
    }
    assert.equal(f.calls.length, 0);
  });

  test("candidate query filter accepts only relative metrics/ paths without ..", () => {
    assert.equal(isTargetMetricCandidateQuery("metrics/sample/a.txt"), true);
    assert.equal(isTargetMetricCandidateQuery("./metrics/sample/a.txt"), true);
    assert.equal(isTargetMetricCandidateQuery("metrics/../config/x.txt"), false);
    assert.equal(isTargetMetricCandidateQuery("/abs/metrics/a.txt"), false);
    assert.equal(isTargetMetricCandidateQuery("config/a.txt"), false);
  });
});

describe("writeMetricFile — atomic write (issue #4477)", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "hydra-metrics-atomic-"));
  });
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("atomic write leaves no temp file behind", async () => {
    const target = join(dir, "atomic.txt");
    assert.equal(await writeMetricFile(1.5, target), true);
    assert.equal(await writeMetricFile(2.5, target), true);
    assert.deepEqual(await readdir(dir), ["atomic.txt"]);
    assert.equal(await readFile(target, "utf-8"), "2.5\n");
  });

  test("failed write returns false and leaves no temp file", async () => {
    // The target path is an existing non-empty DIRECTORY, so rename onto it fails.
    const target = join(dir, "is-a-dir");
    await mkdir(join(target, "child"), { recursive: true });
    const { result } = await withCapturedLogs(() => writeMetricFile(3, target));
    assert.equal(result, false);
    const leftovers = (await readdir(dir)).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

describe("runTargetOutcomesPublish — log once per failure streak, per Target (issue #4477)", () => {
  const failure: TargetOutcomesPublishResult = {
    ok: false,
    reason: "fetch-failed",
    detail: "ECONNREFUSED",
    url: "http://t.test/api/outcomes",
  };
  const success: TargetOutcomesPublishResult = {
    ok: true,
    candidates: 1,
    fetched: true,
    written: ["alpha-rate"],
    nulls: [],
    missing: [],
    invalid: [],
  };
  const fleet = (...results: Array<[string, TargetOutcomesPublishResult]>): TargetOutcomesFleetResult => ({
    ok: true,
    targets: results.map(([targetId, result]) => ({ targetId, result })),
  });

  test("logs the failure once per streak and resets on the next success", async () => {
    const state = createTargetOutcomesPublishState();
    const seq = [failure, failure, failure, success, failure];
    let i = 0;
    const publish = async () => fleet(["alpha", seq[i++]]);
    const { logs } = await withCapturedLogs(async () => {
      for (let n = 0; n < seq.length; n++) await runTargetOutcomesPublish({ publish, state });
    });
    const errors = logs.filter((l) => l.level === "error");
    assert.equal(errors.length, 2, "one error per failure streak (2 streaks)");
    assert.equal(logs.filter((l) => l.level === "info").length, 1, "one recovery line");
    assert.deepEqual([...state.failing], ["alpha"]);
  });

  test("a failing Target never silences or resets another Target's streak", async () => {
    const state = createTargetOutcomesPublishState();
    const passes: Array<TargetOutcomesFleetResult> = [
      fleet(["alpha", failure], ["beta", success]),
      fleet(["alpha", failure], ["beta", failure]),
      fleet(["alpha", success], ["beta", failure]),
    ];
    let i = 0;
    const { logs } = await withCapturedLogs(async () => {
      for (let n = 0; n < passes.length; n++) await runTargetOutcomesPublish({ publish: async () => passes[i++], state });
    });
    const errorTargets = logs.filter((l) => l.level === "error").map((l) => l.obj?.targetId);
    assert.deepEqual(errorTargets, ["alpha", "beta"], "each Target's streak logs its own first failure once");
    const recovered = logs.filter((l) => l.level === "info").map((l) => l.obj?.targetId);
    assert.deepEqual(recovered, ["alpha"]);
    assert.deepEqual([...state.failing], ["beta"]);
  });

  test("never throws when the publisher throws — folds to a registry failure result", async () => {
    const state = createTargetOutcomesPublishState();
    const { result, logs } = await withCapturedLogs(() =>
      runTargetOutcomesPublish({
        publish: async () => {
          throw new Error("boom");
        },
        state,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(logs.filter((l) => l.level === "error").length, 1);
  });

  test("a declared outcome missing from the response logs one aggregated warn", async () => {
    const state = createTargetOutcomesPublishState();
    const { logs } = await withCapturedLogs(() =>
      runTargetOutcomesPublish({
        publish: async () => fleet(["alpha", { ...success, missing: ["beta-count", "gamma"] }]),
        state,
      }),
    );
    assert.equal(logs.filter((l) => l.level === "warn").length, 1);
    assert.equal(logs.filter((l) => l.level === "error").length, 0);
  });
});

describe("publishAllTargetOutcomeMetrics — every active Target sampled in one pass", () => {
  let base: string;
  let undo: (() => void) | undefined;
  const outcomesYaml = (name: string, query: string) =>
    `outcomes:\n  - name: ${name}\n    kind: leading\n    direction: up\n    source: file\n    query: ${query}\n    baseline: 0\n    target: 1\n    noise_epsilon: 0\n`;

  before(async () => {
    base = await mkdtemp(join(tmpdir(), "hydra-fleet-outcomes-"));
  });
  after(async () => {
    if (base) await rm(base, { recursive: true, force: true });
  });

  /** Two active fixture Targets; each workspace gets the given outcomes.yaml (null = none written). */
  async function setupTargets(yamls: { alpha: string | null; beta: string | null }): Promise<{ root: string }> {
    const dir = await mkdtemp(join(base, "case-"));
    for (const id of ["alpha", "beta"] as const) {
      const ws = join(dir, `ws-${id}`);
      await mkdir(join(ws, ".hydra/direction"), { recursive: true });
      const yaml = yamls[id];
      if (yaml !== null) await writeFile(join(ws, ".hydra/direction/outcomes.yaml"), yaml, "utf-8");
    }
    undo = useTargetRegistry([
      { id: "alpha", workspace: join(dir, "ws-alpha"), webUrl: "http://localhost:4101" },
      { id: "beta", workspace: join(dir, "ws-beta"), webUrl: "http://localhost:4102" },
    ]);
    return { root: join(dir, "hydra-root") };
  }
  const fetchBy = (bodies: Record<string, () => Response>) => {
    const calls: string[] = [];
    const impl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      const port = new URL(String(url)).port;
      return bodies[port === "4101" ? "alpha" : "beta"]();
    }) as typeof fetch;
    return { calls, impl };
  };
  const entry = (res: TargetOutcomesFleetResult, id: string) => {
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error("unreachable");
    return res.targets.find((t) => t.targetId === id)!.result;
  };

  test("with two active Targets each Target's own outcomes.yaml is sampled against its own webUrl", async () => {
    const { root } = await setupTargets({
      alpha: outcomesYaml("alpha-rate", "metrics/alpha.txt"),
      beta: outcomesYaml("beta-rate", "metrics/beta.txt"),
    });
    try {
      const f = fetchBy({
        alpha: () => jsonResponse({ "alpha-rate": 1.5 }),
        beta: () => jsonResponse({ "beta-rate": 2.5 }),
      });
      const res = await publishAllTargetOutcomeMetrics({ fetchImpl: f.impl, root });
      assert.deepEqual(f.calls, ["http://localhost:4101/api/outcomes", "http://localhost:4102/api/outcomes"]);
      assert.deepEqual((entry(res, "alpha") as any).written, ["alpha-rate"]);
      assert.deepEqual((entry(res, "beta") as any).written, ["beta-rate"]);
      assert.equal(Number((await readFile(join(root, "metrics/alpha.txt"), "utf-8")).trim()), 1.5);
      assert.equal(Number((await readFile(join(root, "metrics/beta.txt"), "utf-8")).trim()), 2.5);
    } finally {
      undo?.();
    }
  });

  test("one unreachable Target writes nothing for itself and leaves the other's sample intact", async () => {
    const { root } = await setupTargets({
      alpha: outcomesYaml("alpha-rate", "metrics/alpha.txt"),
      beta: outcomesYaml("beta-rate", "metrics/beta.txt"),
    });
    try {
      const f = fetchBy({
        alpha: () => {
          throw new Error("ECONNREFUSED");
        },
        beta: () => jsonResponse({ "beta-rate": 2.5 }),
      });
      const { result: res } = await withCapturedLogs(() => publishAllTargetOutcomeMetrics({ fetchImpl: f.impl, root }));
      const alpha = entry(res, "alpha");
      assert.equal(alpha.ok, false);
      if (!alpha.ok) assert.equal(alpha.reason, "fetch-failed");
      assert.deepEqual((entry(res, "beta") as any).written, ["beta-rate"]);
      assert.equal(await exists(join(root, "metrics/alpha.txt")), false);
      assert.equal(Number((await readFile(join(root, "metrics/beta.txt"), "utf-8")).trim()), 2.5);
    } finally {
      undo?.();
    }
  });

  test("a Target with no outcomes.yaml is outcomes-load-failed for it alone, never an empty candidate set", async () => {
    const { root } = await setupTargets({ alpha: null, beta: outcomesYaml("beta-rate", "metrics/beta.txt") });
    try {
      const f = fetchBy({ alpha: () => jsonResponse({}), beta: () => jsonResponse({ "beta-rate": 4 }) });
      const { result: res } = await withCapturedLogs(() => publishAllTargetOutcomeMetrics({ fetchImpl: f.impl, root }));
      const alpha = entry(res, "alpha");
      assert.equal(alpha.ok, false);
      if (!alpha.ok) assert.equal(alpha.reason, "outcomes-load-failed");
      assert.deepEqual((entry(res, "beta") as any).written, ["beta-rate"]);
      assert.deepEqual(f.calls, ["http://localhost:4102/api/outcomes"]);
    } finally {
      undo?.();
    }
  });

  test("a metric path an earlier Target wrote is not overwritten by a later Target", async () => {
    const { root } = await setupTargets({
      alpha: outcomesYaml("shared-a", "metrics/shared.txt"),
      beta: outcomesYaml("shared-b", "metrics/shared.txt"),
    });
    try {
      const f = fetchBy({ alpha: () => jsonResponse({ "shared-a": 1 }), beta: () => jsonResponse({ "shared-b": 9 }) });
      const { result: res, logs } = await withCapturedLogs(() => publishAllTargetOutcomeMetrics({ fetchImpl: f.impl, root }));
      assert.deepEqual((entry(res, "alpha") as any).written, ["shared-a"]);
      assert.deepEqual((entry(res, "beta") as any).invalid, ["shared-b"]);
      assert.equal(Number((await readFile(join(root, "metrics/shared.txt"), "utf-8")).trim()), 1);
      const warn = logs.find((l) => l.level === "warn" && l.obj?.claimedBy === "alpha");
      assert.equal(warn?.obj?.targetId, "beta");
    } finally {
      undo?.();
    }
  });

  test("a Target registry that does not load is a registry failure, not a silent empty pass", async () => {
    const dir = await mkdtemp(join(base, "badreg-"));
    const path = join(dir, "targets.yaml");
    await writeFile(path, "not: [valid", "utf-8");
    const restore = useTargetRegistryPath(path);
    try {
      const { result: res } = await withCapturedLogs(() => publishAllTargetOutcomeMetrics({}));
      assert.equal(res.ok, false);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Fail-loud fault-site logging (issue #4499)
// ---------------------------------------------------------------------------

describe("publishTargetOutcomeMetrics — fail-loud fault-site logging (issue #4499)", () => {
  let root: string;
  const outcomes = [fileOutcome("alpha-rate", "metrics/sample/alpha/rate.txt")];
  const load = async () => ({ ok: true as const, outcomes });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "hydra-target-fail-"));
  });
  after(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("loadOutcomes throwing: outcomes-load-failed, one [metrics-publisher] error log carrying err, no fetch", async () => {
    const f = recordingFetch(() => jsonResponse({}));
    const boom = new Error("ENOENT: outcomes.yaml missing");
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({
        loadOutcomes: async () => {
          throw boom;
        },
        baseUrl: "http://t.test",
        fetchImpl: f.impl,
        root,
      }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "outcomes-load-failed");
      assertOnePublisherError(logs, res);
    }
    // INV-2: `err` is the caught object itself, not just its message.
    const errLine = logs.find((l) => l.level === "error")!;
    assert.equal(errLine.obj?.err, boom);
    assert.equal(f.calls.length, 0, "no fetch when the loader throws");
  });

  test("AbortSignal.timeout(-1) fails the whole sample: fetch-failed, one error log carrying err, zero fetch calls", async () => {
    const f = recordingFetch(() => jsonResponse({ "alpha-rate": 1 }));
    const { result: res, logs } = await withCapturedLogs(() =>
      publishTargetOutcomeMetrics({
        loadOutcomes: load,
        baseUrl: "http://t.test",
        fetchImpl: f.impl,
        timeoutMs: -1,
        root,
      }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "fetch-failed");
      assertOnePublisherError(logs, res);
    }
    // INV-2: the synchronous RangeError from AbortSignal.timeout(-1) is the
    // logged err object (it throws before fetchImpl is ever invoked).
    const errLine = logs.find((l) => l.level === "error")!;
    assert.ok(errLine.obj?.err instanceof RangeError, "err is the synchronous RangeError");
    assert.equal(f.calls.length, 0, "fetchImpl is never invoked");
  });
});
