/**
 * scripts/qa/review-findings-reconcile.ts — weekly reconcile of the
 * review-findings seam from GitHub `QA-Verdict:` comments (issue #5270, R1;
 * ADR-0046 Decision 8). Zero tokens, idempotent: re-running over the same
 * comments writes nothing new. The weekly trigger is R2's (#5271); this CLI is
 * the unit of work.
 *
 *   npx tsx scripts/qa/review-findings-reconcile.ts [--since <iso>] [--repo o/r] [--repo-root <path>] [--origin orchestrator|target] [--prune-unknown-rules] [--dry-run]
 *
 * Default --since is 7 days ago. It reads issue comments (verdict comments are
 * issue comments) in one paginated GitHub CLI Adapter call, parses each with
 * `parseReviewFindingsComment`, merges against the stored rows, appends the
 * new ones (HSETNX, never overwriting a route row) and prunes rows older than
 * 90 days. Never changes a verdict. Rows citing a rule outside the catalogue are
 * kept by default (they may belong to another repo or a since-removed rule);
 * `--prune-unknown-rules` opts in and requires an explicit `--repo-root`.
 *
 * `--origin` (default orchestrator) stamps the harvested rows and scopes the
 * unknown-rule prune. `--origin target` requires an explicit `--repo` and
 * `--repo-root` (exit 2 otherwise), so a Target run never reads the
 * orchestrator board or validates against its catalogue by default.
 */

import { isEntrypoint } from "../lib/entrypoint.mjs";
import { flagValue, hasFlag } from "../lib/argv.ts";
import { resolveGithubRepo } from "../../src/github/repo-handle.ts";
import { parseReviewFindingsComment, reconcileReviewFindings } from "../../src/qa/review-findings-extract.ts";
import { reviewFindingOrigin } from "../../src/redis/review-findings.ts";
import type { ReviewFindingOrigin, StoredReviewFindingRow } from "../../src/redis/review-findings.ts";
import { loadCodingStandards } from "../../src/qa/standards-loader.ts";
import { withRetry } from "../../src/github/gh.ts";

interface RestComment {
  body: string | null;
  created_at: string;
}

/** The repo's catalogue rule IDs, or undefined (grammar-only validation) when it cannot be loaded. */
export async function loadKnownRules(repoRoot: string): Promise<ReadonlySet<string> | undefined> {
  const res = await loadCodingStandards(repoRoot);
  if (res.ok && res.found) return new Set(res.parsed.rules.map((r) => r.id));
  console.error(`[review-findings-reconcile] WARN: no usable CODING_STANDARDS.md under ${repoRoot}; skipping catalogue validation`);
  return undefined;
}

type OriginArg = { ok: true; origin: ReviewFindingOrigin } | { ok: false; reason: string };

/** Validate `--origin` against the other repo flags. Never throws. */
export function parseOriginArg(argv: readonly string[]): OriginArg {
  const value = (flag: string): string => {
    const i = argv.indexOf(flag);
    const next = i === -1 ? undefined : argv[i + 1];
    return next === undefined || next.startsWith("--") ? "" : next;
  };
  // The equals form is not a syntax this script reads; refuse it before the absent-flag default.
  if (argv.some((t) => t.startsWith("--origin="))) {
    return { ok: false, reason: "--origin takes a separate value (`--origin target`), not `--origin=target`" };
  }
  if (!hasFlag(argv, "--origin")) return { ok: true, origin: "orchestrator" };
  // `value` returns "" (never undefined) when missing, so the reader's absent-means-orchestrator default cannot fire here.
  const origin = reviewFindingOrigin({ origin: value("--origin") });
  if (origin === null) {
    return { ok: false, reason: "--origin must be `orchestrator` or `target`" };
  }
  if (origin === "target" && (value("--repo") === "" || value("--repo-root") === "")) {
    return { ok: false, reason: "--origin target requires an explicit --repo and --repo-root" };
  }
  return { ok: true, origin };
}

export async function harvestReviewFindingRows(
  repo: string,
  since: string,
  knownRules?: ReadonlySet<string>,
  origin?: ReviewFindingOrigin,
): Promise<StoredReviewFindingRow[]> {
  const { ghJson } = await import("../../src/github/gh.ts");
  const path = `repos/${repo}/issues/comments?since=${encodeURIComponent(since)}&per_page=100`;
  const res = await withRetry(() =>
    ghJson<RestComment[][]>(["api", path, "--paginate", "--slurp"], {
      timeout: 300_000,
      maxBuffer: 256 * 1024 * 1024,
    }),
  );
  if (res.ok === false) {
    throw new Error(`gh api ${path} failed: ${res.code}`);
  }
  return res.data
    .flat()
    .filter((c) => typeof c.body === "string" && c.body.includes("QA-Verdict:"))
    .flatMap((c) => parseReviewFindingsComment(c.body, { at: c.created_at, source: "reconcile", origin, knownRules }));
}

if (isEntrypoint(import.meta.url)) {
  const arg = (flag: string): string | undefined => flagValue(process.argv, flag);
  const repo = arg("--repo") ?? resolveGithubRepo();
  const since = arg("--since") ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const dryRun = hasFlag(process.argv, "--dry-run");
  const pruneUnknownRule = hasFlag(process.argv, "--prune-unknown-rules");
  const originArg = parseOriginArg(process.argv);
  if (originArg.ok === false) {
    console.error(`[review-findings-reconcile] usage: ${originArg.reason}`);
    process.exit(2);
  }
  const { origin } = originArg;
  let code = 0;
  try {
    if (pruneUnknownRule && arg("--repo-root") === undefined) {
      throw new Error("--prune-unknown-rules requires an explicit --repo-root matching --repo");
    }
    const seam = await import("../../src/redis/review-findings.ts");
    const knownRules = await loadKnownRules(arg("--repo-root") ?? process.cwd());
    const harvested = await harvestReviewFindingRows(repo, since, knownRules, origin);
    const existing = await seam.readReviewFindingRows();
    const plan = reconcileReviewFindings(existing, harvested, { now: Date.now(), knownRules, pruneUnknownRule, origin });
    console.error(
      `[review-findings-reconcile] origin=${origin} harvested=${harvested.length} upserts=${plan.upserts.length} unchanged=${plan.unchanged} pruned=${plan.pruned.length} unknown-rule=${plan.unknownRule}${dryRun ? " (dry-run)" : ""}`,
    );
    if (!dryRun) {
      await seam.appendReviewFindingRows(plan.upserts);
      await seam.deleteReviewFindingRows(plan.pruned);
    }
  } catch (err) {
    console.error("[review-findings-reconcile] failed:", err);
    code = 1;
  }
  // The gh adapter and Redis side-channels keep the loop alive; exit explicitly.
  process.exit(code);
}
