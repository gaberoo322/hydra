/**
 * github/repo-handle.ts — the one home of the Orchestrator's repo handle and
 * the env names that override it (issue #5898).
 *
 * Zero imports on purpose: the small `scripts/ci` and `scripts/qa` CLIs import
 * it without pulling the logger or the `gh` adapter. `issues.ts` re-exports
 * {@link DEFAULT_GITHUB_REPO} and {@link resolveGithubRepo}.
 *
 * Two resolvers, two questions:
 *   - {@link resolveGithubRepo} — the repo IDENTITY: lifecycle claim/journal
 *     keys and the default `gh` target.
 *   - {@link resolveAutopilotGhRepo} — the repo the autopilot/drainer `gh`
 *     calls target. `HYDRA_AUTOPILOT_REPO` redirects those calls (the test
 *     fixture convention) without moving any Redis key.
 *
 * `scripts/autopilot/recover-stale.sh` and `scripts/autopilot/reap_ghrefs.py`
 * cannot import this file; they apply the {@link resolveAutopilotGhRepo}
 * precedence themselves.
 */

/** The default GitHub repo handle (`owner/name`) for the orchestrator's own issues. */
export const DEFAULT_GITHUB_REPO = "gaberoo322/hydra";

/**
 * The one `owner/name` repo-handle character class (ADR-0048 Decision 9). The
 * HTTP `RepoHandleSchema` and both Redis index-member parsers build from it, so
 * tightening it moves them together (a handle the schema accepts can never
 * parse as a legacy bare ref).
 */
export const REPO_HANDLE_PATTERN = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";

/** The env value trimmed, or `undefined` when unset or blank. */
function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve the repo identity. A caller-supplied `override` (the legacy
 * `deps.githubRepo` injection seam) wins, and an empty-string override is
 * returned verbatim so an `if (!repo) return []` guard still fires at the call
 * site. Otherwise `HYDRA_GITHUB_REPO`, else {@link DEFAULT_GITHUB_REPO}.
 */
export function resolveGithubRepo(override?: string): string {
  if (override !== undefined) return override;
  return nonBlank(process.env.HYDRA_GITHUB_REPO) ?? DEFAULT_GITHUB_REPO;
}

/**
 * Legacy dual-read gate (repo-qualified Redis keys): only the Orchestrator
 * repo's reads consult a legacy unqualified key. Fails closed for every other
 * repo. REMOVAL CONDITION: delete this and every caller's legacy branch 30
 * days after the repo-qualified keys deploy (the longest TTL is 30 days).
 */
export function isLegacyReadRepo(repo: string): boolean {
  return repo === resolveGithubRepo();
}

/**
 * Resolve the `gh`-facing repo for the autopilot/drainer scripts from the env
 * handed in: `HYDRA_AUTOPILOT_REPO`, else `HYDRA_GITHUB_REPO`, else
 * {@link DEFAULT_GITHUB_REPO}. Never use it to build a Redis key.
 */
export function resolveAutopilotGhRepo(env: NodeJS.ProcessEnv = process.env): string {
  return nonBlank(env.HYDRA_AUTOPILOT_REPO) ?? nonBlank(env.HYDRA_GITHUB_REPO) ?? DEFAULT_GITHUB_REPO;
}
