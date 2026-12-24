/**
 * test/onboard-target.test.mts — the Target Onboarding scaffold
 * (scripts/target/onboard-target.ts). Every side effect goes through an injected
 * transport that records writes: a fake gh over an in-memory world, a recording
 * fs over a tmp dir, a fake git, runner installer and systemd. No network.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GhSyncResult } from "../src/github/exec.ts";
import { loadTargetRegistryFromText, type ResolvedTarget } from "../src/target-registry.ts";
import { REQUIRED_CI_CHECK, requiredBoardLabels, type ReadinessReport } from "../scripts/target/readiness-check.ts";
import {
  HYDRA_REPO,
  ONBOARD_STEP_IDS,
  LAND_STEP_ID,
  main,
  onboardTarget,
  promoteTarget,
  promoteRegistryEntry,
  appendRegistryEntry,
  parseOnboardArgs,
  realFs,
  type OnboardDeps,
  type OnboardFlags,
  type OnboardFs,
} from "../scripts/target/onboard-target.ts";

const REPO = "acme/widget";
const TOKEN = "AAAA-SECRET-REGISTRATION-TOKEN";
const REGISTRY = [
  "# registry",
  "targets:",
  "  - id: existing",
  "    repo: acme/existing",
  "    workspace: ~/existing",
  "    baseBranch: main",
  "    webUrl: http://localhost:3334",
  "    ciRunner: hydra-server-existing",
  "    lifecycle: active",
  "",
].join("\n");
const OUTCOMES = [
  "outcomes:",
  "  - name: widget-sales",
  "    kind: terminal",
  "    direction: up",
  "    source: file",
  "    query: metrics/widget-sales.txt",
  "    baseline: 0",
  "    target: 10",
  "",
].join("\n");

interface World {
  repoExists: boolean;
  labels: Set<string>;
  runners: { name: string; status: string }[];
  autoMerge: boolean;
  protectedBranch: boolean;
  /** HTTP status the protection read fails with; null = answers normally. */
  protectionReadFails: number | null;
  /** Contexts of an existing protection that lacks the required check; null = none. */
  foreignContexts: string[] | null;
  /** The branch is protected but carries no required_status_checks block. */
  bareProtection: boolean;
  /** A POST to the required-status-checks contexts endpoint is rejected. */
  contextsPostFails: boolean;
  registry: string;
  openPrs: Record<string, number>;
  writes: string[];
}

function freshWorld(): World {
  return {
    repoExists: true,
    labels: new Set(),
    runners: [],
    autoMerge: false,
    protectedBranch: false,
    protectionReadFails: null,
    foreignContexts: null,
    bareProtection: false,
    contextsPostFails: false,
    registry: REGISTRY,
    openPrs: {},
    writes: [],
  };
}

const okRes = (data = ""): GhSyncResult => ({ ok: true, data, stderr: "" });
const json = (v: unknown): GhSyncResult => okRes(JSON.stringify(v));
const failRes = (httpStatus: number): GhSyncResult => ({ ok: false, code: "gh-failed", stderr: `HTTP ${httpStatus}`, stdout: "", httpStatus });

let tmp: string;
let home: string;
let world: World;
let output: string[];
let runnerInstalls: { dir: string; name: string }[];
let unitInstalls: string[];
let unitRestarts: string[];
let gitCalls: string[][];
let readinessCalls: ResolvedTarget[];
let readinessOk: boolean;

function recordingFs(): OnboardFs {
  return {
    ...realFs,
    write: (p, c) => {
      world.writes.push(`fs:write ${p}`);
      realFs.write(p, c);
    },
    mkdirp: (p) => {
      world.writes.push(`fs:mkdirp ${p}`);
      realFs.mkdirp(p);
    },
  };
}

function makeDeps(): OnboardDeps {
  return {
    gh: (args, opts) => {
      const key = args.join(" ");
      output.push(key, opts?.stdin ?? "");
      if (args[0] === "repo" && args[1] === "clone") {
        world.writes.push(`gh:clone ${args[3]}`);
        fs.mkdirSync(path.join(args[3], ".git"), { recursive: true });
        return okRes();
      }
      if (args[0] === "label" && args[1] === "create") {
        world.writes.push(`gh:label ${args[2]}`);
        world.labels.add(args[2]);
        return okRes();
      }
      if (args[0] === "label") return json([...world.labels].map((name) => ({ name })));
      if (args[0] === "pr" && args[1] === "create") {
        world.writes.push(`gh:pr-create ${args[args.indexOf("--repo") + 1]} ${args[args.indexOf("--head") + 1]}`);
        return okRes("https://github.com/x/y/pull/1\n");
      }
      if (args[0] === "pr" && args[1] === "list") {
        const head = args[args.indexOf("--head") + 1];
        return json(world.openPrs[head] ? [{ number: world.openPrs[head] }] : []);
      }
      if (args[0] === "api" && args[1] === "-X") {
        world.writes.push(`gh:${args[2]} ${args[3]}`);
        if (args[2] === "POST" && args[3].endsWith("/required_status_checks/contexts")) {
          if (world.contextsPostFails) return failRes(422);
          world.protectedBranch = true;
          return okRes();
        }
        if (args[2] === "POST") return okRes(`${TOKEN}\n`);
        if (args[2] === "PATCH") world.autoMerge = true;
        if (args[2] === "PUT") world.protectedBranch = true;
        return okRes();
      }
      const p = args[1] ?? "";
      if (p.startsWith(`repos/${HYDRA_REPO}/contents/`)) {
        return json({ content: Buffer.from(world.registry).toString("base64") });
      }
      if (p === `repos/${REPO}`) return world.repoExists ? json({ allow_auto_merge: world.autoMerge, default_branch: "main" }) : failRes(404);
      if (p.includes("/protection")) {
        if (world.protectionReadFails !== null) return failRes(world.protectionReadFails);
        if (world.bareProtection) return json({});
        if (world.foreignContexts !== null && !world.protectedBranch) return json({ required_status_checks: { contexts: world.foreignContexts } });
        return world.protectedBranch ? json({ required_status_checks: { contexts: [REQUIRED_CI_CHECK] } }) : failRes(404);
      }
      if (p.includes("/actions/runners")) return json({ runners: world.runners });
      return failRes(404);
    },
    git: (args) => {
      gitCalls.push(args);
      const sub = args[0] === "-C" ? args[2] : args[0];
      if (sub === "status") {
        const dirty = world.writes.some((w) => w.startsWith("fs:write") && /\.(hydra|github)/.test(w)) && !gitCalls.some((a) => a[0] === "commit");
        return okRes(dirty ? " M .hydra/manifest.json\n" : "");
      }
      if (sub === "rev-parse") return okRes("abc\n");
      world.writes.push(`git:${args.join(" ")}`);
      if (sub === "worktree" && args[3] === "add") {
        const wt = args[args.indexOf("-B") + 2];
        fs.mkdirSync(path.join(wt, "config", "fleet"), { recursive: true });
        fs.writeFileSync(path.join(wt, "config", "fleet", "targets.yaml"), world.registry);
      }
      return okRes();
    },
    fs: recordingFs(),
    runner: {
      install: (req) => {
        world.writes.push(`runner:${req.dir}`);
        runnerInstalls.push({ dir: req.dir, name: req.name });
        world.runners.push({ name: req.name, status: "online" });
        return { ok: true };
      },
    },
    systemd: {
      install: (unit) => {
        world.writes.push(`systemd:install ${unit}`);
        unitInstalls.push(unit);
        return { ok: true };
      },
      restart: (unit) => {
        world.writes.push(`systemd:restart ${unit}`);
        unitRestarts.push(unit);
        return { ok: true };
      },
    },
    readiness: async (t) => {
      readinessCalls.push(t);
      const report: ReadinessReport = { target: t.id, ok: readinessOk, checks: [{ id: "ci", ok: readinessOk, detail: "d" }] };
      return report;
    },
    hydraRoot: path.join(tmp, "hydra-root"),
    home,
  };
}

function flagsFor(over: Partial<OnboardFlags> = {}): OnboardFlags {
  return {
    id: "widget",
    repo: REPO,
    baseBranch: "main",
    workspace: path.join(home, "widget"),
    webUrl: "http://localhost:3400",
    runnerName: "hydra-server-widget",
    visionFile: path.join(tmp, "vision.md"),
    outcomesFile: path.join(tmp, "outcomes.yaml"),
    verify: { install: "npm ci", test: "npm test", typecheck: "npm run typecheck", build: "npm run build", appSubdir: "" },
    apply: true,
    ...over,
  };
}

const status = (r: Awaited<ReturnType<typeof onboardTarget>>, id: string) => r.steps.find((s) => s.id === id);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-test-"));
  home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(tmp, "vision.md"), "# Widgets win by being small\n");
  fs.writeFileSync(path.join(tmp, "outcomes.yaml"), OUTCOMES);
  world = freshWorld();
  output = [];
  runnerInstalls = [];
  unitInstalls = [];
  unitRestarts = [];
  gitCalls = [];
  readinessCalls = [];
  readinessOk = true;
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("onboardTarget", () => {
  test("dry-run issues zero writes and prints a plan per step", async () => {
    const report = await onboardTarget(flagsFor({ apply: false }), makeDeps());
    assert.deepEqual(world.writes, []);
    assert.equal(fs.existsSync(path.join(home, "widget")), false);
    assert.deepEqual(report.steps.map((s) => s.id), [...ONBOARD_STEP_IDS]);
    assert.ok(report.steps.every((s) => s.status === "planned" || s.status === "satisfied"));
    assert.equal(report.ok, false);
  });

  test("a clean --apply run performs each step's write once and ends satisfied", async () => {
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.deepEqual(report.steps.filter((s) => s.status === "failed" || s.status === "pending"), []);
    assert.equal(report.ok, true);
    assert.equal(world.writes.filter((w) => w.startsWith("gh:clone")).length, 1);
    assert.equal(world.writes.filter((w) => w.startsWith("gh:label")).length, requiredBoardLabels().length);
    assert.equal(runnerInstalls.length, 1);
    assert.equal(runnerInstalls[0].dir, path.join(home, "actions-runner-widget"));
    assert.deepEqual(unitInstalls, ["github-actions-runner-widget.service"]);
    assert.ok(world.writes.includes("gh:PATCH repos/acme/widget"));
    assert.equal(world.writes.filter((w) => w.startsWith("gh:PUT")).length, 1);
    assert.equal(world.writes.filter((w) => w.startsWith("gh:pr-create")).length, 1);
    const ws = path.join(home, "widget");
    assert.ok(fs.existsSync(path.join(ws, ".hydra", "manifest.json")));
    assert.ok(fs.existsSync(path.join(ws, ".hydra", "direction", "vision.md")));
    assert.ok(fs.existsSync(path.join(ws, ".github", "workflows", "ci.yml")));
    assert.match(fs.readFileSync(path.join(ws, ".github", "workflows", "ci.yml"), "utf8"), new RegExp(`^  ${REQUIRED_CI_CHECK}:$`, "m"));
  });

  test("a re-run against a fully onboarded fixture issues zero writes", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    // The first run's registry PR is open; the rest of the world now stands on its own.
    world.openPrs["onboard-target/widget"] = 7;
    world.writes = [];
    gitCalls = [];
    const second = await onboardTarget(flagsFor(), makeDeps());
    assert.deepEqual(world.writes, []);
    assert.equal(second.ok, true);
    assert.ok(second.steps.every((s) => s.status === "satisfied"));
  });

  test("a half-onboarded fixture writes only for the unsatisfied steps", async () => {
    const ws = path.join(home, "widget");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    for (const l of requiredBoardLabels()) world.labels.add(l);
    world.autoMerge = true;
    world.protectedBranch = true;
    world.runners.push({ name: "hydra-server-widget", status: "online" });
    const report = await onboardTarget(flagsFor({ outcomesFile: undefined }), makeDeps());
    assert.equal(status(report, "clone")!.status, "satisfied");
    assert.equal(status(report, "board-labels")!.status, "satisfied");
    assert.equal(status(report, "runner")!.status, "satisfied");
    assert.equal(status(report, "protection")!.status, "satisfied");
    assert.equal(status(report, "manifest")!.status, "done");
    assert.equal(status(report, "registry-pr")!.status, "done");
    assert.equal(world.writes.some((w) => w.startsWith("gh:clone") || w.startsWith("gh:label") || w.startsWith("runner:") || w.startsWith("systemd:") || w.startsWith("gh:PUT") || w.startsWith("gh:PATCH")), false);
  });

  test("existing manifest, direction files and CI workflow stay byte-identical, valid or not", async () => {
    const ws = path.join(home, "widget");
    fs.mkdirSync(path.join(ws, ".hydra", "direction"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".github", "workflows"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    const files: Record<string, string> = {
      [path.join(ws, ".hydra", "manifest.json")]: "{ not json",
      [path.join(ws, ".hydra", "direction", "vision.md")]: "their own vision\n",
      [path.join(ws, ".hydra", "direction", "outcomes.yaml")]: "outcomes: []\n",
      [path.join(ws, ".github", "workflows", "ci.yml")]: "name: theirs\n",
    };
    for (const [p, c] of Object.entries(files)) fs.writeFileSync(p, c);
    const report = await onboardTarget(flagsFor(), makeDeps());
    for (const [p, c] of Object.entries(files)) assert.equal(fs.readFileSync(p, "utf8"), c);
    assert.equal(status(report, "manifest")!.code, "manifest-invalid");
    assert.equal(status(report, "direction")!.code, "outcomes-invalid");
    assert.equal(report.ok, false);
  });

  test("absent vision and outcomes files leave the direction step pending with nothing written", async () => {
    const report = await onboardTarget(flagsFor({ visionFile: undefined, outcomesFile: undefined }), makeDeps());
    const dir = status(report, "direction")!;
    assert.equal(dir.status, "pending");
    assert.equal(fs.existsSync(path.join(home, "widget", ".hydra", "direction")), false);
    assert.equal(world.writes.some((w) => w.includes("direction")), false);
  });

  test("an outcomes file declaring no outcomes is refused and not copied", async () => {
    fs.writeFileSync(path.join(tmp, "outcomes.yaml"), "outcomes: []\n");
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(status(report, "direction")!.code, "outcomes-invalid");
    assert.equal(fs.existsSync(path.join(home, "widget", ".hydra", "direction", "outcomes.yaml")), false);
  });

  test("the manifest stub is Lean with an acknowledged empty risk surface and operator verify commands", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    const m = JSON.parse(fs.readFileSync(path.join(home, "widget", ".hydra", "manifest.json"), "utf8"));
    assert.deepEqual(m.riskCritical.surface, []);
    assert.equal(m.riskCritical.acknowledgedNoRiskSurface, true);
    assert.equal(m.verify.test, "npm test");
  });

  test("missing verify commands fail the manifest step with its code and write no manifest", async () => {
    const report = await onboardTarget(flagsFor({ verify: {} }), makeDeps());
    assert.equal(status(report, "manifest")!.code, "verify-commands-missing");
    assert.equal(fs.existsSync(path.join(home, "widget", ".hydra", "manifest.json")), false);
  });

  test("a missing repo fails the first step with repo-not-found and skips the rest", async () => {
    world.repoExists = false;
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(report.steps[0].code, "repo-not-found");
    assert.ok(report.steps.slice(1).every((s) => s.status === "skipped"));
    assert.deepEqual(world.writes, []);
  });

  test("a protected base branch routes the scaffold through a Target-repo PR and reports pending", async () => {
    world.protectedBranch = true;
    const report = await onboardTarget(flagsFor(), makeDeps());
    const land = status(report, LAND_STEP_ID)!;
    assert.equal(land.status, "pending");
    assert.ok(world.writes.some((w) => w === `gh:pr-create ${REPO} hydra-onboard-scaffold`));
    assert.equal(world.writes.some((w) => w.includes("push -u origin main")), false);
  });

  test("an unprotected base branch receives the scaffold as one direct commit", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    assert.equal(gitCalls.filter((a) => a[0] === "commit").length, 1);
    assert.ok(gitCalls.some((a) => a.join(" ") === "push -u origin main"));
  });

  test("the registration token never appears in any command output or step detail", async () => {
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(JSON.stringify(report).includes(TOKEN), false);
    assert.equal(world.writes.join("\n").includes(TOKEN), false);
  });

  test("a runner install failure whose detail echoes the token is reported redacted", async () => {
    const deps = makeDeps();
    deps.runner = { install: (req) => ({ ok: false, detail: `config.sh rejected --token ${req.token}` }) };
    const report = await onboardTarget(flagsFor(), deps);
    const runner = status(report, "runner")!;
    assert.equal(runner.code, "runner-failed");
    assert.match(runner.detail, /rejected/);
    assert.equal(JSON.stringify(report).includes(TOKEN), false);
  });

  test("an online runner of the registered name is left untouched and an offline one is restarted", async () => {
    const ws = path.join(home, "widget");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    world.runners.push({ name: "hydra-server-widget", status: "offline" });
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(status(report, "runner")!.status, "done");
    assert.deepEqual(unitRestarts, ["github-actions-runner-widget.service"]);
    assert.equal(runnerInstalls.length, 0);
  });

  test("branch protection requires the check name the Readiness check exports", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    const put = output.findIndex((o) => o.includes("-X PUT"));
    assert.deepEqual(JSON.parse(output[put + 1]).required_status_checks.contexts, [REQUIRED_CI_CHECK]);
  });

  test("branch protection is the last GitHub write on the Target repo", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    const targetWrites = world.writes.filter((w) => /^gh:(clone|label|PATCH|PUT|POST)/.test(w) || w.includes(`pr-create ${REPO}`));
    assert.match(targetWrites[targetWrites.length - 1], /^gh:PUT/);
  });

  test("a colliding web port refuses with the registry error and opens no PR", async () => {
    const report = await onboardTarget(flagsFor({ webUrl: "http://localhost:3334" }), makeDeps());
    const reg = status(report, "registry-pr")!;
    assert.equal(reg.code, "registry-invalid");
    assert.match(reg.detail, /web port 3334/);
    assert.equal(world.writes.some((w) => w.startsWith(`gh:pr-create ${HYDRA_REPO}`)), false);
  });

  test("the registry PR commits an onboarding entry for the Target into the worktree's registry", async () => {
    const deps = makeDeps();
    const baseGit = deps.git;
    let committed: string | null = null;
    deps.git = (args, cwd) => {
      if (args[0] === "-C" && args[2] === "add") committed = fs.readFileSync(path.join(args[1], "config", "fleet", "targets.yaml"), "utf8");
      return baseGit(args, cwd);
    };
    await onboardTarget(flagsFor(), deps);
    assert.ok(world.writes.includes(`gh:pr-create ${HYDRA_REPO} onboard-target/widget`));
    assert.notEqual(committed, null);
    const loaded = loadTargetRegistryFromText(committed!);
    assert.ok(loaded.ok);
    if (loaded.ok) {
      const entry = loaded.targets.find((t) => t.id === "widget");
      assert.equal(entry?.lifecycle, "onboarding");
      assert.equal(entry?.repo, REPO);
      assert.equal(entry?.webUrl, "http://localhost:3400");
      assert.ok(loaded.targets.some((t) => t.id === "existing" && t.lifecycle === "active"));
    }
  });

  test("a step that throws becomes a step-crashed row and later steps still run", async () => {
    const deps = makeDeps();
    deps.runner.install = () => {
      throw new Error("boom");
    };
    const report = await onboardTarget(flagsFor(), deps);
    assert.equal(status(report, "runner")!.code, "step-crashed");
    assert.equal(report.ok, false);
    assert.ok(status(report, "registry-pr"));
  });

  test("a registry file write that throws fails registry-pr with registry-pr-failed", async () => {
    const deps = makeDeps();
    const base = deps.fs;
    deps.fs = {
      ...base,
      write: (p, c) => {
        if (p.endsWith("targets.yaml")) throw Object.assign(new Error("denied"), { code: "EACCES" });
        base.write(p, c);
      },
    };
    const report = await onboardTarget(flagsFor(), deps);
    const reg = status(report, "registry-pr")!;
    assert.equal(reg.code, "registry-pr-failed");
    assert.match(reg.detail, /cannot write the registry file: EACCES/);
    assert.equal(world.writes.some((w) => w.startsWith(`gh:pr-create ${HYDRA_REPO}`)), false);
  });

  test("a temporary worktree dir that cannot be created fails registry-pr with registry-pr-failed", async () => {
    const deps = makeDeps();
    deps.fs = {
      ...deps.fs,
      mkdtemp: () => {
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      },
    };
    const report = await onboardTarget(flagsFor(), deps);
    const reg = status(report, "registry-pr")!;
    assert.equal(reg.code, "registry-pr-failed");
    assert.match(reg.detail, /cannot create a temporary worktree dir: ENOSPC/);
  });

  test("a rejected add of the required check to existing protection fails protection with protection-failed", async () => {
    world.foreignContexts = ["lint"];
    world.contextsPostFails = true;
    const report = await onboardTarget(flagsFor(), makeDeps());
    const prot = status(report, "protection")!;
    assert.equal(prot.status, "failed");
    assert.equal(prot.code, "protection-failed");
  });

  test("a protected branch with no required status checks asks for a hand edit and writes nothing", async () => {
    world.bareProtection = true;
    const report = await onboardTarget(flagsFor(), makeDeps());
    const prot = status(report, "protection")!;
    assert.equal(prot.code, "protection-failed");
    assert.match(prot.detail, /protected without required status checks/);
    assert.equal(world.writes.some((w) => w.startsWith("gh:PUT") || w.includes("/contexts")), false);
  });

  test("a protection read that fails with a non-404 status never pushes the scaffold to the base branch", async () => {
    world.protectionReadFails = 500;
    const report = await onboardTarget(flagsFor(), makeDeps());
    const land = status(report, LAND_STEP_ID)!;
    assert.equal(land.code, "land-failed");
    assert.equal(gitCalls.some((a) => a[0] === "push"), false);
  });

  test("a protection read that fails with a non-404 status makes no protection write", async () => {
    world.protectionReadFails = 403;
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(status(report, "protection")!.code, "gh-failed");
    assert.equal(world.writes.some((w) => w.startsWith("gh:PUT") || w.startsWith("gh:POST repos/acme/widget/branches")), false);
  });

  test("existing protection lacking the required check is extended through the contexts endpoint, never replaced", async () => {
    world.foreignContexts = ["lint"];
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(status(report, "protection")!.status, "done");
    assert.equal(world.writes.some((w) => w.startsWith("gh:PUT")), false);
    const post = output.findIndex((o) => o.includes("-X POST") && o.includes("/required_status_checks/contexts"));
    assert.ok(post >= 0);
    assert.deepEqual(JSON.parse(output[post + 1]), [REQUIRED_CI_CHECK]);
  });

  test("an unprotected branch is protected with one full PUT", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    assert.equal(world.writes.filter((w) => w.startsWith("gh:PUT")).length, 1);
  });

  test("a Target with a differently named workflow gets no second ci.yml", async () => {
    const ws = path.join(home, "widget");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".github", "workflows", "build.yml"), "name: build\n");
    const report = await onboardTarget(flagsFor(), makeDeps());
    assert.equal(status(report, "ci-workflow")!.status, "satisfied");
    assert.equal(fs.existsSync(path.join(ws, ".github", "workflows", "ci.yml")), false);
  });

  test("a clean re-run with the scaffold PR still open reports the land step pending", async () => {
    world.protectedBranch = true;
    world.openPrs["hydra-onboard-scaffold"] = 7;
    const deps = makeDeps();
    const dirtyGit = deps.git;
    deps.git = (args, cwd) => (args[0] === "status" ? okRes("") : dirtyGit(args, cwd));
    const report = await onboardTarget(flagsFor(), deps);
    const land = status(report, LAND_STEP_ID)!;
    assert.equal(land.status, "pending");
    assert.match(land.detail, /#7/);
  });

  test("the script never reads or writes the allocation file", async () => {
    await onboardTarget(flagsFor(), makeDeps());
    assert.equal([...output, ...world.writes, ...gitCalls.map((a) => a.join(" "))].some((s) => s.includes("allocation.yaml")), false);
  });
});

describe("promoteTarget", () => {
  const onboardingRegistry = appendRegistryEntry(REGISTRY, {
    id: "widget", repo: REPO, workspace: "~/widget", baseBranch: "main", ciRunner: "hydra-server-widget", lifecycle: "onboarding",
  });

  test("a failing Readiness report opens nothing", async () => {
    world.registry = onboardingRegistry;
    readinessOk = false;
    const out = await promoteTarget("widget", true, makeDeps());
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.code, "readiness-failed");
    assert.deepEqual(world.writes, []);
  });

  test("a passing Readiness report opens one promotion PR flipping the lifecycle", async () => {
    world.registry = onboardingRegistry;
    const out = await promoteTarget("widget", true, makeDeps());
    assert.equal(out.ok && out.status, "opened");
    assert.equal(world.writes.filter((w) => w.startsWith(`gh:pr-create ${HYDRA_REPO}`)).length, 1);
    assert.equal(readinessCalls[0].id, "widget");
  });

  test("a dry-run promotion consults readiness and writes nothing", async () => {
    world.registry = onboardingRegistry;
    const out = await promoteTarget("widget", false, makeDeps());
    assert.equal(out.ok && out.status, "planned");
    assert.deepEqual(world.writes, []);
  });

  test("an id that is not an onboarding Target is refused", async () => {
    const out = await promoteTarget("existing", true, makeDeps());
    assert.equal(out.ok === false && out.code, "not-onboarding");
  });

  test("a Readiness check that throws yields a typed failure instead of a throw", async () => {
    world.registry = world.registry.replace("lifecycle: active", "lifecycle: onboarding");
    const deps = makeDeps();
    deps.readiness = async () => {
      throw new Error("boom");
    };
    const out = await promoteTarget("existing", true, deps);
    assert.equal(out.ok, false);
    if (out.ok === false) assert.equal(out.code, "step-crashed");
  });

  test("a promote of an unknown id still reports not-onboarding, not a crash", async () => {
    const out = await promoteTarget("nope", true, makeDeps());
    assert.equal(out.ok === false && out.code, "not-onboarding");
  });

  test("promoteRegistryEntry flips only the named entry's lifecycle", () => {
    const flipped = promoteRegistryEntry(onboardingRegistry, "widget")!;
    const loaded = loadTargetRegistryFromText(flipped);
    assert.ok(loaded.ok && loaded.targets.find((t) => t.id === "widget")!.lifecycle === "active");
    assert.equal(promoteRegistryEntry(onboardingRegistry, "existing"), null);
  });
});

describe("main", () => {
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) } };
  }

  test("exits 2 on a usage error", async () => {
    const c = io();
    assert.equal(await main(["--repo", REPO], makeDeps(), c.io), 2);
    assert.equal(await main(["--id", "w", "--bogus"], makeDeps(), c.io), 2);
  });

  test("exits 0 on a fully satisfied run, again on the idempotent re-run, and prints the remaining operator steps", async () => {
    const deps = makeDeps();
    const first = io();
    const args = [
      "--id", "widget", "--repo", REPO, "--web-url", "http://localhost:3400", "--vision-file", path.join(tmp, "vision.md"),
      "--outcomes-file", path.join(tmp, "outcomes.yaml"), "--verify-install", "npm ci", "--verify-test", "npm test",
      "--verify-typecheck", "tsc", "--verify-build", "npm run build", "--verify-app-subdir", "", "--apply",
    ];
    assert.equal(await main(args, deps, first.io), 0);
    world.openPrs["onboard-target/widget"] = 3;
    const second = io();
    assert.equal(await main(args, deps, second.io), 0);
    assert.match(second.out.join(""), /T4 allocation PR/);
  });

  test("exits 1 in dry-run while steps remain", async () => {
    const c = io();
    const code = await main(["--id", "widget", "--repo", REPO], makeDeps(), c.io);
    assert.equal(code, 1);
    assert.deepEqual(world.writes, []);
  });

  test("parseOnboardArgs derives the runner name and workspace defaults from the id and repo", () => {
    const p = parseOnboardArgs(["--id", "widget", "--repo", REPO], "/h");
    assert.ok(p.ok);
    assert.equal(p.ok && p.flags.runnerName, "hydra-server-widget");
    assert.equal(p.ok && p.flags.workspace, "/h/widget");
  });
});
