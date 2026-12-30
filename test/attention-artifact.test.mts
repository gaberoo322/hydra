import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_NOTICE_KIND } from "../scripts/lib/artifact-page.ts";
import {
  summaryLine,
  ATTENTION_ARTIFACT_CONFIG,
  DATA_FILE_NAME,
  buildAttentionDataset,
  datasetPatch,
  main,
  readConfig,
  readFeed,
  type AttentionDeps,
} from "../scripts/attention-artifact.ts";
import { ADMISSION_LINE_KEYS, BUCKETS } from "../src/schemas/operator-actions.ts";
type AttentionFeedResponse = Parameters<typeof buildAttentionDataset>[0];

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "attention-artifact", "index.html");
const BASE = "http://orchestrator.test";

type Item = AttentionFeedResponse["items"][number];

/** A registry-shaped entry: a terminal-skill recommendation, or an in-dashboard one. */
function entryFor(key: string, kind: "terminal-skill" | "in-dashboard"): Item["action"] {
  const common = { label: `label of ${kind}`, preconditions: [], consequence: `consequence of ${kind}` };
  const recommended = kind === "terminal-skill"
    ? { kind, command: `/hydra-review ${key}`, ...common }
    : { kind, route: `/api/route/${key}`, method: "POST", confirmTier: "confirm-first", ...common };
  const alt = (n: number) => ({ kind: "terminal-skill", command: `gh ${n}`, label: `alt ${n}`, preconditions: [], consequence: "c" });
  return { key, recommended, alternatives: [alt(1), alt(2)], rationale: `rationale for ${key}`, doc: "docs/x.md" } as unknown as Item["action"];
}

function bucketRows(): AttentionFeedResponse["buckets"] {
  return BUCKETS.map((bucket, rank) => ({ rank, bucket, wired: true, count: 0, scanned: 0, sourcesOk: true, sourceErrors: [] }));
}

function item(id: string, key: string, rank: number, kind: "terminal-skill" | "in-dashboard", extra: Partial<Item> = {}): Item {
  return {
    id, signal: "blocked-on-human", title: `title ${id}`, url: `https://example.test/${id}`,
    observedValue: 3, threshold: 2, thresholdLabel: "blocked ≥ 2d", crossedAt: "2026-12-20T00:00:00.000Z",
    dismissed: false, bucket: BUCKETS[rank], rank, key, action: entryFor(key, kind),
    ...extra,
  };
}

/** Two rows deliberately NOT in rank order, so a re-sort would show. */
function feed(overrides: Partial<AttentionFeedResponse> = {}): AttentionFeedResponse {
  const [k1, k2] = ADMISSION_LINE_KEYS.filter((k) => !k.startsWith(`${BUCKETS[0]}:`));
  return {
    items: [item("b", k1, 3, "terminal-skill", { detail: "attempt 2" }), item("a", k2, 1, "in-dashboard")],
    buckets: bucketRows(),
    scanned: 9,
    sourcesOk: true,
    generatedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function deps(answer: { status: number; body: string } | Error, urls: string[] = []): AttentionDeps {
  return {
    fetchFeed: async (url) => {
      urls.push(url);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    notify: async () => ({}),
  };
}

describe("buildAttentionDataset", () => {
  test("writes item rows in the route's order with a 1-based position", () => {
    const rows = buildAttentionDataset(feed()).sections.items;
    assert.deepEqual(rows.map((r) => [r.position, r.id]), [[1, "b"], [2, "a"]]);
  });

  test("writes bucket rows in the order of the response's buckets array", () => {
    const f = feed();
    f.buckets = [...f.buckets].reverse();
    assert.deepEqual(buildAttentionDataset(f).sections.buckets.map((b) => b.bucket), f.buckets.map((b) => b.bucket));
  });

  test("copies the recommended action's label, consequence, rationale and alternatives from the item's action", () => {
    const f = feed();
    const row = buildAttentionDataset(f).sections.items[0];
    const entry = f.items[0].action;
    assert.equal(row.actionLabel, entry.recommended.label);
    assert.equal(row.consequence, entry.recommended.consequence);
    assert.equal(row.rationale, entry.rationale);
    assert.equal(row.alternatives, (entry.alternatives as readonly { label: string }[]).map((a) => a.label).join(" · "));
  });

  test("a terminal-skill action's command is its command and an in-dashboard action's is its method and route", () => {
    const f = feed();
    const [terminal, dashboard] = buildAttentionDataset(f).sections.items;
    const t = f.items[0].action.recommended;
    const d = f.items[1].action.recommended;
    assert.equal(terminal.actionCommand, t.kind === "terminal-skill" ? t.command : undefined);
    assert.equal(dashboard.actionCommand, d.kind === "in-dashboard" ? `${d.method} ${d.route}` : undefined);
  });

  test("carries the item's why-it-crossed fields and optional detail", () => {
    const [first, second] = buildAttentionDataset(feed()).sections.items;
    assert.equal(first.thresholdLabel, "blocked ≥ 2d");
    assert.equal(first.crossedAt, "2026-12-20T00:00:00.000Z");
    assert.equal(first.detail, "attempt 2");
    assert.equal(second.detail, null);
  });

  test("an empty feed with every source answering has no rows and sourcesOk true", () => {
    const out = buildAttentionDataset(feed({ items: [] }));
    assert.deepEqual(out.sections.items, []);
    assert.deepEqual(out.sections.summary[0], { generatedAt: "2026-12-30T10:00:00.000Z", sourcesOk: true, scanned: 9, itemCount: 0 });
  });

  test("a failed source carries sourcesOk false and scanned into the summary row, with or without rows", () => {
    for (const items of [[], feed().items]) {
      const s = buildAttentionDataset(feed({ items, sourcesOk: false, scanned: 4 })).sections.summary[0];
      assert.equal(s.sourcesOk, false);
      assert.equal(s.scanned, 4);
      assert.equal(s.itemCount, items.length);
    }
  });

  test("carries the response's generatedAt as the page's as-of time", () => {
    const out = buildAttentionDataset(feed());
    assert.equal(out.sections.summary[0].generatedAt, "2026-12-30T10:00:00.000Z");
  });

  test("joins a bucket's failed sources into one string", () => {
    const f = feed();
    f.buckets[2] = { ...f.buckets[2], sourcesOk: false, sourceErrors: ["gh", "redis"] };
    assert.equal(buildAttentionDataset(f).sections.buckets[2].sourceErrors, "gh; redis");
  });
});

describe("readFeed", () => {
  test("reads the feed route under the base URL", async () => {
    const urls: string[] = [];
    const got = await readFeed(`${BASE}/`, deps({ status: 200, body: JSON.stringify(feed()) }, urls));
    assert.deepEqual(urls, [`${BASE}/api/attention/feed`]);
    assert.equal(got.items.length, 2);
  });

  test("an unreachable service is an attention-feed-read-failed error", async () => {
    await assert.rejects(readFeed(BASE, deps(new Error("ECONNREFUSED"))), (e: { code?: string }) => e.code === "attention-feed-read-failed");
  });

  test("a non-200 answer is an attention-feed-read-failed error", async () => {
    await assert.rejects(readFeed(BASE, deps({ status: 503, body: "" })), (e: { code?: string }) => e.code === "attention-feed-read-failed");
  });

  test("a body that is not JSON is an attention-feed-read-failed error", async () => {
    await assert.rejects(readFeed(BASE, deps({ status: 200, body: "<html>" })), (e: { code?: string }) => e.code === "attention-feed-read-failed");
  });

  test("a body that fails the feed schema is an attention-feed-read-failed error", async () => {
    const bad = JSON.stringify({ ...feed(), buckets: [] });
    await assert.rejects(readFeed(BASE, deps({ status: 200, body: bad })), (e: { code?: string }) => e.code === "attention-feed-read-failed");
  });
});

describe("datasetPatch", () => {
  test("points the dataset at the uploaded file and stamps the update time", () => {
    const patch = datasetPatch("/_blob/0123456789abcdef0123456789abcdef", new Date("2026-12-30T10:00:00Z"));
    assert.deepEqual(patch, {
      source: { kind: "file", url: "/_blob/0123456789abcdef0123456789abcdef", name: DATA_FILE_NAME, format: "json" },
      updated: { at: "2026-12-30T10:00:00.000Z", by: "/hydra-review" },
    });
  });

  test("rejects an address that is not an uploaded-file address", () => {
    assert.throws(() => datasetPatch("https://example.com/x.json", new Date()), (e: { code?: string }) => e.code === "invalid-argument");
  });
});

// The address is the operator's real published page, recorded after a session with the artifact tools
// publishes it; until that file is committed there is nothing to check it against.
const committedConfig = existsSync(ATTENTION_ARTIFACT_CONFIG);

describe("committed config", { skip: committedConfig ? false : "artifact.json is committed once the page is published" }, () => {
  test("names a claude.ai artifact address and a valid dataset id", () => {
    assert.match(readConfig().artifactUrl, /^https:\/\/claude\.ai\/artifact\//);
  });

  test("every page section is read from the dataset id the config names", () => {
    const page = readFileSync(PAGE, "utf8");
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(inputs)], [readConfig().datasetId]);
  });
});

describe("page source", () => {
  const page = readFileSync(PAGE, "utf8");

  test("splits out exactly the sections the data file holds", () => {
    const sections = Object.keys(buildAttentionDataset(feed()).sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("reads every section from one dataset", () => {
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.equal(new Set(inputs).size, 1);
  });

  describe("headline calc", () => {
    // Run the calc's own fn out of the page source so the test exercises the shipped code.
    const body = page.match(/dash\.calc\('headline', \{[\s\S]*?\n  fn: ([\s\S]*?),\n\}\);/);
    assert.ok(body, "the page declares the headline calc");
    const fn = new Function(`return (${body[1]});`)() as (d: unknown) => Array<{ state: string }>;
    const state = (f: AttentionFeedResponse) => fn(buildAttentionDataset(f))[0].state;

    test("an empty feed whose sources all answered is an all clear", () => {
      assert.equal(state(feed({ items: [] })), "clear");
    });

    test("an empty feed with a failed source is never an all clear", () => {
      assert.equal(state(feed({ items: [], sourcesOk: false })), "incomplete");
    });

    test("rows with a failed source still say the list may be incomplete", () => {
      assert.equal(state(feed({ sourcesOk: false })), "incomplete");
    });

    test("rows with every source answering say how many need the operator", () => {
      assert.equal(state(feed()), "items");
    });
  });

  test("shows the as-of time from the summary row", () => {
    assert.match(page, /data-source="summary" data-field="generatedAt"/);
  });
});

describe("main", () => {
  /** Run `fn` with a temp dir holding a valid config file; returns the config path to pass to main. */
  async function withConfig<T>(fn: (dir: string, config: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "attention-artifact-"));
    try {
      const config = join(dir, "artifact.json");
      writeFileSync(config, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/abc123", datasetId: "attention" }));
      return await fn(dir, config);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a missing config file rejects build with a coded HydraError, not a raw ENOENT", async () => {
    await withConfig(async (dir) => {
      await assert.rejects(
        main(["build", "--out", join(dir, "data.json")], deps({ status: 200, body: JSON.stringify(feed()) }), join(dir, "absent.json")),
        (err: { code?: string }) => err.code === "invalid-argument",
      );
    });
  });

  test("a config file that is not valid JSON rejects build with a coded HydraError, not a raw SyntaxError", async () => {
    await withConfig(async (dir, config) => {
      writeFileSync(config, "{ not json");
      await assert.rejects(
        main(["build", "--out", join(dir, "data.json")], deps({ status: 200, body: JSON.stringify(feed()) }), config),
        (err: { code?: string }) => err.code === "invalid-argument",
      );
    });
  });

  test("build writes the data file where --out says and prints the config's address and dataset id", async () => {
    await withConfig(async (dir, config) => {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], deps({ status: 200, body: JSON.stringify(feed()) }), config);
      assert.deepEqual(printed, { artifactUrl: "https://claude.ai/artifact/abc123", datasetId: "attention", dataFile: out, summary: summaryLine(feed()) });
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.items[0].position, 1);
    });
  });

  test("a failed read writes no data file", async () => {
    await withConfig(async (dir, config) => {
      const out = join(dir, "data.json");
      await assert.rejects(main(["build", "--out", out], deps({ status: 500, body: "" }), config), (e: { code?: string }) => e.code === "attention-feed-read-failed");
      assert.equal(existsSync(out), false);
    });
  });

  test("notify reports the page's link as an artifact:ready notice with the summary when given", async () => {
    await withConfig(async (_dir, config) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const d: AttentionDeps = { fetchFeed: async () => ({ status: 200, body: "" }), notify: async (k, p) => { calls.push([k, p]); return { delivered: true }; } };
      const printed = await main(["notify", "--summary", "2 need you"], d, config);
      assert.deepEqual(calls, [[ARTIFACT_NOTICE_KIND, { name: "Hydra attention feed", url: "https://claude.ai/artifact/abc123", summary: "2 need you" }]]);
      assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
    });
  });

  test("a rejecting notice channel is a printed delivery problem, never a throw", async () => {
    await withConfig(async (_dir, config) => {
      const d: AttentionDeps = { fetchFeed: async () => ({ status: 200, body: "" }), notify: async () => { throw new Error("channel down"); } };
      const printed = await main(["notify"], d, config);
      assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: false, error: "channel down" } });
    });
  });

  describe("summaryLine", () => {
    test("names the row count and the top row's title", () => {
      assert.equal(summaryLine(feed()), "2 items need you, top: title b");
    });
    test("a single row reads singular", () => {
      assert.equal(summaryLine(feed({ items: [feed().items[0]] })), "1 item needs you, top: title b");
    });
    test("an empty feed with every source ok is all-clear", () => {
      assert.equal(summaryLine(feed({ items: [] })), "Nothing needs you");
    });
    test("an empty feed with a failed source is incomplete, not all-clear", () => {
      assert.match(summaryLine(feed({ items: [], sourcesOk: false })), /incomplete/);
    });
  });

  test("an unknown mode is rejected", async () => {
    await assert.rejects(main(["publish"], deps({ status: 200, body: "" })), (e: { code?: string }) => e.code === "invalid-argument");
  });
});
