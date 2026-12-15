/**
 * scripts/target/experiment-surface-guard.ts — the operator-only surface guard
 * the `experiment_target` dispatch runs between commit and push (issue #5829,
 * design concept INV-5).
 *
 *   npx tsx scripts/target/experiment-surface-guard.ts --repo <target worktree>
 *
 * It judges exactly what a push of HEAD would carry: it refuses a dirty tree
 * (uncommitted work is outside the range), diffs `origin/main...HEAD` with
 * renames off (a moved surface file lists its old path too), and matches those
 * paths against the Target Manifest surface through the one classifier
 * (src/target/risk-critical.ts). The surface comes from the Target facts seam
 * (print-target-facts.ts), never from the worktree under judgement.
 *
 * Fail CLOSED: an unreadable or empty surface list, or a failed git read,
 * refuses. Prints exactly one JSON line. Exit 0 clear / 1 refused / 2 usage.
 */

import { gitExec } from "../../src/github/git.ts";
import { classifyRisk } from "../../src/target/risk-critical.ts";
import { collectTargetFacts } from "./print-target-facts.ts";
import { parseTargetFlags, resolveCliTarget, type TargetSelector } from "./target-risk-surface.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

/** The range a push of HEAD adds on top of the Target's main branch. */
const GUARDED_RANGE = "origin/main...HEAD";

/** The repo-relative operator-only surface, or why it cannot be read. */
export type SurfaceRead = { readonly ok: true; readonly surface: readonly string[] } | { readonly ok: false; readonly error: string };

export type SurfaceGuardResult =
  | { readonly ok: true; readonly changed: number }
  | { readonly ok: false; readonly code: "surface-unreadable" | "git-failed" | "dirty-tree" }
  | { readonly ok: false; readonly code: "surface-overlap"; readonly matched: readonly string[] };

/** The production surface read: the Target Manifest through the Target facts seam. */
export function readTargetSurface(target: TargetSelector = {}): SurfaceRead {
  try {
    const { manifest } = collectTargetFacts(target);
    return manifest.ok === false ? { ok: false, error: manifest.errors.join("; ") } : { ok: true, surface: manifest.surfaceRepoRelative };
  } catch (err) {
    /* intentional: fail closed — the caller refuses and logs the cause carried here */
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Judge the committed range in `repoDir`. Never throws; every doubt refuses. */
export async function guardOperatorSurface(repoDir: string, readSurface: () => SurfaceRead = () => readTargetSurface()): Promise<SurfaceGuardResult> {
  const read = readSurface();
  if (read.ok === false || !read.surface.some((entry) => entry.trim() !== "")) {
    console.error(`[experiment-surface-guard] operator-only surface unreadable or empty: ${read.ok === false ? read.error : "no entries"}`);
    return { ok: false, code: "surface-unreadable" };
  }
  try {
    const tree = await gitExec(["status", "--porcelain", "--untracked-files=all"], { cwd: repoDir });
    if (tree.ok === false) return { ok: false, code: "git-failed" };
    if (tree.data.stdout.trim() !== "") return { ok: false, code: "dirty-tree" };
    const diff = await gitExec(["diff", "--name-only", "--no-renames", "-z", GUARDED_RANGE], { cwd: repoDir });
    if (diff.ok === false) return { ok: false, code: "git-failed" };
    const changed = diff.data.stdout.split("\0").filter((path) => path !== "");
    const risk = classifyRisk(changed, read.surface);
    return risk.riskCritical ? { ok: false, code: "surface-overlap", matched: risk.matchedPaths } : { ok: true, changed: changed.length };
  } catch (err) {
    console.error(`[experiment-surface-guard] judging ${repoDir} threw; refusing:`, err);
    return { ok: false, code: "git-failed" };
  }
}

if (isEntrypoint(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flags = parseTargetFlags(argv);
  const repoAt = argv.indexOf("--repo");
  const repoDir = repoAt === -1 ? undefined : argv[repoAt + 1];
  const known = 2 + (argv.includes("--allow-onboarding") ? 1 : 0) + (argv.some((a) => a.startsWith("--target=")) ? 1 : argv.includes("--target") ? 2 : 0);
  if (!repoDir || repoDir.startsWith("--") || flags.targetId === null || argv.length !== known) {
    console.log(JSON.stringify({ ok: false, code: "usage", usage: "experiment-surface-guard.ts --repo <target worktree> [--target <id>] [--allow-onboarding]" }));
    process.exit(2);
  }
  const cli = resolveCliTarget({ targetId: flags.targetId, allowOnboarding: flags.allowOnboarding });
  if (cli.ok === false) {
    console.error(`[experiment-surface-guard] ${cli.code}: ${cli.errors.join("; ")}`);
    console.log(JSON.stringify({ ok: false, code: "surface-unreadable" }));
    process.exit(1);
  }
  // The surface is read from the Target's base checkout, never from TARGET_MANIFEST_ROOT or the worktree under judgement.
  const result = await guardOperatorSurface(repoDir, () => readTargetSurface({ ...cli.selector, root: cli.workspace }));
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
