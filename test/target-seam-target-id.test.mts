/**
 * The Target-id seam (issue #6059, ADR-0048 Decision 7): `print-target-facts
 * --target <id>`, the registry-driven "current Target" rule, the base-branch
 * export and the fail-closed manifest-root resolver. The CLI cases spawn the
 * real script against per-case temp registries (`HYDRA_TARGET_REGISTRY_PATH`).
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRiskSurface, resolveCliTarget, stripTargetFlags } from "../scripts/target/target-risk-surface.ts";
import { classifyTargetQaVerdict } from "../scripts/target/target-qa-verdict.ts";
import { runCli as designConceptCli } from "../scripts/target/target-design-concept.ts";
import { liveAdapters } from "../scripts/ops-collect.ts";
import { __resetTargetRegistryForTests, TARGET_REGISTRY_PATH_ENV } from "../src/target-registry.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/target/print-target-facts.ts", import.meta.url));

let dir: string;

function writeManifest(root: string, surface: string[]): void {
  mkdirSync(join(root, ".hydra"), { recursive: true });
  writeFileSync(
    join(root, ".hydra", "manifest.json"),
    JSON.stringify({
      version: 1,
      verify: { install: "i", test: "t", typecheck: "c", build: "b", appSubdir: "" },
      riskCritical: { surface, mutationKillFloor: 60 },
    }),
  );
}

type Row = { id: string; lifecycle: string };

/** Write a registry whose entries each own a workspace with a manifest; returns the registry path. */
function makeRegistry(name: string, rows: Row[]): string {
  const lines = ["targets:"];
  for (const row of rows) {
    const ws = join(dir, name, row.id);
    writeManifest(ws, [`surface/${row.id}/`]);
    lines.push(
      `  - id: ${row.id}`,
      `    repo: owner/${row.id}`,
      `    workspace: ${ws}`,
      `    baseBranch: main`,
      `    webUrl: http://localhost:${3400 + lines.length}`,
      `    ciRunner: runner-${row.id}`,
      `    lifecycle: ${row.lifecycle}`,
    );
  }
  const path = join(dir, `${name}.yaml`);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

function runCli(registry: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, [TARGET_REGISTRY_PATH_ENV]: registry };
  delete env.TARGET_MANIFEST_ROOT;
  delete env.HYDRA_PROJECT_WORKSPACE;
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, ...args], {
    encoding: "utf8",
    env,
  });
}

describe("print-target-facts --target <id> (ADR-0048 D7)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "target-seam-id-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a known active id resolves identity from its registry entry", () => {
    const reg = makeRegistry("known", [{ id: "alpha", lifecycle: "active" }, { id: "beta", lifecycle: "active" }]);
    const r = runCli(reg, ["--target", "beta"]);
    assert.equal(r.status, 0, r.stderr);
    const facts = JSON.parse(r.stdout);
    assert.equal(facts.name, "beta");
    assert.equal(facts.githubRepo, "owner/beta");
    assert.equal(facts.serviceName, "beta-web.service");
    assert.deepEqual(facts.manifest.surface, ["surface/beta/"]);
  });

  test("an unknown id exits 1 with nothing on stdout, in JSON and --sh mode", () => {
    const reg = makeRegistry("unknown", [{ id: "alpha", lifecycle: "active" }]);
    for (const extra of [[], ["--sh"]]) {
      const r = runCli(reg, ["--target", "nope", ...extra]);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /unknown-target/);
    }
  });

  test("a retired id exits 1 with nothing on stdout", () => {
    const reg = makeRegistry("retired", [{ id: "alpha", lifecycle: "active" }, { id: "old", lifecycle: "retired" }]);
    const r = runCli(reg, ["--target", "old", "--sh"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /retired-target/);
  });

  test("an onboarding id is refused without --allow-onboarding and resolves with it", () => {
    const reg = makeRegistry("onboarding", [{ id: "alpha", lifecycle: "active" }, { id: "new", lifecycle: "onboarding" }]);
    const refused = runCli(reg, ["--target", "new"]);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /onboarding-target/);
    const allowed = runCli(reg, ["--target", "new", "--allow-onboarding"]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(JSON.parse(allowed.stdout).name, "new");
  });

  test("--target without a value exits 1 with nothing on stdout", () => {
    const reg = makeRegistry("novalue", [{ id: "alpha", lifecycle: "active" }]);
    const r = runCli(reg, ["--target"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
  });

  test("no id with exactly one active Target resolves it", () => {
    const reg = makeRegistry("oneactive", [{ id: "alpha", lifecycle: "active" }, { id: "old", lifecycle: "retired" }]);
    const r = runCli(reg, []);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).name, "alpha");
  });

  test("no id with two active Targets aborts listing both ids and prints nothing", () => {
    const reg = makeRegistry("twoactive", [{ id: "alpha", lifecycle: "active" }, { id: "beta", lifecycle: "active" }]);
    const r = runCli(reg, ["--sh"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /alpha/);
    assert.match(r.stderr, /beta/);
  });

  test("--sh exports TARGET_BASE_BRANCH from the clone's origin/HEAD, not a main literal", () => {
    const origin = join(dir, "origin.git");
    const ws = join(dir, "base", "trunkrepo");
    const git = (args: string[], cwd?: string) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    };
    git(["init", "--bare", "-b", "trunk", origin]);
    const seed = join(dir, "seed");
    git(["init", "-b", "trunk", seed]);
    git(["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-m", "seed"], seed);
    git(["remote", "add", "origin", origin], seed);
    git(["push", "origin", "trunk"], seed);
    mkdirSync(join(dir, "base"), { recursive: true });
    git(["clone", origin, ws]);
    writeManifest(ws, ["surface/"]);
    const reg = join(dir, "trunk.yaml");
    writeFileSync(
      reg,
      `targets:\n  - id: trunkrepo\n    repo: owner/trunkrepo\n    workspace: ${ws}\n    baseBranch: main\n    ciRunner: r\n    lifecycle: active\n`,
    );
    const r = runCli(reg, ["--target", "trunkrepo", "--sh"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^export TARGET_BASE_BRANCH='trunk'$/m);
    assert.equal(JSON.parse(runCli(reg, ["--target", "trunkrepo"]).stdout).baseBranch, "trunk");
  });

  test("an unresolvable origin/HEAD yields an empty base branch plus a warning naming the fix", () => {
    const reg = makeRegistry("nobase", [{ id: "alpha", lifecycle: "active" }]);
    const r = runCli(reg, ["--target", "alpha", "--sh"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^export TARGET_BASE_BRANCH=''$/m);
    assert.match(r.stderr, /git remote set-head origin --auto/);
  });
});

describe("the manifest-root seam fails closed without an ambient default", () => {
  const KEYS = ["TARGET_MANIFEST_ROOT", "HYDRA_PROJECT_WORKSPACE", TARGET_REGISTRY_PATH_ENV] as const;
  let saved: Record<string, string | undefined>;
  let ws: string;

  before(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    ws = mkdtempSync(join(tmpdir(), "target-seam-ambient-"));
    writeManifest(ws, ["x/"]);
  });
  const restoreEnv = (): void => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __resetTargetRegistryForTests();
  };
  beforeEach(restoreEnv);
  after(() => {
    restoreEnv();
    rmSync(ws, { recursive: true, force: true });
  });

  test("loadRiskSurface() with no root, no env root and no id is { ok:false } even when HYDRA_PROJECT_WORKSPACE holds a valid manifest", () => {
    delete process.env.TARGET_MANIFEST_ROOT;
    process.env.HYDRA_PROJECT_WORKSPACE = ws;
    assert.equal(loadRiskSurface().ok, false);
    assert.equal(loadRiskSurface({}).ok, false);
  });

  test("resolveCliTarget() with a zero-active registry takes the transitional env fallback", () => {
    const empty = join(ws, "empty.yaml");
    writeFileSync(empty, "targets: []\n");
    process.env[TARGET_REGISTRY_PATH_ENV] = empty;
    process.env.HYDRA_PROJECT_WORKSPACE = ws;
    __resetTargetRegistryForTests();
    const cli = resolveCliTarget();
    assert.equal(cli.ok, true);
    if (cli.ok) {
      assert.equal(cli.selector.envFallback, true);
      assert.equal(cli.workspace, ws);
      assert.equal(loadRiskSurface(cli.selector).ok, true);
    }
  });
});

// PR #6103 forward-fix cases.
const FF_KEYS = ["TARGET_MANIFEST_ROOT", "HYDRA_PROJECT_WORKSPACE", TARGET_REGISTRY_PATH_ENV] as const;
let ffSaved: Record<string, string | undefined>;

function writeFfManifest(root: string): void {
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

function ffRegistry(name: string, ids: string[]): string {
  const lines = ["targets:"];
  ids.forEach((id, i) => {
    const ws = join(dir, name, id);
    writeFfManifest(ws);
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
    ffSaved = Object.fromEntries(FF_KEYS.map((k) => [k, process.env[k]]));
    dir = mkdtempSync(join(tmpdir(), "target-seam-ff-"));
  });
  const restoreFfEnv = (): void => {
    for (const k of FF_KEYS) {
      if (ffSaved[k] === undefined) delete process.env[k];
      else process.env[k] = ffSaved[k];
    }
    __resetTargetRegistryForTests();
  };
  beforeEach(restoreFfEnv);
  after(() => {
    restoreFfEnv();
    rmSync(dir, { recursive: true, force: true });
  });

  test("ops-collect's live targetFacts adapter resolves the single active Target, not the fail-closed empty selector", () => {
    useRegistry(ffRegistry("ops", ["solo"]));
    const facts = liveAdapters.targetFacts() as { name: string; manifest: { ok: boolean } };
    assert.equal(facts.name, "solo");
    assert.equal(facts.manifest.ok, true);
  });

  test("classifyTargetQaVerdict forwards the Target: a safe diff classifies safe against that Target's manifest", () => {
    useRegistry(ffRegistry("qa", ["alpha", "beta"]));
    const v = classifyTargetQaVerdict(["docs/readme.md"], { standards: "PASS" }, undefined, undefined, { targetId: "alpha" });
    assert.equal(v.path, "safe");
  });

  test("classifyTargetQaVerdict with no Target still fails closed to the heavy path (sibling shape)", () => {
    useRegistry(ffRegistry("qa2", ["alpha"]));
    const v = classifyTargetQaVerdict(["docs/readme.md"], { standards: "PASS" });
    assert.equal(v.path, "money-critical");
  });

  test("resolveCliTarget with several active Targets and an env manifest root resolves via the root for a gate CLI that opts in", () => {
    useRegistry(ffRegistry("multi", ["alpha", "beta"]));
    const root = join(dir, "multi", "alpha");
    process.env.TARGET_MANIFEST_ROOT = root;
    const cli = resolveCliTarget({ acceptEnvRoot: true });
    assert.equal(cli.ok, true);
    if (cli.ok) assert.equal(cli.workspace, root);
  });

  test("resolveCliTarget with several active Targets and an env manifest root still aborts for a caller that does not opt in (guard, reviewer-commit)", () => {
    useRegistry(ffRegistry("multi3", ["alpha", "beta"]));
    process.env.TARGET_MANIFEST_ROOT = join(dir, "multi3", "alpha");
    const cli = resolveCliTarget();
    assert.equal(cli.ok, false);
  });

  test("resolveCliTarget with several active Targets and no env root still aborts as ambiguous (sibling shape)", () => {
    useRegistry(ffRegistry("multi2", ["alpha", "beta"]));
    const cli = resolveCliTarget();
    assert.equal(cli.ok, false);
  });

  test("design-concept should-capture with an unresolvable Target takes the conservative capture", () => {
    useRegistry(ffRegistry("dc", ["alpha"]));
    const r = designConceptCli(["should-capture", "--target", "nope", "a.ts"]);
    assert.deepEqual(r, { out: "yes", code: 0 });
  });

  test("design-concept build with an unresolvable Target still exits 1 with empty output (sibling shape)", () => {
    useRegistry(ffRegistry("dc2", ["alpha"]));
    const r = designConceptCli(["build", "--target", "nope", "{}"]);
    assert.deepEqual(r, { out: "", code: 1 });
  });

  test("stripTargetFlags drops every spelling of the flags and keeps positionals in order", () => {
    assert.deepEqual(stripTargetFlags(["--repo", "x", "--target", "id", "--allow-onboarding"]), ["--repo", "x"]);
    assert.deepEqual(stripTargetFlags(["--target=id", "a", "b"]), ["a", "b"]);
  });
});
