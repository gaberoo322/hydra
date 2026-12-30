import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_NOTICE_KIND } from "../scripts/lib/artifact-page.ts";
import {
  DATASET_ID,
  DATA_FILE_NAME,
  ROUTES,
  buildUsageQuotaDataset,
  datasetPatch,
  main,
  readAll,
  readConfig,
  summaryLine,
  type RouteKey,
  type UsageQuotaDeps,
  type HttpAnswer,
} from "../scripts/usage-quota-artifact.ts";

const PAGE = join(import.meta.dirname, "..", "config", "orchestrator", "usage-quota-artifact", "index.html");
const BASE = "http://orch.test";
const BUILT_AT = "2026-12-30T14:00:00.000Z";

type Bodies = Record<RouteKey, () => unknown>;

const bodies: Bodies = {
  cost: () => ({
    date: "2026-12-30", tokens: 3000,
    bySkill: [{ skill: "hydra-dev", tokens: 2000, pct: 66.67 }, { skill: "hydra-qa", tokens: 1000, pct: 33.33 }],
    generatedAt: "2026-12-30T13:00:01.000Z",
  }),
  costByClass: () => ({
    date: "2026-12-30", totalTokens: 90_000, window: "last 24h (transcript)", source: "transcript-24h", generatedAt: "2026-12-30T13:00:02.000Z",
    byClass: {
      research: { tokens: 0, fraction: 0, skills: [] },
      qa: { tokens: 10_000, fraction: 0.1111, skills: [{ skill: "hydra-qa", tokens: 10_000 }] },
      "dev-orch": { tokens: 80_000, fraction: 0.8889, skills: [{ skill: "hydra-dev", tokens: 80_000 }] },
    },
  }),
  costBurn: () => ({ tokensPerHour5h: 15_000, tokensPerHour24h: 9_000, generatedAt: "2026-12-30T13:00:03.000Z" }),
  quota: () => ({
    windowDays: 7, generatedAt: "2026-12-30T13:00:04.000Z", calibrated: true,
    percentBurned: { points: [{ t: "2026-12-30T13:00:00.000Z", v: 26 }] },
    headroom: { points: [{ t: "2026-12-30T13:00:00.000Z", v: 74 }] },
  }),
};
const emptyBodies: Bodies = {
  cost: () => ({ date: "2026-12-30", tokens: 0, bySkill: [], generatedAt: "2026-12-30T13:00:01.000Z" }),
  costByClass: () => ({
    date: "2026-12-30", totalTokens: 0, window: "last 24h (transcript)", source: "transcript-24h", generatedAt: "2026-12-30T13:00:02.000Z",
    byClass: { research: { tokens: 0, fraction: 0, skills: [] }, qa: { tokens: 0, fraction: 0, skills: [] } },
  }),
  costBurn: () => ({ tokensPerHour5h: 0, tokensPerHour24h: 0, generatedAt: "2026-12-30T13:00:03.000Z" }),
  quota: () => ({ windowDays: 7, generatedAt: "2026-12-30T13:00:04.000Z", calibrated: false, percentBurned: { points: [] }, headroom: { points: [] } }),
};

const ok = (body: unknown): HttpAnswer => ({ status: 200, body: JSON.stringify(body) });
const answers = (src: Bodies): Record<string, HttpAnswer | Error> =>
  Object.fromEntries((Object.keys(ROUTES) as RouteKey[]).map((k) => [ROUTES[k], ok(src[k]())]));

function fakeDeps(a: Record<string, HttpAnswer | Error>, urls: string[] = []): UsageQuotaDeps {
  return {
    fetchJson: async (url) => {
      urls.push(url);
      const r = a[new URL(url).pathname];
      if (r instanceof Error) throw r;
      return r ?? { status: 404, body: "" };
    },
    notify: async () => ({}),
  };
}

function withConfig<T>(fn: (configPath: string, dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "usage-quota-artifact-"));
  const configPath = join(dir, "artifact.json");
  writeFileSync(configPath, JSON.stringify({ artifactUrl: "https://claude.ai/artifact/test", datasetId: DATASET_ID }));
  return fn(configPath, dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const dataset = async (src: Record<string, HttpAnswer | Error> = answers(bodies)) =>
  buildUsageQuotaDataset(await readAll(BASE, fakeDeps(src)), "code", BUILT_AT);

describe("readAll", () => {
  test("makes exactly four reads, one per route, with no query string", async () => {
    const urls: string[] = [];
    await readAll(BASE, fakeDeps(answers(bodies), urls));
    assert.deepEqual(urls.sort(), Object.values(ROUTES).map((p) => `${BASE}${p}`).sort());
    assert.ok(urls.every((u) => !u.includes("?")));
  });

  for (const key of Object.keys(ROUTES) as RouteKey[]) {
    const failures: Array<[string, HttpAnswer | Error, string]> = [
      ["is unreachable", new Error("ECONNREFUSED"), "unreachable"],
      ["answers non-200", { status: 500, body: "{}" }, "http-500"],
      ["answers a body that is not JSON", { status: 200, body: "<html>" }, "not-json"],
      ["answers a body that is not the route's body", { status: 200, body: "{}" }, "schema-mismatch"],
    ];
    for (const [what, answer, code] of failures) {
      test(`${ROUTES[key]} ${what}: only that read fails, with code ${code}`, async () => {
        const reads = await readAll(BASE, fakeDeps({ ...answers(bodies), [ROUTES[key]]: answer }));
        for (const other of Object.keys(ROUTES) as RouteKey[]) {
          if (other === key) {
            const r = reads[other];
            assert.equal(r.ok, false);
            assert.equal(r.ok === false && r.code, code);
          } else assert.equal(reads[other].ok, true, `${other} still reads`);
        }
      });
    }
  }
});

describe("buildUsageQuotaDataset", () => {
  test("the quota figure is the last point of each series, with its time and the calibrated flag", async () => {
    const s = (await dataset()).sections.summary[0];
    assert.equal(s.quotaPercentUsed, 26);
    assert.equal(s.quotaHeadroomPercent, 74);
    assert.equal(s.quotaAt, "2026-12-30T13:00:00.000Z");
    assert.equal(s.quotaCalibrated, true);
  });

  test("an uncalibrated quota is null with calibrated false, never zero", async () => {
    const s = (await dataset(answers({ ...bodies, quota: emptyBodies.quota }))).sections.summary[0];
    assert.equal(s.quotaPercentUsed, null);
    assert.equal(s.quotaHeadroomPercent, null);
    assert.equal(s.quotaCalibrated, false);
  });

  test("class rows are ranked, drop zero-token classes and carry the summariser's share", async () => {
    const { classes } = (await dataset()).sections;
    assert.deepEqual(classes.map((c) => c.class), ["dev-orch", "qa"]);
    assert.equal(classes[0].sharePct, 88.9);
    assert.equal(classes[0].topSkills, "hydra-dev");
  });

  test("the class and skill sections each carry their own total and window and are never blended", async () => {
    const s = (await dataset()).sections.summary[0];
    assert.equal(s.classesTotalTokens, 90_000);
    assert.equal(s.classesSource, "transcript-24h");
    assert.equal(s.classesWindow, "last 24h (transcript)");
    assert.equal(s.skillsTotalTokens, 3000);
    assert.equal(s.skillsDate, "2026-12-30");
    assert.deepEqual(Object.keys(s).filter((k) => /share|ratio|coverage/i.test(k)), []);
  });

  test("each figure keeps its own route's generatedAt", async () => {
    const s = (await dataset()).sections.summary[0];
    assert.equal(s.skillsGeneratedAt, "2026-12-30T13:00:01.000Z");
    assert.equal(s.classesGeneratedAt, "2026-12-30T13:00:02.000Z");
    assert.equal(s.burnGeneratedAt, "2026-12-30T13:00:03.000Z");
    assert.equal(s.quotaGeneratedAt, "2026-12-30T13:00:04.000Z");
  });

  test("burn rates are copied from the route", async () => {
    const s = (await dataset()).sections.summary[0];
    assert.equal(s.tokensPerHour5h, 15_000);
    assert.equal(s.tokensPerHour24h, 9_000);
  });

  test("empty data builds: empty class and skill sections, null quota, zero burn", async () => {
    const d = await dataset(answers(emptyBodies));
    const s = d.sections.summary[0];
    assert.deepEqual(d.sections.classes, []);
    assert.deepEqual(d.sections.skills, []);
    assert.equal(s.quotaPercentUsed, null);
    assert.equal(s.tokensPerHour5h, 0);
    assert.equal(s.tokensPerHour24h, 0);
    assert.ok(d.sections.sources.every((r) => r.ok));
  });

  test("a failed read nulls its own summary fields and rows and is recorded in sources", async () => {
    const d = await dataset({ ...answers(bodies), [ROUTES.costByClass]: { status: 503, body: "" } });
    const s = d.sections.summary[0];
    assert.equal(s.classesRead, false);
    assert.equal(s.classesTotalTokens, null);
    assert.deepEqual(d.sections.classes, []);
    assert.equal(s.quotaPercentUsed, 26, "the other reads still build");
    const src = d.sections.sources.find((r) => r.route === ROUTES.costByClass);
    assert.deepEqual(src, { route: ROUTES.costByClass, ok: false, generatedAt: null, code: "http-503" });
  });

  test("the data file embeds the script text", async () => {
    assert.equal((await dataset()).meta[0].value, "code");
  });
});

describe("summaryLine", () => {
  test("states quota used, 24h tokens and the top class", async () => {
    assert.equal(summaryLine(await dataset()), "weekly quota 26% used, 90.0K tokens in 24h, top class dev-orch");
  });

  test("an uncalibrated meter says it has no verified reading rather than 0%", async () => {
    const line = summaryLine(await dataset(answers({ ...bodies, quota: emptyBodies.quota })));
    assert.match(line, /no verified reading/);
    assert.doesNotMatch(line, /0% used/);
  });

  test("an unread route says unread rather than zero", async () => {
    const line = summaryLine(await dataset({ ...answers(bodies), [ROUTES.quota]: { status: 500, body: "" }, [ROUTES.costByClass]: { status: 500, body: "" } }));
    assert.match(line, /weekly quota unread/);
    assert.match(line, /24h tokens unread/);
  });
});

describe("main", () => {
  test("build writes the data file where --out says and prints address, dataset id, file and summary", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      const printed = await main(["build", "--out", out], fakeDeps(answers(bodies)), configPath, () => new Date(BUILT_AT));
      assert.deepEqual(Object.keys(printed).sort(), ["artifactUrl", "dataFile", "datasetId", "summary"]);
      assert.equal(printed.dataFile, out);
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(out, "utf8")).sections).sort(), ["classes", "skills", "sources", "summary"]);
    }));

  test("build succeeds on the empty-data fixture", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      await main(["build", "--out", out], fakeDeps(answers(emptyBodies)), configPath);
      assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).sections.classes, []);
    }));

  test("build with every read failed throws usage-quota-read-failed and writes no data file", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      await assert.rejects(main(["build", "--out", out], fakeDeps({}), configPath), (err: { code?: string }) => err.code === "usage-quota-read-failed");
      assert.equal(existsSync(out), false);
    }));

  test("build with one read failed still writes the data file", () =>
    withConfig(async (configPath, dir) => {
      const out = join(dir, "data.json");
      await main(["build", "--out", out], fakeDeps({ ...answers(bodies), [ROUTES.costBurn]: new Error("down") }), configPath);
      assert.equal(JSON.parse(readFileSync(out, "utf8")).sections.summary[0].burnRead, false);
    }));

  test("notify reports the page's link as an artifact notice, with the summary when given", () =>
    withConfig(async (configPath) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const deps: UsageQuotaDeps = { ...fakeDeps({}), notify: async (k, p) => { calls.push([k, p]); return { delivered: true }; } };
      const printed = await main(["notify", "--summary", "quota 26%"], deps, configPath);
      assert.deepEqual(calls, [[ARTIFACT_NOTICE_KIND, { name: "Hydra usage against quota", url: readConfig(configPath).artifactUrl, summary: "quota 26%" }]]);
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

  test("splits out every section the data file holds, and no other", async () => {
    const sections = Object.keys((await dataset()).sections).sort();
    const calcs = [...page.matchAll(/dash\.calc\('([a-z_]+)', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)];
    assert.deepEqual(calcs.map((m) => m[1]).sort(), sections);
  });

  test("every section is read from the dataset id the script names", () => {
    const inputs = [...page.matchAll(/dash\.calc\('[a-z_]+', \{ inputs: \['([A-Za-z0-9_-]+)'\]/g)].map((m) => m[1]);
    assert.ok(inputs.length > 0, "the page declares section calcs");
    assert.deepEqual([...new Set(inputs)], [DATASET_ID]);
  });
});
