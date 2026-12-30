import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOCATION_ARTIFACT_CONFIG,
  ALLOCATION_PATH,
  DATA_FILE_NAME,
  buildAllocationDataset,
  inFlightTotal,
  main,
  overheadSharePct,
  readAllocation,
  readConfig,
  summaryLine,
  type AllocationDeps,
} from "../scripts/allocation-artifact.ts";
import { ARTIFACT_NOTICE_KIND } from "../scripts/lib/artifact-page.ts";
import { AllocationSnapshotSchema, UNMETERED_REASONS, type AllocationSnapshot } from "../src/schemas/allocation-query.ts";

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "allocation-artifact", "index.html");

type Line = AllocationSnapshot["lines"][number];

function line(over: Partial<Line> & { line: string }): Line {
  return {
    setShare: 50, lifecycle: null, active: true, expectedMicros: 5_000_000, actualMicros: 5_000_000, actualShare: 0.5,
    deficitMicros: 0, normalizedDeficit: 0, inFlight: 1, slotWaitP50Ms: null, slotWaitP95Ms: null, ...over,
  };
}

function snapshot(over: Partial<AllocationSnapshot> = {}): AllocationSnapshot {
  return {
    asOfMs: Date.UTC(2026, 11, 30, 12, 0, 0),
    windowMs: 7 * 24 * 3_600_000,
    metered: true,
    unmeteredReason: null,
    lastUsageMs: null,
    unmeteredSinceMs: null,
    concurrencyCap: 4,
    inFlightKnown: true,
    lines: [
      line({ line: "orchestrator", setShare: 90, actualShare: 0.75, actualMicros: 7_500_000, expectedMicros: 9_000_000, deficitMicros: 1_500_000, normalizedDeficit: 0.2, inFlight: 2, slotWaitP50Ms: 30_000, slotWaitP95Ms: 90_000 }),
      line({ line: "alpha", setShare: 10, lifecycle: "active", actualShare: 0.15, actualMicros: 1_500_000, expectedMicros: 1_000_000, deficitMicros: -500_000, normalizedDeficit: -0.5, inFlight: 1, paused: false }),
    ],
    overhead: { totalMicros: 1_000_000, byReason: {}, byTarget: {} },
    nonAnthropic: { micros: 0, requests: 0 },
    ...over,
  };
}

const rows = (s: AllocationSnapshot) => buildAllocationDataset(s).sections.lines;

describe("buildAllocationDataset", () => {
  test("keeps the response's lines in the response's order, orchestrator included", () => {
    const s = snapshot({ lines: [line({ line: "zeta" }), line({ line: "orchestrator" }), line({ line: "alpha" })] });
    assert.deepEqual(rows(s).map((r) => [r.position, r.line]), [[1, "zeta"], [2, "orchestrator"], [3, "alpha"]]);
  });

  test("copies set share and converts fraction to percent, micros to dollars, ms to seconds", () => {
    const [orch] = rows(snapshot());
    assert.equal(orch.setSharePct, 90);
    assert.equal(orch.actualSharePct, 75);
    assert.equal(orch.costUsd, 7.5);
    assert.equal(orch.deficitUsd, 1.5);
    assert.equal(orch.normalizedDeficit, 0.2);
    assert.equal(orch.slotWaitP50Sec, 30);
    assert.equal(orch.slotWaitP95Sec, 90);
  });

  test("states the window in hours and the read time as an ISO time", () => {
    const [s] = buildAllocationDataset(snapshot()).sections.summary;
    assert.equal(s.windowHours, 168);
    assert.equal(s.asOf, "2026-12-30T12:00:00.000Z");
  });

  test("an unmetered payload nulls every measured field but keeps set share, lifecycle and pause", () => {
    const s = snapshot({ metered: false, unmeteredReason: "ledger-stalled", unmeteredSinceMs: Date.UTC(2026, 11, 29) });
    const data = buildAllocationDataset(s);
    for (const r of data.sections.lines) {
      assert.equal(r.actualSharePct, null);
      assert.equal(r.costUsd, null);
      assert.equal(r.deficitUsd, null);
      assert.equal(r.normalizedDeficit, null);
    }
    assert.deepEqual(data.sections.overhead, [{ kind: "total", name: "total", usd: null, sharePct: null }]);
    const alpha = data.sections.lines[1];
    assert.deepEqual([alpha.setSharePct, alpha.lifecycle, alpha.paused], [10, "active", false]);
    assert.deepEqual([data.sections.summary[0].metered, data.sections.summary[0].unmeteredReason, data.sections.summary[0].unmeteredSince], [false, "ledger-stalled", "2026-12-29T00:00:00.000Z"]);
  });

  test("no charge on any line leaves every actual share null while cost stays a measured zero", () => {
    const s = snapshot({ lines: [line({ line: "orchestrator", actualMicros: 0, actualShare: 0 }), line({ line: "alpha", actualMicros: 0, actualShare: 0 })] });
    for (const r of rows(s)) {
      assert.equal(r.actualSharePct, null);
      assert.equal(r.costUsd, 0);
    }
  });

  test("a line with no expected usage has a null deficit, not a zero", () => {
    const s = snapshot({ lines: [line({ line: "orchestrator" }), line({ line: "idle", expectedMicros: 0, deficitMicros: 0, normalizedDeficit: 0 })] });
    const idle = rows(s)[1];
    assert.equal(idle.deficitUsd, null);
    assert.equal(idle.normalizedDeficit, null);
    assert.equal(rows(s)[0].deficitUsd, 0);
  });

  test("an unknown in-flight count is null on every line and the total", () => {
    const data = buildAllocationDataset(snapshot({ inFlightKnown: false }));
    assert.deepEqual(data.sections.lines.map((r) => r.inFlight), [null, null]);
    assert.equal(data.sections.summary[0].inFlightTotal, null);
  });

  test("a known in-flight count is carried per line and totalled", () => {
    const data = buildAllocationDataset(snapshot());
    assert.deepEqual(data.sections.lines.map((r) => r.inFlight), [2, 1]);
    assert.equal(data.sections.summary[0].inFlightTotal, 3);
  });

  test("slot-wait percentiles that are null in the response stay null", () => {
    assert.deepEqual([rows(snapshot())[1].slotWaitP50Sec, rows(snapshot())[1].slotWaitP95Sec], [null, null]);
  });

  test("pause keeps three states and is null on the orchestrator line", () => {
    const s = snapshot({
      lines: [line({ line: "orchestrator" }), line({ line: "a", paused: true }), line({ line: "b", paused: false }), line({ line: "c", paused: null })],
    });
    assert.deepEqual(rows(s).map((r) => r.paused), [null, true, false, null]);
  });

  test("a payload with no lines still builds, with its metering state and an empty lines section", () => {
    const data = buildAllocationDataset(snapshot({ lines: [], overhead: { totalMicros: 0, byReason: {}, byTarget: {} } }));
    assert.deepEqual(data.sections.lines, []);
    assert.equal(data.sections.summary[0].lineCount, 0);
    assert.equal(data.sections.summary[0].inFlightTotal, 0);
    assert.equal(data.sections.overhead[0].sharePct, null);
  });

  test("overhead cost and share are measured while metered", () => {
    const [o] = buildAllocationDataset(snapshot()).sections.overhead;
    assert.equal(o.usd, 1);
    assert.equal(o.sharePct, 10); // 1 / (7.5 + 1.5 + 1)
  });

  test("overhead carries one row per reason and per target after the total, in name order, over one denominator", () => {
    const data = buildAllocationDataset(snapshot({ overhead: { totalMicros: 1_000_000, byReason: { zeta: 400_000, alpha: 600_000 }, byTarget: { csb: 1_000_000 } } }));
    assert.deepEqual(
      data.sections.overhead.map((r) => [r.kind, r.name, r.usd, r.sharePct]),
      [["total", "total", 1, 10], ["reason", "alpha", 0.6, 6], ["reason", "zeta", 0.4, 4], ["target", "csb", 1, 10]],
    );
  });

  test("an unmetered payload nulls every overhead row's dollars and share and the non-Anthropic spend", () => {
    const data = buildAllocationDataset(snapshot({ metered: false, unmeteredReason: UNMETERED_REASONS[0], overhead: { totalMicros: 0, byReason: { r: 0 }, byTarget: {} }, nonAnthropic: { micros: 0, requests: 0 } }));
    assert.deepEqual(data.sections.overhead.map((r) => [r.usd, r.sharePct]), [[null, null], [null, null]]);
    assert.equal(data.sections.summary[0].nonAnthropicUsd, null);
  });

  test("non-Anthropic spend is carried in dollars while metered, a measured zero included", () => {
    assert.equal(buildAllocationDataset(snapshot({ nonAnthropic: { micros: 2_500_000, requests: 3 } })).sections.summary[0].nonAnthropicUsd, 2.5);
    assert.equal(buildAllocationDataset(snapshot()).sections.summary[0].nonAnthropicUsd, 0);
  });
});

describe("derived fields", () => {
  test("overheadSharePct is overhead's percentage of lines plus overhead, null with no usage", () => {
    assert.equal(overheadSharePct(3, 1), 25);
    assert.equal(overheadSharePct(0, 0), null);
    assert.equal(overheadSharePct(0, 5), 100);
  });

  test("inFlightTotal sums the lines' counts", () => {
    assert.equal(inFlightTotal([{ inFlight: 2 }, { inFlight: 3 }]), 5);
    assert.equal(inFlightTotal([]), 0);
  });
});

describe("summaryLine", () => {
  test("names each line's actual share against its set share", () => {
    assert.equal(summaryLine(buildAllocationDataset(snapshot())), "orchestrator 75% vs 90%, alpha 15% vs 10%");
  });

  test("names the unmetered reason value instead of figures", () => {
    assert.equal(summaryLine(buildAllocationDataset(snapshot({ metered: false, unmeteredReason: "ledger-empty" }))), "unmetered: ledger-empty");
  });

  test("a line with no usage reads as no usage rather than 0%", () => {
    const s = snapshot({ lines: [line({ line: "orchestrator", actualMicros: 0, actualShare: 0 })] });
    assert.equal(summaryLine(buildAllocationDataset(s)), "orchestrator no usage vs 50%");
  });

  test("no lines reads as no lines", () => {
    assert.equal(summaryLine(buildAllocationDataset(snapshot({ lines: [] }))), "no lines");
  });
});

describe("readAllocation", () => {
  const deps = (answer: { status: number; body: string } | Error): AllocationDeps => ({
    fetchAllocation: async () => { if (answer instanceof Error) throw answer; return answer; },
    notify: async () => ({}),
  });
  const code = (c: string) => (err: { code?: string }) => err.code === c;

  test("reads the route under the base URL and parses the body with the route's schema", async () => {
    const urls: string[] = [];
    const s = snapshot();
    const d: AllocationDeps = { fetchAllocation: async (u) => { urls.push(u); return { status: 200, body: JSON.stringify(s) }; }, notify: async () => ({}) };
    const got = await readAllocation("http://host:1/", d);
    assert.deepEqual(urls, [`http://host:1${ALLOCATION_PATH}`]);
    assert.deepEqual(got, AllocationSnapshotSchema.parse(s));
  });

  test("an unreachable service fails with a coded error", async () => {
    await assert.rejects(readAllocation("http://x", deps(new Error("ECONNREFUSED"))), code("allocation-read-failed"));
  });

  test("a non-200 answer fails with a coded error", async () => {
    await assert.rejects(readAllocation("http://x", deps({ status: 503, body: "" })), code("allocation-read-failed"));
  });

  test("a body that is not JSON fails with a coded error", async () => {
    await assert.rejects(readAllocation("http://x", deps({ status: 200, body: "<html>" })), code("allocation-read-failed"));
  });

  test("a body that fails the schema fails with a coded error", async () => {
    await assert.rejects(readAllocation("http://x", deps({ status: 200, body: JSON.stringify({ lines: [] }) })), code("allocation-read-failed"));
  });
});

describe("main", () => {
  function withTmp(fn: (dir: string, config: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "allocation-artifact-"));
    const config = join(dir, "artifact.json");
    writeFileSync(config, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/test", datasetId: "allocation" }));
    return fn(dir, config).finally(() => rmSync(dir, { recursive: true, force: true }));
  }
  const answering = (status: number, body: unknown, notified: Array<[string, Record<string, unknown>]> = []): AllocationDeps => ({
    fetchAllocation: async () => ({ status, body: JSON.stringify(body) }),
    notify: async (k, p) => { notified.push([k, p]); return { delivered: true }; },
  });

  test("build writes the data file where --out says and prints the address, dataset id and summary", () =>
    withTmp(async (dir, config) => {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], answering(200, snapshot()), config);
      assert.deepEqual(printed, { artifactUrl: "https://claude.ai/artifact/test", datasetId: "allocation", dataFile: out, summary: "orchestrator 75% vs 90%, alpha 15% vs 10%" });
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), JSON.parse(JSON.stringify(buildAllocationDataset(snapshot()))));
    }));

  test("build of an unmetered payload succeeds and carries the reason", () =>
    withTmp(async (dir, config) => {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], answering(200, snapshot({ metered: false, unmeteredReason: "ledger-empty" })), config);
      assert.equal(printed.summary, "unmetered: ledger-empty");
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.summary[0].unmeteredReason, "ledger-empty");
    }));

  test("build with no config file prints an unpublished result and exits cleanly without reading", async () => {
    const printed = await main(["build"], { fetchAllocation: async () => { throw new Error("must not read"); }, notify: async () => ({}) }, "/nonexistent/artifact.json");
    assert.equal(printed.published, false);
  });

  test("build with a malformed config still fails with a coded error", () =>
    withTmp(async (dir, config) => {
      writeFileSync(config, JSON.stringify({ artifactUrl: "http://nope", datasetId: "allocation" }));
      await assert.rejects(main(["build", "--out", join(dir, "d.json")], answering(200, snapshot()), config), (err: { code?: string }) => err.code === "invalid-argument");
    }));

  test("a failed read writes no data file", () =>
    withTmp(async (dir, config) => {
      const out = join(dir, "data.json");
      await assert.rejects(main(["build", "--out", out], answering(500, {}), config), (err: { code?: string }) => err.code === "allocation-read-failed");
      assert.equal(existsSync(out), false);
    }));

  test("the default data file name is the one patch stamps", () =>
    withTmp(async (_dir, config) => {
      const printed = await main(["build"], answering(200, snapshot()), config);
      const patch = await main(["patch", "--blob-url", `/_blob/${"a".repeat(32)}`], answering(200, snapshot()), config);
      assert.ok(String(printed.dataFile).endsWith(`/${(patch.source as { name: string }).name}`));
      rmSync(String(printed.dataFile).slice(0, -DATA_FILE_NAME.length - 1), { recursive: true, force: true });
    }));

  test("patch points the dataset at the upload under the data file name", async () => {
    const patch = await main(["patch", "--blob-url", `/_blob/${"a".repeat(32)}`]);
    assert.deepEqual((patch.source as { name: string }).name, DATA_FILE_NAME);
  });

  test("patch rejects an address that is not an upload address", async () => {
    await assert.rejects(main(["patch", "--blob-url", "https://example.com"]), (err: { code?: string }) => err.code === "invalid-argument");
  });

  test("notify reports the page's link as an artifact notice, with the summary when given", () =>
    withTmp(async (_dir, config) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const printed = await main(["notify", "--summary", "a 75% vs 90%"], answering(200, {}, calls), config);
      assert.deepEqual(calls, [[ARTIFACT_NOTICE_KIND, { name: "Hydra allocation", url: "https://claude.ai/artifact/test", summary: "a 75% vs 90%" }]]);
      assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
    }));

  test("notify without a summary sends only the name and link", () =>
    withTmp(async (_dir, config) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      await main(["notify"], answering(200, {}, calls), config);
      assert.deepEqual(Object.keys(calls[0][1]).sort(), ["name", "url"]);
    }));

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["publish"]), (err: { code?: string }) => err.code === "invalid-argument");
  });
});

function withTmpConfig(fn: (config: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "allocation-artifact-cfg-"));
  try {
    const config = join(dir, "artifact.json");
    writeFileSync(config, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/test", datasetId: "allocation" }));
    fn(config);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the page", () => {
  const page = readFileSync(PAGE, "utf8");

  test("splits out every section the data file holds, and no other", () => {
    const sections = Object.keys(buildAllocationDataset(snapshot()).sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("every section is read from the dataset id the config names", () =>
    withTmpConfig((config) => {
      const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
      assert.deepEqual([...new Set(inputs)], [readConfig(config).datasetId]);
    }));

  test("words for every unmetered reason live in the page, keyed by the enum value", () => {
    for (const reason of UNMETERED_REASONS) assert.ok(page.includes(`'${reason}':`), `page words ${reason}`);
  });
});
