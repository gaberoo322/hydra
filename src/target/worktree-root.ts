/**
 * The Target worktree root — the ONE place that decides where Target build
 * worktrees live (issue #6020).
 *
 * Target worktrees are created at `<workspace>/<verify.appSubdir>/.worktrees/<id>`
 * (`$TARGET_APP_DIR/.worktrees/<id>` in the hydra-target-build playbook). The
 * orphan pruner, `scripts/target/print-target-facts.ts` (its `worktreeRoot`
 * field and `TARGET_WORKTREE_ROOT` export) and, through the hook installer, the
 * write fence all read this one result, so a Target swap moves all three with
 * no path literal anywhere else.
 *
 * `appSubdir: ""` (the successor Target's declared shape) is the identity:
 * the root is `<workspace>/.worktrees/`. The multi-Target registry (#5972)
 * later replaces this function's body with a per-Target `worktreeRoot` field;
 * nothing else is pre-built here.
 *
 * Never throws — a manifest failure is a `{ ok: false, errors }` result, which
 * the destructive consumer (the pruner) treats as fail-closed (ADR-0026
 * decision 7).
 */
import { getTargetWorkspace } from "../target-config.ts";
import { TARGET_WORKTREES_DIRNAME } from "../target-registry.ts";
import { loadManifest, type LoadManifestResult } from "./manifest.ts";

// The worktrees dirname has one home: the Target Registry module.
export { TARGET_WORKTREES_DIRNAME };

export type TargetWorktreeRootResult =
  | { ok: true; root: string }
  | { ok: false; errors: string[] };

/**
 * Pure join of workspace + appSubdir + the worktrees dirname. The result is
 * absolute (when `workspace` is) and ends in exactly one slash.
 */
export function targetWorktreeRoot(workspace: string, appSubdir: string): string {
  const ws = workspace.replace(/\/+$/, "");
  const sub = appSubdir.replace(/^\/+|\/+$/g, "");
  return sub ? `${ws}/${sub}/${TARGET_WORKTREES_DIRNAME}/` : `${ws}/${TARGET_WORKTREES_DIRNAME}/`;
}

/**
 * Resolve the Target worktree root from the Target Manifest at `workspace`.
 * Never throws; `load` is injectable for tests.
 */
export function resolveTargetWorktreeRoot(
  workspace: string = getTargetWorkspace(),
  load: (rootDir: string) => LoadManifestResult = loadManifest,
): TargetWorktreeRootResult {
  try {
    const loaded = load(workspace);
    if (loaded.ok === false) return { ok: false, errors: loaded.errors };
    return { ok: true, root: targetWorktreeRoot(workspace, loaded.manifest.verify.appSubdir) };
  } catch (err: any) {
    /* intentional: folded into the result's `errors`, which every caller logs or surfaces */
    return { ok: false, errors: [`[target-worktree-root] manifest load threw: ${err?.message ?? err}`] };
  }
}
