/**
 * test/target-readiness-check.test.mts — the five-point Target Readiness check
 * (scripts/target/readiness-check.ts, issue #6077). Fixture: a tmp git
 * workspace with manifest + direction docs, a tmp registry file, and a
 * recording fake gh transport. No network, no Redis.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GhSyncResult } from "../src/github/exec.ts";
import { TARGET_REGISTRY_PATH_ENV, lookupTarget, type ResolvedTarget } from "../src/target-registry.ts";
import {
  READINESS_CHECK_IDS,
  REQUIRED_CI_CHECK,
  checkReadiness,
  main,
  requiredBoardLabels,
  type ReadinessCheckId,
  type ReadinessReport,
} from "../scripts/target/readiness-check.ts";

const REPO = "acme/widget";
const RUNNER = "hydra-server-widget";

interface World {
  repo: Record<string, unknown>;
  protection: Record<string, unknown>;
  runners: Record<string, unknown>;
  labels: string[];
  /** argv prefixes (joined) that fail with this HTTP status. */
  fail: Record<string, number>;
}

function goodWorld(): World {
  return {
    repo: { archived: false, default_branch: "main", allow_auto_merge: true },
    protection: { required_status_checks: { contexts: [REQUIRED_CI_CHECK], checks: [] } },
    runners: { runners: [{ name: RUNNER, status: "online", busy: true }] },
    labels: requiredBoardLabels(),
    fail: {},
  };
}

const ok = (data: unknown): GhSyncResult => ({ ok: true, data: JSON.stringify(data), stderr: "" });
const failure = (httpStatus: number): GhSyncResult => ({
  ok: false,
  code: "gh-failed",
  stderr: `HTTP ${httpStatus}`,
  stdout: "",
  httpStatus,
});

function fakeGh(world: World, calls: string[][]) {
  return (args: string[]): GhSyncResult => {
    calls.push(args);
    const key = args.join(" ");
    for (const [needle, status] of Object.entries(world.fail)) if (key.includes(needle)) return failure(status);
    if (args[0] === "label") return ok(world.labels.map((name) => ({ name })));
    if (key.includes("/protection")) return ok(world.protection);
    if (key.includes("/actions/runners")) return ok(world.runners);
    if (args[0] === "api" && args[1] === `repos/${REPO}`) return ok(world.repo);
    return failure(404);
  };
}

let tmp: string;
let workspace: string;
let registryFile: string;
let savedRegistryEnv: string | undefined;

function git(...args: string[]): void {
  execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
}

function writeWorkspace(): void {
  fs.mkdirSync(path.join(workspace, ".hydra", "direction"), { recursive: true });
  git("init", "-q");
  git("remote", "add", "origin", `git@github.com:${REPO}.git`);
  fs.writeFileSync(
    path.join(workspace, ".hydra", "manifest.json"),
    JSON.stringify({
      version: 1,
      verify: { install: "npm ci", test: "npm test", typecheck: "npm run typecheck", build: "npm run build", appSubdir: "" },
      riskCritical: { surface: [], mutationKillFloor: 60, acknowledgedNoRiskSurface: true },
    }),
  );
  fs.writeFileSync(path.join(workspace, ".hydra", "direction", "vision.md"), "# Widget vision\n");
  fs.writeFileSync(
    path.join(workspace, ".hydra", "direction", "outcomes.yaml"),
    [
      "outcomes:",
      "  - name: widget-sales",
      "    kind: terminal",
      "    direction: up",
      "    source: file",
      "    query: metrics/widget-sales.txt",
      "    baseline: 0",
      "    target: 10",
      "",
    ].join("\n"),
  );
}

function writeRegistry(lifecycle = "onboarding"): void {
  fs.writeFileSync(
    registryFile,
    [
      "targets:",
      "  - id: widget",
      `    repo: ${REPO}`,
      `    workspace: ${workspace}`,
      "    baseBranch: main",
      `    ciRunner: ${RUNNER}`,
      `    lifecycle: ${lifecycle}`,
      "  - id: gone",
      "    repo: acme/gone",
      `    workspace: ${workspace}-gone`,
      "    baseBranch: main",
      "    ciRunner: r-gone",
      "    lifecycle: retired",
      "",
    ].join("\n"),
  );
}

function resolved(): ResolvedTarget {
  const r = lookupTarget("widget", registryFile);
  assert.equal(r.ok, true);
  return (r as { ok: true; target: ResolvedTarget }).target;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-check-test-"));
  workspace = path.join(tmp, "widget");
  fs.mkdirSync(workspace);
  registryFile = path.join(tmp, "targets.yaml");
  savedRegistryEnv = process.env[TARGET_REGISTRY_PATH_ENV];
  process.env[TARGET_REGISTRY_PATH_ENV] = registryFile;
  writeWorkspace();
  writeRegistry();
});

afterEach(() => {
  if (savedRegistryEnv === undefined) delete process.env[TARGET_REGISTRY_PATH_ENV];
  else process.env[TARGET_REGISTRY_PATH_ENV] = savedRegistryEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function failing(report: ReadinessReport): ReadinessCheckId[] {
  return report.checks.filter((c) => !c.ok).map((c) => c.id);
}

async function run(world: World): Promise<ReadinessReport> {
  return checkReadiness(resolved(), { gh: fakeGh(world, []) });
}

/** Run the CLI body with stdout/stderr collected. */
async function cli(argv: string[], world: World, calls: string[][] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { gh: fakeGh(world, calls) }, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join(""), err: err.join("") };
}

describe("readiness check — five points", () => {
  test("all-pass: every check passes in declared order and the CLI exits 0", async () => {
    const report = await run(goodWorld());
    assert.deepEqual(report.checks.map((c) => c.id), [...READINESS_CHECK_IDS]);
    assert.deepEqual(failing(report), []);
    assert.equal(report.ok, true);
    const r = await cli(["--target", "widget"], goodWorld());
    assert.equal(r.code, 0);
    assert.match(r.out, /^PASS 1 repo-and-checkout:/);
  });

  test("repo-and-checkout fails alone when the default branch differs from the registry", async () => {
    const w = goodWorld();
    w.repo = { ...w.repo, default_branch: "master" };
    assert.deepEqual(failing(await run(w)), ["repo-and-checkout"]);
    assert.equal((await cli(["--target", "widget"], w)).code, 1);
  });

  test("repo-and-checkout fails alone when the checkout's origin is another repo", async () => {
    git("remote", "set-url", "origin", "git@github.com:acme/other.git");
    assert.deepEqual(failing(await run(goodWorld())), ["repo-and-checkout"]);
  });

  test("manifest fails alone when the Target Manifest is invalid", async () => {
    fs.writeFileSync(path.join(workspace, ".hydra", "manifest.json"), "{}");
    assert.deepEqual(failing(await run(goodWorld())), ["manifest"]);
  });

  test("direction fails alone when the Target Vision is empty", async () => {
    fs.writeFileSync(path.join(workspace, ".hydra", "direction", "vision.md"), "  \n");
    assert.deepEqual(failing(await run(goodWorld())), ["direction"]);
  });

  test("direction fails alone when outcomes.yaml is absent (a missing file is not ok-empty)", async () => {
    fs.rmSync(path.join(workspace, ".hydra", "direction", "outcomes.yaml"));
    assert.deepEqual(failing(await run(goodWorld())), ["direction"]);
  });

  test("board-labels fails alone and names the missing label", async () => {
    const w = goodWorld();
    const dropped = requiredBoardLabels()[0];
    w.labels = w.labels.filter((l) => l !== dropped);
    const report = await run(w);
    assert.deepEqual(failing(report), ["board-labels"]);
    assert.match(report.checks[3].detail, new RegExp(dropped));
  });

  test("ci fails alone when the required test check is absent from branch protection", async () => {
    const w = goodWorld();
    w.protection = { required_status_checks: { contexts: ["typecheck-and-test"], checks: [] } };
    assert.deepEqual(failing(await run(w)), ["ci"]);
  });

  test("ci accepts the required check named through checks[].context", async () => {
    const w = goodWorld();
    w.protection = { required_status_checks: { contexts: [], checks: [{ context: REQUIRED_CI_CHECK }] } };
    assert.deepEqual(failing(await run(w)), []);
  });

  test("ci fails alone when auto-merge is off", async () => {
    const w = goodWorld();
    w.repo = { ...w.repo, allow_auto_merge: false };
    assert.deepEqual(failing(await run(w)), ["ci"]);
  });

  test("ci fails alone when the dedicated runner is offline, passes when merely busy", async () => {
    const w = goodWorld();
    w.runners = { runners: [{ name: RUNNER, status: "offline", busy: false }] };
    assert.deepEqual(failing(await run(w)), ["ci"]);
    w.runners = { runners: [{ name: RUNNER, status: "online", busy: true }] };
    assert.deepEqual(failing(await run(w)), []);
  });

  test("a missing checkout fails checks 1-3 with a no-checkout detail instead of skipping them", async () => {
    fs.rmSync(workspace, { recursive: true, force: true });
    const report = await run(goodWorld());
    assert.deepEqual(failing(report), ["repo-and-checkout", "manifest", "direction"]);
    assert.equal(report.checks.length, READINESS_CHECK_IDS.length);
    assert.match(report.checks[1].detail, /no checkout/);
  });
});

describe("readiness check — fail closed on unreadable gh inputs", () => {
  test("a 404 on the repo read fails repo-and-checkout and ci, naming the status", async () => {
    // Only the bare repo read fails; protection/runners/labels paths share its prefix.
    const gh = fakeGh(goodWorld(), []);
    const report = await checkReadiness(resolved(), {
      gh: (args) => (args[0] === "api" && args[1] === `repos/${REPO}` ? failure(404) : gh(args)),
    });
    assert.deepEqual(failing(report), ["repo-and-checkout", "ci"]);
    assert.match(report.checks[0].detail, /HTTP 404/);
  });

  test("a 403 on the label list fails board-labels", async () => {
    const w = goodWorld();
    w.fail["label list"] = 403;
    const report = await run(w);
    assert.deepEqual(failing(report), ["board-labels"]);
    assert.match(report.checks[3].detail, /HTTP 403/);
  });

  test("a 404 on branch protection fails ci", async () => {
    const w = goodWorld();
    w.fail["/protection"] = 404;
    const report = await run(w);
    assert.deepEqual(failing(report), ["ci"]);
    assert.match(report.checks[4].detail, /HTTP 404/);
  });

  test("a 403 on the runners read fails ci", async () => {
    const w = goodWorld();
    w.fail["/actions/runners"] = 403;
    const report = await run(w);
    assert.deepEqual(failing(report), ["ci"]);
    assert.match(report.checks[4].detail, /HTTP 403/);
  });
});

describe("readiness check — CLI registry handling", () => {
  test("missing --target exits 2", async () => {
    const r = await cli([], goodWorld());
    assert.equal(r.code, 2);
    assert.match(r.err, /--target/);
  });

  test("a retired id exits 2 printing the registry code", async () => {
    const r = await cli(["--target", "gone"], goodWorld());
    assert.equal(r.code, 2);
    assert.match(r.err, /retired-target/);
  });

  test("an unknown id exits 2 printing the registry code", async () => {
    const r = await cli(["--target", "nope"], goodWorld());
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown-target/);
  });

  test("an unreadable registry exits 2 printing the registry code", async () => {
    process.env[TARGET_REGISTRY_PATH_ENV] = path.join(tmp, "absent.yaml");
    const r = await cli(["--target", "widget"], goodWorld());
    assert.equal(r.code, 2);
    assert.match(r.err, /registry-unreadable/);
  });

  test("--json prints the report as one JSON object", async () => {
    const r = await cli(["--target", "widget", "--json"], goodWorld());
    const parsed = JSON.parse(r.out) as ReadinessReport;
    assert.equal(parsed.target, "widget");
    assert.equal(parsed.checks.length, READINESS_CHECK_IDS.length);
  });
});

describe("readiness check — read-only", () => {
  function snapshot(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const name of fs.readdirSync(d).sort()) {
        const p = path.join(d, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else out[p] = `${st.mtimeMs}:${st.size}:${fs.readFileSync(p).toString("base64")}`;
      }
    };
    walk(dir);
    return out;
  }

  const WRITE_FLAGS = new Set(["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"]);

  test("every gh argv is a read shape and the workspace and registry are byte-identical after all-pass and all-fail runs", async () => {
    const before = { ws: snapshot(workspace), reg: snapshot(tmp) };
    const calls: string[][] = [];
    await cli(["--target", "widget"], goodWorld(), calls);
    const broken = goodWorld();
    broken.repo = { archived: true, default_branch: "x", allow_auto_merge: false };
    broken.labels = [];
    broken.protection = {};
    broken.runners = { runners: [] };
    await cli(["--target", "widget"], broken, calls);
    assert.ok(calls.length > 0);
    for (const argv of calls) {
      const isLabelList = argv[0] === "label" && argv[1] === "list";
      assert.ok(argv[0] === "api" || isLabelList, `non-read gh verb: ${argv.join(" ")}`);
      assert.equal(argv.filter((a) => WRITE_FLAGS.has(a)).length, 0, `write flag in: ${argv.join(" ")}`);
    }
    assert.deepEqual(snapshot(workspace), before.ws);
    assert.deepEqual(snapshot(tmp), before.reg);
  });
});
