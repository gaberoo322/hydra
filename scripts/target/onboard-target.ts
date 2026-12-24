#!/usr/bin/env -S npx tsx
/**
 * onboard-target — the operator-invoked Target Onboarding scaffold (ADR-0048
 * Decision 2, issue #6078).
 *
 *   npx tsx scripts/target/onboard-target.ts --id <id> --repo <owner/name> [flags]            # dry run
 *   npx tsx scripts/target/onboard-target.ts --id <id> --repo <owner/name> [flags] --apply
 *   npx tsx scripts/target/onboard-target.ts --id <id> --promote [--apply]
 *
 * The operator creates the repo and supplies secrets (ADR-0005); this script does
 * the rest: eight idempotent ensure-steps (clone, manifest, direction, CI
 * workflow, board labels, runner, auto-merge + branch protection, registry PR),
 * each a probe followed by an act only when the probe is unsatisfied. Dry-run is
 * the default: without `--apply` it issues no write of any kind. Re-running is
 * the recovery path for a half-onboarded Target; no resume state is stored.
 *
 * Target-owned content is never overwritten (an existing manifest, direction
 * file or CI workflow is left byte-identical) and Vision / Outcomes are never
 * invented: they are copied from operator-supplied files only.
 *
 * `--promote` opens the `onboarding` -> `active` registry PR, and only when the
 * Readiness check (scripts/target/readiness-check.ts) passes. The allocation
 * share is set by the operator in a T4 allocation PR; this script never reads or
 * writes `config/fleet/allocation.yaml`.
 *
 * Step logic returns result objects and never throws (STD-VERIFY-NEVER-THROW).
 * Exit 0 = every step satisfied, 1 = any step failed, pending or (dry-run) still
 * to do, 2 = usage error.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ghExecSync, gitBin, isGhSyncFailure, type GhSyncOptions, type GhSyncResult } from "../../src/github/exec.ts";
import { DEFAULT_GITHUB_REPO } from "../../src/github/repo-handle.ts";
import { DEFAULT_LABEL_LIMIT } from "../../src/github/labels.ts";
import { loadOutcomes } from "../../src/outcomes.ts";
import { TargetEntrySchema, type TargetEntry } from "../../src/schemas/target-registry.ts";
import { TargetManifestSchema } from "../../src/schemas/target-manifest.ts";
import { DIRECTION_DIR } from "../../src/target/direction.ts";
import { loadTargetRegistryFromText, resolveEntry, type ResolvedTarget } from "../../src/target-registry.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";
import {
  REQUIRED_CI_CHECK,
  checkReadiness,
  renderReport,
  requiredBoardLabels,
  requiredCheckContexts,
  type ReadinessReport,
} from "./readiness-check.ts";

/** The orchestrator repo that holds the Target Registry. */
export const HYDRA_REPO = DEFAULT_GITHUB_REPO;
export const HYDRA_BASE_BRANCH = "master";
export const REGISTRY_REL_PATH = "config/fleet/targets.yaml";

/** Pinned GitHub Actions runner build; the download is SHA256-verified before extraction. */
export const RUNNER_VERSION = "2.338.2";
export const RUNNER_SHA256 = "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40";
export const RUNNER_URL = `https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz`;

/** The eight ensure-steps, in the order they run and print. */
export const ONBOARD_STEP_IDS = [
  "clone",
  "manifest",
  "direction",
  "ci-workflow",
  "board-labels",
  "runner",
  "protection",
  "registry-pr",
] as const;
export type OnboardStepId = (typeof ONBOARD_STEP_IDS)[number];

/** Scaffold files reach the Target repo through this extra row (not one of the eight probes). */
export const LAND_STEP_ID = "land-scaffold";

export type StepStatus = "satisfied" | "done" | "planned" | "pending" | "failed" | "skipped";

export interface StepResult {
  id: OnboardStepId | typeof LAND_STEP_ID;
  status: StepStatus;
  detail: string;
  /** Machine-readable discriminator on `failed` rows; callers branch on this, never on `detail`. */
  code?: OnboardFailureCode;
}

export type OnboardFailureCode =
  | "repo-not-found"
  | "gh-failed"
  | "git-failed"
  | "clone-failed"
  | "manifest-invalid"
  | "verify-commands-missing"
  | "outcomes-invalid"
  | "write-failed"
  | "label-create-failed"
  | "runner-failed"
  | "protection-failed"
  | "registry-invalid"
  | "registry-unreadable"
  | "registry-pr-failed"
  | "land-failed"
  | "not-onboarding"
  | "readiness-failed"
  | "step-crashed";

export interface VerifyFlags {
  install?: string;
  test?: string;
  typecheck?: string;
  build?: string;
  lint?: string;
  appSubdir?: string;
}

export interface OnboardFlags {
  id: string;
  repo: string;
  baseBranch: string;
  /** Absolute checkout path. */
  workspace: string;
  webUrl?: string;
  runnerName: string;
  visionFile?: string;
  outcomesFile?: string;
  verify: VerifyFlags;
  apply: boolean;
}

/** The one filesystem transport; every scaffold write goes through it. */
export interface OnboardFs {
  exists(path: string): boolean;
  /** File names directly under a directory; empty when it is absent. */
  list(path: string): string[];
  read(path: string): string | null;
  write(path: string, content: string): void;
  mkdirp(path: string): void;
  mkdtemp(prefix: string): string;
}

export type GitResult = GhSyncResult;
export type GhTransport = (args: string[], opts?: GhSyncOptions) => GhSyncResult;
export type GitTransport = (args: string[], cwd?: string) => GitResult;

export interface RunnerInstall {
  dir: string;
  repo: string;
  name: string;
  token: string;
}

/** Downloads, verifies and registers the runner. The token is handed only to its config command. */
export interface RunnerProvisioner {
  install(req: RunnerInstall): { ok: true } | { ok: false; detail: string };
}

export interface SystemdTransport {
  /** Write the user-scope unit, reload, enable and start it. */
  install(unit: string, content: string): { ok: true } | { ok: false; detail: string };
  restart(unit: string): { ok: true } | { ok: false; detail: string };
}

export interface OnboardDeps {
  gh: GhTransport;
  git: GitTransport;
  fs: OnboardFs;
  runner: RunnerProvisioner;
  systemd: SystemdTransport;
  readiness: (target: ResolvedTarget) => Promise<ReadinessReport>;
  /** Root of the orchestrator checkout the registry PR worktree hangs off. */
  hydraRoot: string;
  home: string;
}

interface Ctx {
  flags: OnboardFlags;
  deps: OnboardDeps;
}

const ok = (id: StepResult["id"], status: StepStatus, detail: string): StepResult => ({ id, status, detail });
const fail = (id: StepResult["id"], code: OnboardFailureCode, detail: string): StepResult => ({
  id,
  status: "failed",
  code,
  detail,
});

function ghDetail(r: Extract<GhSyncResult, { ok: false }>): string {
  return r.httpStatus !== null ? `${r.code} (HTTP ${r.httpStatus})` : r.code;
}

function ghJson(gh: GhTransport, args: string[]): { ok: true; value: any } | { ok: false; detail: string; httpStatus: number | null } {
  const r = gh(args);
  if (isGhSyncFailure(r)) return { ok: false, detail: ghDetail(r), httpStatus: r.httpStatus };
  try {
    return { ok: true, value: JSON.parse(r.data) };
  } catch {
    /* intentional: folded into the failure result returned here */
    return { ok: false, detail: "gh-malformed-json", httpStatus: null };
  }
}

/**
 * Read a branch's protection. Only an HTTP 404 means "unprotected"; any other
 * failure (403, 5xx, rate limit) is "error" so callers never act on a guess.
 */
type ProtectionProbe = { kind: "unprotected" } | { kind: "protected"; value: any } | { kind: "error"; detail: string };

function probeProtection(gh: GhTransport, repo: string, branch: string): ProtectionProbe {
  const prot = ghJson(gh, ["api", `repos/${repo}/branches/${branch}/protection`]);
  if (prot.ok === true) return { kind: "protected", value: prot.value };
  return prot.httpStatus === 404 ? { kind: "unprotected" } : { kind: "error", detail: prot.detail };
}

// ---------------------------------------------------------------------------
// Step 1 — clone
// ---------------------------------------------------------------------------

async function stepClone(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const repo = ghJson(deps.gh, ["api", `repos/${flags.repo}`]);
  if (repo.ok === false) {
    return repo.httpStatus === 404
      ? fail("clone", "repo-not-found", `${flags.repo} does not exist; the operator creates the repo first (ADR-0005)`)
      : fail("clone", "gh-failed", `repo unreadable: ${repo.detail}`);
  }
  if (deps.fs.exists(join(flags.workspace, ".git"))) {
    return ok("clone", "satisfied", `checkout at ${flags.workspace}`);
  }
  if (!flags.apply) return ok("clone", "planned", `would clone ${flags.repo} to ${flags.workspace}`);
  const cloned = deps.gh(["repo", "clone", flags.repo, flags.workspace]);
  if (isGhSyncFailure(cloned)) return fail("clone", "clone-failed", `clone failed: ${ghDetail(cloned)}`);
  return ok("clone", "done", `cloned ${flags.repo} to ${flags.workspace}`);
}

// ---------------------------------------------------------------------------
// Step 2 — manifest
// ---------------------------------------------------------------------------

const MANIFEST_REL = join(".hydra", "manifest.json");

function manifestVerifyFromFlags(v: VerifyFlags): { ok: true; verify: Record<string, string> } | { ok: false; missing: string[] } {
  const missing = (["install", "test", "typecheck", "build"] as const).filter((k) => !v[k]).map((k) => `--verify-${k}`);
  if (v.appSubdir === undefined) missing.push("--verify-app-subdir");
  if (missing.length > 0) return { ok: false, missing };
  const verify: Record<string, string> = {
    install: v.install!,
    test: v.test!,
    typecheck: v.typecheck!,
    build: v.build!,
    appSubdir: v.appSubdir!,
  };
  if (v.lint) verify.lint = v.lint;
  return { ok: true, verify };
}

/** The Lean Target manifest object for the supplied verify commands: empty risk surface, acknowledged. */
export function buildLeanManifest(verify: Record<string, string>): Record<string, unknown> {
  return {
    version: 1,
    verify,
    riskCritical: { surface: [], mutationKillFloor: 0, acknowledgedNoRiskSurface: true },
  };
}

async function stepManifest(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const path = join(flags.workspace, MANIFEST_REL);
  const existing = deps.fs.read(path);
  if (existing !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      /* intentional: reported as the failed step's detail; the file is never repaired */
      return fail("manifest", "manifest-invalid", `${MANIFEST_REL} is not valid JSON (left untouched)`);
    }
    const checked = TargetManifestSchema.safeParse(parsed);
    return checked.success
      ? ok("manifest", "satisfied", `${MANIFEST_REL} present and valid`)
      : fail("manifest", "manifest-invalid", `${MANIFEST_REL} fails the schema (left untouched)`);
  }
  const built = manifestVerifyFromFlags(flags.verify);
  if (built.ok === false) {
    return fail("manifest", "verify-commands-missing", `no verify commands are guessed; supply ${built.missing.join(", ")}`);
  }
  const manifest = buildLeanManifest(built.verify);
  const checked = TargetManifestSchema.safeParse(manifest);
  if (!checked.success) return fail("manifest", "manifest-invalid", "built manifest fails the schema");
  if (!flags.apply) return ok("manifest", "planned", `would write a Lean ${MANIFEST_REL}`);
  try {
    deps.fs.mkdirp(join(flags.workspace, ".hydra"));
    deps.fs.write(path, JSON.stringify(manifest, null, 2) + "\n");
  } catch (err: any) {
    /* intentional: reported as the failed step's detail */
    return fail("manifest", "write-failed", `cannot write ${MANIFEST_REL}: ${err?.code ?? "error"}`);
  }
  return ok("manifest", "done", `wrote a Lean ${MANIFEST_REL}`);
}

// ---------------------------------------------------------------------------
// Step 3 — direction (Vision and Outcomes, copied from operator-supplied files)
// ---------------------------------------------------------------------------

async function stepDirection(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const dir = join(flags.workspace, DIRECTION_DIR);
  const parts: string[] = [];
  let status = "satisfied" as StepStatus;
  const worsen = (s: StepStatus) => {
    const rank: Record<string, number> = { satisfied: 0, done: 1, planned: 2, pending: 3, failed: 4 };
    if (rank[s] > rank[status]) status = s;
  };
  let code: OnboardFailureCode | undefined;

  // vision.md
  const visionPath = join(dir, "vision.md");
  const vision = deps.fs.read(visionPath);
  if (vision !== null && vision.trim() !== "") parts.push("vision.md present");
  else if (!flags.visionFile) {
    worsen("pending");
    parts.push("vision.md missing: supply --vision-file");
  } else {
    const src = deps.fs.read(flags.visionFile);
    if (src === null || src.trim() === "") {
      worsen("failed");
      code = "write-failed";
      parts.push(`--vision-file ${flags.visionFile} unreadable or empty`);
    } else if (!flags.apply) {
      worsen("planned");
      parts.push("would copy vision.md");
    } else {
      try {
        deps.fs.mkdirp(dir);
        deps.fs.write(visionPath, src);
        worsen("done");
        parts.push("copied vision.md");
      } catch (err: any) {
        /* intentional: reported as the failed step's detail */
        worsen("failed");
        code = "write-failed";
        parts.push(`cannot write vision.md: ${err?.code ?? "error"}`);
      }
    }
  }

  // outcomes.yaml
  const outcomesPath = join(dir, "outcomes.yaml");
  if (deps.fs.exists(outcomesPath)) {
    const loaded = await loadOutcomes(outcomesPath);
    if (loaded.ok === false || loaded.outcomes.length === 0) {
      worsen("failed");
      code = "outcomes-invalid";
      parts.push("outcomes.yaml present but invalid (left untouched)");
    } else parts.push("outcomes.yaml present");
  } else if (!flags.outcomesFile) {
    worsen("pending");
    parts.push("outcomes.yaml missing: supply --outcomes-file");
  } else {
    const loaded = await loadOutcomes(flags.outcomesFile);
    const src = deps.fs.read(flags.outcomesFile);
    if (loaded.ok === false || loaded.outcomes.length === 0 || src === null) {
      worsen("failed");
      code = "outcomes-invalid";
      parts.push("--outcomes-file is invalid or declares no outcomes");
    } else if (!flags.apply) {
      worsen("planned");
      parts.push("would copy outcomes.yaml");
    } else {
      try {
        deps.fs.mkdirp(dir);
        deps.fs.write(outcomesPath, src);
        worsen("done");
        parts.push("copied outcomes.yaml");
      } catch (err: any) {
        /* intentional: reported as the failed step's detail */
        worsen("failed");
        code = "write-failed";
        parts.push(`cannot write outcomes.yaml: ${err?.code ?? "error"}`);
      }
    }
  }
  const result = ok("direction", status, parts.join("; "));
  if (status === "failed" && code) result.code = code;
  return result;
}

// ---------------------------------------------------------------------------
// Step 4 — CI workflow
// ---------------------------------------------------------------------------

const WORKFLOWS_REL = join(".github", "workflows");

function hasWorkflow(c: Ctx): boolean {
  // The probe is the CI file itself: any *.yml/*.yaml under .github/workflows counts.
  const { fs } = c.deps;
  return fs.list(join(c.flags.workspace, WORKFLOWS_REL)).some((n) => /\.ya?ml$/.test(n));
}

/** The CI workflow text: one job named after the required check, running the manifest's verify commands. */
export function renderCiWorkflow(baseBranch: string, verify: Record<string, string>): string {
  const wd = verify.appSubdir ? `        working-directory: ${verify.appSubdir}\n` : "";
  const run = (name: string, cmd: string) => `      - name: ${name}\n${wd}        run: |\n          ${cmd}\n`;
  const steps = [run("Install", verify.install), ...(verify.lint ? [run("Lint", verify.lint)] : []),
    run("Typecheck", verify.typecheck), run("Test", verify.test), run("Build", verify.build)].join("");
  return `name: CI
on:
  pull_request:
  push:
    branches: [${baseBranch}]
jobs:
  ${REQUIRED_CI_CHECK}:
    name: ${REQUIRED_CI_CHECK}
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v4
${steps}`;
}

async function stepCiWorkflow(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  if (hasWorkflow(c)) return ok("ci-workflow", "satisfied", "a CI workflow exists (left untouched)");
  let verify: Record<string, string> | null = null;
  const existing = deps.fs.read(join(flags.workspace, MANIFEST_REL));
  if (existing !== null) {
    try {
      const m = TargetManifestSchema.safeParse(JSON.parse(existing));
      if (m.success) verify = m.data.verify as Record<string, string>;
    } catch {
      /* intentional: an unreadable manifest falls through to the flag source below */
    }
  }
  if (verify === null) {
    const built = manifestVerifyFromFlags(flags.verify);
    if (built.ok) verify = built.verify;
  }
  if (verify === null) return ok("ci-workflow", "pending", "no verify commands to build the CI job from: supply the --verify-* flags");
  if (!flags.apply) return ok("ci-workflow", "planned", `would write ${join(WORKFLOWS_REL, "ci.yml")}`);
  try {
    deps.fs.mkdirp(join(flags.workspace, WORKFLOWS_REL));
    deps.fs.write(join(flags.workspace, WORKFLOWS_REL, "ci.yml"), renderCiWorkflow(flags.baseBranch, verify));
  } catch (err: any) {
    /* intentional: reported as the failed step's detail */
    return fail("ci-workflow", "write-failed", `cannot write ci.yml: ${err?.code ?? "error"}`);
  }
  return ok("ci-workflow", "done", `wrote ${join(WORKFLOWS_REL, "ci.yml")}`);
}

// ---------------------------------------------------------------------------
// Landing the scaffold files on the Target repo
// ---------------------------------------------------------------------------

async function landScaffold(c: Ctx): Promise<StepResult | null> {
  const { flags, deps } = c;
  const ws = flags.workspace;
  const branch = "hydra-onboard-scaffold";
  const open = ghJson(deps.gh, ["pr", "list", "--repo", flags.repo, "--head", branch, "--state", "open", "--json", "number"]);
  if (open.ok && Array.isArray(open.value) && open.value.length > 0) {
    return ok(LAND_STEP_ID, "pending", `scaffold PR #${open.value[0].number} is open on ${flags.repo}; merge it`);
  }
  const status = deps.git(["status", "--porcelain", "--", ".hydra", ".github"], ws);
  if (isGhSyncFailure(status)) return fail(LAND_STEP_ID, "git-failed", "git status failed");
  if (status.data.trim() === "") return null;
  const protection = probeProtection(deps.gh, flags.repo, flags.baseBranch);
  if (protection.kind === "error") return fail(LAND_STEP_ID, "land-failed", `cannot tell whether ${flags.baseBranch} is protected: ${protection.detail}`);
  const hasHead = !isGhSyncFailure(deps.git(["rev-parse", "--verify", "-q", "HEAD"], ws));
  const gitSteps = (branch: string, createBranch: boolean): GitResult | null => {
    const steps: string[][] = [
      createBranch || !hasHead ? ["checkout", "-B", branch] : ["checkout", branch],
      ["add", "--", ".hydra", ".github"],
      ["commit", "-m", "chore: onboard Target scaffold (Hydra Target Onboarding)"],
      ["push", "-u", "origin", branch],
    ];
    for (const s of steps) {
      const r = deps.git(s, ws);
      if (isGhSyncFailure(r)) return r;
    }
    return null;
  };
  if (protection.kind === "unprotected") {
    const failed = gitSteps(flags.baseBranch, false);
    if (failed) return fail(LAND_STEP_ID, "land-failed", `committing the scaffold to ${flags.baseBranch} failed: ${ghDetail(failed as any)}`);
    return ok(LAND_STEP_ID, "done", `committed the scaffold directly to ${flags.baseBranch}`);
  }
  const failed = gitSteps(branch, true);
  if (failed) return fail(LAND_STEP_ID, "land-failed", `pushing the scaffold branch failed: ${ghDetail(failed as any)}`);
  const pr = deps.gh([
    "pr", "create", "--repo", flags.repo, "--base", flags.baseBranch, "--head", branch,
    "--title", "chore: onboard Target scaffold", "--body", "Scaffold files written by Hydra Target Onboarding.",
  ]);
  if (isGhSyncFailure(pr)) return fail(LAND_STEP_ID, "land-failed", `scaffold PR failed: ${ghDetail(pr)}`);
  return ok(LAND_STEP_ID, "pending", `base branch is protected; scaffold PR opened (${pr.data.trim()}); merge it`);
}

// ---------------------------------------------------------------------------
// Step 5 — board labels
// ---------------------------------------------------------------------------

async function stepBoardLabels(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const read = ghJson(deps.gh, ["label", "list", "--repo", flags.repo, "--json", "name", "--limit", String(DEFAULT_LABEL_LIMIT)]);
  if (read.ok === false) return fail("board-labels", "gh-failed", `label list unreadable: ${read.detail}`);
  const have = new Set<string>(Array.isArray(read.value) ? read.value.map((l: any) => l?.name) : []);
  const missing = requiredBoardLabels().filter((l) => !have.has(l));
  if (missing.length === 0) return ok("board-labels", "satisfied", "board carries the full label set");
  if (!flags.apply) return ok("board-labels", "planned", `would create ${missing.length} labels: ${missing.join(", ")}`);
  for (const l of missing) {
    const r = deps.gh(["label", "create", l, "--repo", flags.repo]);
    if (isGhSyncFailure(r)) return fail("board-labels", "label-create-failed", `cannot create label '${l}': ${ghDetail(r)}`);
  }
  return ok("board-labels", "done", `created ${missing.length} labels`);
}

// ---------------------------------------------------------------------------
// Step 6 — runner
// ---------------------------------------------------------------------------

/** `~/actions-runner-<id>` — the runner directory for a Target id. */
export function runnerDir(home: string, id: string): string {
  return join(home, `actions-runner-${id}`);
}

/** The user-scope systemd unit name for a Target's runner. */
export function runnerUnit(id: string): string {
  return `github-actions-runner-${id}.service`;
}

/** The unit text, in the shape the existing runner units use. */
export function renderRunnerUnit(id: string, dir: string, home: string): string {
  return `[Unit]
Description=GitHub Actions Self-Hosted Runner (${id})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${dir}
ExecStart=${dir}/run.sh
Restart=on-failure
RestartSec=5
Environment=PATH=${home}/.npm-global/bin:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=HOME=${home}
KillSignal=SIGTERM

[Install]
WantedBy=default.target
`;
}

async function stepRunner(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const runners = ghJson(deps.gh, ["api", `repos/${flags.repo}/actions/runners?per_page=100`]);
  if (runners.ok === false) return fail("runner", "gh-failed", `runners unreadable: ${runners.detail}`);
  const list: any[] = Array.isArray(runners.value?.runners) ? runners.value.runners : [];
  const found = list.find((r) => r?.name === flags.runnerName);
  const unit = runnerUnit(flags.id);
  if (found && found.status === "online") return ok("runner", "satisfied", `runner '${flags.runnerName}' online`);
  if (found) {
    if (!flags.apply) return ok("runner", "planned", `would restart ${unit} (runner '${flags.runnerName}' is ${found.status})`);
    const r = deps.systemd.restart(unit);
    return r.ok === false ? fail("runner", "runner-failed", `restart failed: ${r.detail}`) : ok("runner", "done", `restarted ${unit}`);
  }
  const dir = runnerDir(deps.home, flags.id);
  if (!flags.apply) return ok("runner", "planned", `would install and register '${flags.runnerName}' at ${dir}`);
  const minted = deps.gh(["api", "-X", "POST", `repos/${flags.repo}/actions/runners/registration-token`, "--jq", ".token"]);
  if (isGhSyncFailure(minted)) return fail("runner", "runner-failed", `registration token unavailable: ${ghDetail(minted)}`);
  const token = minted.data.trim();
  const redact = (s: string) => (token ? s.split(token).join("***") : s);
  const installed = deps.runner.install({ dir, repo: flags.repo, name: flags.runnerName, token });
  if (installed.ok === false) return fail("runner", "runner-failed", redact(installed.detail));
  const unitRes = deps.systemd.install(unit, renderRunnerUnit(flags.id, dir, deps.home));
  if (unitRes.ok === false) return fail("runner", "runner-failed", redact(unitRes.detail));
  return ok("runner", "done", `registered '${flags.runnerName}' at ${dir}, unit ${unit} enabled`);
}

// ---------------------------------------------------------------------------
// Step 7 — auto-merge + branch protection (the last GitHub write on the Target repo)
// ---------------------------------------------------------------------------

async function stepProtection(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const repo = ghJson(deps.gh, ["api", `repos/${flags.repo}`]);
  if (repo.ok === false) return fail("protection", "gh-failed", `repo unreadable: ${repo.detail}`);
  const autoOn = repo.value?.allow_auto_merge === true;
  const prot = probeProtection(deps.gh, flags.repo, flags.baseBranch);
  if (prot.kind === "error") return fail("protection", "gh-failed", `branch protection unreadable: ${prot.detail}`);
  const protOn = prot.kind === "protected" && requiredCheckContexts(prot.value).includes(REQUIRED_CI_CHECK);
  // Existing protection is Target-owned: add only our check to it, never replace it.
  const extend = prot.kind === "protected" && !protOn;
  if (extend && !prot.value?.required_status_checks) {
    return fail("protection", "protection-failed", `${flags.baseBranch} is protected without required status checks; add '${REQUIRED_CI_CHECK}' by hand`);
  }
  if (autoOn && protOn) return ok("protection", "satisfied", `auto-merge on, '${REQUIRED_CI_CHECK}' required on ${flags.baseBranch}`);
  if (!flags.apply) {
    const todo = [autoOn ? null : "enable auto-merge", protOn ? null : `protect ${flags.baseBranch} requiring '${REQUIRED_CI_CHECK}'`].filter(Boolean);
    return ok("protection", "planned", `would ${todo.join(" and ")}`);
  }
  if (!autoOn) {
    const r = deps.gh(["api", "-X", "PATCH", `repos/${flags.repo}`, "-F", "allow_auto_merge=true"]);
    if (isGhSyncFailure(r)) return fail("protection", "protection-failed", `enabling auto-merge failed: ${ghDetail(r)}`);
  }
  if (!protOn) {
    const r = extend
      ? deps.gh(["api", "-X", "POST", `repos/${flags.repo}/branches/${flags.baseBranch}/protection/required_status_checks/contexts`, "--input", "-"], { stdin: JSON.stringify([REQUIRED_CI_CHECK]) })
      : deps.gh(["api", "-X", "PUT", `repos/${flags.repo}/branches/${flags.baseBranch}/protection`, "--input", "-"], {
          stdin: JSON.stringify({
            required_status_checks: { strict: false, contexts: [REQUIRED_CI_CHECK] },
            enforce_admins: false,
            required_pull_request_reviews: null,
            restrictions: null,
          }),
        });
    if (isGhSyncFailure(r)) return fail("protection", "protection-failed", `branch protection failed: ${ghDetail(r)}`);
  }
  return ok("protection", "done", `auto-merge on, '${REQUIRED_CI_CHECK}' required on ${flags.baseBranch}`);
}

// ---------------------------------------------------------------------------
// Step 8 — registry PR
// ---------------------------------------------------------------------------

/** `~/rel` for a path under home, else the absolute path. */
function workspaceForRegistry(workspace: string, home: string): string {
  return workspace.startsWith(home + "/") ? `~/${workspace.slice(home.length + 1)}` : workspace;
}

/** The registry entry as the file's existing text style. */
export function renderRegistryEntry(entry: TargetEntry): string {
  const lines = [
    `  - id: ${entry.id}`,
    `    repo: ${entry.repo}`,
    `    workspace: ${entry.workspace}`,
    `    baseBranch: ${entry.baseBranch}`,
  ];
  if (entry.webUrl !== undefined) lines.push(`    webUrl: ${entry.webUrl}`);
  lines.push(`    ciRunner: ${entry.ciRunner}`, `    lifecycle: ${entry.lifecycle}`);
  return lines.join("\n") + "\n";
}

/** Append an entry in the file's existing text style (comments survive; there is no YAML serializer). */
export function appendRegistryEntry(text: string, entry: TargetEntry): string {
  return (text.endsWith("\n") ? text : text + "\n") + renderRegistryEntry(entry);
}

/** Flip one entry's `lifecycle: onboarding` to `active`; null when the entry or that line is absent. */
export function promoteRegistryEntry(text: string, id: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^\\s*-\\s+id:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`).test(l));
  if (start === -1) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*-\s+id:/.test(lines[i])) return null;
    if (/^\s+lifecycle:\s*onboarding\s*$/.test(lines[i])) {
      lines[i] = lines[i].replace("onboarding", "active");
      return lines.join("\n");
    }
  }
  return null;
}

/** The registry text on origin/master, read through gh (no checkout, no write). */
function readMasterRegistry(gh: GhTransport): { ok: true; text: string } | { ok: false; detail: string } {
  const r = ghJson(gh, ["api", `repos/${HYDRA_REPO}/contents/${REGISTRY_REL_PATH}?ref=${HYDRA_BASE_BRANCH}`]);
  if (r.ok === false) return { ok: false, detail: r.detail };
  try {
    return { ok: true, text: Buffer.from(String(r.value?.content ?? ""), "base64").toString("utf8") };
  } catch {
    /* intentional: folded into the failure result returned here */
    return { ok: false, detail: "undecodable registry content" };
  }
}

/** Open a registry PR from a fresh temporary worktree of origin/master. Never touches the main checkout. */
function openRegistryPr(
  deps: OnboardDeps,
  branch: string,
  edit: (current: string) => string,
  title: string,
  body: string,
): { ok: true; url: string } | { ok: false; detail: string } {
  const root = deps.hydraRoot;
  const fetched = deps.git(["-C", root, "fetch", "origin", HYDRA_BASE_BRANCH]);
  if (isGhSyncFailure(fetched)) return { ok: false, detail: "git fetch origin failed" };
  let wt: string;
  try {
    wt = deps.fs.mkdtemp(join(os.tmpdir(), "onboard-registry-"));
  } catch (err: any) {
    /* intentional: reported as the failed step's detail */
    return { ok: false, detail: `cannot create a temporary worktree dir: ${err?.code ?? "error"}` };
  }
  let result: { ok: true; url: string } | { ok: false; detail: string };
  try {
    const added = deps.git(["-C", root, "worktree", "add", "-f", "-B", branch, wt, `origin/${HYDRA_BASE_BRANCH}`]);
    if (isGhSyncFailure(added)) return { ok: false, detail: "git worktree add failed" };
    const file = join(wt, REGISTRY_REL_PATH);
    const current = deps.fs.read(file);
    if (current === null) result = { ok: false, detail: "registry missing in the worktree" };
    else {
      try {
        deps.fs.write(file, edit(current));
      } catch (err: any) {
        /* intentional: reported as the failed step's detail */
        return { ok: false, detail: `cannot write the registry file: ${err?.code ?? "error"}` };
      }
      const steps: string[][] = [
        ["-C", wt, "add", "--", REGISTRY_REL_PATH],
        ["-C", wt, "commit", "-m", title],
        ["-C", wt, "push", "-u", "origin", branch],
      ];
      let failed: string | null = null;
      for (const s of steps) {
        if (isGhSyncFailure(deps.git(s))) {
          failed = `git ${s[2]} failed`;
          break;
        }
      }
      if (failed) result = { ok: false, detail: failed };
      else {
        const pr = deps.gh(["pr", "create", "--repo", HYDRA_REPO, "--base", HYDRA_BASE_BRANCH, "--head", branch, "--title", title, "--body", body]);
        result = isGhSyncFailure(pr) ? { ok: false, detail: `gh pr create failed: ${ghDetail(pr)}` } : { ok: true, url: pr.data.trim() };
      }
    }
  } finally {
    deps.git(["-C", root, "worktree", "remove", "--force", wt]);
  }
  return result;
}

function registryPrBody(summary: string): string {
  return [
    summary,
    "",
    "Tier: 3 (Target Registry edit)",
    "Merge danger: two-way — a registry entry; revert plus redeploy restores the world.",
    "",
    "## Files in scope",
    "",
    `- \`${REGISTRY_REL_PATH}\``,
    "",
    "Opened by `scripts/target/onboard-target.ts` (Target Onboarding, ADR-0048 Decision 2).",
  ].join("\n");
}

function entryFromFlags(flags: OnboardFlags, home: string): TargetEntry {
  const entry: TargetEntry = {
    id: flags.id,
    repo: flags.repo,
    workspace: workspaceForRegistry(flags.workspace, home),
    baseBranch: flags.baseBranch,
    ciRunner: flags.runnerName,
    lifecycle: "onboarding",
  };
  if (flags.webUrl !== undefined) entry.webUrl = flags.webUrl;
  return entry;
}

async function stepRegistryPr(c: Ctx): Promise<StepResult> {
  const { flags, deps } = c;
  const master = readMasterRegistry(deps.gh);
  if (master.ok === false) return fail("registry-pr", "registry-unreadable", `registry on ${HYDRA_BASE_BRANCH} unreadable: ${master.detail}`);
  const loaded = loadTargetRegistryFromText(master.text);
  if (loaded.ok === false) return fail("registry-pr", "registry-invalid", `registry on ${HYDRA_BASE_BRANCH} invalid: ${loaded.errors.join("; ")}`);
  if (loaded.targets.some((t) => t.id === flags.id)) return ok("registry-pr", "satisfied", `'${flags.id}' is in the registry`);
  const branch = `onboard-target/${flags.id}`;
  const open = ghJson(deps.gh, ["pr", "list", "--repo", HYDRA_REPO, "--head", branch, "--state", "open", "--json", "number"]);
  if (open.ok && Array.isArray(open.value) && open.value.length > 0) {
    return ok("registry-pr", "satisfied", `registry PR #${open.value[0].number} is open; merge it`);
  }
  const entry = entryFromFlags(flags, deps.home);
  const parsedEntry = TargetEntrySchema.safeParse(entry);
  if (!parsedEntry.success) return fail("registry-pr", "registry-invalid", parsedEntry.error.issues.map((i) => i.message).join("; "));
  const candidate = loadTargetRegistryFromText(appendRegistryEntry(master.text, entry));
  if (candidate.ok === false) return fail("registry-pr", "registry-invalid", candidate.errors.join("; "));
  if (!flags.apply) return ok("registry-pr", "planned", `would open a registry PR adding '${flags.id}' as onboarding`);
  const pr = openRegistryPr(
    deps,
    branch,
    (current) => appendRegistryEntry(current, entry),
    `feat(target): register ${flags.id} as onboarding`,
    registryPrBody(`Registers Target \`${flags.id}\` (${flags.repo}) with lifecycle \`onboarding\`.`),
  );
  return pr.ok === false ? fail("registry-pr", "registry-pr-failed", pr.detail) : ok("registry-pr", "done", `opened ${pr.url}`);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface OnboardReport {
  id: string;
  apply: boolean;
  steps: StepResult[];
  ok: boolean;
}

function isSatisfied(s: StepResult): boolean {
  return s.status === "satisfied" || s.status === "done";
}

/** Run the eight ensure-steps in order. Never throws; a probe bug is a failed row. */
export async function onboardTarget(flags: OnboardFlags, deps: OnboardDeps): Promise<OnboardReport> {
  const c: Ctx = { flags, deps };
  const steps: StepResult[] = [];
  const guard = async (id: OnboardStepId, fn: (c: Ctx) => Promise<StepResult>): Promise<StepResult> => {
    try {
      return await fn(c);
    } catch (err: any) {
      /* intentional: a step bug surfaces as a failed row, never a throw */
      return fail(id, "step-crashed", `step crashed: ${err?.message ?? err}`);
    }
  };
  const first = await guard("clone", stepClone);
  steps.push(first);
  if (first.status === "failed") {
    for (const id of ONBOARD_STEP_IDS.slice(1)) steps.push(ok(id, "skipped", `skipped: clone ${first.code}`));
    return { id: flags.id, apply: flags.apply, steps, ok: false };
  }
  steps.push(await guard("manifest", stepManifest));
  steps.push(await guard("direction", stepDirection));
  steps.push(await guard("ci-workflow", stepCiWorkflow));
  if (flags.apply) {
    try {
      const landed = await landScaffold(c);
      if (landed) steps.push(landed);
    } catch (err: any) {
      /* intentional: reported as a failed land row */
      steps.push(fail(LAND_STEP_ID, "land-failed", `landing crashed: ${err?.message ?? err}`));
    }
  }
  steps.push(await guard("board-labels", stepBoardLabels));
  steps.push(await guard("runner", stepRunner));
  steps.push(await guard("protection", stepProtection));
  steps.push(await guard("registry-pr", stepRegistryPr));
  return { id: flags.id, apply: flags.apply, steps, ok: steps.every(isSatisfied) };
}

/** What the operator does next, printed after a fully satisfied run. */
export function remainingOperatorSteps(id: string): string[] {
  return [
    `Merge the registry PR that adds '${id}' as onboarding.`,
    `Run this script with --promote --id ${id} (opens the active PR once the Readiness check passes).`,
    `Set the Target's share in a T4 allocation PR (config/fleet/allocation.yaml is operator-edited only).`,
  ];
}

export type PromoteOutcome =
  | { ok: true; status: "planned" | "opened"; report: ReadinessReport; detail: string }
  | { ok: false; code: OnboardFailureCode; report?: ReadinessReport; detail: string };

/** Open the onboarding -> active registry PR, only when the Readiness check passes. Never throws. */
export async function promoteTarget(id: string, apply: boolean, deps: OnboardDeps): Promise<PromoteOutcome> {
  try {
    return await promoteTargetUnguarded(id, apply, deps);
  } catch (err: any) {
    /* intentional: a promote bug surfaces as a failed outcome, never a throw */
    return { ok: false, code: "step-crashed", detail: `promote crashed: ${err?.message ?? err}` };
  }
}

async function promoteTargetUnguarded(id: string, apply: boolean, deps: OnboardDeps): Promise<PromoteOutcome> {
  const master = readMasterRegistry(deps.gh);
  if (master.ok === false) return { ok: false, code: "registry-unreadable", detail: master.detail };
  const loaded = loadTargetRegistryFromText(master.text);
  if (loaded.ok === false) return { ok: false, code: "registry-invalid", detail: loaded.errors.join("; ") };
  const target = loaded.targets.find((t) => t.id === id);
  if (!target || target.lifecycle !== "onboarding") {
    return { ok: false, code: "not-onboarding", detail: `'${id}' is not an onboarding Target on ${HYDRA_BASE_BRANCH}` };
  }
  const report = await deps.readiness(target);
  if (!report.ok) return { ok: false, code: "readiness-failed", report, detail: "the Readiness check failed; nothing opened" };
  const flipped = promoteRegistryEntry(master.text, id);
  if (flipped === null || loadTargetRegistryFromText(flipped).ok === false) {
    return { ok: false, code: "registry-invalid", report, detail: "cannot flip the lifecycle line" };
  }
  if (!apply) return { ok: true, status: "planned", report, detail: `would open the active PR for '${id}'` };
  const pr = openRegistryPr(
    deps,
    `promote-target/${id}`,
    (current) => promoteRegistryEntry(current, id) ?? current,
    `feat(target): promote ${id} to active`,
    registryPrBody(`Promotes Target \`${id}\` from \`onboarding\` to \`active\`; the Readiness check passed.`),
  );
  return pr.ok === false
    ? { ok: false, code: "registry-pr-failed", report, detail: pr.detail }
    : { ok: true, status: "opened", report, detail: `opened ${pr.url}` };
}

// ---------------------------------------------------------------------------
// Default transports
// ---------------------------------------------------------------------------

export const realFs: OnboardFs = {
  exists: (p) => existsSync(p),
  list: (p) => {
    try {
      return readdirSync(p);
    } catch {
      /* intentional: an absent directory lists as empty */
      return [];
    }
  },
  read: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      /* intentional: an absent or unreadable file reads as null */
      return null;
    }
  },
  write: (p, content) => writeFileSync(p, content),
  mkdirp: (p) => void mkdirSync(p, { recursive: true }),
  mkdtemp: (prefix) => mkdtempSync(prefix),
};

function realGit(args: string[], cwd?: string): GitResult {
  const r = spawnSync(gitBin(), args, { cwd, encoding: "utf8", timeout: 120_000 });
  if (!r.error && r.status === 0) return { ok: true, data: r.stdout ?? "", stderr: r.stderr ?? "" };
  return { ok: false, code: "gh-failed", stderr: r.stderr || r.error?.message || "git failed", stdout: r.stdout ?? "", httpStatus: null };
}

function run(bin: string, args: string[], cwd?: string): { ok: boolean; out: string } {
  const r = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 600_000 });
  return { ok: !r.error && r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}` };
}

const realRunner: RunnerProvisioner = {
  install({ dir, repo, name, token }) {
    if (!existsSync(join(dir, "config.sh"))) {
      mkdirSync(dir, { recursive: true });
      const tarball = join(dir, "runner.tar.gz");
      const dl = run("curl", ["-fsSL", "-o", tarball, RUNNER_URL]);
      if (!dl.ok) return { ok: false, detail: "runner download failed" };
      const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex");
      if (digest !== RUNNER_SHA256) return { ok: false, detail: "runner download failed its SHA256 check" };
      if (!run("tar", ["xzf", tarball, "-C", dir]).ok) return { ok: false, detail: "runner extraction failed" };
    }
    const cfg = run(join(dir, "config.sh"), ["--unattended", "--url", `https://github.com/${repo}`, "--token", token, "--name", name, "--replace"], dir);
    return cfg.ok ? { ok: true } : { ok: false, detail: "runner config.sh failed" };
  },
};

const realSystemd: SystemdTransport = {
  install(unit, content) {
    const dir = join(os.homedir(), ".config", "systemd", "user");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, unit), content);
    if (!run("systemctl", ["--user", "daemon-reload"]).ok) return { ok: false, detail: "systemctl daemon-reload failed" };
    return run("systemctl", ["--user", "enable", "--now", unit]).ok ? { ok: true } : { ok: false, detail: `enabling ${unit} failed` };
  },
  restart(unit) {
    return run("systemctl", ["--user", "restart", unit]).ok ? { ok: true } : { ok: false, detail: `restarting ${unit} failed` };
  },
};

export function defaultDeps(): OnboardDeps {
  const gh: GhTransport = (args, opts) => ghExecSync(args, opts);
  return {
    gh,
    git: realGit,
    fs: realFs,
    runner: realRunner,
    systemd: realSystemd,
    readiness: (t) => checkReadiness(t, { gh: (args) => ghExecSync(args) }),
    hydraRoot: join(import.meta.dirname, "..", ".."),
    home: os.homedir(),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface OnboardIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

const PROCESS_IO: OnboardIo = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
};

const USAGE = `usage: onboard-target --id <id> --repo <owner/name> [--base-branch main] [--workspace <path>] [--web-url <url>]
         [--runner-name <name>] [--vision-file <path>] [--outcomes-file <path>]
         [--verify-install <cmd>] [--verify-test <cmd>] [--verify-typecheck <cmd>] [--verify-build <cmd>]
         [--verify-lint <cmd>] [--verify-app-subdir <dir>] [--apply]
       onboard-target --id <id> --promote [--apply]
`;

/** Parse argv into flags, or a usage error. Pure. */
export function parseOnboardArgs(
  argv: readonly string[],
  home: string,
): { ok: true; flags: OnboardFlags; promote: boolean } | { ok: false; error: string } {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        id: { type: "string" }, repo: { type: "string" }, "base-branch": { type: "string" },
        workspace: { type: "string" }, "web-url": { type: "string" }, "runner-name": { type: "string" },
        "vision-file": { type: "string" }, "outcomes-file": { type: "string" },
        "verify-install": { type: "string" }, "verify-test": { type: "string" },
        "verify-typecheck": { type: "string" }, "verify-build": { type: "string" },
        "verify-lint": { type: "string" }, "verify-app-subdir": { type: "string" },
        apply: { type: "boolean" }, promote: { type: "boolean" },
      },
      strict: true,
    }).values as Record<string, string | boolean | undefined>;
  } catch (err: any) {
    /* intentional: the parse message becomes the usage error returned to the caller */
    return { ok: false, error: String(err?.message ?? err) };
  }
  const id = values.id as string | undefined;
  if (!id) return { ok: false, error: "--id is required" };
  const promote = values.promote === true;
  const repo = (values.repo as string | undefined) ?? "";
  if (!promote && !repo) return { ok: false, error: "--repo is required" };
  const repoName = repo.slice(repo.lastIndexOf("/") + 1);
  const rawWorkspace = (values.workspace as string | undefined) ?? `~/${repoName}`;
  const workspace = rawWorkspace.startsWith("~/") ? join(home, rawWorkspace.slice(2)) : rawWorkspace;
  const flags: OnboardFlags = {
    id,
    repo,
    baseBranch: (values["base-branch"] as string | undefined) ?? "main",
    workspace,
    runnerName: (values["runner-name"] as string | undefined) ?? `hydra-server-${id}`,
    verify: {
      install: values["verify-install"] as string | undefined,
      test: values["verify-test"] as string | undefined,
      typecheck: values["verify-typecheck"] as string | undefined,
      build: values["verify-build"] as string | undefined,
      lint: values["verify-lint"] as string | undefined,
      appSubdir: values["verify-app-subdir"] as string | undefined,
    },
    apply: values.apply === true,
  };
  if (values["web-url"] !== undefined) flags.webUrl = values["web-url"] as string;
  if (values["vision-file"] !== undefined) flags.visionFile = values["vision-file"] as string;
  if (values["outcomes-file"] !== undefined) flags.outcomesFile = values["outcomes-file"] as string;
  if (!promote) {
    const checked = TargetEntrySchema.safeParse(entryFromFlags(flags, home));
    if (!checked.success) return { ok: false, error: checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  return { ok: true, flags, promote };
}

function renderSteps(steps: readonly StepResult[]): string {
  return steps.map((s) => `${s.status.toUpperCase().padEnd(9)} ${s.id}: ${s.detail}`).join("\n");
}

/** CLI body; returns the exit code. Exposed for tests. */
export async function main(
  argv: readonly string[],
  deps: OnboardDeps = defaultDeps(),
  io: OnboardIo = PROCESS_IO,
): Promise<number> {
  const parsed = parseOnboardArgs(argv, deps.home);
  if (parsed.ok === false) {
    io.err(`onboard-target: ${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { flags, promote } = parsed;
  io.out(flags.apply ? "mode: APPLY\n" : "mode: dry-run (no writes; pass --apply to act)\n");
  if (promote) {
    const out = await promoteTarget(flags.id, flags.apply, deps);
    if (out.report) io.out(renderReport(out.report) + "\n");
    if (out.ok === false) {
      io.out(`${out.code}: ${out.detail}\n`);
      return 1;
    }
    io.out(`${out.detail}\n`);
    io.out("Next: set the Target's share in a T4 allocation PR (operator-edited only).\n");
    return out.status === "opened" ? 0 : 1;
  }
  const report = await onboardTarget(flags, deps);
  io.out(renderSteps(report.steps) + "\n");
  if (report.steps[0].status !== "failed") {
    try {
      const resolved = resolveEntry(entryFromFlags(flags, deps.home));
      const readiness = await deps.readiness(resolved);
      io.out(`readiness (informational):\n${renderReport(readiness)}\n`);
    } catch (err: any) {
      /* intentional: the readiness block is informational; the crash is printed, the exit code stays the steps' */
      io.out(`readiness (informational) crashed: ${err?.message ?? err}\n`);
    }
  }
  if (report.ok) io.out(remainingOperatorSteps(flags.id).map((s, i) => `${i + 1}. ${s}`).join("\n") + "\n");
  return report.ok ? 0 : 1;
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`Unexpected error: ${err?.message ?? err}\n`);
    process.exit(2);
  });
}
