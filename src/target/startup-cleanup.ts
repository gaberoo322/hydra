/**
 * Startup cleanup of the Target checkouts: on service boot, put every active
 * Target's checkout back on its base branch and delete stale local `feature/*`
 * branches.
 *
 * The Targets come from the Target Registry (ADR-0048 Decision 2). A registry that
 * does not load, or that holds no active Target, cleans nothing and is logged; it
 * never stops the boot. Orphan worktrees are reclaimed first, because a registered
 * worktree that still holds a branch makes `git branch -D` fail.
 *
 * Never throws. All git goes through the injected `gitExec` (the GitHub CLI
 * Adapter seam), which returns result objects.
 */
import { isGhFailure } from "../github/exec.ts";
import type { gitExec as GitExec } from "../github/git.ts";
import { logger } from "../logger.ts";
import type { ListActiveTargetsResult } from "../target-registry.ts";

export interface StartupCleanupDeps {
  gitExec: typeof GitExec;
  listActive: () => ListActiveTargetsResult;
  /** Reclaims orphan worktrees across the fleet; returns how many. */
  pruneWorktrees: () => Promise<number>;
}

const GIT_TIMEOUT_MS = 5000;

export async function cleanTargetCheckouts(deps: StartupCleanupDeps): Promise<void> {
  const listed = deps.listActive();
  if (listed.ok === false) {
    logger.error({ code: listed.code, errors: listed.errors }, "[startup] Target registry did not load; no Target checkout cleaned");
    return;
  }
  logger.info(
    { targets: listed.targets.map((t) => ({ id: t.id, workspace: t.workspace })) },
    listed.targets.length === 0 ? "[startup] no active Target in the registry" : "[startup] active Targets",
  );

  try {
    const reclaimed = await deps.pruneWorktrees();
    if (reclaimed > 0) logger.info({ reclaimed }, "[startup] reclaimed orphan worktrees before the stale-branch sweep");
  } catch (err) {
    logger.error({ err }, "[startup] worktree prune failed");
  }

  for (const target of listed.targets) {
    try {
      await sweepStaleBranches(deps.gitExec, target.id, target.workspace, target.baseBranch);
    } catch (err) {
      logger.error({ err, target: target.id }, "[startup] branch cleanup failed");
    }
  }
}

async function sweepStaleBranches(gitExec: typeof GitExec, target: string, cwd: string, baseBranch: string): Promise<void> {
  const gitOpts = { cwd, timeout: GIT_TIMEOUT_MS };
  // Best-effort: checkout may fail if already on the base branch or in a dirty state.
  const checkout = await gitExec(["checkout", baseBranch], gitOpts);
  if (isGhFailure(checkout)) {
    logger.error({ target, baseBranch, code: checkout.code }, "[startup] checkout of the base branch skipped");
  }
  const listed = await gitExec(["branch", "--list", "feature/*"], gitOpts);
  if (isGhFailure(listed)) {
    logger.error({ target, code: listed.code }, "[startup] git branch --list failed; stale-branch sweep skipped");
    return;
  }
  // `git branch` prefixes the checked-out branch with `*` (HEAD) or `+` (another worktree).
  const stale = listed.data.stdout
    .split("\n")
    .map((b) => b.trim().replace(/^[+*]\s+/, ""))
    .filter(Boolean);
  let deleted = 0;
  for (const branch of stale) {
    const res = await gitExec(["branch", "-D", branch], gitOpts);
    if (isGhFailure(res)) logger.error({ target, branch, code: res.code }, "[startup] git branch -D skipped");
    else deleted++;
  }
  if (deleted > 0) logger.info({ target, deleted }, "[startup] deleted stale feature branches");
}
