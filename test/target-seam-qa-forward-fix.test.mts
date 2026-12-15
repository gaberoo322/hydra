/**
 * Forward-fix cases for PR #6103 (issue #6059): caller threading of the Target
 * seam (ops-collect, classifyTargetQaVerdict), the env-root gate rule, the
 * design-concept capture fail-closed policy and the shared flag stripper.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCliTarget, stripTargetFlags } from "../scripts/target/target-risk-surface.ts";
import { classifyTargetQaVerdict } from "../scripts/target/target-qa-verdict.ts";
import { runCli as designConceptCli } from "../scripts/target/target-design-concept.ts";
import { liveAdapters } from "../scripts/ops-collect.ts";
import { __resetTargetRegistryForTests, TARGET_REGISTRY_PATH_ENV } from "../src/target-registry.ts";

const KEYS = ["TARGET_MANIFEST_ROOT", "HYDRA_PROJECT_WORKSPACE", TARGET_REGISTRY_PATH_ENV] as const;
let saved: Record<string, string | undefined>;
let dir: string;

function writeManifest(root: string): void {
  mkdirSync(join(root, ".hydra"), { recursive: true });
  writeFileSync(
    join(root, ".hydra", "manifest.json"),
    JSON.stringify({
      version: 1,
      verify: { install: "i", test: "t", typecheck: "c", build: "b", appSubdir: "" },
      riskCritical: { surface: ["risky/"], mutationKillFloor: 60 },
    }),
  );
}

function registry(name: string, ids: string[]): string {
  const lines = ["targets:"];
  ids.forEach((id, i) => {
    const ws = join(dir, name, id);
    writeManifest(ws);
    lines.push(
      `  - id: ${id}`, `    repo: owner/${id}`, `    workspace: ${ws}`, `    baseBranch: main`,
      `    webUrl: http://localhost:${3500 + i}`, `    ciRunner: r-${id}`, `    lifecycle: active`,
    );
  });
  const path = join(dir, `${name}.yaml`);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

function useRegistry(path: string): void {
  process.env[TARGET_REGISTRY_PATH_ENV] = path;
  delete process.env.TARGET_MANIFEST_ROOT;
  delete process.env.HYDRA_PROJECT_WORKSPACE;
  __resetTargetRegistryForTests();
}

describe("Target seam caller threading (PR #6103 forward-fix)", () => {
  before(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    dir = mkdtempSync(join(tmpdir(), "target-seam-ff-"));
  });
  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __resetTargetRegistryForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  test("ops-collect's live targetFacts adapter resolves the single active Target, not the fail-closed empty selector", () => {
    useRegistry(registry("ops", ["solo"]));
    const facts = liveAdapters.targetFacts() as { name: string; manifest: { ok: boolean } };
    assert.equal(facts.name, "solo");
    assert.equal(facts.manifest.ok, true);
  });

  test("classifyTargetQaVerdict forwards the Target: a safe diff classifies safe against that Target's manifest", () => {
    useRegistry(registry("qa", ["alpha", "beta"]));
    const v = classifyTargetQaVerdict(["docs/readme.md"], { standards: "PASS" }, undefined, undefined, { targetId: "alpha" });
    assert.equal(v.path, "safe");
  });

  test("classifyTargetQaVerdict with no Target still fails closed to the heavy path (sibling shape)", () => {
    useRegistry(registry("qa2", ["alpha"]));
    const v = classifyTargetQaVerdict(["docs/readme.md"], { standards: "PASS" });
    assert.equal(v.path, "money-critical");
  });

  test("resolveCliTarget with several active Targets and an env manifest root resolves via the root", () => {
    useRegistry(registry("multi", ["alpha", "beta"]));
    const root = join(dir, "multi", "alpha");
    process.env.TARGET_MANIFEST_ROOT = root;
    const cli = resolveCliTarget();
    assert.equal(cli.ok, true);
    if (cli.ok) assert.equal(cli.workspace, root);
  });

  test("resolveCliTarget with several active Targets and no env root still aborts as ambiguous (sibling shape)", () => {
    useRegistry(registry("multi2", ["alpha", "beta"]));
    const cli = resolveCliTarget();
    assert.equal(cli.ok, false);
  });

  test("design-concept should-capture with an unresolvable Target takes the conservative capture", () => {
    useRegistry(registry("dc", ["alpha"]));
    const r = designConceptCli(["should-capture", "--target", "nope", "a.ts"]);
    assert.deepEqual(r, { out: "yes", code: 0 });
  });

  test("design-concept build with an unresolvable Target still exits 1 with empty output (sibling shape)", () => {
    useRegistry(registry("dc2", ["alpha"]));
    const r = designConceptCli(["build", "--target", "nope", "{}"]);
    assert.deepEqual(r, { out: "", code: 1 });
  });

  test("stripTargetFlags drops every spelling of the flags and keeps positionals in order", () => {
    assert.deepEqual(stripTargetFlags(["--repo", "x", "--target", "id", "--allow-onboarding"]), ["--repo", "x"]);
    assert.deepEqual(stripTargetFlags(["--target=id", "a", "b"]), ["a", "b"]);
  });
});
