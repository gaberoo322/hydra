/**
 * Pre-PR review trial (ADR-0046 Decision 1 + 3, 2026-12-25 amendment).
 *
 * One home for the three things the trial needs to agree on:
 *  - the ARM: which issues get a fresh reviewer over the diff before the PR opens
 *    (`resolvePrePrArm`: off | control | trial, from the `pre-pr-review` switch and
 *    the issue number's parity);
 *  - the RECORD: the one PR-body line a script can read back
 *    (`Pre-PR-Review: arm=<trial|control> ran=<yes|no>`);
 *  - the FOLD: the report's pure aggregation over merged PRs (`foldPrePrTrial`).
 *
 * Pure and total: no fs, no network, no Redis. Never throws.
 */
import { parseQaVerdictTrailers, type QaVerdictTrailer } from "./verdict-trailer.ts";

export const PRE_PR_REVIEW_VALUES = ["off", "trial"] as const;
export type PrePrReviewValue = (typeof PRE_PR_REVIEW_VALUES)[number];

export type PrePrArm = "off" | "control" | "trial";

/** Merged PRs each arm needs before the trial is complete. */
export const TRIAL_PRS_PER_ARM = 20;
/** Keep condition: the trial arm's first-review pass rate must reach this. */
export const KEEP_MIN_FIRST_REVIEW_PASS_RATE = 0.6;

/**
 * The arm for one issue. `off` switch, or an issue number that is not a positive integer,
 * gives `off`; under `trial` an even issue is the trial arm and an odd one the control.
 */
export function resolvePrePrArm(value: PrePrReviewValue, issue: unknown): PrePrArm {
  if (value !== "trial") return "off";
  if (typeof issue !== "number" || !Number.isInteger(issue) || issue < 1) return "off";
  return issue % 2 === 0 ? "trial" : "control";
}

// ---------------------------------------------------------------------------
// The PR-body record line
// ---------------------------------------------------------------------------

export const PRE_PR_RECORD_PREFIX = "Pre-PR-Review:";

/**
 * The record line for an arm; `null` for the `off` arm (no line). The control arm never
 * reviews, so it always renders `ran=no`.
 */
export function renderPrePrRecord(arm: PrePrArm, ran: boolean): string | null {
  if (arm === "off") return null;
  const didRun = arm === "trial" && ran;
  return `${PRE_PR_RECORD_PREFIX} arm=${arm} ran=${didRun ? "yes" : "no"}`;
}

export type PrePrRecord =
  | { kind: "recorded"; arm: "trial" | "control"; ran: boolean }
  | { kind: "unrecorded" };

const RECORD_RE = /^Pre-PR-Review:[ \t]+arm=(trial|control)[ \t]+ran=(yes|no)[ \t]*\r?$/m;

/** Parse the record line out of a PR body. No line, or a malformed one, is `unrecorded`. */
export function parsePrePrRecord(body: string | null | undefined): PrePrRecord {
  if (typeof body !== "string") return { kind: "unrecorded" };
  const m = RECORD_RE.exec(body);
  if (m === null) return { kind: "unrecorded" };
  const arm = m[1] as "trial" | "control";
  const ran = m[2] === "yes";
  // A control PR never reviews: `arm=control ran=yes` is malformed.
  if (arm === "control" && ran) return { kind: "unrecorded" };
  return { kind: "recorded", arm, ran };
}

// ---------------------------------------------------------------------------
// The report fold
// ---------------------------------------------------------------------------

export interface TrialPrInput {
  pr: number;
  /** The issue the PR closes; null when it closes none. */
  issue: number | null;
  body: string;
  /** Every comment/review body on the PR (verdict trailers are read out of these). */
  verdictBodies: readonly string[];
  /** Summed dispatch-outcome tokens for the issue; null when unknown. */
  tokens: number | null;
}

export type TrialBucketName = "trial" | "control" | "trial-not-run";

export interface TrialBucket {
  mergedPrs: number;
  /** PRs with a round-1 verdict trailer naming them. */
  firstReviewCovered: number;
  firstReviewPasses: number;
  /** passes / covered; null when nothing is covered. */
  firstReviewPassRate: number | null;
  roundsCovered: number;
  meanRounds: number | null;
  tokensCovered: number;
  meanTokens: number | null;
  prs: number[];
}

export interface PrePrTrialReport {
  buckets: Record<TrialBucketName, TrialBucket>;
  /** Both arms have reached {@link TRIAL_PRS_PER_ARM} merged PRs. */
  complete: boolean;
  /** Keep condition, evaluated only once complete; null before. */
  keep: boolean | null;
  keepReason: string;
}

function emptyBucket(): TrialBucket {
  return {
    mergedPrs: 0,
    firstReviewCovered: 0,
    firstReviewPasses: 0,
    firstReviewPassRate: null,
    roundsCovered: 0,
    meanRounds: null,
    tokensCovered: 0,
    meanTokens: null,
    prs: [],
  };
}

function trailersFor(pr: number, bodies: readonly string[]): QaVerdictTrailer[] {
  const out: QaVerdictTrailer[] = [];
  for (const b of bodies) for (const t of parseQaVerdictTrailers(b)) if (t.pr === pr) out.push(t);
  return out;
}

const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pure fold over merged PRs. A PR with no record line (or a malformed one) is in no bucket. */
export function foldPrePrTrial(prs: readonly TrialPrInput[]): PrePrTrialReport {
  const buckets: Record<TrialBucketName, TrialBucket> = {
    trial: emptyBucket(),
    control: emptyBucket(),
    "trial-not-run": emptyBucket(),
  };
  const rounds: Record<TrialBucketName, number[]> = { trial: [], control: [], "trial-not-run": [] };
  const tokens: Record<TrialBucketName, number[]> = { trial: [], control: [], "trial-not-run": [] };

  for (const p of prs) {
    const rec = parsePrePrRecord(p.body);
    if (rec.kind === "unrecorded") continue;
    const name: TrialBucketName = rec.arm === "control" ? "control" : rec.ran ? "trial" : "trial-not-run";
    const b = buckets[name];
    b.mergedPrs += 1;
    b.prs.push(p.pr);
    const trailers = trailersFor(p.pr, p.verdictBodies);
    const first = trailers.find((t) => t.round === 1);
    if (first !== undefined) {
      b.firstReviewCovered += 1;
      if (first.verdict === "PASS" || first.verdict === "PASS-pending-CI") b.firstReviewPasses += 1;
    }
    if (trailers.length > 0) rounds[name].push(Math.max(...trailers.map((t) => t.round)));
    if (typeof p.tokens === "number" && Number.isFinite(p.tokens)) tokens[name].push(p.tokens);
  }

  for (const name of Object.keys(buckets) as TrialBucketName[]) {
    const b = buckets[name];
    b.firstReviewPassRate = b.firstReviewCovered === 0 ? null : b.firstReviewPasses / b.firstReviewCovered;
    b.roundsCovered = rounds[name].length;
    b.meanRounds = mean(rounds[name]);
    b.tokensCovered = tokens[name].length;
    b.meanTokens = mean(tokens[name]);
  }

  const complete = buckets.trial.mergedPrs >= TRIAL_PRS_PER_ARM && buckets.control.mergedPrs >= TRIAL_PRS_PER_ARM;
  let keep: boolean | null = null;
  let keepReason = `incomplete: trial ${buckets.trial.mergedPrs}/${TRIAL_PRS_PER_ARM}, control ${buckets.control.mergedPrs}/${TRIAL_PRS_PER_ARM} merged PRs`;
  if (complete) {
    const rate = buckets.trial.firstReviewPassRate;
    const tTok = buckets.trial.meanTokens;
    const cTok = buckets.control.meanTokens;
    if (rate === null || tTok === null || cTok === null) {
      keep = false;
      keepReason = "complete but the keep condition cannot be evaluated: a first-review rate or a token mean is unknown";
    } else {
      const rateOk = rate >= KEEP_MIN_FIRST_REVIEW_PASS_RATE;
      const tokOk = tTok <= cTok;
      keep = rateOk && tokOk;
      keepReason = `first-review pass rate ${rateOk ? "meets" : "misses"} ${KEEP_MIN_FIRST_REVIEW_PASS_RATE * 100}%; trial tokens/PR ${tokOk ? "<=" : ">"} control`;
    }
  }
  return { buckets, complete, keep, keepReason };
}
