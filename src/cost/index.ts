/**
 * src/cost/index.ts — public surface of the **Cost** Module.
 *
 * The Cost Module owns Claude Code subagent token accounting on the
 * orchestrator side: recording per-skill / per-cycle token usage, exposing
 * the daily token counter consumed by the `/api/metrics/cost` dashboard
 * tile, AND projecting Anthropic-quota consumption via the Subscription
 * Usage Tracker. Storage is delegated to `src/redis/cost.ts` (the Redis
 * Adapter for `hydra:cost:*`). The tracker path also reaches Redis through
 * `src/redis/*` for the transcript parse memo (#3805), the prior-week
 * snapshot read (#2404) and OAuth backoff persistence (#2840); it otherwise
 * scans Claude Code's on-disk JSONL transcripts.
 *
 * **Accounting only, not enforcement.** Quota gating for the autopilot lives
 * in the Subscription Usage Tracker (`./usage-tracker.ts`) via
 * `/api/usage/eligibility`; the token counter is exclusively for dashboard
 * observability.
 *
 * Codex-era / dollar-machinery pieces retired in the cleanup wave:
 *   - the JSONL reconciliation pipeline (#602)
 *   - the dollar-based daily-spend cap on the scheduler side (B-series)
 *   - the per-cycle circuit breaker in `cap.ts`
 *   - the dollar-conversion surrogate machinery (#704) and the writer-less
 *     USD attribution plane — `attribution.ts`, `/metrics/cost-attribution`,
 *     `/spending` (#1651). The surrogate is a pure token counter; the sole
 *     sanctioned USD surface left is the recs-engine daily-spend ledger
 *     (direct Anthropic API, real money).
 *
 * **Import contract (ADR-0042 Decisions 1 and 4).** Code in `src/` and
 * `scripts/` outside `src/cost/` may import the pure L1-L2 leaves directly
 * (`token-math`, `token-breakdown`, `types`, `oauth-meter-shape`, `config`).
 * Everything in L3 and above (eligibility, snapshot-assembly, oauth-usage,
 * oauth-read-cache, transcript-scan, transcript-fold, surrogate,
 * usage-tracker, eligibility-usage, and the L6 derived reads) is reached only
 * through this file. `test/` is exempt.
 */

// ---------------------------------------------------------------------------
// Surrogate — token recording + daily token counter (issue #394, #704)
// ---------------------------------------------------------------------------
export {
  recordSubagentTokens,
  getDailyTokenCounter,
  todayDateString,
  type DailyTokenCounter,
  // Re-export key helpers so tests that probe Redis directly stay on the
  // public Interface rather than reaching into `surrogate.ts`.
} from "./surrogate.ts";

// ---------------------------------------------------------------------------
// Env-config readers — the pure-leaf config cluster (issue #1896)
// ---------------------------------------------------------------------------
// The `getXxx()` env readers + their DEFAULT_* constants were extracted out of
// `usage-tracker.ts` (and `getWeeklyPaceCeiling` out of `eligibility.ts`) into
// the stateless leaf `./config.ts`. Re-exported here at the SAME names so the
// public surface is unchanged.
export {
  getWeeklyQuotaTokens,
  getOAuthUsageTtlMs,
  getOAuthUsageMaxStaleMs,
  getOAuthUsageBackoffBaseMs,
  getOAuthUsageBackoffMaxMs,
  DEFAULT_OAUTH_USAGE_TTL_MS,
  DEFAULT_OAUTH_USAGE_MAX_STALE_MS,
  DEFAULT_OAUTH_USAGE_BACKOFF_BASE_MS,
  DEFAULT_OAUTH_USAGE_BACKOFF_MAX_MS,
  getWeeklyResetAnchorMs,
  getDriftReferencePercent,
  getDriftFactor,
  DEFAULT_DRIFT_FACTOR,
  getOAuthEstimateDivergenceFactor,
  DEFAULT_OAUTH_ESTIMATE_DIVERGENCE_FACTOR,
  getWeeklyPaceCeiling,
  DEFAULT_WEEKLY_PACE_CEILING,
  // Paid-overage policy + tunable hard-stop threshold (issue #4560).
  getExtraUsagePolicy,
  DEFAULT_EXTRA_USAGE_POLICY,
  type ExtraUsagePolicy,
  getEmergencyStopPercent,
  DEFAULT_EMERGENCY_STOP_PERCENT,
  // GLM-vs-Opus A/B ramp fraction (issue #4125). Consumed directly by the
  // eligibility sweep (`src/scheduler/chores/glm-eligibility-sweep.ts`), but
  // re-exported here too so the barrel's "every symbol below at the same
  // name" contract stays true for this pure-leaf reader.
  getGlmAbAssignmentFraction,
  DEFAULT_GLM_AB_ASSIGNMENT_FRACTION,
  // Launch-model pair (issues #4585, #5103): the env defaults the eligibility
  // route applies when the launcher sends no pair of its own.
  getPrimaryLaunchModel,
  getFallbackLaunchModel,
} from "./config.ts";

// ---------------------------------------------------------------------------
// Token math — the pure-leaf math cluster (issue #1909)
// ---------------------------------------------------------------------------
// The seven pure functions (model-family classifier, JSONL-line parser,
// quota-weight / cache-hit formulas, weekly-reset / session-limit time math)
// were extracted out of `usage-tracker.ts` into the stateless leaf
// `./token-math.ts`. Re-exported here at the SAME names so the public surface
// is unchanged.
export {
  parseSessionLimitReset,
  // Out-of-usage-credits exhaustion classification (issue #4583) — the second
  // Claude Code exit notice the #1089 session-block guard didn't recognise,
  // which stormed the pace-gate relaunch loop for ~14h. Re-exported so
  // `src/api/usage.ts`'s POST /usage/session-block route stays a thin adapter
  // over the same classifier the reap's combined journal grep feeds.
  CREDITS_EXHAUSTED_BLOCK_MS,
  parseExhaustionBlock,
  isModelScopedExhaustionKind,
  // Weekly Reset Anchor window projection (issue #4585 re-export) — the route
  // that arms the model-exhaustion flag caps its TTL at the next fixed 7-day
  // boundary via this pure helper, same leaf the pacing math uses.
  projectResetWindow,
} from "./token-math.ts";

// ---------------------------------------------------------------------------
// Transcript scan — real per-session token recovery (issue #3250)
// ---------------------------------------------------------------------------
// `tokensForSession` recovers the REAL token count for a subagent session from
// Claude Code's on-disk JSONL transcripts (best-effort + total: returns 0 on any
// failure, never throws). Re-exported here so the `/api/metrics` reap-completion
// backfill imports it through the barrel rather than the deep `transcript-scan.ts`
// path.
export { tokensForSession } from "./transcript-scan.ts";

// ---------------------------------------------------------------------------
// Subscription Usage Tracker — Anthropic-quota projection (PR A #606, B-series)
// ---------------------------------------------------------------------------
export {
  getUsage,
  clearUsageCache,
  sessionIdFromPath,
  INTERACTIVE_SKILL,
} from "./usage-tracker.ts";

// `UsageSnapshot` — the assembled snapshot shape — moved to the pure
// TYPE-vocabulary leaf `./types.ts` (issue #3071); re-exported here from the leaf
// so every `from "../cost/index.ts"` import site is unchanged. `SkillResolver`
// stays sourced from `./usage-tracker.ts` (which itself re-exports it from the
// transcript-scan seam).
export type { UsageSnapshot } from "./types.ts";
export type {
  SkillResolver,
} from "./usage-tracker.ts";

// ---------------------------------------------------------------------------
// Eligibility — the pure dispatch-gating fold over UsageSnapshot (issue #1377)
// ---------------------------------------------------------------------------
export {
  projectEligibility,
  projectEligibilityView,
  overlayPauseEligibility,
  overlaySessionBlockEligibility,
  overlayWorklessEligibility,
  overlayPostQuotaEligibility,
  overlayModelExhaustedEligibility,
  overlayMeterUnavailableEligibility,
  overlayMeterFreshnessEligibility,
} from "./eligibility.ts";
// The narrowed pacing-dashboard read-model — the canonical view type the
// autopilot-status seam + idle-diagnostics route both consume (issue #3108).
export type { EligibilityView } from "./eligibility.ts";
// The full dispatch-gating verdict the overlay chain returns — the type the
// `/api/usage/eligibility` aggregator leaf composes and returns (issue #3182).
export type { UsageEligibility } from "./eligibility.ts";

// ---------------------------------------------------------------------------
// Admission ladder — pace-gate.sh's arm order as a pure fold (issue #5101)
// ---------------------------------------------------------------------------
export {
  decideAdmission,
  isFutureInstant,
  ADMISSION_REASONS,
  ADMISSION_CLASS_OF,
} from "./admission.ts";
export type {
  AdmissionContext,
  AdmissionVerdict,
  AdmissionReason,
  AdmissionClass,
} from "./admission.ts";

// ---------------------------------------------------------------------------
// OAuth Usage Adapter — authoritative server-side meter (issue #1083)
// ---------------------------------------------------------------------------
export { readOAuthUsage } from "./oauth-usage.ts";
export type { OAuthUsageResult } from "./oauth-usage.ts";

// ---------------------------------------------------------------------------
// Eligibility usage — the I/O composer behind GET /api/usage/eligibility
// ---------------------------------------------------------------------------
export { getEligibilityUsage } from "./eligibility-usage.ts";

// ---------------------------------------------------------------------------
// Cost attribution — per-class token rollup (issue #1439, relocated #2219)
// ---------------------------------------------------------------------------
// The dispatch-class → cost-bucket mapping (`skillToCostClass`) and per-class
// token rollup, relocated out of `src/metrics/aggregate.ts` into the Cost
// module (issue #2219) so the Cost domain's knowledge lives in one module —
// since issue #4347 in its own file, `./cost-by-class.ts`, the shared leaf of
// the split (every sibling derived read keys on its CostClass alphabet).
// `projectCostByClass` / `getCostByClass` fold the dispatch-observed
// surrogate (historical `?date=` arm); `projectCostByClassFromTranscript` /
// `getRollingCostByClass` fold the transcript-scan snapshot (comprehensive
// rolling arm, issue #3752 — per-class tokens sum to `tokensLast24h`). Each
// result carries a `source` discriminator so the two arms are never mistaken.
// Re-exported here so the public Interface contract stays single-surface.
export {
  COST_CLASS_ORDER,
  skillToCostClass,
  projectCostByClass,
  projectCostByClassFromTranscript,
  getCostByClass,
  getRollingCostByClass,
} from "./cost-by-class.ts";

// ---------------------------------------------------------------------------
// Cost per merged PR — pure derived ratio over recorded totals (issue #2807)
// ---------------------------------------------------------------------------
// A DERIVED read: token totals summed from the per-day surrogate buckets +
// a merged-PR count injected by the API route from the existing cycle-metrics
// merged feed. No new token-recording writer; accounting/projection only.
// Own file (`./cost-per-merged-pr.ts`) since issue #4347.
export {
  DEFAULT_COST_PER_MERGED_PR_WINDOW_DAYS,
  projectCostPerMergedPr,
  planCostWindow,
  utcDayOf,
  sumTokensOverWindow,
  getCostPerMergedPr,
} from "./cost-per-merged-pr.ts";

// ---------------------------------------------------------------------------
// Per-class cost efficiency — the QA-cost-dominance audit read (issue #2971)
// ---------------------------------------------------------------------------
// A DERIVED read reframing a class's raw token share into its falsifiable
// unit-economics (tokens per merged PR). Composes the per-class token rollup
// with a merged-PR count injected by the API route from the cycle-metrics
// merged feed. No new token-recording writer, no USD surface; accounting only.
// Own file (`./class-cost-efficiency.ts`) since issue #4347.
export {
  projectClassCostEfficiency,
  getClassCostEfficiency,
} from "./class-cost-efficiency.ts";
