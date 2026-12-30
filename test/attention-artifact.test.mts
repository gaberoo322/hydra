import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUCKET_LINES, BUCKETS } from "../src/schemas/operator-actions.ts";
import { AttentionFeedResponseSchema, type AttentionFeedResponse } from "../src/schemas/attention.ts";
import { ARTIFACT_NOTICE_KIND } from "../scripts/lib/artifact-page.ts";
import {
  ATTENTION_ARTIFACT_CONFIG,
  DATA_FILE_NAME,
  buildAttentionDataset,
  datasetPatch,
  main,
  parseFeed,
  readConfig,
  type BuildDeps,
} from "../scripts/attention-artifact.ts";

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "attention-artifact", "index.html");

const lineKey = (bucket: (typeof BUCKETS)[number]) => `${bucket}:${BUCKET_LINES[bucket][0]}`;
const terminal = (label: string, command: string) => ({ kind: "terminal-skill" as const, command, label, preconditions: [], consequence: `${label} consequence` });

function item(id: string, bucket: (typeof BUCKETS)[number], rank: number, key: string, recommended: unknown, extra: Record<string, unknown> = {}) {
  return {
    id, signal: "blocked-on-human", title: `title ${id}`, url: `https://github.com/x/y/issues/${id}`,
    observedValue: 3, threshold: 2, thresholdLabel: "blocked ≥ 2d", crossedAt: "2026-12-27T07:38:51Z", dismissed: false,
    bucket, rank, key,
    action: {
      key, recommended, alternatives: [terminal("Alt one", "/a"), terminal("Alt two", "/b")],
      rationale: `why ${id}`, doc: "docs/operator-playbooks/hydra-review.md",
    },
    ...extra,
  };
}

function feedBody(over: Record<string, unknown> = {}): unknown {
  return {
    items: [
      item("1", "prs-not-landing", 1, lineKey("prs-not-landing"), terminal("Land it", "/hydra-review"), { detail: "extra context" }),
      item("2", "waiting-on-you", 2, lineKey("waiting-on-you"), {
        kind: "in-dashboard", route: "/api/x", method: "POST", confirmTier: "immediate-undo", label: "Do it", preconditions: [], consequence: "does it",
      }),
      item("3", "repetition", 4, lineKey("repetition"), { kind: "credential", label: "Rotate", preconditions: [], consequence: "rotated" }),
    ],
    buckets: BUCKETS.map((bucket, rank) => ({ rank, bucket, wired: true, count: 0, scanned: 1, sourcesOk: true, sourceErrors: [] })),
    scanned: 6,
    sourcesOk: true,
    generatedAt: "2026-12-30T09:00:00.000Z",
    ...over,
  };
}

function feed(over: Record<string, unknown> = {}): AttentionFeedResponse {
  return AttentionFeedResponseSchema.parse(feedBody(over));
}

describe("buildAttentionDataset", () => {
  test("writes item rows in the order the feed returned them with 1-based positions", () => {
    const f = feed();
    f.items.reverse();
    const items = buildAttentionDataset(f).sections.items;
    assert.deepEqual(items.map((i) => i.position), [1, 2, 3]);
    assert.deepEqual(items.map((i) => i.title), f.items.map((i) => i.title));
  });

  test("copies the recommended action's label, consequence, rationale and alternatives from the item", () => {
    const row = buildAttentionDataset(feed()).sections.items[0];
    assert.equal(row.actionLabel, "Land it");
    assert.equal(row.actionCommand, "/hydra-review");
    assert.equal(row.consequence, "Land it consequence");
    assert.equal(row.rationale, "why 1");
    assert.equal(row.alternatives, "Alt one; Alt two");
    assert.equal(row.detail, "extra context");
    assert.equal(row.thresholdLabel, "blocked ≥ 2d");
  });

  test("shows an in-dashboard action as its method and route, and an action with neither as empty", () => {
    const items = buildAttentionDataset(feed()).sections.items;
    assert.equal(items[1].actionCommand, "POST /api/x");
    assert.equal(items[2].actionCommand, "");
    assert.equal(items[1].detail, "");
  });

  test("lists the buckets in the response's order", () => {
    const buckets = buildAttentionDataset(feed()).sections.buckets;
    assert.deepEqual(buckets.map((b) => b.bucket), [...BUCKETS]);
  });

  test("an empty feed with every source answering is an empty item list and sourcesOk yes", () => {
    const out = buildAttentionDataset(feed({ items: [], scanned: 0 })).sections;
    assert.deepEqual(out.items, []);
    assert.deepEqual(out.summary[0], { generatedAt: "2026-12-30T09:00:00.000Z", scanned: 0, sourcesOk: "yes", itemCount: 0 });
  });

  test("an empty feed with a source down carries sourcesOk no and the scanned count", () => {
    const summary = buildAttentionDataset(feed({ items: [], scanned: 4, sourcesOk: false })).sections.summary[0];
    assert.equal(summary.sourcesOk, "no");
    assert.equal(summary.scanned, 4);
  });

  test("the summary carries the response's generatedAt as the page's as-of time", () => {
    assert.equal(buildAttentionDataset(feed()).sections.summary[0].generatedAt, "2026-12-30T09:00:00.000Z");
  });

  test("a bucket's failed sources are joined into its row", () => {
    const body = feedBody() as { buckets: Array<Record<string, unknown>> };
    body.buckets[1] = { ...body.buckets[1], sourcesOk: false, sourceErrors: ["gh down", "redis down"] };
    const row = buildAttentionDataset(AttentionFeedResponseSchema.parse(body)).sections.buckets[1];
    assert.equal(row.sourcesOk, "no");
    assert.equal(row.sourceErrors, "gh down; redis down");
  });
});

describe("parseFeed", () => {
  test("a body that fails the feed schema is an unreadable source", () => {
    assert.throws(() => parseFeed({ items: "nope" }), (err: { code?: string }) => err.code === "artifact-source-unreadable");
  });
});

describe("datasetPatch", () => {
  test("points the dataset at the uploaded file and stamps the update time", () => {
    const patch = datasetPatch("/_blob/0123456789abcdef0123456789abcdef", new Date("2026-12-30T09:00:00Z"));
    assert.deepEqual(patch, {
      source: { kind: "file", url: "/_blob/0123456789abcdef0123456789abcdef", name: DATA_FILE_NAME, format: "json" },
      updated: { at: "2026-12-30T09:00:00.000Z", by: "/hydra-review" },
    });
  });

  test("rejects an address that is not an uploaded-file address", () => {
    assert.throws(() => datasetPatch("https://example.com/x.json", new Date()), (err: { code?: string }) => err.code === "invalid-argument");
  });
});

describe("readConfig", () => {
  test("the committed config names a dataset id", () => {
    assert.match(JSON.parse(readFileSync(ATTENTION_ARTIFACT_CONFIG, "utf8")).datasetId, /^[A-Za-z0-9_-]{1,64}$/);
  });

  test("rejects a config whose artifactUrl is not a claude.ai link", () => {
    const dir = mkdtempSync(join(tmpdir(), "attention-artifact-"));
    try {
      const path = join(dir, "artifact.json");
      writeFileSync(path, JSON.stringify({ artifactUrl: "https://example.com", datasetId: "attention" }));
      assert.throws(() => readConfig(path), (err: { code?: string }) => err.code === "invalid-argument");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("page source", () => {
  const page = readFileSync(PAGE, "utf8");
  const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];

  test("splits out every section the data file holds, and no other", () => {
    const sections = Object.keys(buildAttentionDataset(feed()).sections).sort();
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("every section is read from the dataset id the config names", () => {
    const { datasetId } = JSON.parse(readFileSync(ATTENTION_ARTIFACT_CONFIG, "utf8"));
    assert.ok(calcs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(calcs.map((m) => m[2]))], [datasetId]);
  });
});

describe("main", () => {
  const dir = mkdtempSync(join(tmpdir(), "attention-artifact-main-"));
  const configPath = join(dir, "artifact.json");
  writeFileSync(configPath, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/test", datasetId: "attention" }));
  const deps = (over: Partial<BuildDeps> = {}): BuildDeps => ({ fetchFeed: async () => feedBody(), notify: async () => ({}), configPath, ...over });

  test("build writes the data file where --out says and prints the page's address and dataset id", async () => {
    const out = join(dir, "data.json");
    const printed = await main(["build", "--out", out], deps());
    assert.deepEqual(printed, { artifactUrl: "https://claude.ai/artifact/test", datasetId: "attention", dataFile: out });
    assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.items.length, 3);
  });

  test("build writes no data file when the service cannot be read", async () => {
    const out = join(dir, "never.json");
    const failing = deps({ fetchFeed: async () => { const { ArtifactSourceError } = await import("../src/errors.ts"); throw new ArtifactSourceError("down"); } });
    await assert.rejects(main(["build", "--out", out], failing), (err: { code?: string }) => err.code === "artifact-source-unreadable");
    assert.equal(existsSync(out), false);
  });

  test("build writes no data file when the body fails the schema", async () => {
    const out = join(dir, "never2.json");
    await assert.rejects(main(["build", "--out", out], deps({ fetchFeed: async () => ({ nope: 1 }) })), (err: { code?: string }) => err.code === "artifact-source-unreadable");
    assert.equal(existsSync(out), false);
  });

  test("notify reports the page's link as an artifact notice, with the summary when given", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const printed = await main(["notify", "--summary", "3 need you"], deps({ notify: async (k, p) => { calls.push([k, p]); return { delivered: true }; } }));
    assert.deepEqual(calls, [[ARTIFACT_NOTICE_KIND, { name: "Hydra attention feed", url: "https://claude.ai/artifact/test", summary: "3 need you" }]]);
    assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
  });

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["publish"], deps()), (err: { code?: string }) => err.code === "invalid-argument");
  });

  test("cleanup", () => { rmSync(dir, { recursive: true, force: true }); });
});
