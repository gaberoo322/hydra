import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runStandardsCli, loadCodingStandards } from "../src/qa/standards-loader.ts";

const CATALOG = [
  "## Tests",
  "### STD-TEST-ONE",
  "body",
  "enforced-by: reviewer",
  "### STD-BADID",
  "enforced-by: reviewer",
].join("\n");

const enoent = () => Object.assign(new Error("nope"), { code: "ENOENT" });

describe("Target root CODING_STANDARDS.md loading", () => {
  it("resolves the catalog at the given root and lists only valid rule IDs", async () => {
    const seen: string[] = [];
    const r = await runStandardsCli(["--repo-root", "/target"], {
      readFile: async (p) => (seen.push(p), CATALOG),
    });
    assert.deepEqual(seen, ["/target/CODING_STANDARDS.md"]);
    assert.equal(r.exitCode, 0);
    assert.deepEqual((r.output as { ruleIds: string[] }).ruleIds, ["STD-TEST-ONE"]);
  });

  it("absence is a logged skip, exit 0 with found:false", async () => {
    const logs: Array<[Record<string, unknown>, string]> = [];
    const r = await runStandardsCli(["--repo-root", "/target"], {
      readFile: async () => {
        throw enoent();
      },
      log: (f, m) => logs.push([f, m]),
    });
    assert.equal(r.exitCode, 0);
    assert.equal((r.output as { found: boolean }).found, false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0].path, "/target/CODING_STANDARDS.md");
  });

  it("a non-ENOENT read failure fails closed with exit 1 and logs no skip", async () => {
    const logs: unknown[] = [];
    const r = await runStandardsCli(["--repo-root", "/target"], {
      readFile: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
      log: (f) => logs.push(f),
    });
    assert.equal(r.exitCode, 1);
    assert.deepEqual(logs, []);
  });

  it("missing --repo-root is a usage error", async () => {
    assert.equal((await runStandardsCli([])).exitCode, 2);
  });

  it("LoadResult shape for an absent file is unchanged", async () => {
    const r = await loadCodingStandards("/r", {
      readFile: async () => {
        throw enoent();
      },
      log: () => {},
    });
    assert.deepEqual(r, { ok: true, found: false, path: "/r/CODING_STANDARDS.md" });
  });
});
