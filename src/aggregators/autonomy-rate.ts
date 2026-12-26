/**
 * Autonomy Rate fan-out (issue #2068 — extracted from builder-health.ts).
 *
 * The multi-source fan-out behind the **Autonomy Rate**, **Time-to-merge**,
 * review-rounds and **Operator Rescue** Builder Health metrics (CONTEXT.md:
 * **Autonomy Rate**, **Operator Rescue**; #6189). This module owns the
 * *wiring* of the data sources — the dispatch->PR link reader
 * (`listAutopilotPrLinksSince`), one `viewPr` GitHub read per dispatch, and the
 * recorded-rescue evidence reads (PR + closing-issue discussion bodies, the
 * closing issues' lifecycle journals) — folded into the autonomy-rate,
 * time-to-merge, review-rounds and rescue metric slices in ONE walk. It is the sibling of `autonomy-classifier.ts`, which already
 * separated the *pure decision logic* (`classifyAutonomy`): the classifier
 * answers "is THIS PR autonomous?", this fan-out answers "what is the autonomy
 * rate over the window?" by joining the link store against GitHub on read.
 *
 * `getBuilderHealthScorecard` in builder-health.ts imports `computeAutonomyRate`
 * and remains the scorecard composition owner — it assembles this slice
 * alongside the other six metrics under its top-level `Promise.allSettled`.
 *
 * # Design contract
 *
 * - **Independently testable.** `computeAutonomyRate(deps)` takes a focused
 *   `AutonomyRateDeps` — a stubbed `fetchPrView` + `listPrLinksSince` is enough
 *   to exercise it; no full scorecard fixture is needed.
 * - **Never throws on its own.** The fan-out matches the builder-health
 *   contract — a missing PR view or an unreadable evidence source counts as
 *   non-autonomous-unknown (so a transient failure does not silently inflate
 *   the rate) rather than dropping the dispatch. The caller still wraps the whole call under
 *   `Promise.allSettled`.
 */

import { viewPr } from "../github/issues.ts";
import {
  readIssueCommentBodies,
  readPrDiscussionBodies,
  type DiscussionBodiesResult,
} from "../github/view-pr.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";
import { closingIssuesInBody } from "../github/pr-refs.ts";

import {
  RESCUE_KINDS,
  classifyAutonomy,
  collectRescueActs,
  reviewRoundsOf,
  type AutonomyDecision,
  type GhPrView,
  type IssueRescueEvidence,
  type RescueAct,
  type RescueKind,
} from "./autonomy-classifier.ts";
import {
  foldReviewRounds,
  loadBuilderHealthBaselines,
  type BaselineEcho,
  type LifecycleHealthDeps,
} from "./lifecycle-health.ts";
import { listAutopilotPrLinksSince } from "../redis/autopilot-runs.ts";
import { readLifecycleJournal, type ReadJournalResult } from "../redis/lifecycle-journal.ts";
import { percentileInterpolated } from "../metrics/math.ts";
import { logger } from "../logger.ts";

/** Look-back over the dispatch->PR link store, in days (also echoed as `windowDays`). */
const LINK_LOOKBACK_DAYS = 30;

/** Max merged PRs whose evidence is read at once (each PR costs several gh / Redis reads). */
export const FANOUT_CONCURRENCY = 4;

/** `Array.map` with at most `limit` calls in flight; results keep input order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The Autonomy Rate metric slice: autonomous / total over the PR window. */
export interface AutonomyRateMetric {
  rate: number;
  autonomous: number;
  total: number;
  window: number;
  /** Per-dispatch breakdown so the dashboard can show why a PR was non-autonomous. */
  breakdown: AutonomyDecision[];
}

/** The Time-to-merge metric slice, derived from the same fan-out. */
export interface TimeToMergeMetric {
  medianMinutes: number | null;
  p90Minutes: number | null;
  samples: number;
  window: number;
}

/** Fields both per-merged-PR slices carry (#6189). */
interface PerMergedPrMetric {
  /** total / population; `null` when the population is empty — never 0. */
  mean: number | null;
  total: number;
  /** Merged PRs the mean is over (readable evidence only). */
  population: number;
  /** Merge volume: merged PRs in the window, the same number in both slices. */
  mergedPrs: number;
  /** Merged PRs excluded because an evidence read failed. */
  unreadable: number;
  /** The PR-count cap. */
  window: number;
  /** The link look-back, in days. */
  windowDays: number;
  baseline: BaselineEcho | null;
}

export interface ReviewRoundsPerMergedPrMetric extends PerMergedPrMetric {
  /** Readable merged PRs with no `QA-Verdict:` trailer (not in the population). */
  unreviewed: number;
}

export interface OperatorRescuesPerMergedPrMetric extends PerMergedPrMetric {
  byKind: Record<RescueKind, number>;
}

/**
 * Focused dependency surface for the Autonomy Rate fan-out. Tests pass stubs
 * so neither Redis nor a live `gh` process is needed; production omits them
 * and the defaults are used.
 */
export interface AutonomyRateDeps {
  now?: Date;
  /** Override the PR-link reader. Tests pass a stub so no Redis is needed. */
  listPrLinksSince?: (sinceMs: number) => Promise<Array<Record<string, string>>>;
  /** Override the GitHub PR-view reader (one call per PR). Tests pass a stub. */
  fetchPrView?: (prNumber: number, repo?: string) => Promise<GhPrView | null>;
  /** GitHub repo handle (`owner/name`) for the per-PR view. Defaults to `gaberoo322/hydra`. */
  githubRepo?: string;
  /** Override the PR comment + review body reader. */
  readPrBodies?: (repo: string, prNumber: number) => Promise<DiscussionBodiesResult>;
  /** Override the closing-issue comment body reader. */
  readIssueBodies?: (repo: string, issue: number) => Promise<DiscussionBodiesResult>;
  /** Override the closing-issue lifecycle-journal reader. */
  readJournal?: (repo: string, issue: number) => Promise<ReadJournalResult>;
  /** Where the baselines file is read from (tests). */
  lifecycleHealth?: Pick<LifecycleHealthDeps, "repoRoot" | "readFile">;
}

/** Everything one merged PR's evidence reads produced, or `null` when any read failed. */
interface PrEvidence {
  acts: RescueAct[];
  rounds: number | null;
}

async function readPrEvidence(
  prNumber: number,
  repo: string,
  view: GhPrView,
  mergedAtMs: number,
  deps: AutonomyRateDeps,
): Promise<PrEvidence | null> {
  const readPr = deps.readPrBodies ?? ((r, n) => readPrDiscussionBodies(r, n));
  const readIssue = deps.readIssueBodies ?? ((r, n) => readIssueCommentBodies(r, n));
  const readJournal = deps.readJournal ?? readLifecycleJournal;
  const pr = await readPr(repo, prNumber);
  if (pr.ok === false) return null;
  const issues: IssueRescueEvidence[] = [];
  for (const issue of closingIssuesInBody(view.body)) {
    const comments = await readIssue(repo, issue);
    if (comments.ok === false) return null;
    const journal = await readJournal(repo, issue);
    if (journal.ok === false) return null;
    issues.push({ commentBodies: comments.bodies, journal: journal.entries });
  }
  const acts = collectRescueActs({ prNumber, mergedAtMs, prBodies: pr.bodies, issues });
  const roundBodies = [...pr.bodies, ...issues.flatMap((i) => i.commentBodies)];
  return { acts, rounds: reviewRoundsOf(prNumber, roundBodies) };
}

/**
 * Fan out over the dispatch->PR links in the window, classify each merged PR's
 * autonomy from its recorded rescue evidence, and fold the same walk into the
 * autonomy-rate, time-to-merge, review-rounds and rescue metric slices.
 *
 *   - Looks back 30 days of PR links, capped at `prWindow` newest.
 *   - Skips non-integer / non-positive PR numbers.
 *   - A missing PR view -> non-autonomous-unknown (reason `pr-view-unavailable`),
 *     kept in the breakdown so the rate does not silently inflate.
 *   - Only merged PRs count toward the rate (a dispatch "reaches merged").
 *   - A merged PR whose evidence cannot be read is non-autonomous with reason
 *     `rescue-evidence-unavailable`, counted in `unreadable` and left out of
 *     both per-PR means.
 *   - Time-to-merge latencies are the dispatch-open -> merged span in minutes,
 *     only when both timestamps are finite and ordered.
 */
export async function computeAutonomyRate(
  prWindow: number,
  deps: AutonomyRateDeps,
): Promise<{
  autonomy: AutonomyRateMetric;
  timeToMerge: TimeToMergeMetric;
  reviewRounds: ReviewRoundsPerMergedPrMetric;
  operatorRescues: OperatorRescuesPerMergedPrMetric;
}> {
  const now = deps.now ?? new Date();
  // Look back over the day-window's worth of PR links; cap at prWindow newest.
  const sinceMs = now.getTime() - LINK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const linkReader = deps.listPrLinksSince ?? listAutopilotPrLinksSince;
  const links = (await linkReader(sinceMs)).slice(0, prWindow);
  const defaultRepo = resolveGithubRepo(deps.githubRepo);

  const decisions: AutonomyDecision[] = [];
  const latencies: number[] = [];
  const roundsPerPr: Array<number | null> = [];
  const byKind = Object.fromEntries(RESCUE_KINDS.map((k) => [k, 0])) as Record<RescueKind, number>;
  let rescueTotal = 0;
  let rescuePopulation = 0;
  let mergedPrs = 0;
  let unreadable = 0;

  // Per-PR reads run with bounded concurrency; results are folded in link order so the
  // breakdown and every mean are identical to a serial walk.
  const fetchView = deps.fetchPrView ?? makeDefaultFetchPrView(deps);
  const results = await mapBounded(links, FANOUT_CONCURRENCY, async (link) => {
    const prNumber = Number(link.prNumber);
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    // View the PR in the repo its link was stamped under (ADR-0048 Decision 9),
    // never one global repo — a Target PR number must not be looked up on the
    // Orchestrator repo.
    const view = await fetchView(prNumber, link.repo);
    if (!view || !view.mergedAt) return { prNumber, view, mergedMs: NaN, evidence: null };
    const mergedMs = Date.parse(view.mergedAt);
    let evidence: PrEvidence | null = null;
    try {
      evidence = await readPrEvidence(
        prNumber,
        link.repo || defaultRepo,
        view,
        Number.isFinite(mergedMs) ? mergedMs : Infinity,
        deps,
      );
    } catch (err) {
      logger.error({ err, prNumber }, "[autonomy-rate] rescue-evidence read threw");
    }
    return { prNumber, view, mergedMs, evidence };
  });

  for (const [i, r] of results.entries()) {
    if (r === null) continue;
    const { prNumber, view, mergedMs, evidence } = r;
    if (!view) {
      // No view — count as non-autonomous-unknown rather than dropping, so
      // the rate doesn't silently inflate on transient GitHub failures.
      decisions.push({ prNumber, autonomous: false, reason: "pr-view-unavailable" });
      continue;
    }
    // Only merged PRs count toward the rate (a dispatch "reaches merged").
    if (!view.mergedAt) continue;
    mergedPrs += 1;

    const openedMs = Number(links[i].openedAtMs);
    if (Number.isFinite(openedMs) && Number.isFinite(mergedMs) && mergedMs >= openedMs) {
      latencies.push((mergedMs - openedMs) / 60000); // minutes
    }

    if (evidence === null) {
      unreadable += 1;
      decisions.push({ prNumber, autonomous: false, reason: "rescue-evidence-unavailable" });
      continue;
    }
    const decision = classifyAutonomy(evidence.acts);
    decisions.push({ prNumber, autonomous: decision.autonomous, reason: decision.reason });
    roundsPerPr.push(evidence.rounds);
    rescuePopulation += 1;
    rescueTotal += evidence.acts.length;
    for (const act of evidence.acts) byKind[act.kind] += 1;
  }

  const baselines = await loadBuilderHealthBaselines(deps.lifecycleHealth ?? {});
  const rounds = foldReviewRounds(roundsPerPr);
  const perPr = { mergedPrs, unreadable, window: prWindow, windowDays: LINK_LOOKBACK_DAYS };

  const total = decisions.length;
  const autonomous = decisions.filter((d) => d.autonomous).length;
  return {
    autonomy: {
      rate: total > 0 ? autonomous / total : 0,
      autonomous,
      total,
      window: prWindow,
      breakdown: decisions,
    },
    timeToMerge: {
      medianMinutes: latencies.length > 0 ? percentileInterpolated(latencies, 50) : null,
      p90Minutes: latencies.length > 0 ? percentileInterpolated(latencies, 90) : null,
      samples: latencies.length,
      window: prWindow,
    },
    reviewRounds: {
      mean: rounds.population === 0 ? null : rounds.total / rounds.population,
      total: rounds.total,
      population: rounds.population,
      unreviewed: rounds.unreviewed,
      ...perPr,
      baseline: baselines.reviewRoundsPerMergedPr,
    },
    operatorRescues: {
      mean: rescuePopulation === 0 ? null : rescueTotal / rescuePopulation,
      total: rescueTotal,
      population: rescuePopulation,
      byKind,
      ...perPr,
      baseline: baselines.operatorRescuesPerMergedPr,
    },
  };
}

function makeDefaultFetchPrView(
  deps: AutonomyRateDeps,
): (prNumber: number, repo?: string) => Promise<GhPrView | null> {
  return (prNumber: number, repo?: string) =>
    // viewPr reads through the Issue/PR Read seam (issue #908/#915): it owns
    // the `gh pr view` argv + repo handle and returns the raw parsed object
    // (typed `GhPrView` here, the caller's responsibility) or null on any
    // failure (never throws).
    viewPr<GhPrView>(prNumber, "number,mergedAt,body", {
      repo: repo ?? deps.githubRepo,
    });
}
