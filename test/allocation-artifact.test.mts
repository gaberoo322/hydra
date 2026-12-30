import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOCATION_ARTIFACT_CONFIG,
  ALLOCATION_DATA_FILE_NAME,
  buildAllocationDataset,
  main,
  type AllocationDeps,
} from "../scripts/allocation-artifact.ts";
import { DIGEST_NOTICE_KIND, readConfig } from "../scripts/digest-artifact.ts";
import type { AllocationSnapshot } from "../src/schemas/allocation-query.ts";

const NOW = new Date("2026-12-30T10:00:00.000Z");

function snapshot(): AllocationSnapshot {
  return {
    asOfMs: 1,
    windowMs: 7 * 86_400_000,
    metered: true,
    unmeteredReason: null,
    lastUsageMs: 1,
    concurrencyCap: 8,
    lines: [
      {
        line: "orchestrator", setShare: 25, lifecycle: null, active: true, expectedMicros: 1, actualMicros: 1,
        actualShare: 0.9121, deficitMicros: -1, normalizedDeficit: -0.0712, inFlight: 1, slotWaitP50Ms: null, slotWaitP95Ms: 12_345,
      },
      {
        line: "target-a", setShare: 75, lifecycle: "active", active: false, expectedMicros: 1, actualMicros: 1,
        actualShare: 0.0879, deficitMicros: 1, normalizedDeficit: 0.407, inFlight: 0, slotWaitP50Ms: 1000, slotWaitP95Ms: 2000, paused: true,
      },
    ],
    overhead: { totalMicros: 166_773_902, byReason: {}, byTarget: {} },
    nonAnthropic: { micros: 0, requests: 0 },
  };
}

function deps(over: Partial<AllocationDeps> = {}): AllocationDeps {
  return {
    readAllocation: async () => ({ snapshot: snapshot(), error: null }),
    notify: async () => ({ delivered: true }),
    now: () => NOW,
    readConfig: () => readConfig(ALLOCATION_ARTIFACT_CONFIG),
    ...over,
  };
}

describe("allocation artifact data builder", () => {
  test("each Target line shows its share against its Allocation line", () => {
    const { lines } = buildAllocationDataset(snapshot(), null, NOW).sections;
    assert.equal(lines.length, 2);
    assert.deepEqual(
      { line: lines[1].line, allocationPct: lines[1].allocationPct, actualPct: lines[1].actualPct, deficitPct: lines[1].deficitPct, paused: lines[1].paused },
      { line: "target-a", allocationPct: 75, actualPct: 8.8, deficitPct: 40.7, paused: true },
    );
  });

  test("the orchestrator line carries no lifecycle and a null pause; null waits stay null", () => {
    const [orch] = buildAllocationDataset(snapshot(), null, NOW).sections.lines;
    assert.equal(orch.lifecycle, "orchestrator");
    assert.equal(orch.paused, null);
    assert.equal(orch.slotWaitP50Sec, null);
    assert.equal(orch.slotWaitP95Sec, 12.3);
  });

  test("an empty snapshot builds a page with no lines and a summary", () => {
    const s = { ...snapshot(), lines: [] };
    const data = buildAllocationDataset(s, null, NOW);
    assert.deepEqual(data.sections.lines, []);
    assert.equal(data.sections.summary[0].windowDays, 7);
    assert.equal(data.sections.summary[0].overheadUsd, 166.77);
  });

  test("a failed read leaves the sections empty and names the failure in meta", () => {
    const data = buildAllocationDataset(null, "HTTP 500", NOW);
    assert.deepEqual(data.sections.lines, []);
    assert.equal(data.sections.summary[0].metered, null);
    assert.ok(data.meta.some((m) => m.label === "Read failed" && m.value === "HTTP 500"));
  });
});

describe("allocation artifact CLI", () => {
  test("build writes the data file and prints the config's address and dataset id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alloc-art-test-"));
    try {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], deps());
      const cfg = readConfig(ALLOCATION_ARTIFACT_CONFIG);
      assert.deepEqual(printed, { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile: out });
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.lines.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("build still writes a data file when the allocation read failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alloc-art-test-"));
    try {
      const out = join(dir, "data.json");
      await main(["build", "--out", out], deps({ readAllocation: async () => ({ snapshot: null, error: "down" }) }));
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).sections.lines, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("patch names the allocation data file and rejects a non-blob address", async () => {
    const blob = `/_blob/${"a".repeat(32)}`;
    const patch = (await main(["patch", "--blob-url", blob], deps())) as { source: { url: string; name: string } };
    assert.equal(patch.source.url, blob);
    assert.equal(patch.source.name, ALLOCATION_DATA_FILE_NAME);
    await assert.rejects(() => main(["patch", "--blob-url", "https://x"], deps()), { code: "invalid-argument" });
  });

  test("notify sends the page link as an artifact notice", async () => {
    const sent: Array<[string, Record<string, unknown>]> = [];
    await main(["notify", "--summary", "s"], deps({ notify: async (k, p) => void sent.push([k, p]) }));
    assert.equal(sent[0][0], DIGEST_NOTICE_KIND);
    assert.equal(sent[0][1].url, readConfig(ALLOCATION_ARTIFACT_CONFIG).artifactUrl);
    assert.equal(sent[0][1].summary, "s");
  });

  test("an unknown mode is rejected with a typed error", async () => {
    await assert.rejects(() => main(["nope"], deps()), { code: "invalid-argument" });
  });
});
