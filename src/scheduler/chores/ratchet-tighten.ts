/**
 * Ratchet-tighten chore (issue #5775, parent epic #5772).
 *
 * One of the Housekeeping chore family (`src/scheduler/chores/`). A ceiling Ratchet whose
 * measurement sits below its committed baseline passes with a hint (#5773), so the baselines drift
 * above the tree until something lowers them. This chore is that something: once a day it runs
 * `npm run ratchets:tighten` (`scripts/ci/ratchets-tighten.ts --json`, #5774) in a FRESH detached
 * worktree off `origin/master` and, when that wrote any baseline file, opens ONE pull request with
 * the lowered baselines, or force-pushes a fresh commit to the one that is already open.
 *
 * Hard rules (the design-concept invariants of issue #5775):
 *   - NEVER the main tree: every write and git mutation happens in the temp worktree, which is
 *     removed in a `finally` on every path.
 *   - ONLY baseline files, NEVER Verifier Core: an independent post-run path guard compares the
 *     worktree's changed set with the CLI-reported written set and the reported ceiling baselines,
 *     and rejects any `isVerifierCore` path. A violation is outcome `refused`: nothing is pushed.
 *   - AT MOST ONE open PR: identified by the fixed head branch {@link TIGHTEN_BRANCH}.
 *   - CEILINGS NEVER RISE: only the tighten CLI runs, which never raises or adds a row.
 *   - NEVER MERGES: no auto-merge, no approval, no QA verdict.
 *   - NEVER THROWS (STD-VERIFY-NEVER-THROW): a result object, every fault folded to `failed`.
 *
 * The tighten run takes ~80-90s, longer than the hourly timer's 30s curl budget, so the registry's
 * work thunk goes through {@link launchRatchetTighten}: a detached run behind a single-flight latch
 * that returns at once. The CLI's exit code is NOT the success signal (exit 2 is the steady state
 * in a fresh worktree because the zizmor ratchet has no results file); the parsed `--json` result's
 * `files` list is.
 */

import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execWithGroupCleanup } from "../../exec-with-timeout.ts";
import { gitExec, worktreeRemove } from "../../github/git.ts";
import { isGhFailure } from "../../github/exec.ts";
import { createPr, listOpenPrs } from "../../github/prs.ts";
import { isIssueReadFailure } from "../../github/issues.ts";
import { isVerifierCore } from "../../untouchable.ts";
import { logger } from "../../logger.ts";
import { setRatchetTightenLastRun } from "../../redis/housekeeping.ts";

/** The chore-owned head branch: its open PR is THE tighten PR. Force-pushing it is safe. */
export const TIGHTEN_BRANCH = "hydra/ratchet-tighten";
/** The label the tighten PR carries (the createPr provenance-label slot). */
const TIGHTEN_LABEL = "skip-changelog";
/** Upper bound for the tighten subprocess (it measures every ceiling ratchet, `tsc` included). */
const TIGHTEN_TIMEOUT_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 120_000;

export type RatchetTightenOutcome = "opened" | "updated" | "unchanged" | "no-slack" | "refused" | "failed";

export interface RatchetTightenResult {
  outcome: RatchetTightenOutcome;
  prNumber?: number;
  prUrl?: string;
  /** Baseline files the tighten CLI reported as written. */
  files: string[];
  /** Policy ids of the ratchets that crashed during the tighten walk. */
  crashedRatchets: string[];
  /** Rows left over their ceiling (never touched). */
  blocked: number;
  reason?: string;
}

/** The slice of the `--json` result line the chore reads. */
export interface TightenJson {
  files: string[];
  baselines: string[];
  crashedIds: string[];
  blocked: number;
}

export interface TightenRun {
  exitCode: number;
  stdout: string;
  timedOut: boolean;
}

type GitResult = Awaited<ReturnType<typeof gitExec>>;

export interface RatchetTightenDeps {
  /** The orchestrator checkout the worktree is cut from. Defaults to this checkout's root. */
  repoRoot?: string;
  /** Parent directory for the temp worktree + PR body. Defaults to `os.tmpdir()`. */
  tmpRoot?: string;
  /** Run a git subcommand; matches `github/git::gitExec`. */
  git?: (args: string[], opts: { cwd?: string; timeout?: number }) => Promise<GitResult>;
  /** Run the tighten CLI with `cwd` = the worktree. */
  runTighten?: (worktreePath: string) => Promise<TightenRun>;
  listOpenPrs?: typeof listOpenPrs;
  createPr?: typeof createPr;
  worktreeRemove?: typeof worktreeRemove;
  /** Make the temp dir; returns its path. */
  makeTempDir?: (parent: string) => Promise<string>;
  /** Link the repo's node_modules into the worktree. */
  linkNodeModules?: (repoRoot: string, worktreePath: string) => Promise<void>;
  /** Write the PR body file. */
  writeBody?: (path: string, body: string) => Promise<void>;
  /** Remove the temp dir (recursive, forced). */
  removeDir?: (path: string) => Promise<void>;
}

const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

async function defaultRunTighten(worktreePath: string): Promise<TightenRun> {
  const r = await execWithGroupCleanup(
    "npx",
    ["tsx", "scripts/ci/ratchets-tighten.ts", "--json"],
    { cwd: worktreePath, timeout: TIGHTEN_TIMEOUT_MS },
  );
  return { exitCode: r.exitCode, stdout: r.stdout, timedOut: r.timedOut };
}

/** Parse the last non-empty stdout line of the tighten CLI. Null when it is not the expected shape. */
export function parseTightenJson(stdout: string): TightenJson | null {
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(last);
  } catch {
    // intentional: an unparseable line is the null return; the caller logs it as outcome 'failed'
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const strings = (v: unknown): string[] | null =>
    Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  const files = strings(o.files);
  const baselines = strings(o.baselines);
  const crashedIds = strings(o.crashedIds);
  if (!files || !baselines || !crashedIds) return null;
  return { files, baselines, crashedIds, blocked: typeof o.blocked === "number" ? o.blocked : 0 };
}

/** Changed paths from `git status --porcelain`; null when a rename/copy row makes the set ambiguous. */
export function parsePorcelainPaths(stdout: string): string[] | null {
  const paths: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const path = line.slice(3).trim();
    if (path.includes(" -> ")) return null;
    paths.push(path.replace(/^"|"$/g, ""));
  }
  return paths;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
}

function prBody(baselines: readonly string[], files: readonly string[]): string {
  return [
    "Automated by the ratchet-tighten housekeeping chore (issue #5775, epic #5772).",
    "",
    "Lowers every stale ceiling baseline row to the measured tree. Ceilings only go down: the chore",
    "runs `npm run ratchets:tighten`, which never raises or adds a row. This branch is force-pushed",
    "fresh off master on each run, so the PR always equals master's ceilings lowered to master's tree.",
    "",
    `Written this run: ${files.map((f) => `\`${f}\``).join(", ")}.`,
    "",
    "## Files in scope",
    "",
    ...baselines.map((b) => `- \`${b}\``),
    "",
    "Tier: 3 (ceiling baseline files only; no Verifier Core path)",
    "Merge danger: two-way — baseline JSON only, `git revert` restores the previous ceilings.",
    "",
  ].join("\n");
}

/**
 * Run one tighten pass. Never throws: every fault folds to outcome `failed` (or `refused` when the
 * path guard rejects the worktree's changes).
 */
export async function runRatchetTighten(deps: RatchetTightenDeps = {}): Promise<RatchetTightenResult> {
  const result: RatchetTightenResult = { outcome: "failed", files: [], crashedRatchets: [], blocked: 0 };
  const fail = (outcome: RatchetTightenOutcome, reason: string): RatchetTightenResult => ({ ...result, outcome, reason });

  const repoRoot = deps.repoRoot ?? DEFAULT_REPO_ROOT;
  const git = deps.git ?? gitExec;
  const runTighten = deps.runTighten ?? defaultRunTighten;
  const listPrs = deps.listOpenPrs ?? listOpenPrs;
  const openPr = deps.createPr ?? createPr;
  const removeWorktree = deps.worktreeRemove ?? worktreeRemove;
  const makeTempDir = deps.makeTempDir ?? ((parent: string) => mkdtemp(join(parent, "ratchet-tighten-")));
  const linkNodeModules =
    deps.linkNodeModules ??
    (async (root: string, wt: string) => {
      await symlink(join(root, "node_modules"), join(wt, "node_modules"));
    });
  const writeBody = deps.writeBody ?? ((path: string, body: string) => writeFile(path, body, "utf8"));
  const removeDir = deps.removeDir ?? ((path: string) => rm(path, { recursive: true, force: true }));

  let tempDir: string | null = null;
  let worktreePath: string | null = null;
  try {
    tempDir = await makeTempDir(deps.tmpRoot ?? tmpdir());
    worktreePath = join(tempDir, "wt");
    // INV-1: the worktree is never the main tree.
    if (resolve(worktreePath) === resolve(repoRoot)) return fail("failed", "worktree path equals the repo root");

    const fetched = await git(["-C", repoRoot, "fetch", "origin", "master"], { timeout: GIT_TIMEOUT_MS });
    if (isGhFailure(fetched)) return fail("failed", `git fetch origin master failed (${fetched.code})`);
    const added = await git(
      ["-C", repoRoot, "worktree", "add", "--detach", worktreePath, "origin/master"],
      { timeout: GIT_TIMEOUT_MS },
    );
    if (isGhFailure(added)) {
      worktreePath = null; // nothing registered, nothing to remove
      return fail("failed", `git worktree add failed (${added.code})`);
    }
    await linkNodeModules(repoRoot, worktreePath);

    const run = await runTighten(worktreePath);
    if (run.timedOut) return fail("failed", "tighten run timed out");
    // INV-8: 0/1/2 are all legitimate; anything else is a crash of the CLI itself.
    if (![0, 1, 2].includes(run.exitCode)) return fail("failed", `tighten exited ${run.exitCode}`);
    const parsed = parseTightenJson(run.stdout);
    if (!parsed) return fail("failed", "tighten printed no parseable JSON result");
    result.files = parsed.files;
    result.crashedRatchets = parsed.crashedIds;
    result.blocked = parsed.blocked;

    // INV-5: nothing stale, nothing to do. An open tighten PR is left alone.
    if (parsed.files.length === 0) return { ...result, outcome: "no-slack" };

    // INV-2: independent path guard, never trusting the CLI alone.
    const status = await git(["-C", worktreePath, "status", "--porcelain", "--untracked-files=all"], {
      timeout: GIT_TIMEOUT_MS,
    });
    if (isGhFailure(status)) return fail("failed", `git status failed (${status.code})`);
    const changed = parsePorcelainPaths(status.data.stdout)?.filter((p) => p !== "node_modules") ?? null;
    if (!changed) return fail("refused", "worktree status holds a rename or copy row");
    if (!sameSet(changed, parsed.files)) {
      return fail("refused", `changed paths [${changed.join(", ")}] differ from the written files [${parsed.files.join(", ")}]`);
    }
    const stray = parsed.files.filter((f) => !parsed.baselines.includes(f));
    if (stray.length > 0) return fail("refused", `written path(s) outside the ceiling baselines: ${stray.join(", ")}`);
    const core = parsed.files.filter((f) => isVerifierCore(f));
    if (core.length > 0) return fail("refused", `Verifier Core path(s) in the change set: ${core.join(", ")}`);

    // INV-3: the one open tighten PR is found by its fixed head branch.
    const open = await listPrs({ head: TIGHTEN_BRANCH });
    if (isIssueReadFailure(open)) return fail("failed", `open-PR lookup failed (${open.code})`);
    const existing = open.rows[0];

    if (existing) {
      // INV-4: byte-identical to the branch already pushed means no push and no CI churn.
      const fetchedBranch = await git(["-C", worktreePath, "fetch", "origin", TIGHTEN_BRANCH], {
        timeout: GIT_TIMEOUT_MS,
      });
      if (fetchedBranch.ok) {
        const diff = await git(
          ["-C", worktreePath, "diff", "--name-only", "FETCH_HEAD", "--", ...parsed.baselines],
          { timeout: GIT_TIMEOUT_MS },
        );
        if (diff.ok && diff.data.stdout.trim() === "") {
          return { ...result, outcome: "unchanged", prNumber: existing.number, prUrl: existing.url };
        }
      }
    }

    const staged = await git(["-C", worktreePath, "add", "--", ...parsed.files], { timeout: GIT_TIMEOUT_MS });
    if (isGhFailure(staged)) return fail("failed", `git add failed (${staged.code})`);
    const message = `chore(ratchets): lower stale ceiling baselines to the tree\n\nFiles: ${parsed.files.join(", ")}`;
    const committed = await git(["-C", worktreePath, "commit", "--no-verify", "-m", message], {
      timeout: GIT_TIMEOUT_MS,
    });
    if (isGhFailure(committed)) return fail("failed", `git commit failed (${committed.code})`);
    const pushed = await git(
      ["-C", worktreePath, "push", "--force", "origin", `HEAD:refs/heads/${TIGHTEN_BRANCH}`],
      { timeout: GIT_TIMEOUT_MS },
    );
    if (isGhFailure(pushed)) return fail("failed", `git push failed (${pushed.code})`);

    if (existing) return { ...result, outcome: "updated", prNumber: existing.number, prUrl: existing.url };

    const bodyFile = join(tempDir, "pr-body.md");
    await writeBody(bodyFile, prBody(parsed.baselines, parsed.files));
    const created = await openPr({
      base: "master",
      head: TIGHTEN_BRANCH,
      title: "chore(ratchets): lower stale ceiling baselines to the tree",
      bodyFile,
      label: TIGHTEN_LABEL,
    });
    if (created.ok === false) return fail("failed", `gh pr create failed (${created.code})`);
    return { ...result, outcome: "opened", prUrl: created.url };
  } catch (err: any) {
    logger.error({ err }, "ratchet-tighten: unexpected fault");
    return fail("failed", `unexpected fault: ${err?.message ?? String(err)}`);
  } finally {
    // INV-1: the worktree and its temp dir go on every path.
    if (worktreePath) {
      try {
        const removed = await removeWorktree(worktreePath, { cwd: repoRoot });
        if (isGhFailure(removed)) logger.warn({ code: removed.code }, "ratchet-tighten: worktree remove failed");
      } catch (err) {
        logger.warn({ err }, "ratchet-tighten: worktree remove threw");
      }
    }
    if (tempDir) {
      try {
        await removeDir(tempDir);
      } catch (err) {
        logger.warn({ err, tempDir }, "ratchet-tighten: temp dir removal failed");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Detached launch behind a single-flight latch (INV-9) + cadence stamp (INV-10)
// ---------------------------------------------------------------------------

let inFlight = false;

export interface LaunchDeps {
  /** The run to launch. Defaults to {@link runRatchetTighten}. */
  run?: () => Promise<RatchetTightenResult>;
  /** Persist the cadence stamp. Defaults to the `src/redis/housekeeping.ts` setter. */
  setLastRun?: (value: string) => Promise<void>;
  now?: () => number;
}

/** Test seam: reset the module-level latch. */
export function resetRatchetTightenLatch(): void {
  inFlight = false;
}

/**
 * Start a tighten run without awaiting it. Returns `false` when a run is already in flight (the
 * registry counts that as skipped), `true` once a run was started. The run's result is logged when
 * it settles, and the cadence stamp is written whatever the outcome so a persistent failure retries
 * daily, not hourly. Never throws.
 */
export function launchRatchetTighten(deps: LaunchDeps = {}): boolean {
  if (inFlight) return false;
  // Structural INV-12 guard: under the node test runner the REAL run (worktree + push + PR) is
  // never launched; only an injected `run` may execute, so an unstubbed runHousekeeping caller
  // cannot reach it.
  if (!deps.run && process.env.NODE_TEST_CONTEXT !== undefined) return false;
  inFlight = true;
  const run = deps.run ?? (() => runRatchetTighten());
  const setLastRun = deps.setLastRun ?? setRatchetTightenLastRun;
  const now = deps.now ?? Date.now;
  void (async () => {
    try {
      const res = await run();
      if (res.outcome === "refused" || res.outcome === "failed") {
        logger.error({ ...res }, `ratchet-tighten: ${res.outcome}`);
      } else {
        logger.info({ ...res }, `ratchet-tighten: ${res.outcome}`);
      }
    } catch (err) {
      logger.error({ err }, "ratchet-tighten: run rejected");
    }
    try {
      await setLastRun(String(now()));
    } catch (err) {
      logger.error({ err }, "ratchet-tighten: cadence stamp write failed");
    } finally {
      inFlight = false;
    }
  })();
  return true;
}
