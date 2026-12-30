import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuilderHealthScorecard } from "../src/aggregators/builder-health.ts";
import type { ClassScoreboard } from "../src/autopilot/class-stats-math.ts";
import { ARTIFACT_NOTICE_KIND } from "../scripts/lib/artifact-page.ts";
import {
  CLASS_STATS_PATH,
  DATASET_ID,
  DATA_FILE_NAME,
  METRIC_SLOTS,
  SCORECARD_PATH,
  buildBuilderHealthDataset,
  datasetPatch,
  main,
  readBoth,
  readConfig,
  summaryLine,
  type BuilderHealthDeps,
  type HttpAnswer,
} from "../scripts/builder-health-artifact.ts";

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "builder-health-artifact", "index.html");
const BASE = "http://orch.test";

const baseline = (value: number | null) => ({
  value, source: "#6189", method: "mean over 50 PRs", coveredFrom: "2026-11-25", coveredTo: "2026-12-25", computedAt: "2026-12-25T00:00:00.000Z",
});

function card(): BuilderHealthScorecard {
  return {
    generatedAt: "2026-12-30T10:00:00.000Z",
    autonomyRate: { rate: 0.5, autonomous: 1, total: 2, window: 50, breakdown: [{ prNumber: 11, autonomous: true, reason: "autonomous" }, { prNumber: 12, autonomous: false, reason: "rescue:qa-override" }] },
    reworkRate: null, timeToMerge: null, mutationKillRateTrend: null, scopeViolations: null, learningThroughput: null,
    stagnation: {
      signals: {
        cycleYield: { orch: { state: "breach", current: 0, baseline: 0.26, sustainedCycles: 9 }, target: null },
        reworkRate: { orch: { state: "ok", current: 0, baseline: 0, sustainedCycles: 0 }, target: null },
        mutationKillRate: { orch: null, target: null },
      },
      windowContext: { cycles: 100, mix: { cleanup: 0, feature: 21 }, anchorTypes: {} },
    },
    parentExceptionRate: null,
    firstPassQaYield: { yield: 0.375, population: 48, firstPass: 18, windowDays: 7, baseline: baseline(0.41) },
    parkRatePerArm: null,
    reviewRoundsPerMergedPr: { mean: 3.05, total: 122, population: 40, unreviewed: 6, mergedPrs: 46, unreadable: 1, window: 50, windowDays: 30, baseline: baseline(2.74) },
    operatorRescuesPerMergedPr: {
      mean: 0.7, total: 33, population: 46, mergedPrs: 46, unreadable: 0, window: 50, windowDays: 30, baseline: baseline(null),
      byKind: { "qa-override": 11, "cap-reset": 0, "release-from-parked": 19, "release-from-ready-for-human": 3 },
    },
  } as unknown as BuilderHealthScorecard;
}

function emptyCard(): BuilderHealthScorecard {
  return {
    generatedAt: "2026-12-30T10:00:00.000Z",
    autonomyRate: null, reworkRate: null, timeToMerge: null, mutationKillRateTrend: null, scopeViolations: null, learningThroughput: null,
    stagnation: null, parentExceptionRate: null, firstPassQaYield: null, parkRatePerArm: null,
    reviewRoundsPerMergedPr: null, operatorRescuesPerMergedPr: null,
  } as unknown as BuilderHealthScorecard;
}

function board(degraded = false): ClassScoreboard {
  return {
    windowMs: 604_800_000, computedAt: 1_798_631_547_578, minSample: 8,
    thresholds: { devWeakMergeRate: 0.1, producerWeakBeta: 0, devExpensiveCostUsdMicrosPerMerge: 100_000_000 },
    degraded,
    classes: [
      { className: "dev_orch", role: "dev", dispatches: 41, mergedCount: 20, mergeRate: 0.488, costUsdMicros: 124_423_533, costUsdMicrosPerMerge: 6_221_177, beta: null, betaSuspect: null, verdict: "healthy" },
      { className: "research_orch", role: "producer", dispatches: 0, mergedCount: null, mergeRate: null, costUsdMicros: null, costUsdMicrosPerMerge: null, beta: null, betaSuspect: true, verdict: "insufficient-sample" },
      { className: "qa_orch", role: "other", dispatches: 45, mergedCount: null, mergeRate: null, costUsdMicros: 103_773_044, costUsdMicrosPerMerge: null, beta: null, betaSuspect: null, verdict: "not-scored" },
    ],
  } as ClassScoreboard;
}

/** Routes answered by path; records every URL asked. */
function fakeDeps(answers: Record<string, HttpAnswer | Error>, urls: string[] = []): BuilderHealthDeps {
  return {
    fetchJson: async (url) => {
      urls.push(url);
      const a = answers[new URL(url).pathname];
      if (a instanceof Error) throw a;
      return a ?? { status: 404, body: "" };
    },
    notify: async () => ({}),
  };
}
const ok = (body: unknown): HttpAnswer => ({ status: 200, body: JSON.stringify(body) });
const healthy = () => ({ [SCORECARD_PATH]: ok(card()), [CLASS_STATS_PATH]: ok({ scoreboard: board(), generatedAt: "x" }) });

function withConfig<T>(fn: (configPath: string, dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "builder-health-artifact-"));
  const configPath = join(dir, "artifact.json");
  writeFileSync(configPath, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/test", datasetId: DATASET_ID }));
  return fn(configPath, dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const dataset = (c = card(), b = board()) => buildBuilderHealthDataset(c, b, "code");

describe("buildBuilderHealthDataset", () => {
  test("writes one metric row per scorecard slot, in the exported slot order", () => {
    assert.deepEqual(dataset().sections.metrics.map((m) => m.metric), [...METRIC_SLOTS]);
  });

  test("a metric row carries the current value, its time, the baseline echo and the window", () => {
    const row = dataset().sections.metrics[0];
    assert.equal(row.current, 3.05);
    assert.equal(row.currentAt, "2026-12-30T10:00:00.000Z");
    assert.equal(row.baselineValue, 2.74);
    assert.equal(row.baselineCoveredFrom, "2026-11-25");
    assert.equal(row.baselineCoveredTo, "2026-12-25");
    assert.equal(row.baselineSource, "#6189");
    assert.equal(row.baselineMethod, "mean over 50 PRs");
    assert.deepEqual([row.population, row.total, row.mergedPrs, row.unreadable, row.unreviewed, row.prCap, row.lookbackDays], [40, 122, 46, 1, 6, 50, 30]);
  });

  test("the autonomy rate row has a current point and no baseline", () => {
    const row = dataset().sections.metrics[3];
    assert.equal(row.current, 0.5);
    assert.equal(row.baselineValue, null);
    assert.equal(row.baselineSource, null);
  });

  test("a null baseline value keeps the row with a current point only", () => {
    const row = dataset().sections.metrics[1];
    assert.equal(row.current, 0.7);
    assert.equal(row.baselineValue, null);
  });

  test("a null mean stays null rather than becoming zero", () => {
    const c = card();
    c.reviewRoundsPerMergedPr!.mean = null;
    assert.equal(dataset(c).sections.metrics[0].current, null);
  });

  test("an all-null scorecard with no classes builds empty sections and null metric rows", () => {
    const d = dataset(emptyCard(), { ...board(), classes: [] });
    assert.equal(d.sections.metrics.length, METRIC_SLOTS.length);
    for (const m of d.sections.metrics) {
      assert.equal(m.current, null);
      assert.equal(m.population, null);
      assert.equal(m.baselineValue, null);
    }
    assert.deepEqual([d.sections.rescue_kinds, d.sections.classes, d.sections.stagnation, d.sections.prs], [[], [], [], []]);
    assert.equal(d.sections.summary[0].mergedPrs, null);
  });

  test("rescue kinds are the response's entries as served", () => {
    assert.deepEqual(dataset().sections.rescue_kinds, [
      { kind: "qa-override", count: 11 },
      { kind: "cap-reset", count: 0 },
      { kind: "release-from-parked", count: 19 },
      { kind: "release-from-ready-for-human", count: 3 },
    ]);
  });

  test("classes keep the route's order and convert merge rate to percent and micros to dollars", () => {
    const rows = dataset().sections.classes;
    assert.deepEqual(rows.map((r) => r.class), ["dev_orch", "research_orch", "qa_orch"]);
    assert.equal(rows[0].mergeRatePct, 48.8);
    assert.equal(rows[0].costUsd, 124.423533);
    assert.equal(rows[0].costPerMergeUsd, 6.221177);
    assert.equal(rows[0].verdict, "healthy");
  });

  test("a null class figure stays null, never zero", () => {
    const r = dataset().sections.classes[1];
    assert.deepEqual([r.merged, r.mergeRatePct, r.costUsd, r.costPerMergeUsd, r.beta], [null, null, null, null, null]);
    assert.equal(r.betaSuspect, true);
  });

  test("a degraded board nulls every class figure and verdict but keeps the class names", () => {
    const d = dataset(card(), board(true));
    assert.equal(d.sections.summary[0].classesDegraded, true);
    assert.deepEqual(d.sections.classes.map((r) => r.class), ["dev_orch", "research_orch", "qa_orch"]);
    for (const r of d.sections.classes) {
      assert.deepEqual([r.dispatches, r.merged, r.mergeRatePct, r.costUsd, r.costPerMergeUsd, r.beta, r.betaSuspect, r.verdict], Array(8).fill(null));
    }
  });

  test("the summary row carries both times, the window in hours, the served thresholds and the merge volume", () => {
    const s = dataset().sections.summary[0];
    assert.equal(s.generatedAt, "2026-12-30T10:00:00.000Z");
    assert.equal(s.classesComputedAt, new Date(1_798_631_547_578).toISOString());
    assert.equal(s.classesWindowHours, 168);
    assert.equal(s.classesMinSample, 8);
    assert.equal(s.devWeakMergeRatePct, 10);
    assert.equal(s.devExpensiveCostPerMergeUsd, 100);
    assert.equal(s.classesDegraded, false);
    assert.equal(s.mergedPrs, 46);
  });

  test("stagnation has one row per non-null signal and realm entry", () => {
    assert.deepEqual(dataset().sections.stagnation, [
      { signal: "cycleYield", realm: "orch", state: "breach", current: 0, baseline: 0.26, sustainedCycles: 9 },
      { signal: "reworkRate", realm: "orch", state: "ok", current: 0, baseline: 0, sustainedCycles: 0 },
    ]);
  });

  test("prs list each breakdown entry with a pull request link", () => {
    const prs = dataset().sections.prs;
    assert.deepEqual(prs.map((p) => [p.pr, p.autonomous, p.reason]), [[11, true, "autonomous"], [12, false, "rescue:qa-override"]]);
    assert.match(prs[0].url, /\/pull\/11$/);
  });

  test("the data file embeds the script text", () => {
    assert.equal(dataset().meta[0].value, "code");
  });
});

describe("summaryLine", () => {
  test("states review rounds and rescues against their baselines over the merge volume", () => {
    const line = summaryLine(dataset());
    assert.match(line, /review rounds 3\.05 per merged PR \(baseline 2\.74\)/);
    assert.match(line, /rescues 0\.7 per merged PR \(baseline no data\)/);
    assert.match(line, /over 46 merged PRs/);
  });

  test("an empty scorecard says there is no data rather than zero", () => {
    const line = summaryLine(dataset(emptyCard()));
    assert.match(line, /review rounds no data/);
    assert.match(line, /over no recorded merged PRs/);
  });
});

describe("readBoth", () => {
  test("makes exactly two reads, one per route, with no window query", async () => {
    const urls: string[] = [];
    await readBoth(BASE, fakeDeps(healthy(), urls));
    assert.deepEqual(urls.sort(), [`${BASE}${CLASS_STATS_PATH}`, `${BASE}${SCORECARD_PATH}`]);
    assert.ok(urls.every((u) => !u.includes("?")));
  });

  for (const route of [SCORECARD_PATH, CLASS_STATS_PATH]) {
    const failures: Array<[string, HttpAnswer | Error]> = [
      ["is unreachable", new Error("ECONNREFUSED")],
      ["answers non-200", { status: 500, body: "{}" }],
      ["answers a body that is not JSON", { status: 200, body: "<html>" }],
      ["answers a body that is not the route's body", { status: 200, body: "{}" }],
    ];
    for (const [what, answer] of failures) {
      test(`${route} ${what}: the read throws builder-health-read-failed`, async () => {
        await assert.rejects(readBoth(BASE, fakeDeps({ ...healthy(), [route]: answer })), (err: { code?: string }) => err.code === "builder-health-read-failed");
      });
    }
  }
});

describe("main", () => {
  test("build writes the data file where --out says and prints address, dataset id, file and summary", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], fakeDeps(healthy()), configPath);
      assert.deepEqual(Object.keys(printed).sort(), ["artifactUrl", "dataFile", "datasetId", "summary"]);
      assert.equal(printed.dataFile, out);
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.metrics.length, METRIC_SLOTS.length);
    }));

  test("build succeeds on an all-null scorecard and an empty class list", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      const deps = fakeDeps({ [SCORECARD_PATH]: ok(emptyCard()), [CLASS_STATS_PATH]: ok({ scoreboard: { ...board(), classes: [] } }) });
      await main(["build", "--out", out], deps, configPath);
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).sections.classes, []);
    }));

  test("build with one failed read writes no data file", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      const deps = fakeDeps({ [SCORECARD_PATH]: ok(card()), [CLASS_STATS_PATH]: { status: 503, body: "" } });
      await assert.rejects(main(["build", "--out", out], deps, configPath), (err: { code?: string }) => err.code === "builder-health-read-failed");
      assert.equal(existsSync(out), false);
    }));

  test("build and notify with no config file throw not-found naming the file, and write no data file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "builder-health-artifact-"));
    try {
      const missing = join(dir, "artifact.json");
      const out = join(dir, "data.json");
      const hasCode = (err: { code?: string; message?: string }) => err.code === "not-found" && /artifact\.json/.test(err.message ?? "");
      await assert.rejects(main(["build", "--out", out], fakeDeps(healthy()), missing), hasCode);
      await assert.rejects(main(["notify"], fakeDeps({}), missing), hasCode);
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a config file that is not JSON throws invalid-argument, an existing valid one still reads", () =>
    withConfig(async (configPath) => {
      assert.equal(typeof readConfig(configPath).datasetId, "string");
      writeFileSync(configPath, "{not json");
      assert.throws(() => readConfig(configPath), (err: { code?: string }) => err.code === "invalid-argument");
    }));

  test("notify reports the page's link as an artifact notice, with the summary when given", () =>
    withConfig(async (configPath) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const deps: BuilderHealthDeps = { ...fakeDeps({}), notify: async (k, p) => { calls.push([k, p]); return { delivered: true }; } };
      const printed = await main(["notify", "--summary", "rounds 3"], deps, configPath);
      assert.deepEqual(calls, [[ARTIFACT_NOTICE_KIND, { name: "Hydra builder health", url: readConfig(configPath).artifactUrl, summary: "rounds 3" }]]);
      assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
    }));

  test("notify without a summary sends only the name and link", () =>
    withConfig(async (configPath) => {
      const calls: Array<Record<string, unknown>> = [];
      await main(["notify"], { ...fakeDeps({}), notify: async (_k, p) => { calls.push(p); return {}; } }, configPath);
      assert.deepEqual(Object.keys(calls[0]).sort(), ["name", "url"]);
    }));

  test("patch prints the dataset fields for an upload address and rejects any other", async () => {
    const blob = `/_blob/${"a".repeat(32)}`;
    const patch = datasetPatch(blob, new Date("2026-12-30T00:00:00Z")) as { source: { url: string; name: string } };
    assert.equal(patch.source.url, blob);
    assert.equal(patch.source.name, DATA_FILE_NAME);
    await assert.rejects(main(["patch", "--blob-url", "/elsewhere"], fakeDeps({})), (err: { code?: string }) => err.code === "invalid-argument");
  });

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["publish"], fakeDeps({})), (err: { code?: string }) => err.code === "invalid-argument");
  });
});

describe("page source", () => {
  const page = readFileSync(PAGE, "utf8");

  test("splits out every section the data file holds, and no other", () => {
    const sections = Object.keys(dataset().sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("every section is read from the dataset id the script names", () => {
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(inputs)], [DATASET_ID]);
  });
});
