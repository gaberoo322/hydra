#!/usr/bin/env -S npx tsx
/**
 * readiness-check — the deterministic, read-only five-point Readiness check that
 * gates a Target's `onboarding` -> `active` move (ADR-0048 Decision 2, issue #6077).
 *
 *   npx tsx scripts/target/readiness-check.ts --target <id> [--json]
 *
 * Exit 0 iff all five checks PASS, 1 iff at least one FAILs, 2 on a usage error
 * or registry failure (missing `--target`, unknown/retired id, registry-* code).
 * All five checks always run and print in order — a missing checkout makes
 * checks 2 and 3 FAIL, it never skips them.
 *
 * Read-only by construction: every `gh` call goes through ONE injected transport
 * (default {@link ghExecSync}) and issues only `gh api` GETs and `gh label list`;
 * every git call is a `git config --get` read. It never writes the workspace, the
 * board, the registry or Redis. Fail closed: any unreadable input is a FAIL.
 *
 * The core {@link checkReadiness} never throws (STD-VERIFY-NEVER-THROW).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ghExecSync, isGhSyncFailure, type GhSyncResult } from "../../src/github/exec.ts";
import { readGitConfig, type GitConfigRead } from "../../src/github/git.ts";
import { normaliseRemoteRepo } from "../../src/github/remote-url.ts";
import { DEFAULT_LABEL_LIMIT } from "../../src/github/labels.ts";
import { loadOutcomes } from "../../src/outcomes.ts";
import { loadManifest } from "../../src/target/manifest.ts";
import { DIRECTION_DIR } from "../../src/target/direction.ts";
import { TARGET_STATES } from "../../src/target/board-move.ts";
import { TARGET_BOARD_LABELS } from "../../src/target-board-labels.ts";
import { lookupTarget, type ResolvedTarget } from "../../src/target-registry.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

/** The five checks, in the order they run and print. */
export const READINESS_CHECK_IDS = ["repo-and-checkout", "manifest", "direction", "board-labels", "ci"] as const;
export type ReadinessCheckId = (typeof READINESS_CHECK_IDS)[number];

/** The required status check every Target's CI must expose; mirrors Hydra's own required `test` job. */
export const REQUIRED_CI_CHECK = "test";


export interface ReadinessCheckResult {
  id: ReadinessCheckId;
  ok: boolean;
  detail: string;
}

export interface ReadinessReport {
  target: string;
  ok: boolean;
  checks: ReadinessCheckResult[];
}

/** The one gh transport: argv in, never-throwing result out. */
export type GhTransport = (args: string[]) => GhSyncResult;

export interface ReadinessDeps {
  gh?: GhTransport;
  gitConfig?: (root: string, key: string) => Promise<GitConfigRead>;
}

/** Every label a Target board must carry: the board vocabulary plus the lifecycle states. */
export function requiredBoardLabels(): string[] {
  return [...new Set([...Object.values(TARGET_BOARD_LABELS), ...TARGET_STATES])];
}

type Fail = { ok: false; detail: string };
type JsonRead = { ok: true; value: any } | Fail;

function describeGhFailure(r: Extract<GhSyncResult, { ok: false }>): string {
  return r.httpStatus !== null ? `${r.code} (HTTP ${r.httpStatus})` : r.code;
}

function ghJson(gh: GhTransport, args: string[]): JsonRead {
  const r = gh(args);
  if (isGhSyncFailure(r)) return { ok: false, detail: describeGhFailure(r) };
  try {
    return { ok: true, value: JSON.parse(r.data) };
  } catch {
    /* intentional: folded into the FAIL detail returned here */
    return { ok: false, detail: "gh-malformed-json" };
  }
}

function result(id: ReadinessCheckId, problems: string[], passDetail: string): ReadinessCheckResult {
  return problems.length === 0
    ? { id, ok: true, detail: passDetail }
    : { id, ok: false, detail: problems.join("; ") };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    /* intentional: absent or unreadable path reads as "not a directory" */
    return false;
  }
}

async function checkRepoAndCheckout(
  t: ResolvedTarget,
  repo: JsonRead,
  gitConfig: NonNullable<ReadinessDeps["gitConfig"]>,
): Promise<ReadinessCheckResult> {
  const problems: string[] = [];
  if (repo.ok === false) problems.push(`repo unreadable: ${repo.detail}`);
  else {
    if (repo.value?.archived === true) problems.push("repo is archived");
    if (repo.value?.default_branch !== t.baseBranch) {
      problems.push(`default_branch '${repo.value?.default_branch}' != registry baseBranch '${t.baseBranch}'`);
    }
  }
  if (!isDir(t.workspace)) problems.push(`no checkout at ${t.workspace}`);
  else {
    const origin = await gitConfig(t.workspace, "remote.origin.url");
    if (origin.kind === "value") {
      if (normaliseRemoteRepo(origin.value) !== t.repo.toLowerCase()) {
        problems.push(`origin '${normaliseRemoteRepo(origin.value)}' != registry repo '${t.repo}'`);
      }
    } else if (origin.kind === "absent") problems.push("checkout has no remote.origin.url");
    else problems.push(`git config read failed (exit ${origin.exitCode})`);
  }
  return result("repo-and-checkout", problems, `${t.repo} on ${t.baseBranch}, checkout at ${t.workspace}`);
}

function checkManifest(t: ResolvedTarget): ReadinessCheckResult {
  if (!isDir(t.workspace)) return { id: "manifest", ok: false, detail: "no checkout" };
  const loaded = loadManifest(t.workspace);
  if (loaded.ok === false) return { id: "manifest", ok: false, detail: loaded.errors.join("; ") };
  return { id: "manifest", ok: true, detail: "valid Target Manifest" };
}

async function checkDirection(t: ResolvedTarget): Promise<ReadinessCheckResult> {
  if (!isDir(t.workspace)) return { id: "direction", ok: false, detail: "no checkout" };
  const dir = join(t.workspace, DIRECTION_DIR);
  const problems: string[] = [];
  const visionPath = join(dir, "vision.md");
  let vision = "";
  try {
    vision = existsSync(visionPath) ? readFileSync(visionPath, "utf8") : "";
  } catch (err: any) {
    /* intentional: reported as a FAIL detail, which is this script's output channel */
    problems.push(`vision.md unreadable: ${err?.code ?? "error"}`);
  }
  if (vision.trim() === "" && problems.length === 0) problems.push(`${DIRECTION_DIR}/vision.md missing or empty`);
  const outcomesPath = join(dir, "outcomes.yaml");
  if (!existsSync(outcomesPath)) problems.push(`${DIRECTION_DIR}/outcomes.yaml missing`);
  else {
    const outcomes = await loadOutcomes(outcomesPath);
    if (outcomes.ok === false) problems.push(`outcomes.yaml invalid: ${outcomes.errors.join(" | ")}`);
    else if (outcomes.outcomes.length === 0) problems.push("outcomes.yaml declares no outcomes");
  }
  return result("direction", problems, "Target Vision and Target Outcomes present");
}

function checkBoardLabels(t: ResolvedTarget, gh: GhTransport): ReadinessCheckResult {
  const read = ghJson(gh, ["label", "list", "--repo", t.repo, "--json", "name", "--limit", String(DEFAULT_LABEL_LIMIT)]);
  if (read.ok === false) return { id: "board-labels", ok: false, detail: `label list unreadable: ${read.detail}` };
  const have = new Set<string>(Array.isArray(read.value) ? read.value.map((l: any) => l?.name) : []);
  const missing = requiredBoardLabels().filter((l) => !have.has(l));
  return result("board-labels", missing.length ? [`missing labels: ${missing.join(", ")}`] : [], "board carries the full label set");
}

/** The required-status-check contexts a branch-protection payload lists (both API shapes). */
export function requiredCheckContexts(protection: any): string[] {
  const rsc = protection?.required_status_checks;
  return [
    ...(Array.isArray(rsc?.contexts) ? rsc.contexts : []),
    ...(Array.isArray(rsc?.checks) ? rsc.checks.map((c: any) => c?.context) : []),
  ];
}

function checkCi(t: ResolvedTarget, repo: JsonRead, gh: GhTransport): ReadinessCheckResult {
  const problems: string[] = [];
  const prot = ghJson(gh, ["api", `repos/${t.repo}/branches/${t.baseBranch}/protection`]);
  if (prot.ok === false) problems.push(`branch protection unreadable: ${prot.detail}`);
  else {
    if (!requiredCheckContexts(prot.value).includes(REQUIRED_CI_CHECK)) problems.push(`required checks lack '${REQUIRED_CI_CHECK}'`);
  }
  if (repo.ok === false) problems.push(`auto-merge unreadable: ${repo.detail}`);
  else if (repo.value?.allow_auto_merge !== true) problems.push("auto-merge not enabled");
  const runners = ghJson(gh, ["api", `repos/${t.repo}/actions/runners?per_page=100`]);
  if (runners.ok === false) problems.push(`runners unreadable: ${runners.detail}`);
  else {
    const list: any[] = Array.isArray(runners.value?.runners) ? runners.value.runners : [];
    const runner = list.find((r) => r?.name === t.ciRunner);
    if (!runner) problems.push(`runner '${t.ciRunner}' not registered`);
    else if (runner.status !== "online") problems.push(`runner '${t.ciRunner}' is ${runner.status}`);
  }
  return result("ci", problems, `'${REQUIRED_CI_CHECK}' required, protection and auto-merge on, runner '${t.ciRunner}' online`);
}

/** Run all five checks against a resolved registry entry. Never throws; every probe failure is a FAIL row. */
export async function checkReadiness(target: ResolvedTarget, deps: ReadinessDeps = {}): Promise<ReadinessReport> {
  const gh = deps.gh ?? ((args: string[]) => ghExecSync(args));
  const gitConfig = deps.gitConfig ?? ((root: string, key: string) => readGitConfig(root, key));
  const checks: ReadinessCheckResult[] = [];
  try {
    const repo = ghJson(gh, ["api", `repos/${target.repo}`]);
    checks.push(await checkRepoAndCheckout(target, repo, gitConfig));
    checks.push(checkManifest(target));
    checks.push(await checkDirection(target));
    checks.push(checkBoardLabels(target, gh));
    checks.push(checkCi(target, repo, gh));
  } catch (err: any) {
    /* intentional: a probe bug surfaces as FAIL rows for the unfinished checks, never a throw */
    const done = new Set(checks.map((c) => c.id));
    for (const id of READINESS_CHECK_IDS) {
      if (!done.has(id)) checks.push({ id, ok: false, detail: `check crashed: ${err?.message ?? err}` });
    }
  }
  return { target: target.id, ok: checks.every((c) => c.ok), checks };
}

/** Render one line per check: `PASS|FAIL <n> <check-id>: <detail>`. */
export function renderReport(report: ReadinessReport): string {
  return report.checks.map((c, i) => `${c.ok ? "PASS" : "FAIL"} ${i + 1} ${c.id}: ${c.detail}`).join("\n");
}

function parseTargetArg(argv: readonly string[]): string | null {
  const eq = argv.find((a) => a.startsWith("--target="));
  if (eq !== undefined) return eq.slice("--target=".length).trim() || null;
  const at = argv.indexOf("--target");
  if (at === -1) return null;
  const v = argv[at + 1];
  return v === undefined || v.startsWith("--") || v.trim() === "" ? null : v;
}

/** Where the CLI writes; tests inject collectors instead of patching the process streams. */
export interface ReadinessIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

const PROCESS_IO: ReadinessIo = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
};

/** CLI body; returns the exit code. Exposed for tests. */
export async function main(
  argv: readonly string[],
  deps: ReadinessDeps = {},
  io: ReadinessIo = PROCESS_IO,
): Promise<number> {
  const id = parseTargetArg(argv);
  if (id === null) {
    io.err("readiness-check: --target <id> is required\n");
    return 2;
  }
  const looked = lookupTarget(id);
  if (looked.ok === false) {
    io.err(`readiness-check: ${looked.code} — ${looked.errors.join("; ")}\n`);
    return 2;
  }
  const report = await checkReadiness(looked.target, deps);
  io.out((argv.includes("--json") ? JSON.stringify(report) : renderReport(report)) + "\n");
  return report.ok ? 0 : 1;
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`Unexpected error: ${err?.message ?? err}\n`);
    process.exit(2);
  });
}
