import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashFences } from "./_helpers/playbook-fence.mts";
import { main, type EntryDeps } from "../scripts/artifact-page.ts";
import { ARTIFACT_NOTICE_KIND, ARTIFACT_PAGE_STATUSES, readArtifactConfig, type ArtifactPageDef } from "../scripts/lib/artifact-page.ts";
import { ARTIFACT_PAGES } from "../scripts/lib/artifact-page-registry.ts";

const REPO = join(import.meta.dirname, "..");
const BLOB = `/_blob/${"a".repeat(32)}`;

interface Rig {
  dir: string;
  logs: string[];
  notices: Array<[string, Record<string, unknown>]>;
  builds: string[];
  deps: (pages: ArtifactPageDef[]) => EntryDeps;
  page: (id: string, over?: Partial<ArtifactPageDef>, config?: "valid" | "missing" | "bad") => ArtifactPageDef;
}

function withRig<T>(fn: (rig: Rig) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "artifact-page-"));
  const rig: Rig = {
    dir,
    logs: [],
    notices: [],
    builds: [],
    deps: (pages) => ({
      pages,
      log: (line) => rig.logs.push(line),
      notify: async (kind, payload) => { rig.notices.push([kind, payload]); return { delivered: true }; },
    }),
    page: (id, over = {}, config = "valid") => {
      const configPath = join(dir, `${id}.json`);
      if (config === "valid") writeFileSync(configPath, JSON.stringify({ artifactUrl: `https://claude.ai/artifact/${id}`, datasetId: `${id}-data` }));
      if (config === "bad") writeFileSync(configPath, "{not json");
      return {
        id,
        script: `scripts/${id}-artifact.ts`,
        configPath,
        dataFileName: `${id}.json`,
        noticeName: `Page ${id}`,
        refreshedBy: "/wf",
        build: async () => { rig.builds.push(id); return { data: { id }, summary: `summary of ${id}` }; },
        ...over,
      };
    },
  };
  return fn(rig).finally(() => rmSync(dir, { recursive: true, force: true }));
}

type Rows = Array<Record<string, unknown>>;
const rowsOf = (printed: Record<string, unknown>): Rows => printed.pages as Rows;

describe("artifact-page build", () => {
  test("prints one built row per page of the workflow, with its address, dataset id, data file and summary", () =>
    withRig(async (rig) => {
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([rig.page("a"), rig.page("b")])));
      assert.deepEqual(rows.map((r) => [r.page, r.status]), [["a", "built"], ["b", "built"]]);
      assert.equal(rows[0].artifactUrl, "https://claude.ai/artifact/a");
      assert.equal(rows[0].datasetId, "a-data");
      assert.equal(rows[0].summary, "summary of a");
      assert.deepEqual(JSON.parse(readFileSync(rows[0].dataFile as string, "utf8")), { id: "a" });
      rmSync(join(rows[0].dataFile as string, ".."), { recursive: true, force: true });
      rmSync(join(rows[1].dataFile as string, ".."), { recursive: true, force: true });
    }));

  test("builds only the pages the named workflow refreshes", () =>
    withRig(async (rig) => {
      const pages = [rig.page("a"), rig.page("other", { refreshedBy: "/other" })];
      const rows = rowsOf(await main(["build", "--refreshed-by", "/other"], rig.deps(pages)));
      assert.deepEqual(rows.map((r) => r.page), ["other"]);
      assert.deepEqual(rig.builds, ["other"]);
      rmSync(join(rows[0].dataFile as string, ".."), { recursive: true, force: true });
    }));

  test("hands the window and count to the page's build", () =>
    withRig(async (rig) => {
      const seen: unknown[] = [];
      const page = rig.page("a", { build: async (opts) => { seen.push(opts); return { data: {}, summary: null }; } });
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf", "--window-hours", "168", "--count", "80"], rig.deps([page])));
      assert.deepEqual(seen, [{ windowHours: 168, count: 80 }]);
      assert.equal(rows[0].summary, null);
      rmSync(join(rows[0].dataFile as string, ".."), { recursive: true, force: true });
    }));

  test("a page whose config file does not exist is unpublished: no data file, no page build", () =>
    withRig(async (rig) => {
      const page = rig.page("a", {}, "missing");
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([page])));
      assert.deepEqual(rows, [{ page: "a", status: "unpublished" }]);
      assert.deepEqual(rig.builds, []);
      assert.equal(existsSync(page.configPath), false);
    }));

  test("a not-found thrown inside a page's own build is failed, never unpublished", () =>
    withRig(async (rig) => {
      const page = rig.page("a", { build: async () => { throw Object.assign(new Error("a route the page reads is gone"), { code: "not-found" }); } });
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([page])));
      assert.deepEqual(rows, [{ page: "a", status: "failed", error: { code: "not-found", message: "a route the page reads is gone" } }]);
    }));

  test("an unreadable config is a failed row carrying the error's code, and the page is not built", () =>
    withRig(async (rig) => {
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([rig.page("a", {}, "bad")])));
      assert.equal(rows[0].status, "failed");
      assert.equal((rows[0].error as { code: string }).code, "invalid-argument");
      assert.deepEqual(rig.builds, []);
    }));

  test("one page's failure is logged under its id and never stops the pages after it", () =>
    withRig(async (rig) => {
      const boom = rig.page("a", { build: async () => { throw new Error("collector down"); } });
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([boom, rig.page("b")])));
      assert.deepEqual(rows.map((r) => [r.page, r.status]), [["a", "failed"], ["b", "built"]]);
      assert.equal((rows[0].error as { code: string }).code, "unknown");
      assert.ok(rig.logs.some((l) => l.includes("a failed") && l.includes("collector down")));
      rmSync(join(rows[1].dataFile as string, ".."), { recursive: true, force: true });
    }));

  test("every row status is one of the exported statuses", () =>
    withRig(async (rig) => {
      const pages = [rig.page("a"), rig.page("b", {}, "missing"), rig.page("c", { build: async () => { throw new Error("x"); } })];
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps(pages)));
      assert.deepEqual(rows.map((r) => r.status), ["built", "unpublished", "failed"]);
      for (const r of rows) assert.ok((ARTIFACT_PAGE_STATUSES as readonly unknown[]).includes(r.status));
      rmSync(join(rows[0].dataFile as string, ".."), { recursive: true, force: true });
    }));

  test("a failed write of the data file is a failed row, not a throw", () =>
    withRig(async (rig) => {
      const page = rig.page("a", { dataFileName: "no/such/dir/data.json" });
      const rows = rowsOf(await main(["build", "--refreshed-by", "/wf"], rig.deps([page])));
      assert.equal(rows[0].status, "failed");
    }));

  for (const [what, argv] of [
    ["a workflow no page names", ["build", "--refreshed-by", "/nobody"]],
    ["a missing --refreshed-by", ["build"]],
    ["a window of zero", ["build", "--refreshed-by", "/wf", "--window-hours", "0"]],
    ["a count that is not a whole number", ["build", "--refreshed-by", "/wf", "--count", "1.5"]],
    ["an unknown mode", ["publish"]],
  ] as const) {
    test(`${what}: throws invalid-argument, so nothing is printed`, () =>
      withRig(async (rig) => {
        await assert.rejects(main([...argv], rig.deps([rig.page("a")])), (err: { code?: string }) => err.code === "invalid-argument");
        assert.deepEqual(rig.builds, []);
      }));
  }
});

describe("artifact-page patch", () => {
  test("prints the page's dataset fields, stamped with the workflow that refreshes it", () =>
    withRig(async (rig) => {
      const patch = (await main(["patch", "--page", "a", "--blob-url", BLOB], rig.deps([rig.page("a")]))) as {
        source: { url: string; name: string };
        updated: { by: string };
      };
      assert.equal(patch.source.url, BLOB);
      assert.equal(patch.source.name, "a.json");
      assert.equal(patch.updated.by, "/wf");
    }));

  test("an unknown page id, a missing address and a non-upload address each throw invalid-argument", () =>
    withRig(async (rig) => {
      const deps = rig.deps([rig.page("a")]);
      const invalid = (err: { code?: string }) => err.code === "invalid-argument";
      await assert.rejects(main(["patch", "--page", "zzz", "--blob-url", BLOB], deps), invalid);
      await assert.rejects(main(["patch", "--page", "a"], deps), invalid);
      await assert.rejects(main(["patch", "--page", "a", "--blob-url", "/elsewhere"], deps), invalid);
    }));
});

describe("artifact-page notify", () => {
  test("sends the page's link as an artifact notice named for the page, with the summary when given", () =>
    withRig(async (rig) => {
      const printed = await main(["notify", "--page", "a", "--summary", "10 merged"], rig.deps([rig.page("a")]));
      assert.deepEqual(rig.notices, [[ARTIFACT_NOTICE_KIND, { name: "Page a", url: "https://claude.ai/artifact/a", summary: "10 merged" }]]);
      assert.deepEqual(printed, { kind: ARTIFACT_NOTICE_KIND, result: { delivered: true } });
    }));

  test("without a summary it sends only the name and link", () =>
    withRig(async (rig) => {
      await main(["notify", "--page", "a"], rig.deps([rig.page("a")]));
      assert.deepEqual(Object.keys(rig.notices[0][1]).sort(), ["name", "url"]);
    }));

  test("an unknown page id throws invalid-argument and an unpublished page throws not-found, sending nothing", () =>
    withRig(async (rig) => {
      const deps = rig.deps([rig.page("a"), rig.page("m", {}, "missing")]);
      await assert.rejects(main(["notify", "--page", "zzz"], deps), (err: { code?: string }) => err.code === "invalid-argument");
      await assert.rejects(main(["notify", "--page", "m"], deps), (err: { code?: string }) => err.code === "not-found");
      assert.deepEqual(rig.notices, []);
    }));
});

describe("artifact page registry", () => {
  const scriptsOnDisk = readdirSync(join(REPO, "scripts")).filter((f) => f.endsWith("-artifact.ts")).map((f) => `scripts/${f}`);

  test("every scripts/*-artifact.ts file is the script of a registry row", () => {
    assert.ok(scriptsOnDisk.length > 0, "the scan found the page scripts");
    const registered = new Set(ARTIFACT_PAGES.map((p) => p.script));
    assert.deepEqual(scriptsOnDisk.filter((s) => !registered.has(s)), []);
  });

  test("every registry row's script exists, and no id or config path repeats", () => {
    for (const p of ARTIFACT_PAGES) assert.ok(existsSync(join(REPO, p.script)), `${p.script} exists`);
    assert.equal(new Set(ARTIFACT_PAGES.map((p) => p.id)).size, ARTIFACT_PAGES.length, "ids are unique");
    assert.equal(new Set(ARTIFACT_PAGES.map((p) => p.configPath)).size, ARTIFACT_PAGES.length, "config paths are unique");
  });

  test("no operator playbook names a page script: the entry point is the only command it holds", () => {
    const dir = join(REPO, "docs", "operator-playbooks");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
      const text = readFileSync(join(dir, f), "utf8");
      for (const p of ARTIFACT_PAGES) assert.ok(!text.includes(p.script), `${f} names ${p.script}`);
    }
  });
});

describe("committed page configs", () => {
  test("every committed registry config is readable (an unpublished page has none)", () => {
    const committed = ARTIFACT_PAGES.filter((p) => existsSync(p.configPath));
    assert.ok(committed.length > 0, "at least one page is published");
    for (const p of committed) assert.doesNotThrow(() => readArtifactConfig(p.configPath), `${p.id} config`);
  });
});

describe("hydra-digest publish section", () => {
  const playbook = readFileSync(join(REPO, "docs", "operator-playbooks", "hydra-digest.md"), "utf8");
  const section = playbook.slice(playbook.indexOf("### 5. Publish"), playbook.indexOf("## Variants"));
  const fenceBodies = bashFences(section);
  // Text between a fence's closing marker and the next fence (or the section end).
  const afterFence = (i: number): string => {
    const start = section.indexOf(fenceBodies[i]) + fenceBodies[i].length;
    const next = i + 1 < fenceBodies.length ? section.indexOf(fenceBodies[i + 1]) : section.length;
    return section.slice(start, next);
  };

  test("holds one fence per entry-point mode and no other command", () => {
    assert.equal(fenceBodies.length, 3);
    const modes = fenceBodies.map((f) => /scripts\/artifact-page\.ts (build|patch|notify)\b/.exec(f)?.[1]);
    assert.deepEqual(modes, ["build", "patch", "notify"]);
  });

  test("each fence is followed by what its non-zero exit means", () => {
    for (let i = 0; i < fenceBodies.length; i++) assert.match(afterFence(i), /non-zero exit/, `fence ${i}`);
  });

  test("passes no registry page id to the entry point", () => {
    for (const p of ARTIFACT_PAGES) assert.doesNotMatch(section, new RegExp(`--page\\s+["']?${p.id}\\b`), `section names page id ${p.id}`);
  });
});

describe("readArtifactConfig", () => {
  test("accepts a config with a claude.ai address and a dataset id", () =>
    withRig(async (rig) => {
      assert.deepEqual(readArtifactConfig(rig.page("a").configPath), { artifactUrl: "https://claude.ai/artifact/a", datasetId: "a-data" });
    }));

  test("a missing file throws not-found naming the file, a non-JSON one invalid-argument", () =>
    withRig(async (rig) => {
      const missing = rig.page("m", {}, "missing").configPath;
      assert.throws(() => readArtifactConfig(missing), (err: { code?: string; message?: string }) => err.code === "not-found" && (err.message ?? "").includes(missing));
      assert.throws(() => readArtifactConfig(rig.page("b", {}, "bad").configPath), (err: { code?: string }) => err.code === "invalid-argument");
    }));

  test("an artifactUrl that is not a claude.ai link throws invalid-argument", () =>
    withRig(async (rig) => {
      const path = join(rig.dir, "off-site.json");
      writeFileSync(path, JSON.stringify({ artifactUrl: "https://example.com", datasetId: "d" }));
      assert.throws(() => readArtifactConfig(path), (err: { code?: string }) => err.code === "invalid-argument");
    }));
});
