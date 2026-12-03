/**
 * Repo-env cases shared by the shell and Python parity tests against
 * `resolveAutopilotGhRepo` (issue #5898).
 */

export const REPO_ENV_CASES: ReadonlyArray<Record<string, string>> = [
  {},
  { HYDRA_AUTOPILOT_REPO: "", HYDRA_GITHUB_REPO: "" },
  { HYDRA_GITHUB_REPO: "acme/identity" },
  { HYDRA_AUTOPILOT_REPO: "acme/gh", HYDRA_GITHUB_REPO: "acme/identity" },
  { HYDRA_AUTOPILOT_REPO: "   ", HYDRA_GITHUB_REPO: " acme/identity " },
];

/** The process env with the repo overrides replaced by exactly `repoEnv`. */
export function repoChildEnv(repoEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HYDRA_AUTOPILOT_REPO;
  delete env.HYDRA_GITHUB_REPO;
  return { ...env, ...repoEnv };
}
