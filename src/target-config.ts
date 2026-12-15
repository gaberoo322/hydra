/**
 * target-config — single source of truth for the orchestrator's Target Project paths.
 *
 * Per ADR-0002 ("one target per orchestrator instance"), one orchestrator process
 * builds exactly one target. The operator switches targets by editing two env vars
 * and restarting the service:
 *
 *   - HYDRA_PROJECT_WORKSPACE — absolute path to the target workspace
 *   - HYDRA_TARGET_NAME       — short slug (drives systemd unit + worktree prefix)
 *
 * Multi-target abstractions are explicitly out of scope; every helper here returns
 * a single string. See `docs/reference.md` ("ADR-0002 target swap") for the full
 * env-var contract and `docs/adr/0002-single-target-per-orchestrator-instance.md`
 * for the architectural rationale.
 *
 * Identity resolution: when the Target Registry (`config/fleet/targets.yaml`,
 * read by `src/target-registry.ts`) holds exactly one `active` entry, that entry
 * wins over the env vars above. A registry that is missing, unparseable,
 * schema-invalid, or holds zero or several active entries falls back to the env
 * chain exactly as before (the env reads are retired in a later slice).
 *
 * Import rule: `node:` plus `src/target-registry.ts` (whose own imports are
 * `src/config-yaml.ts` and the registry schema); nothing in that chain imports
 * this module. It memoizes the deprecation warnings so each one fires at most
 * once per process.
 */

import path from "node:path";
import os from "node:os";
import { resolveCurrentTarget, __resetTargetRegistryForTests, type ResolvedTarget } from "./target-registry.ts";

// Defaults name the CURRENT Target (Claw Street Bets, the ADR-0013 successor
// crucible — map #4313, swap checklist Phase A3). They are the fallback for any
// context the swap's env file does not reach (an interactive operator shell, a
// one-off script); the services set every HYDRA_TARGET_* var explicitly.
const DEFAULT_TARGET_NAME = "claw-street-bets";
const DEFAULT_TARGET_GITHUB_REPO = "gaberoo322/claw-street-bets";
const DEFAULT_TARGET_WEB_URL = "http://localhost:3334";

// Module-level memoization for one-time warnings. Booleans (not Map) per ADR-0002
// guidance — keep this leaf module deliberately minimal.
let warned = {
  name: false,
  workspace: false,
  legacy: false,
  githubRepo: false,
  webUrlLegacy: false,
  registry: false,
};

/**
 * The registry's single active Target, or null when the env chain applies.
 * A registry that fails to load warns once per process with the errors; a valid
 * registry with zero or several active entries falls back silently.
 */
function registryTarget(): ResolvedTarget | null {
  const current = resolveCurrentTarget();
  if (current.ok === true) return current.target;
  const loadFailed =
    current.code === "registry-unreadable" ||
    current.code === "registry-unparseable" ||
    current.code === "registry-invalid";
  if (loadFailed && !warned.registry) {
    warned.registry = true;
    console.warn(
      `[target-config] Target Registry failed to load (${current.code}); falling back to env: ${current.errors.join("; ")}`,
    );
  }
  return null;
}

/**
 * Returns the target name slug (see `DEFAULT_TARGET_NAME` for the current
 * default).
 *
 * Reads `HYDRA_TARGET_NAME`. Empty string is treated as unset. Falls back to
 * `DEFAULT_TARGET_NAME` with a one-time `console.warn` so deployments without
 * the env var keep running while the operator migrates.
 */
export function getTargetName(): string {
  const fromRegistry = registryTarget();
  if (fromRegistry) return fromRegistry.id;
  const raw = process.env.HYDRA_TARGET_NAME;
  if (raw && raw.trim()) return raw.trim();
  if (!warned.name) {
    warned.name = true;
    console.warn(
      `[target-config] HYDRA_TARGET_NAME is unset; falling back to "${DEFAULT_TARGET_NAME}". Set HYDRA_TARGET_NAME explicitly (ADR-0002).`,
    );
  }
  return DEFAULT_TARGET_NAME;
}

/**
 * Returns the absolute path to the target project workspace.
 *
 * Resolution order:
 *   1. `HYDRA_PROJECT_WORKSPACE` (canonical)
 *   2. `HYDRA_WORKSPACE` (legacy alias — emits one-time deprecation warning; removed in #259)
 *   3. `<homedir>/<getTargetName()>` (soft fallback with one-time warning)
 *
 * Empty string env values are treated as unset.
 */
export function getTargetWorkspace(): string {
  const fromRegistry = registryTarget();
  if (fromRegistry) return fromRegistry.workspace;

  const canonical = process.env.HYDRA_PROJECT_WORKSPACE;
  if (canonical && canonical.trim()) return canonical.trim();

  const legacy = process.env.HYDRA_WORKSPACE;
  if (legacy && legacy.trim()) {
    if (!warned.legacy) {
      warned.legacy = true;
      console.warn(
        `[target-config] HYDRA_WORKSPACE is deprecated; rename to HYDRA_PROJECT_WORKSPACE. The legacy alias will be removed in #259.`,
      );
    }
    return legacy.trim();
  }

  if (!warned.workspace) {
    warned.workspace = true;
    console.warn(
      `[target-config] HYDRA_PROJECT_WORKSPACE is unset; falling back to "<homedir>/<targetName>". Set HYDRA_PROJECT_WORKSPACE explicitly (ADR-0002).`,
    );
  }
  return path.resolve(os.homedir(), getTargetName());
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

/**
 * Returns the target's GitHub repo identifier in `owner/repo` form
 * (e.g. `gaberoo322/hydra-betting`).
 *
 * Reads `HYDRA_TARGET_GITHUB_REPO`. Empty string is treated as unset.
 * Falls back to `"gaberoo322/hydra-betting"` with a one-time `console.warn`
 * so deployments without the env var keep running while the operator
 * migrates. Per ADR-0002, returns a single string — multi-target
 * abstractions are out of scope.
 */
export function getTargetGithubRepo(): string {
  const fromRegistry = registryTarget();
  if (fromRegistry) return fromRegistry.repo;
  const raw = process.env.HYDRA_TARGET_GITHUB_REPO;
  if (raw && raw.trim()) return raw.trim();
  if (!warned.githubRepo) {
    warned.githubRepo = true;
    console.warn(
      `[target-config] HYDRA_TARGET_GITHUB_REPO is unset; falling back to "${DEFAULT_TARGET_GITHUB_REPO}". Set HYDRA_TARGET_GITHUB_REPO explicitly (ADR-0002).`,
    );
  }
  return DEFAULT_TARGET_GITHUB_REPO;
}

/**
 * Returns the GitHub commit URL for the configured target repo and the given
 * commit SHA, e.g. `https://github.com/gaberoo322/hydra-betting/commit/<sha>`.
 *
 * Used by `notify.ts` and `digest.ts` to link merge commits in Telegram
 * messages. Composes `getTargetGithubRepo()` — no separate env var.
 */
export function getTargetCommitUrl(sha: string): string {
  return `https://github.com/${getTargetGithubRepo()}/commit/${sha}`;
}

/**
 * Returns the base URL of the target project's web service (the soft default
 * is `DEFAULT_TARGET_WEB_URL`). This is runtime infrastructure (frequent, hot,
 * service-read) — the cross-process proxy seam the long-running service uses
 * to reach the Target for calibration/Brier metrics and wiring-liveness
 * output. Per ADR-0026 it is a generic env var, NOT a Target Manifest field.
 *
 * Resolution order:
 *   1. `HYDRA_TARGET_WEB_URL` (canonical)
 *   2. `HYDRA_BETTING_URL` (legacy alias — emits one-time deprecation warning,
 *      mirroring the `HYDRA_WORKSPACE`→`HYDRA_PROJECT_WORKSPACE` migration)
 *   3. `DEFAULT_TARGET_WEB_URL` (soft default)
 *
 * Empty string env values are treated as unset. Does not warn on the default
 * fallback — the localhost default is the ordinary single-host dev/prod case,
 * not a migration hazard.
 */
export function getTargetWebUrl(): string {
  const fromRegistry = registryTarget()?.webUrl;
  if (fromRegistry) return fromRegistry;

  const canonical = process.env.HYDRA_TARGET_WEB_URL;
  if (canonical && canonical.trim()) return canonical.trim();

  const legacy = process.env.HYDRA_BETTING_URL;
  if (legacy && legacy.trim()) {
    if (!warned.webUrlLegacy) {
      warned.webUrlLegacy = true;
      console.warn(
        `[target-config] HYDRA_BETTING_URL is deprecated; rename to HYDRA_TARGET_WEB_URL (ADR-0026). The legacy alias is a transitional fallback.`,
      );
    }
    return legacy.trim();
  }

  return DEFAULT_TARGET_WEB_URL;
}

/**
 * Test-only: reset the one-time warning flags so each test can assert
 * warning behavior in isolation. Not for production use.
 */
export function __resetForTests(): void {
  __resetTargetRegistryForTests();
  warned = {
    name: false,
    workspace: false,
    legacy: false,
    githubRepo: false,
    webUrlLegacy: false,
    registry: false,
  };
}
