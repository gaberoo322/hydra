/**
 * src/qa/phases.ts — the qa-verdict engine's per-phase runner (issue #5080,
 * qa-verdict-engine slice 3/4, ADR-0038).
 *
 * `runQaVerdictPhase(phase, input, fetchers)` composes the existing phase
 * heads (admission / fanout / prior-round / fold / verdict-trailer /
 * round-action / reviewer-commit) and adds NO verdict rule (INV-8): every phase output is the
 * head's return value plus `degraded`.
 *
 * The only decisions made here:
 *   - supplied facts win, absent facts are fetched through the
 *     {@link QaVerdictFetchers} port (INV-6);
 *   - a fetch failure never aborts a phase — it is named in `degraded` and
 *     the phase falls to its conservative value (INV-5). The prior bodies in
 *     `trailer` and `round-action` ARE the round count and have no
 *     conservative value, so there an unreadable history degrades to a
 *     `QA-Verdict-Error` line / a no-decision round-action (issue #5081 INV-4).
 *
 * This module performs no I/O itself: only the port touches gh/git.
 */

import {
  buildCheckStates,
  classifyVerdict,
  decideAdmission,
  redRequiredChecks,
  type AdmissionPhaseResult,
  type CheckState,
  type RawRollupEntry,
} from "./admission.ts";
import { decideReviewerFanout, type ReviewerFanoutDecision } from "./fanout.ts";
import { foldReview, type FoldReviewResult } from "./fold.ts";
import {
  priorRoundContext,
  qaVerdictHistory,
  type AncestryPort,
  type PriorRoundResult,
} from "./prior-round.ts";
import type { ReviewerCommitsValue } from "./rollout-switches.ts";
import { decideReviewerCommit, parseFilesOutOfScope, type ReviewerCommitDecision } from "./reviewer-commit.ts";
import { decideRound, type DecideRoundResult } from "./round-action.ts";
import {
  QA_VERDICT_UNKNOWN_SHA,
  buildQaVerdictTrailer,
  nextQaVerdictRound,
  renderQaVerdictErrorLine,
} from "./verdict-trailer.ts";
import type { QaVerdictCliInput, QaVerdictPhase } from "../schemas/qa-verdict-cli.ts";

/** What a fetcher can learn about a prior verdict sha vs HEAD. null = unverifiable. */
export interface QaAncestryFacts {
  isAncestor: boolean | null;
  changedSince: readonly string[] | null;
}

/**
 * The fetch port. Every getter returns null on failure and NEVER throws; the
 * phase records the null in `degraded`. Two adapters: `src/qa/fetchers.ts`
 * (gh/git) and the in-process fixture fetcher in tests.
 */
export interface QaVerdictFetchers {
  rollup(pr: number): Promise<RawRollupEntry[] | null>;
  /** Branch-protection required contexts; a well-formed `contexts: null` is `[]`. */
  requiredContexts(): Promise<string[] | null>;
  headSha(pr: number): Promise<string | null>;
  mergeStateStatus(pr: number): Promise<string | null>;
  changedFiles(pr: number): Promise<string[] | null>;
  /** Comment + review bodies of the PR. */
  priorBodies(pr: number): Promise<string[] | null>;
  ancestry(priorSha: string, headSha: string): Promise<QaAncestryFacts>;
  /**
   * Reviewer-commit facts (issue #5267). Optional so existing fixture adapters
   * stay valid; an adapter without them degrades the phase to `none`.
   * `rolloutStage` is the EFFECTIVE `reviewer-commits` switch read from the QA
   * session's own master-based tree, never from the PR tree.
   */
  rolloutStage?(): Promise<ReviewerCommitsValue | null>;
  prDiff?(pr: number): Promise<string | null>;
  prBody?(pr: number): Promise<string | null>;
}

type QaChecksSource = "branch-protection" | "rollup-only-all-optional";

export interface QaChecksResult {
  checks: CheckState[] | null;
  red: string[];
  requiredPending: number | null;
  rollup: RawRollupEntry[] | null;
  source: QaChecksSource | null;
  degraded: string[];
}

/** The `checks` phase: fetch + fold the required-check state. */
async function runChecksPhase(pr: number, f: QaVerdictFetchers): Promise<QaChecksResult> {
  const rollup = await f.rollup(pr);
  if (rollup === null) {
    return { checks: null, red: [], requiredPending: null, rollup: null, source: null, degraded: ["rollup"] };
  }
  const contexts = await f.requiredContexts();
  const degraded: string[] = [];
  let source: QaChecksSource = "branch-protection";
  if (contexts === null) {
    // hydra-qa INV-7 fallback, now in code: every check optional.
    degraded.push("required-contexts");
    source = "rollup-only-all-optional";
  }
  const checks = buildCheckStates(rollup, contexts ?? []);
  return {
    checks,
    red: redRequiredChecks(checks),
    requiredPending: classifyVerdict("PASS", checks).summary.requiredPending,
    rollup,
    source,
    degraded,
  };
}

/**
 * Fallback when the changed-file list is unreadable: one code-shaped path, so
 * fan-out sizing and admission take the MAXIMAL (code) depth rather than the
 * lightest docs-only classification (fail-closed, not fail-open).
 */
const UNREADABLE_CHANGED_PATHS: string[] = ["src/__changed-files-unreadable__.ts"];

const NO_BODIES: Array<string | null> = [];

/** Use a supplied fact verbatim; otherwise fetch it, recording a miss in `degraded`. */
async function resolveFact<T>(
  supplied: T | undefined,
  fetch: () => Promise<T | null>,
  name: string,
  fallback: T,
  degraded: string[],
): Promise<T> {
  if (supplied !== undefined) return supplied;
  const got = await fetch();
  if (got === null) {
    degraded.push(name);
    return fallback;
  }
  return got;
}

/**
 * Prior bodies for a phase that COUNTS rounds (trailer, round-action). There is
 * no conservative value to substitute: `[]` would read as round 1. An
 * unreadable history therefore returns null and the caller emits its DEGRADED
 * shape (issue #5081 INV-4): a `QA-Verdict-Error` line (no `round=`, so it is
 * never counted) / a no-decision round-action. A degraded decision never
 * block-and-escalates and never PASSes (the T1-T3 round cap is the seam's).
 */
async function priorBodiesOrNull(
  supplied: Array<string | null> | undefined,
  f: QaVerdictFetchers,
  pr: number,
): Promise<Array<string | null> | null> {
  if (supplied !== undefined) return supplied;
  return f.priorBodies(pr);
}

/** The `trailer` phase result: the rendered trailer line plus the round it carries (null = unreadable history). */
export interface QaTrailerResult {
  trailer: string;
  round: number | null;
}

/** Per-phase result type: each decision function's own result plus `degraded`. */
interface QaPhaseResultMap {
  checks: QaChecksResult;
  admission: AdmissionPhaseResult & { degraded: string[] };
  fanout: ReviewerFanoutDecision & { degraded: string[] };
  "prior-context": PriorRoundResult & { degraded: string[] };
  fold: FoldReviewResult & { degraded: string[] };
  trailer: QaTrailerResult & { degraded: string[] };
  "reviewer-commit": ReviewerCommitDecision & { degraded: string[] };
  "round-action": DecideRoundResult & { degraded: string[] };
}
export type QaPhaseResult<P extends QaVerdictPhase> = QaPhaseResultMap[P];

type QaPhaseRunner<P extends QaVerdictPhase> = (
  input: QaVerdictCliInput<P>,
  f: QaVerdictFetchers,
) => Promise<QaPhaseResult<P>>;

/** One runner per phase; each entry's `input` is contextually typed from its key, so no cast is needed. */
const PHASE_RUNNERS: { [P in QaVerdictPhase]: QaPhaseRunner<P> } = {
    checks: (i, f) => runChecksPhase(i.pr, f),
    admission: async (i, f) => {
      const degraded: string[] = [];
      let checks: CheckState[] | undefined = i.checks;
      if (checks === undefined) {
        const r = await runChecksPhase(i.pr, f);
        degraded.push(...r.degraded.map((d) => `checks:${d}`));
        // Unreadable rollup => no states => fail-closed admit (INV-E).
        checks = r.checks ?? [];
      }
      const mergeStateStatus = await resolveFact(
        i.mergeStateStatus, () => f.mergeStateStatus(i.pr), "merge-state", "", degraded);
      const changedPaths = await resolveFact(
        i.changedPaths, () => f.changedFiles(i.pr), "changed-paths", UNREADABLE_CHANGED_PATHS, degraded);
      const result = decideAdmission({ checks, mergeStateStatus, tier: i.tier, changedPaths });
      return { ...result, degraded };
    },
    fanout: async (i, f) => {
      const degraded: string[] = [];
      const changedPaths = await resolveFact(
        i.changedPaths, () => f.changedFiles(i.pr), "changed-paths", UNREADABLE_CHANGED_PATHS, degraded);
      return { ...decideReviewerFanout(i.tier, changedPaths), degraded };
    },
    "prior-context": async (i, f) => {
      const degraded: string[] = [];
      const priorBodies = await resolveFact(
        i.priorBodies, () => f.priorBodies(i.pr), "prior-bodies", NO_BODIES, degraded);
      const headSha = await resolveFact(i.headSha, () => f.headSha(i.pr), "head-sha", "", degraded);
      // The head's AncestryPort is synchronous; resolve the one async lookup it
      // can make (the latest prior verdict's sha) up front.
      const history = qaVerdictHistory(priorBodies, i.pr);
      const prior = history.length > 0 ? history[history.length - 1] : null;
      let facts: QaAncestryFacts = { isAncestor: null, changedSince: null };
      if (prior && headSha !== "") facts = await f.ancestry(prior.sha, headSha);
      const ancestry: AncestryPort = {
        isAncestor: () => facts.isAncestor,
        changedSince: () => facts.changedSince,
      };
      const result = priorRoundContext({ tier: i.tier, pr: i.pr, headSha, priorBodies, ancestry });
      return { ...result, degraded };
    },
    fold: async (i) => {
      const result = foldReview({
        tier: i.tier,
        findings: i.findings,
        spawnedReviewers: i.spawnedReviewers,
        checks: i.checks,
        standardsSummary: i.standardsSummary,
        specSummary: i.specSummary,
        fanoutReason: i.fanoutReason,
      });
      return { ...result, degraded: [] };
    },
    trailer: async (i, f) => {
      const degraded: string[] = [];
      const priorBodies = await priorBodiesOrNull(i.priorBodies, f, i.pr);
      if (priorBodies === null) {
        console.error(`[qa-verdict] trailer: prior bodies unreadable for PR #${i.pr}, emitting QA-Verdict-Error`);
        return {
          trailer: renderQaVerdictErrorLine({ verdict: i.verdict, pr: i.pr, reason: "prior bodies unreadable" }),
          round: null,
          degraded: ["prior-bodies"],
        };
      }
      const headSha = await resolveFact(
        i.headSha, () => f.headSha(i.pr), "head-sha", QA_VERDICT_UNKNOWN_SHA, degraded);
      const trailer = buildQaVerdictTrailer({
        verdict: i.verdict, pr: i.pr, headSha, blockers: i.blockers,
        maxSeverity: i.maxSeverity, priorBodies, qaFixes: i.qaFixes,
      });
      return { trailer, round: nextQaVerdictRound(priorBodies, i.pr), degraded };
    },
    "reviewer-commit": async (i, f) => {
      const degraded: string[] = [];
      // Every missing fact degrades toward `none`: stage off, an empty diff
      // (door unknown), an unreadable body (no out-of-scope list).
      const readStage = i.stage ?? (f.rolloutStage ? await f.rolloutStage() : null);
      if (readStage === null) degraded.push("rollout-stage");
      const stage: ReviewerCommitsValue = readStage ?? "off";
      // Stage off (the shipped default) answers BEFORE any diff / path / body
      // read: the switched-off path adds no gh call to any verdict.
      if (stage !== "A" && stage !== "A+B") {
        return {
          ...decideReviewerCommit({
            stage, tier: i.tier, changedPaths: [], diff: "", blocking: i.blocking, outOfScope: null,
          }),
          degraded,
        };
      }
      const diff = await resolveFact(i.diff, async () => (f.prDiff ? f.prDiff(i.pr) : null), "diff", "", degraded);
      const changedPaths = await resolveFact(
        i.changedPaths, () => f.changedFiles(i.pr), "changed-paths", UNREADABLE_CHANGED_PATHS, degraded);
      // Fail closed: the sentinel fallback path is not Verifier Core, so a degraded
      // changed-files read must refuse rather than let the fence pass on a fabricated path.
      if (degraded.includes("changed-paths")) {
        return {
          ...decideReviewerCommit({
            stage, tier: i.tier, changedPaths: [], diff: "", blocking: i.blocking, outOfScope: null,
          }),
          degraded,
        };
      }
      const body = await resolveFact<string | null>(
        i.prBody, async () => (f.prBody ? f.prBody(i.pr) : null), "pr-body", null, degraded);
      const decision = decideReviewerCommit({
        stage,
        tier: i.tier,
        changedPaths,
        diff,
        blocking: i.blocking,
        followUps: i.followUps,
        outOfScope: body === null ? null : parseFilesOutOfScope(body),
      });
      return { ...decision, degraded };
    },
    "round-action": async (i, f) => {
      const degraded: string[] = [];
      const headSha = await resolveFact(i.headSha, () => f.headSha(i.pr), "head-sha", "", degraded);
      const result = decideRound({
        tier: i.tier, verdict: i.verdict, reviewVerdict: i.reviewVerdict, headSha,
      });
      return { ...result, degraded };
    },
};

export function runQaVerdictPhase<P extends QaVerdictPhase>(
  phase: P,
  input: QaVerdictCliInput<P>,
  f: QaVerdictFetchers,
): Promise<QaPhaseResult<P>> {
  return PHASE_RUNNERS[phase](input, f);
}
