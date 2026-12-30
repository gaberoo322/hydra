/**
 * scripts/qa/reviewer-commit.ts — the hydra-qa reviewer-commit EFFECT (issue #5712,
 * ADR-0046 Decision 2 + Decision 7). It lifts the git mechanics that used to be a
 * 184-line fenced shell block in `_fragments/hydra-qa-reference.md` section 9.4
 * into a tested script, the sibling of `route.ts` / `packet.ts` / `preflight.ts`.
 *
 * Orchestrator lane: the decision half stays in `route.ts` (the `reviewer-commit`
 * phase). This script only performs the effect for the plan route paused on; it
 * never re-reads findings, never re-derives a verdict and never re-decides class
 * membership (INV-3). The Target lane's decision lives here (`target-plan`). Every
 * predicate (location parsing, hunk adjacency, body scope, case counting) is the
 * imported `src/qa/reviewer-commit.ts` function (INV-4).
 *
 *   reviewer-commit.ts open   --plan <plan.json> --pr N [--repo o/r]
 *   ... the reviewer edits files in `prWorktree` and the body in `bodyFile` ...
 *   reviewer-commit.ts finish --state <stateFile>
 *   reviewer-commit.ts abort  --state <stateFile>
 *
 * Target lane (#5835, ADR-0046 Decision 2): `open`/`finish`/`abort` also take a
 * `commit-target` plan, which `target-plan` decides AFTER the Target verdict fold:
 *
 *   reviewer-commit.ts target-plan --verdict PASS|FAIL --findings <rows.json> --head <sha> --head-ref <branch>
 *
 * Only low rows in Markdown files off the Target's Risk-Critical Surface are
 * committable; the commit never changes the verdict.
 *
 * `hydra-target-qa` drives that lane through two composite phases, which own the
 * Target session worktree and persist what later steps read in `<dir>`:
 *
 *   reviewer-commit.ts target-open   <target-plan flags> --pr N --repo o/r --dir <dir>
 *   ... the reviewer edits files in `prWorktree` ...
 *   reviewer-commit.ts target-finish --dir <dir>
 *
 * `<dir>/outcome.json` holds `{headSha, qaFixes, note}` after either phase.
 *
 * Each phase prints ONE JSON result on stdout. Exit 0 = ok, 1 = refused (a
 * machine-readable `reason` code), 2 = usage. Result objects, never throws.
 */

import { join, resolve } from "node:path";
import { InvariantViolationError } from "../../src/errors.ts";
import { normaliseReviewFindings } from "../../src/qa/fold.ts";
import {
  checkBodyScopeEdit,
  countTestCases,
  diffHasHunkNearLine,
  reviewerCommitLocationRef,
} from "../../src/qa/reviewer-commit.ts";
import { QA_ROLLOUT_CONFIG_PATH, resolveReviewerCommitsStageFromTexts } from "../../src/qa/rollout-switches.ts";
import { DEFAULT_GITHUB_REPO, resolveGithubRepo } from "../../src/github/repo-handle.ts";
import { classifyRisk, type RiskSurface } from "../../src/target/risk-critical.ts";
import type { TargetFacts } from "../target/print-target-facts.ts";
import { parseTargetFlags, resolveCliTarget, type TargetSelector } from "../target/target-risk-surface.ts";
import { flagValue, isEntrypoint, isRecord, tryParse, UsageError, type CmdResult } from "./_lib.ts";

/** The shared baseline a class-B test edit may regenerate (class `AB`). */
export const SHARED_AB_BASELINES = ["test/fixtures/test-source-read-baseline.json"] as const;

/** The `reviewerCommit` plan route emits on pass 1 (`ReviewerCommitPlanSchema`, narrowed to the fields the effect needs). */
export interface ReviewerCommitPlanInput {
  action: "none" | "commit-a" | "commit-b" | "commit-ab" | "commit-target";
  reviewedHead: string;
  headRef: string;
  fixedSha: string;
  blockingPaths: string[];
  followUpPaths: string[];
  blockingTestPaths: string[];
  followUpTestPaths: string[];
  bodyFix: boolean;
  blockingLocations: string[];
}

export interface ReviewerCommitFs {
  mkdtemp(prefix: string): string;
  /** File text, or null when absent/unreadable. */
  read(path: string): string | null;
  write(path: string, text: string): void;
  exists(path: string): boolean;
  /** Recursive, forced removal. */
  rm(path: string): void;
  symlink(target: string, path: string): void;
}

/** Every outward effect of the script (INV-13: tests inject a recording fake). */
export interface ReviewerCommitPorts {
  /** `git <args>`; `cwd` defaults to the process cwd (the QA session tree). */
  git(args: string[], cwd?: string): Promise<CmdResult>;
  /** `gh <args>`. */
  gh(args: string[]): Promise<CmdResult>;
  /** Run a TRUSTED script (absolute path under the master worktree) with `node --experimental-strip-types`. */
  runTrusted(script: string, args: string[], cwd: string): Promise<CmdResult>;
  fs: ReviewerCommitFs;
  /** Target lane: the target facts seam, read at the Target base checkout. Absent = unresolved (fail closed). */
  targetFacts?(): TargetFacts;
  /** Target lane: the orchestrator checkout whose `origin/master` holds the `reviewer-commits` switch. */
  orchestratorRoot?: string;
}

/** Everything `finish`/`abort` need, written by `open` (the agent never re-supplies the plan). */
export interface ReviewerCommitState {
  plan: ReviewerCommitPlanInput;
  pr: number;
  repo: string;
  workRoot: string;
  prWorktree: string;
  masterWorktree: string;
  bodyFile: string;
  origBodyFile: string;
  sessionRoot: string;
  sessionHead: string;
  sessionStatus: string;
}

export type OpenResult =
  | { ok: true; prWorktree: string; masterWorktree: string; bodyFile: string; stateFile: string }
  | { ok: false; reason: string };

export interface FinishResult {
  ok: boolean;
  reason?: string;
  pushed: boolean;
  newHead: string | null;
  qaFixes: string[];
  /** Target lane: the paths the pushed commit changed. */
  fixedPaths?: string[];
  bodyRestoreFailed?: boolean;
  warnings?: string[];
}

const lines = (s: string): string[] => s.split("\n").map((l) => l.trim()).filter((l) => l !== "");
const sha12 = (sha: string): string => sha.slice(0, 12);
/** True for the `PR body` pseudo-location (a body row, not a repo path). */
const isPrBodyLocation = (location: string): boolean => location.trim().toLowerCase() === "pr body";

function parsePlan(raw: unknown): ReviewerCommitPlanInput | null {
  if (!isRecord(raw)) return null;
  const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  const action = raw.action;
  const known = ["none", "commit-a", "commit-b", "commit-ab", "commit-target"] as const;
  if (!known.some((k) => k === action)) return null;
  return {
    action: action as ReviewerCommitPlanInput["action"],
    reviewedHead: typeof raw.reviewedHead === "string" ? raw.reviewedHead : "",
    headRef: typeof raw.headRef === "string" ? raw.headRef : "",
    fixedSha: typeof raw.fixedSha === "string" ? raw.fixedSha : "",
    blockingPaths: strList(raw.blockingPaths),
    followUpPaths: strList(raw.followUpPaths),
    blockingTestPaths: strList(raw.blockingTestPaths),
    followUpTestPaths: strList(raw.followUpTestPaths),
    bodyFix: raw.bodyFix === true,
    blockingLocations: strList(raw.blockingLocations),
  };
}

// ---------------------------------------------------------------------------
// Target lane (#5835): lows only, Markdown only, never on the Risk-Critical Surface.
// ---------------------------------------------------------------------------

type TargetPathRefusal = "risk-surface-file" | "denied-path" | "not-doc-path";

interface TargetSurface {
  surface: RiskSurface;
  appSubdir: string;
  githubRepo: string;
  workspace: string;
}

/** The surface through the target facts seam, or null when it cannot be resolved (fail closed). */
function readTargetSurface(ports: ReviewerCommitPorts): TargetSurface | null {
  try {
    const facts = ports.targetFacts?.();
    if (facts === undefined || facts.manifest.ok === false) {
      console.error("[qa-reviewer-commit] ERROR: target risk surface unresolved");
      return null;
    }
    const { surface, appSubdir } = facts.manifest;
    return { surface, appSubdir, githubRepo: facts.githubRepo, workspace: facts.workspace };
  } catch (err) {
    console.error("[qa-reviewer-commit] ERROR: target facts seam failed:", err);
    return null;
  }
}

/** Why a Target path may not be reviewer-committed, or null when it may. */
function targetPathRefusal(path: string, target: TargetSurface): TargetPathRefusal | null {
  const norm = path.replace(/^(\.\/)+/, "");
  const segments = norm.split("/");
  // A path that is not in canonical repo-relative form cannot be classified against the surface.
  if (segments.some((s) => s === "" || s === "." || s === "..")) return "denied-path";
  if (classifyRisk([norm], target.surface, target.appSubdir).riskCritical) return "risk-surface-file";
  // Agent-instruction files steer what agents do and a reviewer commit gets no second review (ADR-0046).
  const base = segments[segments.length - 1];
  if (norm === "CODING_STANDARDS.md" || segments.includes(".hydra") || segments.includes(".github")) return "denied-path";
  if (base === "CLAUDE.md" || base === "AGENTS.md" || segments.includes(".claude")) return "denied-path";
  return norm.endsWith(".md") ? null : "not-doc-path";
}

export interface TargetPlanInput {
  /** The verdict `classifyTargetQaVerdict()` folded; only the literal `PASS` may commit. */
  verdict: unknown;
  /** Reviewer finding rows (`ReviewFinding` shape, at least `severity` and `location`). */
  findings: unknown;
  reviewedHead: string;
  headRef: string;
}

export type TargetPlanResult = ReviewerCommitPlanInput & {
  ok: boolean;
  reason: string;
  /** Low rows the reviewer may not fix, each with a machine-readable reason. */
  refused: Array<{ location: string; reason: TargetPathRefusal | "location-unparseable" }>;
};

/**
 * Decide the Target reviewer commit. Runs after the verdict fold and returns only
 * a commit plan: nothing here feeds the QA path, the reviewer fan-out or the fold.
 */
export async function planTargetReviewerCommit(input: TargetPlanInput, ports: ReviewerCommitPorts): Promise<TargetPlanResult> {
  const refused: TargetPlanResult["refused"] = [];
  const result = (reason: string, paths: string[] = [], ok = true): TargetPlanResult => ({
    ok,
    action: paths.length > 0 ? "commit-target" : "none",
    reason,
    reviewedHead: input.reviewedHead,
    headRef: input.headRef,
    fixedSha: "",
    blockingPaths: [],
    followUpPaths: paths,
    blockingTestPaths: [],
    followUpTestPaths: [],
    bodyFix: false,
    blockingLocations: [],
    refused,
  });
  try {
    if (input.verdict !== "PASS") return result("verdict-not-pass");
    const cfg = ports.orchestratorRoot === undefined
      ? null
      : await ports.git(["show", `origin/master:${QA_ROLLOUT_CONFIG_PATH}`], ports.orchestratorRoot);
    if (cfg !== null && !cfg.ok) console.error(`[qa-reviewer-commit] WARN: rollout switch unreadable, stage off: ${cfg.stderr}`);
    const stage = resolveReviewerCommitsStageFromTexts(cfg?.ok ? cfg.stdout : undefined);
    if (stage !== "A" && stage !== "A+B") return result("stage-off");
    const target = readTargetSurface(ports);
    if (target === null) return result("risk-surface-unresolved", [], false);
    const paths: string[] = [];
    for (const row of normaliseReviewFindings(input.findings)) {
      if (row.severity !== "low") continue;
      const path = reviewerCommitLocationRef(row.location)?.path ?? null;
      if (path === null) {
        refused.push({ location: row.location, reason: "location-unparseable" });
        continue;
      }
      const why = targetPathRefusal(path, target);
      if (why !== null) refused.push({ location: row.location, reason: why });
      else if (!paths.includes(path)) paths.push(path);
    }
    return result(paths.length > 0 ? "target-low-fixable" : "no-committable-low", paths);
  } catch (err) {
    console.error("[qa-reviewer-commit] target-plan crashed:", err);
    return result("crashed", [], false);
  }
}

/** Remove both worktrees and the private work root; failures are logged, never swallowed (INV-10). */
async function cleanup(st: ReviewerCommitState, ports: ReviewerCommitPorts): Promise<string[]> {
  const warnings: string[] = [];
  for (const wt of [st.prWorktree, st.masterWorktree]) {
    if (!ports.fs.exists(wt)) continue;
    const r = await ports.git(["worktree", "remove", "-f", wt], st.sessionRoot);
    if (!r.ok) {
      console.error(`[qa-reviewer-commit] ERROR: could not remove worktree ${wt}: ${r.stderr}`);
      warnings.push(`worktree-remove-failed:${wt}`);
    }
  }
  try {
    ports.fs.rm(st.workRoot);
  } catch (err) {
    console.error(`[qa-reviewer-commit] ERROR: could not remove ${st.workRoot}:`, err);
    warnings.push(`work-root-remove-failed:${st.workRoot}`);
  }
  return warnings;
}

/** Assert the QA session tree was never switched or dirtied (INV-1). */
async function sessionWarnings(st: ReviewerCommitState, ports: ReviewerCommitPorts): Promise<string[]> {
  const warnings: string[] = [];
  const head = await ports.git(["rev-parse", "HEAD"], st.sessionRoot);
  if (!head.ok || head.stdout.trim() !== st.sessionHead) {
    console.error(`[qa-reviewer-commit] ERROR: session tree HEAD moved off ${st.sessionHead}`);
    warnings.push("session-head-moved");
  }
  const status = await ports.git(["status", "--porcelain"], st.sessionRoot);
  if (!status.ok || status.stdout.trim() !== st.sessionStatus.trim()) {
    console.error("[qa-reviewer-commit] ERROR: session tree status changed during the reviewer commit");
    warnings.push("session-status-changed");
  }
  return warnings;
}

/** Gate, then build the trusted master worktree and the detached PR worktree. */
export async function openReviewerCommit(
  input: { plan: unknown; pr: number; repo: string; stateFile?: string },
  ports: ReviewerCommitPorts,
): Promise<OpenResult> {
  let st: ReviewerCommitState | null = null;
  try {
    const plan = parsePlan(input.plan);
    if (plan === null || plan.action === "none") return { ok: false, reason: "no-plan" };
    const isTarget = plan.action === "commit-target";
    // A Target plan has no trusted-master proof, so it carries no fixed point.
    if (plan.reviewedHead === "" || plan.headRef === "" || (!isTarget && plan.fixedSha === "")) {
      return { ok: false, reason: "plan-incomplete" };
    }
    // Lanes never cross repos: orchestrator plans bind to the Orchestrator, Target plans to the seam's repo.
    let laneRepo: string = DEFAULT_GITHUB_REPO;
    if (isTarget) {
      const target = readTargetSurface(ports);
      if (target === null) return { ok: false, reason: "risk-surface-unresolved" };
      laneRepo = target.githubRepo;
    }
    if (input.repo !== laneRepo) return { ok: false, reason: "repo-lane-mismatch" };

    // INV-2: one live read answers both "did the PR move" and "is it a fork", before any fetch.
    const view = await ports.gh(["pr", "view", String(input.pr), "--repo", input.repo, "--json", "headRefOid,isCrossRepository"]);
    const live = view.ok ? tryParse(view.stdout) : undefined;
    if (!isRecord(live) || typeof live.headRefOid !== "string" || typeof live.isCrossRepository !== "boolean") {
      return { ok: false, reason: "pr-unreadable" };
    }
    if (live.isCrossRepository) return { ok: false, reason: "cross-repository-pr" };
    if (live.headRefOid !== plan.reviewedHead) return { ok: false, reason: "head-moved" };

    const gitDir = await ports.git(["rev-parse", "--git-dir"]);
    if (!gitDir.ok || !/\.git\/worktrees\//.test(gitDir.stdout)) return { ok: false, reason: "not-in-worktree" };
    const top = await ports.git(["rev-parse", "--show-toplevel"]);
    const head = await ports.git(["rev-parse", "HEAD"]);
    const status = await ports.git(["status", "--porcelain"]);
    if (!top.ok || !head.ok || !status.ok) return { ok: false, reason: "session-unreadable" };

    const workRoot = ports.fs.mkdtemp("qa-reviewer-commit-");
    st = {
      plan,
      pr: input.pr,
      repo: input.repo,
      workRoot,
      prWorktree: join(workRoot, "pr"),
      masterWorktree: join(workRoot, "master"),
      bodyFile: join(workRoot, "body.md"),
      origBodyFile: join(workRoot, "body.orig.md"),
      sessionRoot: top.stdout.trim(),
      sessionHead: head.stdout.trim(),
      sessionStatus: status.stdout,
    };

    if (!isTarget) {
      // TRUST (INV-1): scripts run only from a detached worktree of plan.fixedSha (origin/master).
      const master = await ports.git(["worktree", "add", "--detach", st.masterWorktree, plan.fixedSha], st.sessionRoot);
      if (!master.ok) throw new Refusal("master-worktree-failed");
      const nm = join(st.sessionRoot, "node_modules");
      if (ports.fs.exists(nm)) ports.fs.symlink(nm, join(st.masterWorktree, "node_modules"));
    }

    const fetched = await ports.git(["fetch", "origin", plan.headRef], st.sessionRoot);
    if (!fetched.ok) throw new Refusal("fetch-failed");
    const pr = await ports.git(["worktree", "add", "--detach", st.prWorktree, plan.reviewedHead], st.sessionRoot);
    if (!pr.ok) throw new Refusal("pr-worktree-failed");

    const body = await ports.gh(["pr", "view", String(input.pr), "--repo", input.repo, "--json", "body", "--jq", ".body"]);
    if (!body.ok) throw new Refusal("body-unreadable");
    ports.fs.write(st.origBodyFile, body.stdout);
    ports.fs.write(st.bodyFile, body.stdout);

    const stateFile = input.stateFile ?? join(workRoot, "state.json");
    ports.fs.write(stateFile, JSON.stringify(st));
    return { ok: true, prWorktree: st.prWorktree, masterWorktree: st.masterWorktree, bodyFile: st.bodyFile, stateFile };
  } catch (err) {
    const reason = err instanceof Refusal ? err.reason : "crashed";
    if (!(err instanceof Refusal)) console.error("[qa-reviewer-commit] open crashed:", err);
    if (st !== null) await cleanup(st, ports);
    return { ok: false, reason };
  }
}

/** A refusal carries a machine-readable reason and aborts the open/finish pipeline (STD-ERROR-TYPED-CODE). */
class Refusal extends InvariantViolationError {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function loadState(statePath: string, ports: ReviewerCommitPorts): ReviewerCommitState | null {
  const text = ports.fs.read(statePath);
  const raw = text === null ? undefined : tryParse(text);
  if (!isRecord(raw)) return null;
  const plan = parsePlan(raw.plan);
  const s = (k: string): string | null => (typeof raw[k] === "string" ? (raw[k] as string) : null);
  const workRoot = s("workRoot");
  const prWorktree = s("prWorktree");
  const masterWorktree = s("masterWorktree");
  const bodyFile = s("bodyFile");
  const origBodyFile = s("origBodyFile");
  const sessionRoot = s("sessionRoot");
  const sessionHead = s("sessionHead");
  const sessionStatus = s("sessionStatus");
  const repo = s("repo");
  if (
    plan === null || typeof raw.pr !== "number" || repo === null || workRoot === null || prWorktree === null ||
    masterWorktree === null || bodyFile === null || origBodyFile === null || sessionRoot === null ||
    sessionHead === null || sessionStatus === null
  ) {
    return null;
  }
  return { plan, pr: raw.pr, repo, workRoot, prWorktree, masterWorktree, bodyFile, origBodyFile, sessionRoot, sessionHead, sessionStatus };
}

/** Re-verify each blocking row of one class against the staged diff (the imported TS predicates, INV-4). */
async function reverifyRows(
  st: ReviewerCommitState,
  ports: ReviewerCommitPorts,
  staged: string[],
  klass: "A" | "B",
): Promise<void> {
  for (const loc of st.plan.blockingLocations) {
    if (isPrBodyLocation(loc)) continue; // covered by the body-changed + body-scope checks
    const ref = reviewerCommitLocationRef(loc);
    if (ref === null) {
      // A class-B pass leaves a non-path row to class A (which refuses it).
      if (klass === "A") throw new Refusal("row-location-unparseable");
      continue;
    }
    const isB = st.plan.blockingTestPaths.includes(ref.path);
    if (isB !== (klass === "B")) continue; // the other class's pass verifies this row
    if (ref.line === null) {
      if (!staged.includes(ref.path)) throw new Refusal("row-file-unstaged");
    } else {
      const diff = await ports.git(["diff", "--cached", "-U0", "--", ref.path], st.prWorktree);
      if (!diff.ok || !diffHasHunkNearLine(diff.stdout, ref.line)) throw new Refusal("row-hunk-missing");
    }
  }
}

async function stagedNames(st: ReviewerCommitState, ports: ReviewerCommitPorts): Promise<string[]> {
  const r = await ports.git(["diff", "--cached", "--name-only"], st.prWorktree);
  if (!r.ok) throw new Refusal("staged-unreadable");
  return lines(r.stdout);
}

async function commitOne(st: ReviewerCommitState, ports: ReviewerCommitPorts, subject: string, trailer: string, allowEmpty: boolean): Promise<string> {
  const args = ["commit", "-q", ...(allowEmpty ? ["--allow-empty"] : []), "-m", subject, "-m", trailer];
  const c = await ports.git(args, st.prWorktree);
  if (!c.ok) throw new Refusal("commit-failed");
  const head = await ports.git(["rev-parse", "HEAD"], st.prWorktree);
  if (!head.ok || head.stdout.trim() === "") throw new Refusal("commit-failed");
  return head.stdout.trim();
}

interface FinishFlags {
  bodyEdited: boolean;
}

/** The plain fast-forward push shared by both lanes; never forced. Its ok outcome is FINAL. */
async function pushCommits(st: ReviewerCommitState, ports: ReviewerCommitPorts, commits: string[]): Promise<FinishResult> {
  const push = await ports.git(["push", "origin", `HEAD:refs/heads/${st.plan.headRef}`], st.prWorktree);
  if (!push.ok) throw new Refusal("push-rejected");
  // At least one commit exists, so the new head is the last commit.
  return { ok: true, pushed: true, newHead: commits[commits.length - 1] ?? null, qaFixes: commits.map(sha12) };
}

/**
 * The Target commit: ONE `QA-Fix: A` commit of planned low paths, proven by
 * re-classifying the whole delta over the reviewed head against a fresh surface read.
 */
async function finishTarget(st: ReviewerCommitState, ports: ReviewerCommitPorts, commits: string[]): Promise<FinishResult> {
  const planned = st.plan.followUpPaths;
  for (const p of planned) {
    await ports.git(["add", "--", p], st.prWorktree); /* intentional: an unedited low path is not an error; the staged set is checked below */
  }
  const staged = await stagedNames(st, ports);
  if (staged.some((f) => !planned.includes(f))) throw new Refusal("unapproved-staged-path");
  if (staged.length === 0) throw new Refusal("nothing-changed");
  commits.push(await commitOne(st, ports, `fix(qa): reviewer low fixes for PR #${st.pr}`, "QA-Fix: A", false));
  const parent = await ports.git(["rev-parse", "HEAD^"], st.prWorktree);
  if (!parent.ok || parent.stdout.trim() !== st.plan.reviewedHead) throw new Refusal("parent-mismatch");
  const target = readTargetSurface(ports);
  if (target === null) throw new Refusal("risk-surface-unresolved");
  // `--no-renames`: a move off the surface must still list the surface path it removed.
  const delta = await ports.git(["diff", "--no-renames", "--name-only", `${st.plan.reviewedHead}..HEAD`], st.prWorktree);
  if (!delta.ok) throw new Refusal("delta-unreadable");
  const changed = lines(delta.stdout);
  const refusals = changed.map((p) => targetPathRefusal(p, target)).filter((r) => r !== null);
  const refusal = refusals.includes("risk-surface-file") ? "risk-surface-file" : refusals[0];
  if (refusal !== undefined) throw new Refusal(refusal);
  if (changed.some((p) => !planned.includes(p))) throw new Refusal("unapproved-staged-path");
  return { ...(await pushCommits(st, ports, commits)), fixedPaths: changed };
}

async function runFinish(
  st: ReviewerCommitState,
  ports: ReviewerCommitPorts,
  flags: FinishFlags,
  commits: string[],
): Promise<FinishResult> {
  const { plan } = st;
  const hasA = plan.action === "commit-a" || plan.action === "commit-ab";
  const hasB = plan.action === "commit-b" || plan.action === "commit-ab";
  const fail = (reason: string): FinishResult => ({ ok: false, reason, pushed: false, newHead: null, qaFixes: [] });
  try {
    if (plan.action === "commit-target") return await finishTarget(st, ports, commits);
    const origBody = ports.fs.read(st.origBodyFile) ?? "";
    const newBody = ports.fs.read(st.bodyFile) ?? "";
    const bodyChanged = plan.bodyFix && origBody !== newBody;
    if (plan.bodyFix) {
      if (!bodyChanged) throw new Refusal("body-unchanged");
      if (newBody.trim() === "" || !/Closes #[0-9]+/.test(newBody)) throw new Refusal("body-invalid");
      if (!checkBodyScopeEdit(origBody, newBody).ok) throw new Refusal("body-scope");
    }

    // ---- class A: stage ONLY approved paths (INV-5: never `git add -A`) ----
    if (hasA) {
      if (plan.blockingPaths.length > 0) {
        const add = await ports.git(["add", "--", ...plan.blockingPaths], st.prWorktree);
        if (!add.ok) throw new Refusal("stage-failed");
      }
      for (const p of plan.followUpPaths) {
        await ports.git(["add", "--", p], st.prWorktree); /* intentional: an unedited optional follow-up is not an error */
      }
      const staged = await stagedNames(st, ports);
      const approved = [...plan.blockingPaths, ...plan.followUpPaths];
      if (staged.some((f) => !approved.includes(f))) throw new Refusal("unapproved-staged-path");
      if (plan.blockingPaths.some((f) => !staged.includes(f))) throw new Refusal("blocking-path-unstaged");
      if (staged.length === 0 && !bodyChanged) throw new Refusal("nothing-changed");
      await reverifyRows(st, ports, staged, "A");
      // A body-only round stages nothing: the EMPTY `QA-Fix: A` commit still makes `synchronize` fire.
      commits.push(await commitOne(st, ports, `fix(qa): reviewer class-A fixes for PR #${st.pr}`, "QA-Fix: A", true));
    }

    // ---- class B: ONE separate commit, never a combined trailer ----
    if (hasB) {
      const testPaths = [...plan.blockingTestPaths, ...plan.followUpTestPaths];
      for (const p of testPaths) {
        const after = ports.fs.read(join(st.prWorktree, p));
        // INV-7: a reviewer-added NEW file has no reviewed-head version, so its before-count is 0.
        const existed = await ports.git(["cat-file", "-e", `${plan.reviewedHead}:${p}`], st.prWorktree);
        if (after === null) {
          // An optional path the reviewer never created is fine; deleting an existing test file lowers its count to 0.
          if (existed.ok) throw new Refusal("case-count-lowered");
          continue;
        }
        let before = 0;
        if (existed.ok) {
          const shown = await ports.git(["show", `${plan.reviewedHead}:${p}`], st.prWorktree);
          if (!shown.ok) throw new Refusal("before-copy-unreadable");
          before = countTestCases(shown.stdout);
        }
        if (countTestCases(after) < before) throw new Refusal("case-count-lowered");
      }
      if (plan.blockingTestPaths.length > 0) {
        const add = await ports.git(["add", "--", ...plan.blockingTestPaths], st.prWorktree);
        if (!add.ok) throw new Refusal("stage-failed");
      }
      for (const p of [...plan.followUpTestPaths, ...SHARED_AB_BASELINES]) {
        await ports.git(["add", "--", p], st.prWorktree); /* intentional: an unedited optional path / untouched baseline is not an error */
      }
      const stagedB = await stagedNames(st, ports);
      const approvedB = [...plan.blockingTestPaths, ...plan.followUpTestPaths, ...SHARED_AB_BASELINES] as string[];
      if (stagedB.some((f) => !approvedB.includes(f))) throw new Refusal("unapproved-staged-path");
      if (plan.blockingTestPaths.some((f) => !stagedB.includes(f))) throw new Refusal("blocking-path-unstaged");
      if (stagedB.length === 0) throw new Refusal("nothing-changed");
      await reverifyRows(st, ports, stagedB, "B");
      commits.push(await commitOne(st, ports, `fix(qa): reviewer class-B test fixes for PR #${st.pr}`, "QA-Fix: B", false));
    }

    // ---- INV-8: the local deterministic proof(s), by absolute path under the master worktree, BEFORE any push ----
    const proof = `${st.masterWorktree}/scripts/ci/qa-fix-proof.ts`;
    const bases = hasB ? [plan.fixedSha] : [plan.reviewedHead, plan.fixedSha];
    for (const base of bases) {
      const r = await ports.runTrusted(proof, ["--base", base, "--head", "HEAD"], st.prWorktree);
      if (!r.ok) throw new Refusal("proof-failed");
    }

    // ---- INV-9: body BEFORE push (so `synchronize` carries it), then a plain fast-forward push ----
    if (plan.bodyFix) {
      const edit = await ports.gh(["pr", "edit", String(st.pr), "--repo", st.repo, "--body-file", st.bodyFile]);
      if (!edit.ok) throw new Refusal("body-edit-failed");
      flags.bodyEdited = true;
    }
    return await pushCommits(st, ports, commits);
  } catch (err) {
    if (err instanceof Refusal) return fail(err.reason);
    console.error("[qa-reviewer-commit] finish crashed:", err);
    return fail("crashed");
  }
}

/** Stage, verify, commit A then B, prove, edit the body, push, clean up. */
export async function finishReviewerCommit(statePath: string, ports: ReviewerCommitPorts): Promise<FinishResult> {
  const st = loadState(statePath, ports);
  if (st === null) return { ok: false, reason: "state-unreadable", pushed: false, newHead: null, qaFixes: [] };
  const flags: FinishFlags = { bodyEdited: false };
  const commits: string[] = [];
  let result = await runFinish(st, ports, flags, commits);
  if (!result.pushed && flags.bodyEdited) {
    // Restore ONLY an abort after the body edit and before the push; a failed restore is loud.
    const restore = await ports.gh(["pr", "edit", String(st.pr), "--repo", st.repo, "--body-file", st.origBodyFile]);
    if (!restore.ok) {
      console.error(`ERROR: QA body restore FAILED for PR #${st.pr}; report it in the verdict comment`);
      result = { ...result, bodyRestoreFailed: true, reason: `${result.reason ?? "refused"};body-restore-failed` };
    }
  }
  const warnings = [...(await cleanup(st, ports)), ...(await sessionWarnings(st, ports))];
  return warnings.length > 0 ? { ...result, warnings } : result;
}

/** Cleanup only: nothing was committed, pushed or edited by `open`. */
export async function abortReviewerCommit(
  statePath: string,
  ports: ReviewerCommitPorts,
): Promise<{ ok: boolean; reason?: string; warnings?: string[] }> {
  const st = loadState(statePath, ports);
  if (st === null) return { ok: false, reason: "state-unreadable" };
  const warnings = [...(await cleanup(st, ports)), ...(await sessionWarnings(st, ports))];
  return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
}

// ---------------------------------------------------------------------------
// Target lane composite phases: the playbook's shell variables do not survive
// between Bash calls, so everything a later step reads is persisted in `<dir>`.
// ---------------------------------------------------------------------------

/** `<dir>/outcome.json`: the head that will merge, its `qa-fixes` list and the verdict-comment note. */
export interface TargetOutcome {
  headSha: string;
  qaFixes: string[];
  note: string;
}

interface TargetRecord extends TargetOutcome {
  /** The plan half of the note; `target-finish` appends its own result to it. */
  planNote: string;
  /** The Target base checkout that owns `<dir>/session`; "" when no session was built. */
  workspace: string;
}

export type TargetOpenResult = TargetOutcome & { ok: boolean; reason: string; prWorktree: string | null; paths: string[] };
export type TargetFinishResult = TargetOutcome & { ok: boolean; reason?: string; warnings?: string[] };

const targetFiles = (dir: string) => ({
  session: join(dir, "session"),
  state: join(dir, "state.json"),
  outcome: join(dir, "outcome.json"),
});

async function removeTargetSession(dir: string, workspace: string, ports: ReviewerCommitPorts): Promise<string[]> {
  const { session } = targetFiles(dir);
  if (!ports.fs.exists(session)) return [];
  const r = await ports.git(["worktree", "remove", "-f", session], workspace);
  if (r.ok) return [];
  console.error(`[qa-reviewer-commit] ERROR: could not remove session worktree ${session}: ${r.stderr}`);
  return [`worktree-remove-failed:${session}`];
}

/** Plan, then (for a committable plan) build the Target session worktree and open the commit in it. */
export async function openTargetCommit(
  input: TargetPlanInput & { pr: number; repo: string; dir: string },
  ports: ReviewerCommitPorts,
): Promise<TargetOpenResult> {
  const files = targetFiles(input.dir);
  let planNote = "Reviewer commit: not planned";
  let workspace = "";
  const record = (note: string): TargetOutcome => {
    const outcome: TargetOutcome = { headSha: input.reviewedHead, qaFixes: [], note };
    ports.fs.write(files.outcome, JSON.stringify({ ...outcome, planNote, workspace }));
    return outcome;
  };
  const openNote = (reason: string): string => `${planNote}. Open: ${JSON.stringify({ ok: false, reason })}`;
  const stop = (ok: boolean, reason: string, note: string): TargetOpenResult => ({
    ...record(note),
    ok,
    reason,
    prWorktree: null,
    paths: [],
  });
  const refuseOpen = async (reason: string): Promise<TargetOpenResult> => {
    if (workspace !== "") await removeTargetSession(input.dir, workspace, ports);
    return stop(false, reason, openNote(reason));
  };
  try {
    ports.fs.rm(files.state); // a rerun must never finish an earlier run's session
    const plan = await planTargetReviewerCommit(input, ports);
    planNote = `Reviewer commit plan: ${JSON.stringify({ reason: plan.reason, planned: plan.followUpPaths, refused: plan.refused })}`;
    if (plan.action === "none") return stop(plan.ok, plan.reason, planNote);
    const target = readTargetSurface(ports);
    if (target === null) return await refuseOpen("risk-surface-unresolved");
    workspace = target.workspace;
    await removeTargetSession(input.dir, workspace, ports); // a leftover would fail `worktree add`
    const fetched = await ports.git(["fetch", "origin"], workspace);
    const added = fetched.ok ? await ports.git(["worktree", "add", "--detach", files.session, "origin/main"], workspace) : fetched;
    if (!added.ok) {
      console.error(`[qa-reviewer-commit] ERROR: Target session setup failed: ${added.stderr}`);
      return await refuseOpen("session-setup-failed");
    }
    // `open` reads its session tree from the default cwd: bind that default to the Target session.
    const inSession: ReviewerCommitPorts = { ...ports, git: (args, cwd) => ports.git(args, cwd ?? files.session) };
    const opened = await openReviewerCommit({ plan, pr: input.pr, repo: input.repo, stateFile: files.state }, inSession);
    if ("reason" in opened) return await refuseOpen(opened.reason);
    const outcome = record(`${planNote}. Result: ${JSON.stringify({ ok: false, reason: "not-finished" })}`);
    return { ...outcome, ok: true, reason: plan.reason, prWorktree: opened.prWorktree, paths: plan.followUpPaths };
  } catch (err) {
    console.error("[qa-reviewer-commit] target-open crashed:", err);
    return { headSha: input.reviewedHead, qaFixes: [], note: openNote("crashed"), ok: false, reason: "crashed", prWorktree: null, paths: [] };
  }
}

function loadTargetRecord(path: string, ports: ReviewerCommitPorts): TargetRecord | null {
  const text = ports.fs.read(path);
  const raw = text === null ? undefined : tryParse(text);
  if (!isRecord(raw)) return null;
  const { headSha, note, planNote, workspace, qaFixes } = raw;
  if (typeof headSha !== "string" || typeof note !== "string" || typeof planNote !== "string" || typeof workspace !== "string") return null;
  return { headSha, note, planNote, workspace, qaFixes: Array.isArray(qaFixes) ? qaFixes.map(String) : [] };
}

/** Finish the open Target commit, remove the session worktree and rewrite `<dir>/outcome.json`. */
export async function finishTargetCommit(dir: string, ports: ReviewerCommitPorts): Promise<TargetFinishResult> {
  const files = targetFiles(dir);
  try {
    const prior = loadTargetRecord(files.outcome, ports);
    if (prior === null) return { ok: false, reason: "outcome-unreadable", headSha: "", qaFixes: [], note: "" };
    const { headSha, qaFixes, note } = prior;
    if (ports.fs.read(files.state) === null) return { ok: false, reason: "nothing-open", headSha, qaFixes, note };
    const done = await finishReviewerCommit(files.state, ports);
    const result = { ok: done.ok, reason: done.reason, qaFixes: done.qaFixes, fixedPaths: done.fixedPaths ?? [] };
    const outcome: TargetOutcome = {
      headSha: done.ok && done.newHead !== null ? done.newHead : headSha,
      qaFixes: done.qaFixes,
      note: `${prior.planNote}. Result: ${JSON.stringify(result)}`,
    };
    // Persist the pushed head BEFORE the cleanup: a push is final.
    ports.fs.write(files.outcome, JSON.stringify({ ...outcome, planNote: prior.planNote, workspace: prior.workspace }));
    ports.fs.rm(files.state);
    const warnings = [...(done.warnings ?? []), ...(await removeTargetSession(dir, prior.workspace, ports))];
    return {
      ...outcome,
      ok: done.ok,
      ...(done.reason !== undefined ? { reason: done.reason } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    console.error("[qa-reviewer-commit] target-finish crashed:", err);
    return { ok: false, reason: "crashed", headSha: "", qaFixes: [], note: "Reviewer commit: finish crashed" };
  }
}

/** Production ports: GitHub CLI Adapter + git seam + node fs. */
export async function createReviewerCommitPorts(
  target?: { selector: TargetSelector; workspace: string },
): Promise<ReviewerCommitPorts> {
  const { ghExec } = await import("../../src/github/gh.ts");
  const { gitExec } = await import("../../src/github/git.ts");
  const { runExec } = await import("../../src/github/exec.ts");
  const { collectTargetFacts } = await import("../target/print-target-facts.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const toCmd = (r: { ok: boolean; data?: { stdout: string }; stderr?: string }): CmdResult =>
    r.ok ? { ok: true, stdout: (r.data as { stdout: string }).stdout } : { ok: false, stderr: r.stderr ?? "" };
  return {
    // The manifest root is passed explicitly: neither a PR-head worktree nor TARGET_MANIFEST_ROOT supplies it.
    targetFacts: () => {
      const cli = target ? { ok: true as const, ...target } : resolveCliTarget();
      // intentional: an unresolvable Target (several active) names an empty id, which the seam refuses fail-closed
      if (cli.ok === false) return collectTargetFacts({ targetId: "" });
      return collectTargetFacts({ ...cli.selector, root: cli.workspace });
    },
    orchestratorRoot: resolve(import.meta.dirname, "..", ".."),
    async git(args, cwd) {
      return toCmd(await gitExec(args, { timeout: 180_000, ...(cwd !== undefined ? { cwd } : {}) }));
    },
    async gh(args) {
      return toCmd(await ghExec(args, { timeout: 60_000 }));
    },
    async runTrusted(script, args, cwd) {
      const raw = await runExec(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], { cwd, timeout: 900_000 });
      return raw.exitCode === 0 && !raw.timedOut && !raw.spawnErrorCode
        ? { ok: true, stdout: raw.stdout, stderr: raw.stderr }
        : { ok: false, stderr: raw.stderr, stdout: raw.stdout };
    },
    fs: {
      mkdtemp: (prefix) => fs.mkdtempSync(join(os.tmpdir(), prefix)),
      read(path) {
        try {
          return fs.readFileSync(path, "utf8");
        } catch {
          /* intentional: an absent file is an absent fact, the callers decide */
          return null;
        }
      },
      write: (path, text) => fs.writeFileSync(path, text),
      exists: (path) => fs.existsSync(path),
      rm: (path) => fs.rmSync(path, { recursive: true, force: true }),
      symlink: (target, path) => fs.symlinkSync(target, path),
    },
  };
}

async function main(): Promise<void> {
  let code = 0;
  try {
    const argv = process.argv.slice(2);
    const sub = argv[0];
    const flags = parseTargetFlags(argv);
    if (flags.targetId === null) throw new UsageError("usage: --target needs a Target id");
    const cli = resolveCliTarget({ targetId: flags.targetId, allowOnboarding: flags.allowOnboarding });
    if (cli.ok === false) {
      console.error(`[qa-reviewer-commit] ${cli.code}: ${cli.errors.join("; ")}`);
      process.stdout.write(`${JSON.stringify({ ok: false, reason: cli.code })}\n`);
      process.exit(1);
    }
    const ports = await createReviewerCommitPorts(cli);
    let result: { ok: boolean };
    if (sub === "open") {
      const planPath = flagValue(argv, "--plan");
      const pr = Number(flagValue(argv, "--pr"));
      if (planPath === undefined || !Number.isInteger(pr) || pr < 1) {
        throw new UsageError("usage: reviewer-commit.ts open --plan <plan.json> --pr N [--repo owner/name]");
      }
      const text = ports.fs.read(planPath);
      result = await openReviewerCommit(
        { plan: text === null ? undefined : tryParse(text), pr, repo: flagValue(argv, "--repo") ?? resolveGithubRepo() },
        ports,
      );
    } else if (sub === "target-plan" || sub === "target-open") {
      const findings = flagValue(argv, "--findings");
      const head = flagValue(argv, "--head");
      const headRef = flagValue(argv, "--head-ref");
      if (findings === undefined || head === undefined || headRef === undefined) {
        throw new UsageError(`usage: reviewer-commit.ts ${sub} --verdict PASS|FAIL --findings <file> --head <sha> --head-ref <branch>`);
      }
      const text = ports.fs.read(findings);
      const input = { verdict: flagValue(argv, "--verdict"), findings: text === null ? undefined : tryParse(text), reviewedHead: head, headRef };
      if (sub === "target-plan") {
        result = await planTargetReviewerCommit(input, ports);
      } else {
        const pr = Number(flagValue(argv, "--pr"));
        const repo = flagValue(argv, "--repo");
        const dir = flagValue(argv, "--dir");
        if (!Number.isInteger(pr) || pr < 1 || repo === undefined || dir === undefined) {
          throw new UsageError("usage: reviewer-commit.ts target-open <target-plan flags> --pr N --repo owner/name --dir <dir>");
        }
        result = await openTargetCommit({ ...input, pr, repo, dir: resolve(dir) }, ports);
      }
    } else if (sub === "target-finish") {
      const dir = flagValue(argv, "--dir");
      if (dir === undefined) throw new UsageError("usage: reviewer-commit.ts target-finish --dir <dir>");
      result = await finishTargetCommit(resolve(dir), ports);
    } else if (sub === "finish" || sub === "abort") {
      const state = flagValue(argv, "--state");
      if (state === undefined) throw new UsageError(`usage: reviewer-commit.ts ${sub} --state <stateFile>`);
      result = sub === "finish" ? await finishReviewerCommit(state, ports) : await abortReviewerCommit(state, ports);
    } else {
      throw new UsageError("usage: reviewer-commit.ts target-plan|target-open|target-finish|open|finish|abort ...");
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    code = result.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(JSON.stringify({ code: err.code, issues: [{ message: err.message }] }));
      code = 2;
    } else {
      console.error("[qa-reviewer-commit] failed, no result produced:", err);
      code = 1;
    }
  }
  process.stdout.write("", () => process.exit(code));
}

if (isEntrypoint(import.meta.url)) {
  await main();
}
