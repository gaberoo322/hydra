/**
 * target-config — the CURRENT Target's identity, for callers that name no Target id.
 *
 * Every value comes from the Target Registry (`config/fleet/targets.yaml`, read by
 * `src/target-registry.ts`) and nowhere else (ADR-0048 Decision 2): no environment
 * variable and no built-in default names a Target. "Current" means the registry's
 * single `active` entry. When there is none, when several are active, or when the
 * registry does not load, every getter throws {@link TargetUnresolvedError} rather
 * than guess: a guessed Target sends writes to the wrong repo.
 *
 * Callers that must not throw (merge, verification and board code, and anything on
 * the service's boot path) call `resolveCurrentTarget()` / `listActiveTargets()`
 * directly and branch on the result's `code`. Callers that already hold a Target id
 * use `lookupTarget(id)`.
 *
 * Import rule: `src/errors.ts` plus `src/target-registry.ts` (whose own imports are
 * `src/config-yaml.ts` and the registry schema); nothing in that chain imports
 * this module.
 */

import { TargetUnresolvedError } from "./errors.ts";
import { resolveCurrentTarget, type ResolvedTarget } from "./target-registry.ts";

/** The registry's single active Target. Throws {@link TargetUnresolvedError} when there is not exactly one. */
function currentTarget(): ResolvedTarget {
  const current = resolveCurrentTarget();
  if (current.ok === false) {
    throw new TargetUnresolvedError(
      `[target-config] no single current Target (${current.code}): ${current.errors.join("; ")}`,
      current.code,
    );
  }
  return current.target;
}

/** The current Target's id (its registry slug). */
export function getTargetName(): string {
  return currentTarget().id;
}

/** Absolute path to the current Target's workspace. */
export function getTargetWorkspace(): string {
  return currentTarget().workspace;
}

/**
 * Returns the systemd unit name for the target project's web service,
 * e.g. `hydra-betting-web.service`. Derived from `getTargetName()`.
 */
export function getTargetServiceName(): string {
  return targetServiceNameFor(getTargetName());
}

/** The systemd unit name for a given Target id: the one place the `<id>-web.service` shape lives. */
export function targetServiceNameFor(id: string): string {
  return `${id}-web.service`;
}

/**
 * Returns the directory-name prefix for per-cycle git worktrees,
 * e.g. `hydra-betting-worktree`. Derived from `getTargetName()`.
 */
export function getTargetWorktreePrefix(): string {
  return `${getTargetName()}-worktree`;
}

/** The current Target's GitHub repo, in `owner/repo` form. */
export function getTargetGithubRepo(): string {
  return currentTarget().repo;
}

/** The GitHub commit URL for `sha` in the current Target's repo. */
export function getTargetCommitUrl(sha: string): string {
  return `https://github.com/${getTargetGithubRepo()}/commit/${sha}`;
}

/**
 * Base URL of the current Target's web service, or "" when its registry entry
 * declares no `webUrl` (such a Target has no web service to read; a fetch built
 * on "" fails instead of reaching another Target's service).
 */
export function getTargetWebUrl(): string {
  return currentTarget().webUrl ?? "";
}
