/**
 * glm/provenance.ts — the GLM PR-provenance vocabulary: the `glm-authored`
 * label and the `worktree-agent-glm-` head-branch prefix, plus the one
 * predicate over both. Shared by the watchdog and the Turn Snapshot so
 * neither depends on the other (issue #5749). Import-free by design: this is a
 * pure vocabulary leaf, so the label WRITE lives with its one caller
 * (`finish.ts`), not here.
 */

/**
 * The PR-side provenance label (ADR-0032 Decision 5). Deliberately NOT in
 * `board-labels.ts`'s vocabulary (see its own comment): it labels PRs, not
 * board issues.
 */
export const GLM_LABEL_AUTHORED = "glm-authored";

/** Head-branch prefix the GLM drainer gives every per-tick worktree branch (`<prefix><issue>-<ts>`). */
export const GLM_BRANCH_PREFIX = "worktree-agent-glm-";

/**
 * GLM provenance (label or worktree-branch prefix). Display / telemetry only
 * since #5058 — no selector gates on provenance any more.
 */
export function isGlmProvenance(names: Set<unknown>, head: unknown): boolean {
  return names.has(GLM_LABEL_AUTHORED) || (typeof head === "string" && head.startsWith(GLM_BRANCH_PREFIX));
}
