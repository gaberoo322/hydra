/**
 * Review-findings retro policy (issue #5271, R2; ADR-0046 Decision 8). The
 * pure half of `/hydra-retro --review`: which arms are DUE (Redis-only, no
 * GitHub read), what a review pass may EMIT (ladder + caps), which paths a
 * review PR may touch, and which `enforced-by: reviewer` rules are prunable.
 *
 * Arms and hot-spots come ONLY from `extractReviewFindingArms`
 * (review-findings-extract.ts); thresholds are never re-implemented here.
 * Everything here is pure and never throws.
 *
 * A re-trip needs fresh evidence: the same-slug arm must fire again when the
 * extractor sees only the rows recorded after the prior emit.
 *
 * The ladder is check -> standard -> fence; only rule arms climb past `check`
 * (`standard` and `fence` edit a named rule). The rung is encoded in the cue
 * (`review:<rung>:<slug>`), so `RetroSeenEntry` and src/redis/retro-seen.ts
 * are untouched and the seen-list dedups per rung.
 *
 * Orchestrator and Target findings climb separate ladders: each function takes
 * an `origin` (default orchestrator) and Target slugs carry a `target-` prefix,
 * so the two never share a seen entry.
 */

import type { ReviewFindingArm } from "./review-findings-extract.ts";
import { extractReviewFindingArms, RETENTION_DAYS } from "./review-findings-extract.ts";
import { reviewFindingOrigin, type ReviewFindingOrigin } from "../redis/review-findings.ts";
import type { RetroSeenEntry } from "../redis/retro-seen.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A slug whose newest emit is below its ladder top re-trips only after this many days. */
export const REVIEW_RETRIP_MIN_DAYS = 7;
/** At most this many check-rung issues per review pass. */
const REVIEW_ISSUE_CAP = 2;

const REVIEW_LADDER = ["check", "standard", "fence"] as const;
export type ReviewRung = (typeof REVIEW_LADDER)[number];

/** The only paths a review-mode PR may touch. */
const REVIEW_PR_ALLOWED_PATHS: readonly string[] = ["CODING_STANDARDS.md", "CLAUDE.md"];

/** lowercase, non-[a-z0-9] runs -> `-`, trimmed of leading/trailing `-`. */
export function slugify(raw: string): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The pure, deterministic slug for an extractor arm (INV-3). */
export function armSlug(arm: ReviewFindingArm, origin: ReviewFindingOrigin = "orchestrator"): string {
  return origin === "target" ? `target-${baseArmSlug(arm)}` : baseArmSlug(arm);
}

function baseArmSlug(arm: ReviewFindingArm): string {
  switch (arm.arm) {
    case "rule-cross-pr":
      return `rule-cross-pr-${slugify(arm.key)}`;
    case "file-cross-pr":
      return `file-cross-pr-${slugify(arm.key)}`;
    case "rule-same-pr-rounds":
      return `rule-same-pr-rounds-${slugify(arm.key)}`;
    case "file-same-pr-rounds":
      return `file-same-pr-rounds-${slugify(arm.key)}`;
    case "pair-miss":
      return "pair-miss";
    case "detector-gap":
      return `detector-gap-${slugify(arm.key)}`;
  }
}

export function hotSpotSlug(file: string): string {
  return `hot-spot-${slugify(file)}`;
}

export function reviewCue(rung: ReviewRung, slug: string): string {
  return `review:${rung}:${slug}`;
}

/** The highest ladder-rung seen entry for `slug`, or null. */
function highestSeen(
  slug: string,
  seen: Readonly<Record<string, RetroSeenEntry>>,
): { rung: ReviewRung; entry: RetroSeenEntry } | null {
  for (let i = REVIEW_LADDER.length - 1; i >= 0; i--) {
    const rung = REVIEW_LADDER[i] as ReviewRung;
    const entry = seen[reviewCue(rung, slug)];
    if (entry) return { rung, entry };
  }
  return null;
}

/** The highest rung this arm kind can reach: only a rule arm names a rule to edit. */
function ladderTop(arm: ReviewFindingArm): ReviewRung {
  switch (arm.arm) {
    case "rule-cross-pr":
    case "rule-same-pr-rounds":
      return "fence";
    case "file-cross-pr":
    case "file-same-pr-rounds":
    case "pair-miss":
    case "detector-gap":
      return "check";
  }
}

/** The rung above `from` for this arm, or null when the arm is already at its top. */
function rungAbove(arm: ReviewFindingArm, from: ReviewRung): ReviewRung | null {
  const idx = REVIEW_LADDER.indexOf(from);
  if (idx >= REVIEW_LADDER.indexOf(ladderTop(arm))) return null;
  return REVIEW_LADDER[idx + 1] as ReviewRung;
}

/**
 * The `slug` arm as the extractor sees it over only the rows recorded strictly
 * after `cutMs`, or null when it no longer fires. A row with no parseable `at`
 * is never evidence.
 */
function armSince(
  slug: string,
  rows: readonly unknown[],
  cutMs: number,
  now: number,
  origin: ReviewFindingOrigin,
): ReviewFindingArm | null {
  const later = rows.filter((raw) => {
    const at = (raw as { at?: unknown } | null | undefined)?.at;
    return typeof at === "string" && Date.parse(at) > cutMs;
  });
  return extractReviewFindingArms(later, { now, origin }).arms.find((a) => armSlug(a, origin) === slug) ?? null;
}

export interface ReviewRetroCandidate {
  slug: string;
  /** The rung the next emit for this slug would land on. */
  nextRung: ReviewRung;
  arm: ReviewFindingArm;
}

/**
 * Redis-only dispatch decision. A slug is due iff it has no seen entry at any
 * rung, OR its highest-rung entry is below the arm's ladder top, at least
 * REVIEW_RETRIP_MIN_DAYS old, and the arm still fires over rows newer than that
 * entry. The prior emit's close time is NOT visible here (it needs gh), so the
 * entry's `at` stands in for it; `planReviewEmit` re-checks with the real one.
 */
export function deriveReviewRetroDue(
  arms: readonly ReviewFindingArm[],
  seen: Readonly<Record<string, RetroSeenEntry>>,
  now: number,
  rows: readonly unknown[],
  origin: ReviewFindingOrigin = "orchestrator",
): { due: boolean; candidates: ReviewRetroCandidate[] } {
  const candidates: ReviewRetroCandidate[] = [];
  const done = new Set<string>();
  for (const arm of arms) {
    const slug = armSlug(arm, origin);
    if (done.has(slug)) continue;
    done.add(slug);
    const top = highestSeen(slug, seen);
    if (top === null) {
      candidates.push({ slug, nextRung: "check", arm });
      continue;
    }
    const nextRung = rungAbove(arm, top.rung);
    if (nextRung === null) continue;
    const at = Date.parse(top.entry.at);
    if (!Number.isFinite(at) || now - at < REVIEW_RETRIP_MIN_DAYS * DAY_MS) continue;
    if (armSince(slug, rows, at, now, origin) !== null) candidates.push({ slug, nextRung, arm });
  }
  return { due: candidates.length > 0, candidates };
}

interface PlannedReviewEmit {
  cue: string;
  slug: string;
  rung: ReviewRung;
  arm: ReviewFindingArm;
}

type ReviewSkipReason =
  | "ladder-exhausted"
  | "prior-emit-open"
  | "no-post-close-evidence"
  | "review-issue-cap-reached"
  | "review-pr-cap-reached";

export interface ReviewEmitPlan {
  /** Check-rung issues (label `needs-triage`), at most REVIEW_ISSUE_CAP. */
  issues: PlannedReviewEmit[];
  /** The single standard- or fence-rung PR, or null. */
  pr: PlannedReviewEmit | null;
  skipped: Array<{ slug: string; reason: ReviewSkipReason }>;
  /**
   * "No emit this pass, re-check in REVIEW_RETRIP_MIN_DAYS": seen entries whose
   * prior emit is still open, or has no findings since it closed. The skill
   * re-records each with `at` = now so `deriveReviewRetroDue` stops re-firing
   * daily.
   */
  recheck: Array<{ slug: string; entry: RetroSeenEntry }>;
}

/**
 * Decide what a review pass emits. `closedAt` maps each seen-entry `ref`,
 * verbatim, to the ISO close time gh reported (issue closed / PR
 * merged-or-closed); a missing or unparseable value means still open. A re-trip
 * lands exactly one rung up, only when the arm fires again over `evidence.rows`
 * recorded after that close, and the planned item carries that post-close arm.
 * Arm order is the extractor's.
 */
export function planReviewEmit(
  arms: readonly ReviewFindingArm[],
  seen: Readonly<Record<string, RetroSeenEntry>>,
  closedAt: Readonly<Record<string, string>>,
  evidence: { rows: readonly unknown[]; now: number },
  origin: ReviewFindingOrigin = "orchestrator",
): ReviewEmitPlan {
  const plan: ReviewEmitPlan = { issues: [], pr: null, skipped: [], recheck: [] };
  const done = new Set<string>();
  for (const arm of arms) {
    const slug = armSlug(arm, origin);
    if (done.has(slug)) continue;
    done.add(slug);
    const top = highestSeen(slug, seen);
    let rung: ReviewRung = "check";
    let cited = arm;
    if (top !== null) {
      const above = rungAbove(arm, top.rung);
      if (above === null) {
        plan.skipped.push({ slug, reason: "ladder-exhausted" });
        continue;
      }
      const ref = top.entry.ref;
      const closedRaw: unknown = ref === null ? undefined : closedAt[ref];
      const closedMs = typeof closedRaw === "string" ? Date.parse(closedRaw) : NaN;
      const isClosed = Number.isFinite(closedMs);
      const since = isClosed ? armSince(slug, evidence.rows, closedMs, evidence.now, origin) : null;
      if (since === null) {
        plan.skipped.push({ slug, reason: isClosed ? "no-post-close-evidence" : "prior-emit-open" });
        plan.recheck.push({ slug, entry: top.entry });
        continue;
      }
      rung = above;
      cited = since;
    }
    const item: PlannedReviewEmit = { cue: reviewCue(rung, slug), slug, rung, arm: cited };
    if (rung === "check") {
      if (plan.issues.length < REVIEW_ISSUE_CAP) plan.issues.push(item);
      else plan.skipped.push({ slug, reason: "review-issue-cap-reached" });
    } else if (plan.pr === null) {
      plan.pr = item;
    } else {
      plan.skipped.push({ slug, reason: "review-pr-cap-reached" });
    }
  }
  return plan;
}

/**
 * INV-6: a review PR may touch only CODING_STANDARDS.md and CLAUDE.md (and
 * must touch something). Never the QA playbook, fold, verdict code or rollout
 * config.
 */
export function isReviewPrDiffAllowed(paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every((p) => REVIEW_PR_ALLOWED_PATHS.includes(p));
}

/**
 * INV-9: `enforced-by: reviewer` rule IDs that no stored `finding` row cites
 * within the retention window. The caller supplies only reviewer-enforced IDs
 * (check-path rules are never prune candidates) and drops candidates younger
 * than 90 days via git history. Only rows of `origin` count as citations.
 */
export function pruneCandidates(
  ruleIds: readonly string[],
  rows: readonly unknown[],
  now: number,
  origin: ReviewFindingOrigin = "orchestrator",
): string[] {
  const cutoff = now - RETENTION_DAYS * DAY_MS;
  const cited = new Set<string>();
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    if (r.kind !== "finding" || typeof r.rule !== "string") continue;
    if (reviewFindingOrigin(r) !== origin) continue;
    const at = typeof r.at === "string" ? Date.parse(r.at) : NaN;
    if (!Number.isFinite(at) || at < cutoff) continue;
    cited.add(r.rule);
  }
  return [...new Set(ruleIds)].filter((id) => !cited.has(id)).sort();
}
