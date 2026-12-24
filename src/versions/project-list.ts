/**
 * versions/project-list — the roster of repositories the
 * `GET /api/versions` read iterates (issue #3680, epic #3676 delta).
 *
 * WHAT THIS OWNS
 *   One shallow question: "which checkouts have a version stream, and where do
 *   they live on disk?" It answers with a typed array so the wire response is
 *   array-shaped (N-capable) without any policy leaking in — the tag reading,
 *   caching, note folding, and #4172's tagless-Target commit-identity read all
 *   live in the sibling `read-versions.ts`.
 *
 * SCOPE IS THE MACHINE IDENTITY
 *   Each row carries `scope: "orch" | "target"` — the canonical alphabet the
 *   rest of the system already speaks (`DesignConceptScope`, the `scope` column
 *   in `scripts/autopilot/classes.json`). Consumers discriminate on
 *   `scope`, never on the human-facing `name`. That includes `read-versions.ts`: `scope` is what routes a TAGLESS entry to either the
 *   orch "no releases yet" empty state or the Target's commit identity (#4172).
 *
 * WHERE THE ROWS COME FROM
 *   `HYDRA_ROOT` for the Orchestrator, then every active Target in the Target
 *   Registry, in registry order. A registry that does not load yields the
 *   Orchestrator row alone and is logged.
 *
 * Both are read at CALL time (not module load) so a test can point either root
 * at a fixture checkout without re-importing the module.
 */

import os from "node:os";
import path from "node:path";

import { logger } from "../logger.ts";
import { listActiveTargets } from "../target-registry.ts";

/**
 * The machine identity of a version stream. Mirrors the canonical scope
 * alphabet used by the design-concept store and the dispatch-class taxonomy.
 */
export type VersionProjectScope = "orch" | "target";

/** One repository with a version stream. */
export interface VersionProject {
  /** Human-facing label (the checkout's directory name / target slug). */
  readonly name: string;
  /** The machine discriminant consumers switch on. */
  readonly scope: VersionProjectScope;
  /** Absolute path to the git repo root that owns the tags. */
  readonly root: string;
}

/**
 * Absolute path to the Orchestrator checkout. Mirrors the `HYDRA_ROOT` read in
 * `src/health/deployed-sha.ts`, but resolved per call so it stays testable.
 */
function orchestratorRoot(): string {
  const raw = process.env.HYDRA_ROOT;
  if (raw && raw.trim()) return raw.trim();
  return path.resolve(os.homedir(), "hydra");
}

/**
 * The roster the versions read iterates: the Orchestrator itself, then every
 * active Target. No git, never throws.
 */
export function listVersionProjects(): VersionProject[] {
  const root = orchestratorRoot();
  const orch: VersionProject = { name: path.basename(root), scope: "orch", root };
  const listed = listActiveTargets();
  if (listed.ok === false) {
    logger.error({ code: listed.code, errors: listed.errors }, "[versions] Target registry did not load; listing the Orchestrator only");
    return [orch];
  }
  return [orch, ...listed.targets.map((t): VersionProject => ({ name: t.id, scope: "target", root: t.workspace }))];
}
