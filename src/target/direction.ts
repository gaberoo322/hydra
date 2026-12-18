/**
 * Target direction-doc path leaf (ADR-0048 Decision 2, issue #6073).
 *
 * The ONLY code that builds a direction-doc path. A Target keeps its Vision,
 * Outcomes, priorities, goals and roadmap in `<workspace>/.hydra/direction/`;
 * this resolves that directory through the Target Registry — `lookupTarget(id)`
 * when a Target id is passed, `resolveCurrentTarget()` when none is — and
 * returns a result object. It NEVER throws and returns the registry's own
 * failure codes, so callers discriminate on `code`, never on message text.
 *
 * Read fresh: nothing here memoizes a path or a doc (the registry parse itself
 * stays memoized per process). There is no fallback to `config/direction/`,
 * `$HYDRA_CONFIG_PATH/direction` or the legacy `<target>/direction/`.
 *
 * Import rule: only `node:` and `src/target-registry.ts`.
 */
import { join } from "node:path";
import {
  lookupTarget,
  resolveCurrentTarget,
  type RegistryCurrentFailureCode,
  type RegistryLoadFailureCode,
  type RegistryLookupFailureCode,
} from "../target-registry.ts";

/** Where a Target keeps its direction docs, relative to its workspace. */
export const DIRECTION_DIR = join(".hydra", "direction");

export type DirectionPathFailureCode =
  | RegistryLoadFailureCode
  | RegistryLookupFailureCode
  | RegistryCurrentFailureCode;

export type DirectionPathResult =
  | { ok: true; path: string }
  | { ok: false; code: DirectionPathFailureCode; errors: string[] };

/**
 * Absolute path of `<workspace>/.hydra/direction/<doc>` for the given Target
 * (or the current active Target when `targetId` is omitted).
 */
export function resolveDirectionPath(doc: string, targetId?: string): DirectionPathResult {
  const found = targetId === undefined ? resolveCurrentTarget() : lookupTarget(targetId);
  if (found.ok === false) return { ok: false, code: found.code, errors: found.errors };
  return { ok: true, path: join(found.target.workspace, DIRECTION_DIR, doc) };
}
