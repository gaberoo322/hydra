import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORCH_BOARD_LABELS } from "../src/board-labels.ts";
import {
  DATA_FILE_NAME,
  DIGEST_ARTIFACT_CONFIG,
  FLOW_LANES,
  WAITING_LANES,
  buildDigestDataset,
  DIGEST_COLLECTORS,
  DIGEST_NOTICE_KIND,
  datasetPatch,
  issueByPr,
  kindOf,
  main,
  readConfig,
  type BuildDeps,
  type OpsCollectOutput,
} from "../scripts/digest-artifact.ts";

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "digest-artifact", "index.html");

function collect(): OpsCollectOutput {
  return {
    generatedAt: "2026-12-14T19:00:00.000Z",
    target: { resolved: true, name: "example-target", note: "" },
    collectors: {
      cycles: {
        ok: true,
        data: {
          cycles: 20, merged: 18, failed: 1, abandoned: 1, mergeRatePct: 90, fixes: 0, features: 18,
          avgDurationSec: 900, medianDurationSec: 630, maxDurationSec: 3600, avgCostUsd: null, totalCostUsd: null,
          testsFirst: 0, testsLast: 0, testsDelta: 0,
          anchors: { "qa-review": 4, "work-queue": 12 },
          repeatedTasks: [{ title: "issue-11", count: 2 }, { title: "issue-12", count: 5 }],
          recent: [],
          coverage: { recordedClasses: ["dev_orch"], classesNotRecorded: ["sweep_orch", "retro_orch"] },
        },
      },
      "cost-by-class": {
        ok: true,
        data: {
          date: "2026-12-14", window: null, source: "transcript-24h", totalTokens: 3000,
          classes: [
            { class: "dev-orch", tokens: 3000, sharePct: 100, quotaWeight: 0, topSkills: ["hydra-dev", "hydra-qa"] },
            { class: "research", tokens: 0, sharePct: 0, quotaWeight: 0, topSkills: [] },
          ],
        },
      },
      scheduler: { ok: true, data: { running: true, cyclesRun: 9, consecutiveErrors: 0 } },
      board: {
        ok: true,
        data: {
          open: 7, truncated: false,
          byLabel: { [ORCH_BOARD_LABELS.ready_for_agent]: 3, [ORCH_BOARD_LABELS.hitl_grill]: 1, enhancement: 4 },
          samples: {
            [ORCH_BOARD_LABELS.hitl_grill]: [{ number: 21, title: "grill me" }],
            [ORCH_BOARD_LABELS.ready_for_agent]: [{ number: 22, title: "queued" }],
          },
        },
      },
      alerts: { ok: true, data: { scanned: 1, active: 1, bySeverity: { error: 1 }, recent: [{ severity: "error", timestamp: "2026-12-13T00:00:00Z", type: "t", message: "m" }] } },
      today: {
        ok: true,
        data: {
          windowHours: 24, mergeCount: 2, runCount: 3, costSpent: 0, headroom: "green", issuesOpened: 5, issuesClosed: 4, issuesClosedNote: null,
          merges: [
            { prNumber: 31, title: "cleanup(src/x): demote an export (#30)", tier: "", classLabel: "", mergedAt: "2026-12-14T10:00:00Z" },
            { prNumber: 32, title: "chore: bump a baseline", tier: "", classLabel: "", mergedAt: "2026-12-14T11:00:00Z" },
          ],
          mergesUnavailable: false, mergesTruncated: false, mergesNote: null,
        },
      },
      "target-git": { ok: true, data: { windowHours: 24, dirtyFiles: 0, dirtySample: [], commits: 1, commitSample: ["abc1234 feat(x): add y"] } },
    },
  };
}

const GIT_LOG = "aaa111 cleanup(src/x): demote an export (#30) (#31)\nbbb222 chore: bump a baseline (#32)\n";

describe("kindOf", () => {
  test("returns the conventional-commit prefix of a title", () => {
    assert.equal(kindOf("cleanup(src/x): demote"), "cleanup");
    assert.equal(kindOf("fix: thing"), "fix");
    assert.equal(kindOf("feat!: breaking"), "feat");
  });

  test("returns other for a title with no prefix", () => {
    assert.equal(kindOf("Merge branch master"), "other");
  });
});

describe("issueByPr", () => {
  test("maps a squash merge's PR ref to the issue ref before it", () => {
    assert.deepEqual([...issueByPr(GIT_LOG)], [[31, 30]]);
  });
});

describe("buildDigestDataset", () => {
  test("copies the headline counts from their collector fields", () => {
    const s = buildDigestDataset(collect(), GIT_LOG, "code").sections.summary[0];
    assert.equal(s.merges24h, 2);
    assert.equal(s.issuesOpened, 5);
    assert.equal(s.openIssues, 7);
    assert.equal(s.tokens24h, 3000);
    assert.equal(s.mergeRatePct, 90);
    assert.equal(s.medianCycleMin, 10.5);
    assert.equal(s.classesNotRecorded, 2);
  });

  test("flags tests and dollar cost as not recorded when the cycles carry neither", () => {
    const s = buildDigestDataset(collect(), GIT_LOG, "code").sections.summary[0];
    assert.equal(s.testsRecorded, "no");
    assert.equal(s.costRecorded, "no");
  });

  test("lists every flow lane then every waiting lane, zero for a label with no issues", () => {
    const lanes = buildDigestDataset(collect(), GIT_LOG, "code").sections.lanes;
    assert.deepEqual(lanes.map((l) => l.lane), [...FLOW_LANES, ...WAITING_LANES]);
    assert.equal(lanes.find((l) => l.lane === ORCH_BOARD_LABELS.ready_for_agent)?.count, 3);
    assert.equal(lanes.find((l) => l.lane === ORCH_BOARD_LABELS.needs_qa)?.count, 0);
    assert.equal(lanes.find((l) => l.lane === ORCH_BOARD_LABELS.hitl_grill)?.stage, "waiting");
  });

  test("puts only waiting-lane issues on the attention list", () => {
    const attention = buildDigestDataset(collect(), GIT_LOG, "code").sections.attention;
    assert.deepEqual(attention.map((a) => a.number), [21]);
  });

  test("drops the trailing issue ref from a merge title and links the merge to its issue", () => {
    const [first, second] = buildDigestDataset(collect(), GIT_LOG, "code").sections.merges;
    assert.equal(first.title, "cleanup(src/x): demote an export");
    assert.equal(first.kind, "cleanup");
    assert.equal(first.issue, 30);
    assert.equal(second.issue, null);
  });

  test("leaves out dispatch classes that used no tokens", () => {
    const classes = buildDigestDataset(collect(), GIT_LOG, "code").sections.classes;
    assert.deepEqual(classes, [{ class: "dev-orch", tokens: 3000, sharePct: 100, topSkills: "hydra-dev, hydra-qa" }]);
  });

  test("orders repeated dispatches most first", () => {
    const retries = buildDigestDataset(collect(), GIT_LOG, "code").sections.retries;
    assert.deepEqual(retries.map((r) => r.dispatches), [5, 2]);
  });

  test("a failed collector empties its sections and nulls its summary fields", () => {
    const input = collect();
    input.collectors.board = { ok: false, code: "gh-failed", reason: "no auth" };
    const out = buildDigestDataset(input, GIT_LOG, "code");
    assert.deepEqual(out.sections.lanes, []);
    assert.deepEqual(out.sections.attention, []);
    assert.equal(out.sections.summary[0].openIssues, null);
  });

  test("carries the script's own text in the file's meta", () => {
    const meta = buildDigestDataset(collect(), GIT_LOG, "the script text").meta;
    assert.equal(meta.find((m) => m.type === "code")?.value, "the script text");
  });
});

describe("datasetPatch", () => {
  test("points the dataset at the uploaded file and stamps the update time", () => {
    const patch = datasetPatch("/_blob/0123456789abcdef0123456789abcdef", new Date("2026-12-14T19:00:00Z"));
    assert.deepEqual(patch, {
      source: { kind: "file", url: "/_blob/0123456789abcdef0123456789abcdef", name: DATA_FILE_NAME, format: "json" },
      updated: { at: "2026-12-14T19:00:00.000Z", by: "/hydra-digest" },
    });
  });

  test("rejects an address that is not an uploaded-file address", () => {
    assert.throws(() => datasetPatch("https://example.com/x.json", new Date()), (err: { code?: string }) => err.code === "invalid-argument");
  });
});

describe("readConfig", () => {
  test("accepts the committed config", () => {
    const cfg = readConfig();
    assert.match(cfg.artifactUrl, /^https:\/\/claude\.ai\//);
  });

  test("rejects a config whose artifactUrl is not a claude.ai link", () => {
    const dir = mkdtempSync(join(tmpdir(), "digest-artifact-"));
    try {
      const path = join(dir, "artifact.json");
      writeFileSync(path, JSON.stringify({ artifactUrl: "https://example.com", datasetId: "digest" }));
      assert.throws(() => readConfig(path), (err: { code?: string }) => err.code === "invalid-argument");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("page source", () => {
  const page = readFileSync(PAGE, "utf8");

  test("splits out every section the data file holds, and no other", () => {
    const sections = Object.keys(buildDigestDataset(collect(), GIT_LOG, "code").sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  describe("waiting_total calc", () => {
    // Pull the calc's own fn out of the page source and run it, so the test exercises the shipped code.
    const body = page.match(/dash\.calc\('waiting_total', \{[\s\S]*?\n  fn: ([\s\S]*?),\n\}\);/);
    assert.ok(body, "the page declares the waiting_total calc");
    const fn = new Function(`return (${body[1]});`)() as (d: unknown) => number | null;

    test("a failed board collector (no lanes) yields no total rather than a false zero", () => {
      assert.equal(fn({ sections: { lanes: [] } }), null);
    });

    test("with lanes present it sums only the waiting-stage lanes", () => {
      const lanes = [
        { lane: "needs-qa", count: 4, stage: "flow" },
        { lane: "blocked", count: 2, stage: "waiting" },
        { lane: "needs-info", count: 0, stage: "waiting" },
      ];
      assert.equal(fn({ sections: { lanes } }), 2);
    });
  });

  test("every section is read from the dataset id the config names", () => {
    const { datasetId } = readConfig(DIGEST_ARTIFACT_CONFIG);
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(inputs)], [datasetId]);
  });
});

describe("main", () => {
  test("build asks for every collector the data file reads", () => {
    const read = Object.keys(collect().collectors).sort();
    assert.deepEqual([...DIGEST_COLLECTORS].sort(), read);
  });

  test("build collects over the requested window and writes the data file where --out says", async () => {
    const dir = mkdtempSync(join(tmpdir(), "digest-artifact-"));
    try {
      const seen: number[] = [];
      const deps: BuildDeps = {
        collect: async (hours, count) => { seen.push(hours, count); return collect(); },
        gitLog: async (hours) => { seen.push(hours); return GIT_LOG; },
        notify: async () => ({}),
      };
      const out = join(dir, "data.json");
      const printed = await main(["build", "--window-hours", "168", "--count", "80", "--out", out], deps);
      assert.deepEqual(printed, { ...readConfig(), dataFile: out });
      assert.deepEqual(seen.sort((a, b) => a - b), [80, 168, 168]);
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.merges[0].issue, 30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("build rejects a window that is not a positive whole number", async () => {
    const deps: BuildDeps = { collect: async () => collect(), gitLog: async () => "", notify: async () => ({}) };
    await assert.rejects(main(["build", "--window-hours", "0"], deps), (err: { code?: string }) => err.code === "invalid-argument");
  });

  test("notify reports the page's link as the digest notice, with the summary when given", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const deps: BuildDeps = {
      collect: async () => collect(),
      gitLog: async () => "",
      notify: async (kind, payload) => { calls.push([kind, payload]); return { delivered: true }; },
    };
    const printed = await main(["notify", "--summary", "10 merged"], deps);
    assert.deepEqual(calls, [[DIGEST_NOTICE_KIND, { name: "Hydra digest", url: readConfig().artifactUrl, summary: "10 merged" }]]);
    assert.deepEqual(printed, { kind: DIGEST_NOTICE_KIND, result: { delivered: true } });
  });

  test("notify without a summary sends only the name and link", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const deps: BuildDeps = { collect: async () => collect(), gitLog: async () => "", notify: async (_k, p) => { calls.push(p); return {}; } };
    await main(["notify"], deps);
    assert.deepEqual(Object.keys(calls[0]).sort(), ["name", "url"]);
  });

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["publish"]), (err: { code?: string }) => err.code === "invalid-argument");
  });
});
