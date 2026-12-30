import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOCATION_ARTIFACT_CONFIG,
  ALLOCATION_DATA_FILE_NAME,
  buildAllocationDataset,
  inFlightTotal,
  liveDeps,
  main,
  overheadSharePct,
  summaryLine,
  type AllocationDeps,
} from "../scripts/allocation-artifact.ts";
import { ARTIFACT_NOTICE_KIND, readArtifactConfig } from "../scripts/lib/artifact-page.ts";
import { type AllocationSnapshot, UNMETERED_REASONS } from "../src/schemas/allocation-query.ts";

const NOW = new Date("2026-12-30T10:00:00.000Z");
const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "allocation-artifact", "index.html");

type Line = AllocationSnapshot["lines"][number];

function line(over: Partial<Line> = {}): Line {
  return {
    line: "target-a", setShare: 75, lifecycle: "active", active: false, expectedMicros: 50_000_000, actualMicros: 30_000_000,
    actualShare: 0.088, deficitMicros: 20_000_000, normalizedDeficit: 0.4, inFlight: 2, slotWaitP50Ms: 1500, slotWaitP95Ms: 12_345, paused: false,
    ...over,
  };
}

function snapshot(over: Partial<AllocationSnapshot> = {}): AllocationSnapshot {
  return {
    asOfMs: Date.parse("2026-12-30T09:00:00.000Z"),
    windowMs: 7 * 86_400_000,
    metered: true,
    unmeteredReason: null,
    lastUsageMs: 1,
    concurrencyCap: 8,
    inFlightKnown: true,
    lines: [
      line({ line: "orchestrator", setShare: 25, lifecycle: null, active: true, actualMicros: 90_000_000, actualShare: 0.912, deficitMicros: -20_000_000, normalizedDeficit: -0.4, inFlight: 1, slotWaitP50Ms: null, slotWaitP95Ms: null, paused: undefined }),
      line(),
    ],
    overhead: { totalMicros: 10_000_000, byReason: { "no-agent-id": 8_000_000, unresolved: 2_000_000 }, byTarget: {} },
    nonAnthropic: { micros: 0, requests: 0 },
    ...over,
  };
}

const rows = (s: AllocationSnapshot) => buildAllocationDataset(s, NOW).sections.lines;

describe("buildAllocationDataset", () => {
  test("writes one row per response line, in response order, the orchestrator line included", () => {
    const s = snapshot({ lines: [line({ line: "zeta" }), line({ line: "orchestrator", lifecycle: null }), line({ line: "alpha" })] });
    assert.deepEqual(rows(s).map((r) => r.line), s.lines.map((l) => l.line));
  });

  test("copies shares and deficits with unit conversion only", () => {
    const [orch, target] = rows(snapshot());
    assert.equal(orch.actualSharePct, 91.2);
    assert.equal(orch.setSharePct, 25);
    assert.equal(target.actualUsd, 30);
    assert.equal(target.expectedUsd, 50);
    assert.equal(target.deficitUsd, 20);
    assert.equal(target.normalizedDeficitPct, 40);
    assert.equal(target.slotWaitP50Sec, 1.5);
  });

  test("the summary carries the response age as an ISO time and the window in hours", () => {
    const [sum] = buildAllocationDataset(snapshot(), NOW).sections.summary;
    assert.equal(sum.asOf, "2026-12-30T09:00:00.000Z");
    assert.equal(sum.windowHours, 168);
  });

  test("an unmetered payload nulls every measured field and keeps set share, lifecycle and pause", () => {
    const s = snapshot({ metered: false, unmeteredReason: UNMETERED_REASONS[0], unmeteredSinceMs: Date.parse("2026-12-29T00:00:00.000Z") });
    const data = buildAllocationDataset(s, NOW);
    for (const r of data.sections.lines) {
      assert.deepEqual([r.actualSharePct, r.actualUsd, r.expectedUsd, r.deficitUsd, r.normalizedDeficitPct], [null, null, null, null, null]);
    }
    assert.deepEqual(data.sections.lines.map((r) => [r.setSharePct, r.lifecycle, r.paused]), [[25, null, null], [75, "active", false]]);
    const [sum] = data.sections.summary;
    assert.deepEqual([sum.overheadUsd, sum.overheadSharePct, sum.metered, sum.unmeteredReason, sum.unmeteredSince], [null, null, false, UNMETERED_REASONS[0], "2026-12-29T00:00:00.000Z"]);
    assert.ok(data.sections.overhead.every((o) => o.usd === null));
  });

  test("a metered payload where no line has a charge nulls every actual share", () => {
    const s = snapshot({ lines: [line({ actualMicros: 0, actualShare: 0 }), line({ line: "b", actualMicros: 0, actualShare: 0 })] });
    assert.deepEqual(rows(s).map((r) => r.actualSharePct), [null, null]);
  });

  test("a line whose expected usage is zero has a null deficit", () => {
    const [r] = rows(snapshot({ lines: [line({ expectedMicros: 0, deficitMicros: 0, normalizedDeficit: 0 })] }));
    assert.deepEqual([r.deficitUsd, r.normalizedDeficitPct], [null, null]);
  });

  test("in-flight counts and the total are null while inFlightKnown is false", () => {
    const s = snapshot({ inFlightKnown: false });
    assert.deepEqual(rows(s).map((r) => r.inFlight), [null, null]);
    assert.equal(buildAllocationDataset(s, NOW).sections.summary[0].inFlightTotal, null);
  });

  test("null slot-wait percentiles stay null rather than zero", () => {
    const [orch] = rows(snapshot());
    assert.deepEqual([orch.slotWaitP50Sec, orch.slotWaitP95Sec], [null, null]);
  });

  test("paused keeps true, false and null (read failed), and is null on the orchestrator line", () => {
    const s = snapshot({ lines: [line({ paused: true }), line({ paused: false }), line({ paused: null }), line({ paused: undefined })] });
    assert.deepEqual(rows(s).map((r) => r.paused), [true, false, null, null]);
  });

  test("a payload with no lines is a valid answer with an empty lines section", () => {
    const data = buildAllocationDataset(snapshot({ lines: [] }), NOW);
    assert.deepEqual(data.sections.lines, []);
    assert.equal(data.sections.summary[0].metered, true);
  });
});

describe("derived fields", () => {
  test("inFlightTotal sums the lines when the counts are known", () => {
    assert.equal(inFlightTotal(snapshot()), 3);
  });

  test("inFlightTotal is null when the counts are not known", () => {
    assert.equal(inFlightTotal(snapshot({ inFlightKnown: undefined })), null);
  });

  test("overheadSharePct is overhead's percentage of lines plus overhead", () => {
    assert.equal(overheadSharePct(snapshot()), 7.7);
  });

  test("overheadSharePct is null while unmetered and with no usage at all", () => {
    assert.equal(overheadSharePct(snapshot({ metered: false, unmeteredReason: UNMETERED_REASONS[0] })), null);
    assert.equal(overheadSharePct(snapshot({ lines: [], overhead: { totalMicros: 0, byReason: {}, byTarget: {} } })), null);
  });
});

describe("summaryLine", () => {
  test("names each line's actual share against its set share", () => {
    assert.equal(summaryLine(snapshot()), "orchestrator 91.2% of 25%; target-a 8.8% of 75%");
  });

  test("an unmetered payload reports the reason enum value", () => {
    assert.equal(summaryLine(snapshot({ metered: false, unmeteredReason: UNMETERED_REASONS[1] })), `unmetered: ${UNMETERED_REASONS[1]}`);
  });

  test("a payload with no charge says there is no usage instead of 0%", () => {
    assert.equal(summaryLine(snapshot({ lines: [line({ actualMicros: 0, actualShare: 0 })] })), "target-a no usage of 75%");
  });

  test("a payload with no lines says so", () => {
    assert.equal(summaryLine(snapshot({ lines: [] })), "no allocation lines");
  });
});

function deps(over: Partial<AllocationDeps> = {}): AllocationDeps {
  return {
    readAllocation: async () => snapshot(),
    notify: async () => ({ delivered: true }),
    now: () => NOW,
    config: () => readArtifactConfig(ALLOCATION_ARTIFACT_CONFIG),
    ...over,
  };
}

describe("main", () => {
  test("build writes the data file and prints the config's address, dataset id and the Notice summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alloc-art-test-"));
    try {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], deps());
      const cfg = readArtifactConfig(ALLOCATION_ARTIFACT_CONFIG);
      assert.deepEqual(printed, { ...cfg, dataFile: out, summary: summaryLine(snapshot()) });
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.lines.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("build exits cleanly on an unmetered payload and still writes the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alloc-art-test-"));
    try {
      const out = join(dir, "data.json");
      await main(["build", "--out", out], deps({ readAllocation: async () => snapshot({ metered: false, unmeteredReason: UNMETERED_REASONS[0] }) }));
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.summary[0].unmeteredReason, UNMETERED_REASONS[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("build throws schema-validation-failed and writes no file when the body fails the schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alloc-art-test-"));
    try {
      const out = join(dir, "data.json");
      await assert.rejects(main(["build", "--out", out], deps({ readAllocation: async () => ({ lines: "nope" }) })), { code: "schema-validation-failed" });
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("patch names the allocation data file and rejects a non-upload address", async () => {
    const blob = `/_blob/${"a".repeat(32)}`;
    const patch = (await main(["patch", "--blob-url", blob], deps())) as { source: { url: string; name: string } };
    assert.deepEqual([patch.source.url, patch.source.name], [blob, ALLOCATION_DATA_FILE_NAME]);
    await assert.rejects(main(["patch", "--blob-url", "https://x"], deps()), { code: "invalid-argument" });
  });

  test("notify reports the page's name and link as an artifact notice, with the summary when given", async () => {
    const sent: Array<[string, Record<string, unknown>]> = [];
    const printed = await main(["notify", "--summary", "s"], deps({ notify: async (k, p) => { sent.push([k, p]); return { delivered: true }; } }));
    assert.deepEqual(sent, [[ARTIFACT_NOTICE_KIND, { name: "Hydra allocation", url: readArtifactConfig(ALLOCATION_ARTIFACT_CONFIG).artifactUrl, summary: "s" }]]);
    assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
  });

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["nope"], deps()), { code: "invalid-argument" });
  });
});

describe("liveDeps.readAllocation", () => {
  const realFetch = globalThis.fetch;
  const answer = (make: () => Promise<Response>) => { globalThis.fetch = make as typeof fetch; };
  const restore = () => { globalThis.fetch = realFetch; };

  test("an unreachable service throws artifact-source-read-failed", async () => {
    answer(async () => { throw new TypeError("connect ECONNREFUSED"); });
    try {
      await assert.rejects(liveDeps.readAllocation(), { code: "artifact-source-read-failed" });
    } finally {
      restore();
    }
  });

  test("a non-200 answer throws artifact-source-read-failed", async () => {
    answer(async () => new Response("nope", { status: 503 }));
    try {
      await assert.rejects(liveDeps.readAllocation(), { code: "artifact-source-read-failed" });
    } finally {
      restore();
    }
  });

  test("a body that is not JSON throws schema-validation-failed", async () => {
    answer(async () => new Response("<html>", { status: 200 }));
    try {
      await assert.rejects(liveDeps.readAllocation(), { code: "schema-validation-failed" });
    } finally {
      restore();
    }
  });

  test("a 200 body is returned for the schema check", async () => {
    answer(async () => new Response(JSON.stringify({ a: 1 }), { status: 200 }));
    try {
      assert.deepEqual(await liveDeps.readAllocation(), { a: 1 });
    } finally {
      restore();
    }
  });
});

describe("script and page source", () => {
  const page = readFileSync(PAGE, "utf8");

  test("the page splits out exactly the sections the data file holds", () => {
    const sections = Object.keys(buildAllocationDataset(snapshot(), NOW).sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("every section is read from the dataset id the config names", () => {
    const { datasetId } = readArtifactConfig(ALLOCATION_ARTIFACT_CONFIG);
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(inputs)], [datasetId]);
  });

  test("the page has a sentence for every unmetered reason", () => {
    for (const reason of UNMETERED_REASONS) assert.ok(page.includes(`'${reason}'`), `page words ${reason}`);
  });
});
