/**
 * scripts/ci/qa-merge.ts — the merge effector (issue #5785, parent #5784).
 *
 * One command: run the QA merge guard for a PR, and on an allow either merge
 * now or arm auto-merge — in both cases pinned (`--match-head-commit`) to the
 * head SHA the guard judged. It owns the merge flags (`--squash`, never
 * `--delete-branch`: the repo deletes merged heads itself and gh's `-d` would
 * also delete the LOCAL branch of the calling checkout).
 *
 * Returns `merged | armed | refused` and never throws (STD-VERIFY-NEVER-THROW).
 * There is no override flag: the only way past a denial is the operator's
 * `QA-Override:` recipe.
 *
 * Two judges, one pin. The Orchestrator repo is ALWAYS judged by the QA merge
 * guard (no bypass flag). The configured Target repo's QA verdicts live on the
 * linked Target issue, not in `QA-Verdict:` trailers the guard reads, so its
 * build passes `--judged-sha`: the commit it verified and pushed. That path
 * skips the guard but keeps every other check: head re-read, `head-moved`
 * refusal with both SHAs, and the same `buildMergeArgs` pin.
 *
 * CLI:
 *   node --experimental-strip-types scripts/ci/qa-merge.ts --pr <N> [--repo owner/name] [--mode auto|merge|arm] [--judged-sha <40-hex>]
 * Prints the result JSON. Exit 0 = merged|armed, 1 = refused, 2 = usage error.
 */

import { isEntrypoint } from "../lib/entrypoint.mjs";
import { flagValue } from "../lib/argv.ts";
import { resolveGithubRepo } from "../../src/github/repo-handle.ts";
import { ghExecSync, isGhFailure, isGhSyncFailure } from "../../src/github/exec.ts";
import { isFullCommitSha } from "../../src/github/commit-sha.ts";
import { listActiveTargets } from "../../src/target-registry.ts";
import {
  createGhQaMergeGuardFetcher,
  ghApiLines,
  runQaMergeGuard,
  type QaMergeGuardFetcher,
  type QaMergeGuardResult,
} from "./qa-merge-guard.ts";

export type { QaMergeGuardFetcher };

export const QA_MERGE_MODES = ["auto", "merge", "arm"] as const;
export type QaMergeMode = (typeof QA_MERGE_MODES)[number];

/** Narrows a CLI string to a {@link QaMergeMode}. */
export function isQaMergeMode(value: string): value is QaMergeMode {
  return (QA_MERGE_MODES as readonly string[]).includes(value);
}

export type QaMergeRefusalReason =
  | "guard-denied"
  | "head-unknown"
  | "head-moved"
  | "not-mergeable"
  | "gh-refused"
  | "adapter-threw"
  | "judge-not-allowed"
  | "unknown-repo"
  | "judged-sha-required";



export interface QaMergePrState {
  headSha: string;
  /** REST `mergeable_state` (clean, unstable, blocked, behind, dirty, draft, ...). */
  mergeableState: string;
}

export interface QaMergeWriteResult {
  ok: boolean;
  stderr: string;
}

/** The gh seam: tests inject a fake, the CLI wires `gh api` / `gh pr merge`. */
export interface QaMergeAdapter {
  readPr(pr: number): QaMergePrState | null;
  /** Run `gh pr merge` with exactly these args (after `pr merge <N>`). */
  merge(pr: number, args: readonly string[]): QaMergeWriteResult;
}

export type QaMergeResult =
  | {
      outcome: "merged" | "armed";
      pr: number;
      judgedSha: string;
      judge: "qa-guard" | "caller";
      /** Null on the caller-judged (Target) path: no guard ran. */
      guard: QaMergeGuardResult | null;
    }
  | {
      outcome: "refused";
      reason: QaMergeRefusalReason;
      pr: number;
      guard: QaMergeGuardResult | null;
      judgedSha: string | null;
      currentSha?: string;
      mergeableState?: string;
      detail?: string;
    };

/** Merge-now states; arm states; everything else (dirty, draft) refuses. */
const MERGE_NOW_STATES: readonly string[] = ["clean", "unstable"];
const ARM_STATES: readonly string[] = ["blocked", "behind", "has_hooks", "unknown"];

/** The one place a merge argv is built: every path carries the judged-SHA pin. */
export function buildMergeArgs(judgedSha: string, arm: boolean): string[] {
  return ["--squash", "--match-head-commit", judgedSha, ...(arm ? ["--auto"] : [])];
}

export interface RunQaMergeOptions {
  /** Required on the QA-guard path (the Orchestrator repo). */
  fetcher?: QaMergeGuardFetcher;
  adapter: QaMergeAdapter;
  mode?: QaMergeMode;
  /** The repo being merged; defaults to the Orchestrator repo (`resolveGithubRepo()`). */
  repo?: string;
  /** Caller-judged path, Target repo only: the commit the caller verified. */
  judgedSha?: string;
  /** The Target repo a caller-judged merge may name; defaults to every active Target in the registry. */
  targetRepo?: string;
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The Target repos a merge may name. A registry that does not load allows none (fail closed). */
function targetRepos(opts: RunQaMergeOptions): string[] {
  if (opts.targetRepo !== undefined) return [opts.targetRepo];
  const listed = listActiveTargets();
  if (listed.ok === false) {
    console.error(`qa-merge: Target registry did not load (${listed.code}): ${listed.errors.join("; ")}`);
    return [];
  }
  return listed.targets.map((t) => t.repo);
}

/** Which judge may decide this merge, or the refusal reason. Pure; runs before any gh call. */
function selectJudge(opts: RunQaMergeOptions): "qa-guard" | "caller" | QaMergeRefusalReason {
  const orchRepo = resolveGithubRepo();
  const repo = opts.repo ?? orchRepo;
  if (sameRepo(repo, orchRepo)) return opts.judgedSha === undefined ? "qa-guard" : "judge-not-allowed";
  if (!targetRepos(opts).some((r) => sameRepo(repo, r))) return "unknown-repo";
  return opts.judgedSha === undefined ? "judged-sha-required" : "caller";
}

/** Judge (QA guard, or the caller for the Target), then merge or arm, pinned to the judged head. Never throws. */
export function runQaMerge(pr: number, opts: RunQaMergeOptions): QaMergeResult {
  const mode = opts.mode ?? "auto";
  let guard: QaMergeGuardResult | null = null;
  let judgedSha: string | null = null;
  try {
    const judge = selectJudge(opts);
    if (judge !== "qa-guard" && judge !== "caller") {
      return { outcome: "refused", reason: judge, pr, guard: null, judgedSha: null };
    }
    if (judge === "caller") {
      judgedSha = (opts.judgedSha ?? "").trim().toLowerCase();
      if (!isFullCommitSha(judgedSha)) {
        return { outcome: "refused", reason: "head-unknown", pr, guard: null, judgedSha: null, detail: "malformed judged sha" };
      }
    } else {
      if (opts.fetcher === undefined) {
        return { outcome: "refused", reason: "adapter-threw", pr, guard: null, judgedSha: null, detail: "qa-guard judge needs a fetcher" };
      }
      guard = runQaMergeGuard(pr, opts.fetcher);
      if (!guard.allowed) {
        return { outcome: "refused", reason: "guard-denied", pr, guard, judgedSha: null };
      }
      judgedSha = guard.headSha;
      if (judgedSha === "") {
        return { outcome: "refused", reason: "head-unknown", pr, guard, judgedSha: null };
      }
    }

    const state = opts.adapter.readPr(pr);
    if (state === null) {
      return { outcome: "refused", reason: "head-unknown", pr, guard, judgedSha, detail: "PR state unreadable" };
    }
    const currentSha = state.headSha.trim().toLowerCase();
    if (currentSha !== judgedSha) {
      return { outcome: "refused", reason: "head-moved", pr, guard, judgedSha, currentSha };
    }

    let arm: boolean;
    if (mode === "merge") arm = false;
    else if (mode === "arm") arm = true;
    else if (MERGE_NOW_STATES.includes(state.mergeableState)) arm = false;
    else if (ARM_STATES.includes(state.mergeableState)) arm = true;
    else {
      return {
        outcome: "refused",
        reason: "not-mergeable",
        pr,
        guard,
        judgedSha,
        mergeableState: state.mergeableState,
      };
    }

    const written = opts.adapter.merge(pr, buildMergeArgs(judgedSha, arm));
    if (written.ok) return { outcome: arm ? "armed" : "merged", pr, judgedSha, judge, guard };

    // gh refused: re-read the head so a moved head is reported with both SHAs.
    const after = opts.adapter.readPr(pr);
    const afterSha = after?.headSha.trim().toLowerCase() ?? "";
    if (after !== null && afterSha !== judgedSha) {
      return { outcome: "refused", reason: "head-moved", pr, guard, judgedSha, currentSha: afterSha, detail: written.stderr };
    }
    return { outcome: "refused", reason: "gh-refused", pr, guard, judgedSha, detail: written.stderr };
  } catch (err) {
    console.error(`[qa-merge] PR #${pr} threw:`, err);
    return { outcome: "refused", reason: "adapter-threw", pr, guard, judgedSha, detail: String(err) };
  }
}

/** Production adapter: `gh api` read, `gh pr merge` write (the GitHub CLI Adapter sync accessor, no Redis or logger deps). */
export function createGhQaMergeAdapter(repo: string): QaMergeAdapter {
  return {
    readPr(pr) {
      const r = ghApiLines(
        `repos/${repo}/pulls/${pr}`,
        "{headSha: .head.sha, mergeableState: .mergeable_state} | tojson",
        false,
      );
      if (isGhFailure(r)) {
        console.error(`[qa-merge] gh api read failed for PR #${pr} in ${repo} (${r.code}):`, r.stderr);
        return null;
      }
      const row = r.data[0] as { headSha?: unknown; mergeableState?: unknown } | undefined;
      if (row === undefined) return null;
      return { headSha: String(row.headSha ?? ""), mergeableState: String(row.mergeableState ?? "unknown") };
    },
    merge(pr, args) {
      const r = ghExecSync(["pr", "merge", String(pr), "--repo", repo, ...args]);
      if (!isGhSyncFailure(r)) return { ok: true, stderr: "" };
      console.error(`[qa-merge] gh pr merge failed for PR #${pr} in ${repo} (${r.code}):`, r.stderr);
      return { ok: false, stderr: r.stderr };
    },
  };
}

if (isEntrypoint(import.meta.url)) {
  const repo = flagValue(process.argv, "--repo") ?? resolveGithubRepo();
  const pr = Number.parseInt((flagValue(process.argv, "--pr") ?? ""), 10);
  const mode = flagValue(process.argv, "--mode") ?? "auto";
  const judgedRaw = flagValue(process.argv, "--judged-sha") ?? "";
  const hasJudged = process.argv.includes("--judged-sha");
  if (
    !Number.isInteger(pr) ||
    pr < 1 ||
    !isQaMergeMode(mode) ||
    (hasJudged && !isFullCommitSha(judgedRaw))
  ) {
    console.error(`usage: qa-merge.ts --pr <N> [--repo owner/name] [--mode ${QA_MERGE_MODES.join("|")}] [--judged-sha <40-hex>]`);
    process.exit(2);
  }
  const result = runQaMerge(pr, {
    repo,
    ...(hasJudged ? { judgedSha: judgedRaw } : {}),
    fetcher: createGhQaMergeGuardFetcher(repo),
    adapter: createGhQaMergeAdapter(repo),
    mode,
  });
  console.log(JSON.stringify(result));
  process.exit(result.outcome === "refused" ? 1 : 0);
}
