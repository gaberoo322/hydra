/**
 * src/cost/eligibility.ts — the pure eligibility-projection fold of the
 * **Subscription Usage Tracker** (issue #1377).
 *
 * Split out of `usage-tracker.ts` so the autopilot-facing dispatch-gating
 * policy lives apart from the JSONL-scan + snapshot-build IO that produces a
 * {@link UsageSnapshot}. This module is a PURE fold over an already-built
 * snapshot: no IO, no Redis, no `Date.now()` (the only time it reads comes off
 * the snapshot's own `generatedAt`). It carries:
 *
 *   - the hard-stop allow gate ({@link projectEligibility}),
 *   - the two soft-throttle shed unions (the weekly-projection
 *     {@link PACING_SHEDDABLE_CLASSES} pacing shed and the graduated 5h
 *     {@link fiveHourThrottleShed}),
 *   - the **Pacing Curve** ahead/behind verdict ({@link projectPacingCurve}),
 *   - the route/collector-seam overlays for the operator pause flag and the
 *     session-limit hard-block ({@link overlayPauseEligibility} /
 *     {@link overlaySessionBlockEligibility}).
 *
 * Import direction is one-way and DOWNWARD: this module imports the snapshot
 * TYPES ({@link UsageSnapshot}) type-only from the pure TYPE-vocabulary leaf
 * `./types.ts` (issue #3071) — NOT from the `usage-tracker.ts` I/O coordinator
 * that assembles it, so this pure fold no longer carries the coordinator (and its
 * transcript-scan / OAuth-read I/O chain) in its import closure. Its input
 * slice {@link EligibilityUsageInput} moved to that same root in #4781
 * (ADR-0042 Decision 5): it used to be imported from the L5 coordinator
 * `./eligibility-usage.ts` — an UPWARD edge for this L3 fold — and now travels
 * down from `./types.ts` like every other shared type, with the old path
 * keeping a re-export.
 * The one DELIBERATE value-import exception runs the other way — `snapshot-assembly.ts`
 * imports the PURE, IO-free hard-stop predicate {@link deriveHardStop} (and the
 * {@link EMERGENCY_STOP_PERCENT} threshold it folds over) from here, because the
 * threshold POLICY that says "≥90% OAuth utilization is a hard stop" belongs with
 * the dispatch-gating fold, not buried inline in the snapshot-assembly IO (issue
 * #2041). That value import is safe: `deriveHardStop` is a leaf scalar fold (no
 * IO, no `Date.now()`, no snapshot type), it is called from INSIDE the tracker's
 * assembly function (never at module-init), and it consumes nothing from
 * `usage-tracker.ts` — so the value+type edge between the two modules cannot
 * initialise a cycle. The JSONL walk lives in `transcript-scan.ts`; OAuth precedence,
 * weekly Reset-Anchor math, and quota-weight accounting live in
 * `snapshot-assembly.ts`; only the
 * two-line threshold fold (which scalar percentages clear the cap) moved here.
 * This fold ({@link projectEligibility} and friends) only READS the
 * already-computed snapshot. The Pacing-Ceiling env READER it consumes
 * ({@link getWeeklyPaceCeiling}) now lives in the pure-leaf `./config.ts`
 * (issue #1896) — importing a VALUE from that stateless, IO-free leaf does not
 * reintroduce the coupling the one-way rule guards against (config.ts pulls in
 * no scan/snapshot machinery and imports nothing back). Everything outside
 * `src/cost/` keeps importing via `src/cost/index.ts`, which re-exports every
 * symbol below at the same name — no external import line changes.
 */

import type { UsageSnapshot, EligibilityUsageInput } from "./types.ts";
// The **Pacing Ceiling** env reader moved to the pure-leaf config module
// (issue #1896); we keep the Pacing-Curve math here and read the ceiling
// fraction from there.
import {
  getWeeklyPaceCeiling,
  getFiveHourThrottleT1,
  getFiveHourThrottleT2,
  getExtraUsagePolicy,
  getEmergencyStopPercent,
  DEFAULT_EMERGENCY_STOP_PERCENT,
} from "./config.ts";
import { logger } from "../logger.ts";

/**
 * Length of the fixed weekly window in ms. Duplicated as a private const here
 * (a fixed literal, not policy) rather than cross-imported from
 * `usage-tracker.ts`, so the one-way import rule (this module imports only
 * TYPES from the tracker) is never broken for a single 7-day constant. The
 * tracker keeps its own copy for the trailing-7d cutoff + Reset-Anchor math.
 */
const WINDOW_7D_MS = 7 * 86_400_000;

/**
 * Hard-stop threshold (in % of quota) shared by the 5-hour `emergencyStop` and
 * the weekly `weeklyEmergencyStop` (issue #2041; relocated from
 * `usage-tracker.ts`). At or above this percentage the corresponding window is
 * considered exhausted enough to block ALL autopilot dispatch (via
 * {@link projectEligibility} → allow=false), leaving the ~10% headroom as
 * **Operator Reserve** for whatever the operator dispatches by hand. Both
 * windows share the one constant so the two caps stay symmetric — it is the
 * threshold half of the {@link deriveHardStop} predicate's interface.
 *
 * Since issue #4560 this is the DEFAULT: the live threshold the predicate
 * compares against is `getEmergencyStopPercent()` (env
 * `HYDRA_USAGE_EMERGENCY_STOP_PERCENT`), which falls back to this value.
 */
export const EMERGENCY_STOP_PERCENT: number = DEFAULT_EMERGENCY_STOP_PERCENT;

/**
 * The two hard-stop booleans, derived as a PURE scalar fold (issue #2041).
 *
 * Extracted out of `usage-tracker.ts`'s snapshot-assembly function so the
 * threshold policy is independently testable: asserting "at 91% 5h OAuth usage
 * the 5h stop is true" no longer requires driving the full snapshot assembly
 * (ScanResult fixture, OAuth mock, quota-weight config, weekly-reset-anchor
 * math) just to reach the comparison. The fold is over already-computed
 * scalars — NOT a {@link UsageSnapshot} — because `usage-tracker.ts` computes
 * these stops DURING assembly, before a snapshot object exists.
 *
 * Behaviour is byte-for-byte the inline derivation it replaces:
 *   - `emergencyStop`       === (usageSource === "oauth" && percentLast5h !== null && percentLast5h ≥ 90)
 *   - `weeklyEmergencyStop` === (usageSource === "oauth" && percentLast7d ≥ 90)
 *
 * The `usageSource === "oauth"` guard preserves the #1124 fail-open invariant:
 * the transcript `estimate` (a ~half-of-real guess) NEVER triggers a stop, so a
 * prolonged OAuth outage cannot self-stop autopilot on a fabricated number.
 */
export function deriveHardStop(input: {
  percentLast5h: number | null;
  percentLast7d: number;
  usageSource: "oauth" | "estimate";
}): { emergencyStop: boolean; weeklyEmergencyStop: boolean } {
  const onOAuth = input.usageSource === "oauth";
  const threshold = getEmergencyStopPercent();
  return {
    // A null reading (the meter carries no `five_hour` window: the plan has no
    // 5h cap) is a correct fail-OPEN — there is no cap to trip. Distinct from
    // `meterUnavailable`, which still forces allow=false at the eligibility layer.
    emergencyStop: onOAuth && input.percentLast5h !== null && input.percentLast5h >= threshold,
    weeklyEmergencyStop: onOAuth && input.percentLast7d >= threshold,
  };
}

/**
 * Tolerance band (in percentage points of weekly quota) around the **Pacing
 * Curve** target within which the burn is judged "on" the curve rather than
 * ahead/behind. ±2pp is small relative to the 0→92 ramp over a week, so it
 * suppresses paceState flicker right at the line without materially shifting
 * the ahead/behind verdict. (issue #857)
 */
export const PACE_STATE_TOLERANCE_PERCENT = 2;

/**
 * Position of total burn relative to the **Pacing Curve** target for this
 * instant in the week (issue #857, ADR-0021):
 *   - "behind" — sinceReset% < target% − tolerance (room to run; Pace Gate launches)
 *   - "on"     — within ±tolerance of target%, OR neutral (anchor unset/uncalibrated)
 *   - "ahead"  — sinceReset% > target% + tolerance (Pace Gate pauses, in #858)
 *
 * Neutral maps to "on": when the Anchor is unset or the quota is uncalibrated
 * there is no curve to be ahead/behind of, and "on" is the do-nothing verdict
 * the future Pace Gate (#858) treats as "no pacing reason to launch or pause"
 * — mirroring how `pacingState` defaults to the inert "under" when uncalibrated.
 * This field is ADDITIVE and does NOT yet gate dispatch (that is #858).
 */
type PaceState = "behind" | "on" | "ahead";

/**
 * Autopilot classes the orchestrator sheds when the **Subscription Usage
 * Tracker** projects we'll exceed the weekly quota at the current rate.
 *
 * Keep `dev_*`, `qa_*`, `research_*`, `design_concept_*`, and `health` —
 * those are the value-bearing and safety-critical paths. Drop the
 * board-hygiene + discovery + scout classes when pacing is over because
 * they're high-volume signal-driven dispatches that don't directly move
 * Target Outcomes. This list is policy, not measurement; if you change
 * it, also update the autopilot playbook table that documents class
 * eligibility.
 */
export const PACING_SHEDDABLE_CLASSES: readonly string[] = Object.freeze([
  "sweep_orch",
  "sweep_target",
  "discover_orch",
  "discover_target",
  "scout_orch",
]);

/**
 * Graduated 5-hour-utilization throttle (issue #1087, builds on #1085).
 *
 * Between 0% and the 90% `emergencyStop` the pipeline fan-out used to run at
 * full throttle, sprinting to the 5h session wall and then slamming to a hard
 * stop. These two ordered tiers shed pipeline classes EARLIER — lowest pipeline
 * priority first — so the 5h window burns down gracefully. Keyed off the
 * AUTHORITATIVE OAuth `percentLast5h` (`usageSource:"oauth"`); inert on the
 * transcript `estimate` (the rough number must not throttle real work).
 *
 * Tier 1 (≥ T1, default 60%): the lowest-value pipeline classes — both research
 * classes plus the orch-self backfill / retro / cleanup signal classes. These
 * are spare-capacity self-improvement dispatches that don't move Target
 * Outcomes; shedding them first costs nothing in-flight.
 *
 * Tier 2 (≥ T2, default 75%): ADDITIONALLY the design-concept grill and the
 * single largest dev consumer (`dev_orch`, ~37% of measured 5h burn). `qa_*`
 * are NEVER shed — finishing work that's already burned tokens is cheaper than
 * abandoning it. `dev_target` is also kept so Target work can still land.
 *
 * Each tier UNIONS its predecessor (a T2-or-higher snapshot sheds the T1 set
 * too). Above 90% the existing `emergencyStop` blocks everything (allow=false),
 * which supersedes any shed list. This is policy, not measurement; if you change
 * a list, also update the autopilot playbook class-eligibility table.
 */
export const FIVE_HOUR_THROTTLE_T1_CLASSES: readonly string[] = Object.freeze([
  "research_orch",
  "research_target",
  "experiment_target",
  "architecture_orch",
  "retro_orch",
  "cleanup_orch",
  "discover_orch",
]);

/**
 * Tier-2 classes shed IN ADDITION to {@link FIVE_HOUR_THROTTLE_T1_CLASSES} once
 * `percentLast5h` reaches T2. The grill + the single largest dev class; `qa_*`
 * and `dev_target` are deliberately excluded. See
 * {@link FIVE_HOUR_THROTTLE_T1_CLASSES} for the full rationale. (issue #1087)
 */
export const FIVE_HOUR_THROTTLE_T2_CLASSES: readonly string[] = Object.freeze([
  "design_concept_orch",
  "dev_orch",
]);

/**
 * The graduated 5h-utilization shed set for a snapshot (issue #1087), as a
 * PURE fold over already-parsed thresholds (snapshot + scalar T1/T2; no
 * `process.env`, no `Date.now()`, no IO). The env-read seam moved to the Cost
 * env-reader leaf `config.ts` (`getFiveHourThrottleT1` / `getFiveHourThrottleT2`,
 * issue #2550); the sole caller {@link projectEligibility} reads those getters
 * and passes the parsed fractions in — exactly as it already does for the
 * Pacing Ceiling (`getWeeklyPaceCeiling()` → `projectPacingCurve`). Returns the
 * classes to shed given the authoritative OAuth `percentLast5h`:
 *   - `usageSource !== "oauth"` (estimate/uncalibrated) → `[]` (inert).
 *   - `percentLast5h >= T2*100` → T1 ∪ T2.
 *   - `percentLast5h >= T1*100` → T1.
 *   - below T1 → `[]`.
 * `t1` / `t2` are fractions in (0, 1). When a mis-set T2 < T1, the higher of the
 * two governs the T2 cut so the ordering invariant (T2 ⊇ T1 only above T1)
 * never inverts.
 */
export function fiveHourThrottleShed(
  snapshot: EligibilityUsageInput,
  t1: number,
  t2: number,
): readonly string[] {
  // Only the AUTHORITATIVE OAuth meter throttles real work; the transcript
  // estimate is too rough to gate on (and is 0 when uncalibrated).
  if (snapshot.usageSource !== "oauth") return [];
  const pct = snapshot.percentLast5h;
  // Explicitly-unknown reading (issue #4165): there is no utilization to compare
  // against a threshold, so shed nothing here. This is not a fail-open — such an
  // input always arrives with `meterUnavailable`, which forces `allow: false`
  // and blocks EVERY class, making the shed list moot.
  if (pct === null) return [];
  // Defensive ordering: T2 must not cut below T1. If an operator mis-sets
  // T2 < T1, treat the larger as the T2 boundary (the T1 set still sheds at T1).
  const t2Pct = Math.max(t1, t2) * 100;
  const t1Pct = t1 * 100;
  if (pct >= t2Pct) {
    return Object.freeze([
      ...FIVE_HOUR_THROTTLE_T1_CLASSES,
      ...FIVE_HOUR_THROTTLE_T2_CLASSES,
    ]);
  }
  if (pct >= t1Pct) return FIVE_HOUR_THROTTLE_T1_CLASSES;
  return [];
}

export interface UsageEligibility {
  /**
   * False when the tracker reports `emergencyStop` (5h consumption at
   * or above 90% of calibrated quota). The autopilot turn MUST NOT
   * dispatch anything when `allow` is false — every dispatch class is
   * blocked, not just sheddable ones, because we're about to hit the
   * Anthropic 5h session cap and want to leave headroom for whatever
   * the operator dispatches manually.
   */
  allow: boolean;
  /**
   * Classes the autopilot turn must skip. Empty unless pacingState is
   * "over", in which case it carries `PACING_SHEDDABLE_CLASSES`. Has no
   * meaning when `allow` is false (every class is blocked).
   */
  shed: readonly string[];
  reasons: {
    emergencyStop: boolean;
    /**
     * True when the weekly hard-stop is the reason `allow` is false: ≥90% of
     * the weekly quota burned since the current Weekly Reset Anchor boundary
     * (`UsageSnapshot.weeklyEmergencyStop`). Independent of `emergencyStop`;
     * either one forces `allow=false` and blocks every dispatch class.
     */
    weeklyEmergencyStop: boolean;
    pacingShed: boolean;
    /**
     * True when the graduated 5h-utilization throttle (issue #1087) contributed
     * classes to {@link UsageEligibility.shed} — i.e. the authoritative OAuth
     * `percentLast5h` reached at least the Tier-1 threshold. Independent of
     * {@link pacingShed} (the weekly-projection shed); either or both can be
     * true, and `shed` is their union. False on the transcript estimate / below
     * Tier 1.
     */
    fiveHourThrottleShed: boolean;
    calibrated: boolean;
    /**
     * True when the logged-in Claude account has **paid overage ("extra usage")
     * armed** — the meter's `extra_usage.is_enabled` is set and the user has not
     * switched it off.
     *
     * This is the OBSERVABILITY fact — whether it blocks is
     * {@link extraUsageBlocking}. It is NOT a quota signal: it does not say the
     * account is out of headroom, it says that when the account DOES run out,
     * the overflow bills real money outside the subscription. Because it is
     * derived from the meter (which re-reads credentials on every call), it
     * follows a `/login` to a different account automatically and needs no
     * per-account configuration.
     *
     * Absent on the snapshot path (`UsageSnapshot` does not carry it), where it
     * reads as `false`. That path gates nothing — only the admission verdict
     * consumes it — and a meter-dark admission read is already blocked by
     * `meterUnavailable` (#3804), so there is no window in which the gate is
     * silently off while dispatch proceeds.
     */
    extraUsageArmed: boolean;
    /**
     * True when {@link extraUsageArmed} is the reason `allow` is false:
     * armed AND `HYDRA_EXTRA_USAGE_POLICY` is `block` (the default; issue
     * #4560). Under the default the gate is deliberately a REFUSAL TO DISPATCH
     * rather than a spend cap — an account with overage armed is one where an
     * autopilot run could bill, so the autopilot stays dark until the operator
     * disables it in the console (#4075). Under `allow` — for an account whose
     * overage is plan-level (not the operator's to switch off) and capped at an
     * insignificant amount — this stays `false` while `extraUsageArmed` reports
     * `true`, and the two emergency stops are the brake. The pace gate
     * (`scripts/autopilot/pace-gate.sh`) keys its reason-specific skip arm off
     * THIS field, never off `extraUsageArmed`.
     */
    extraUsageBlocking: boolean;
    /**
     * Operator-only **Autopilot pause** flag (issue #988). When true, the
     * autopilot is paused: the launcher (pace-gate.sh) skips spawning a run
     * and the brain (decide.py) drains (no new dispatches). It forces
     * `allow=false` like `emergencyStop`, but is an INDEPENDENT, durable,
     * operator-held flag — not a quota signal. Defaults to `false`; the value
     * is overlaid at the route/collector seam (NOT inside the pure
     * `projectEligibility`) by {@link overlayPauseEligibility}.
     */
    paused: boolean;
    /**
     * Session-limit hard-block reset instant (issue #1089). ISO-8601 of the
     * moment the Claude Code rolling SESSION window resets, recorded when the
     * autopilot last exited with `You've hit your session limit · resets <t>`.
     * `null` when no future block is recorded. The OAuth 5h meter
     * (`emergencyStop`) can read below 90% while the session is hard-blocked,
     * so this is the authoritative "the next run cannot make a single turn"
     * signal: while it is a FUTURE instant, `allow` is forced `false` so the
     * launcher (pace-gate.sh) skips relaunch into an exhausted quota. Overlaid
     * at the route/collector seam by {@link overlaySessionBlockEligibility}
     * (NOT inside the pure `projectEligibility`), mirroring the pause flag.
     */
    sessionBlockedUntil: string | null;
    /**
     * Workless-board backoff hint (issue #2956). ISO-8601 of the instant until
     * which the board is expected to stay workless, recorded when the autopilot
     * last terminated cause=idle having dispatched NOTHING. `null` when no
     * future hint is recorded. UNLIKE `sessionBlockedUntil`/`paused` this is a
     * LAUNCHER-ONLY advisory: it does NOT force `allow=false`, so decide.py
     * (which drains on `!allow`) never sees it and an in-flight/operator session
     * is never drained. Only the pace-gate acts on it — while it is a FUTURE
     * instant the gate skips relaunch into a workless board, sparing the ~2-min
     * zero-dispatch idle exits. Overlaid at the route/collector seam by
     * {@link overlayWorklessEligibility} (NOT inside the pure
     * `projectEligibility`), mirroring the pause + session-block flags.
     */
    worklessUntil: string | null;
    /**
     * Post-quota admission cooldown (issue #4836). ISO-8601 of the instant until
     * which the launcher should not admit a new run, stamped by endRun when a
     * run ends `term_reason=quota` (the OAuth 5h meter lags the wave that just
     * burned, so the next reading can look healthy). `null` when no future hint
     * is recorded. LAUNCHER-ONLY advisory exactly like `worklessUntil`: never
     * flips `allow`, never changes `shed`. Overlaid by
     * {@link overlayPostQuotaEligibility}.
     */
    postQuotaUntil: string | null;
    /**
     * Model-scoped exhaustion instant (issue #4585). ISO-8601 of the moment
     * until which the PRIMARY dispatch model (Fable 5) is treated as out of
     * weekly usage credits — the `You're out of usage credits...` CLI exit
     * that kills Fable while Opus/Sonnet/Haiku keep working. `null` when no
     * future flag is recorded. UNLIKE `sessionBlockedUntil` this is a REDIRECT,
     * not a stop: it never flips `allow` and never arms the session block —
     * while it is a FUTURE instant the pace-gate exec branch launches the
     * parent on the fallback model (default `opus`) and the playbook's
     * dispatch step pre-resolves `fable`-routed classes to it, so the
     * autopilot keeps running instead of idling on a model-scoped exhaustion.
     * decide.py never drains on it. Self-clears by TTL
     * (`min(now + 60min, next Weekly Reset Anchor)`); on expiry the next
     * launch/dispatch re-probes Fable for ~free (0-token 429). Overlaid at
     * the route/collector seam by {@link overlayModelExhaustedEligibility}
     * (NOT inside the pure `projectEligibility`), mirroring the flags above.
     */
    fableExhaustedUntil: string | null;
    /**
     * True when the Anthropic OAuth meter could not be read AND no last-good
     * reading was inside the admission staleness ceiling
     * (`HYDRA_ELIGIBILITY_LAST_GOOD_MAX_AGE_MS`, default 60 min) — i.e. quota
     * cannot be measured at all. Forces `allow=false`: a spend governor that
     * cannot measure must not admit. (2026-07-30 operator decision; hardened by
     * issue #4165, which removed the consecutive-failure threshold that let a
     * blind meter report `false`; see overlayMeterUnavailableEligibility.)
     */
    meterUnavailable: boolean;
    /**
     * True when the verdict was computed from a STALE last-good meter reading
     * rather than a fresh one (issue #4165). Observability only — it does NOT
     * flip `allow`: the reading is real, so the hard stops derived from it are
     * real too, and blocking on it would turn every 429 burst into a halt.
     * Pairs with {@link meterAgeMs}.
     */
    meterStale: boolean;
    /**
     * Age in ms of the meter reading backing this verdict, or `null` when no
     * reading backs it (`meterUnavailable`) (issue #4165). This is the "with its
     * age" half of surfacing a last-known-good instead of a zero: an operator
     * or log reader can tell a 30-second-old reading from a 50-minute-old one.
     */
    meterAgeMs: number | null;
  };
  /**
   * Position of total burn relative to the **Pacing Curve** for this instant
   * in the week (issue #857, ADR-0021). ADDITIVE — does NOT yet affect `allow`
   * or `shed`; the Pace Gate that acts on it lands in #858. "on" when the
   * Anchor is unset or the quota is uncalibrated (no curve to compare against).
   */
  paceState: PaceState;
  /**
   * The **Pacing Curve** target: the % of weekly quota burn that *should* have
   * accumulated by `usage.generatedAt` — a linear ramp from 0 at the current
   * Weekly Reset Anchor boundary to `ceiling*100` at the next boundary. 0
   * (neutral) when the Anchor is unset. (issue #857)
   */
  targetPercent: number;
  /**
   * Actual % of weekly quota consumed since the current Weekly Reset Anchor
   * boundary — `usage.percentSinceReset`, surfaced here so a caller comparing
   * it against `targetPercent` needn't reach back into the snapshot. (issue #857)
   *
   * `null` when the meter could not be read and no last-good reading was usable
   * (issue #4165) — an explicit unknown, mirroring `usage.percentSinceReset`.
   * Never a fabricated `0`: that is the degrade-to-zero shape that let the spend
   * governor admit a run at ~92% real weekly usage.
   */
  sinceResetPercent: number | null;
  /**
   * ISO-8601 of the effective current-window Weekly Reset Anchor boundary
   * (`usage.weeklyResetAnchor`), or `null` when the Anchor env var is
   * unset/unparseable. (issue #857)
   */
  anchor: string | null;
  /**
   * The usage input the verdict was computed from. Narrowed to
   * {@link EligibilityUsageInput} (2026-07-30) so a meter-only read can satisfy
   * it — the admission path no longer produces a full snapshot. No consumer
   * reads this field: `pace-gate.sh` reads `.allow`/`.reasons`/`.paceState` and
   * `decide.py` reads `.allow`/`.shed`/`.reasons`. It is retained for
   * observability, not contract.
   */
  usage: EligibilityUsageInput;
}

/**
 * Compute the **Pacing Curve** target percent and the burn's position relative
 * to it, derived purely from the snapshot (no `Date.now()` — `now` comes from
 * `snapshot.generatedAt`, keeping this a pure function of the snapshot).
 *
 * The curve is a linear ramp from 0 at the current Weekly Reset Anchor boundary
 * to `ceiling*100` at the next boundary (7 days later):
 *   `fraction   = clamp01((now - currentMs) / WINDOW_7D_MS)`
 *   `targetPct  = ceiling * 100 * fraction`
 * where `currentMs` is parsed from `snapshot.weeklyResetAnchor`.
 *
 * When the Anchor is unset (`weeklyResetAnchor === null`) — or its ISO is
 * unparseable — there is no curve: `targetPercent` is 0 and `paceState` is the
 * neutral "on". `targetPercent` (a pure function of the Anchor + `now`) is
 * otherwise always computed and surfaced. `paceState` is computed ONLY when
 * `usageSource === "oauth"` (issue #3751): a non-oauth source carries the
 * `unavailable()`/estimate zeros (or a rough transcript guess), and feeding
 * those to the ahead/behind comparison would fabricate a verdict — so a
 * non-oauth source is the neutral "on" while `targetPercent` still reports the
 * ramp position. Otherwise paceState compares `percentSinceReset` to the target
 * within ±{@link PACE_STATE_TOLERANCE_PERCENT} percentage points. (issue #857)
 */
function projectPacingCurve(
  snapshot: EligibilityUsageInput,
  ceiling: number,
): { paceState: PaceState; targetPercent: number; sinceResetPercent: number | null } {
  // `null` = explicitly unknown (issue #4165). It is surfaced AS null rather
  // than coerced to 0 — the top-level `sinceResetPercent` mirrors this field,
  // and a fabricated 0 there is the same lie the `usage` block stopped telling.
  // The ahead/behind comparison below is already gated on `usageSource ===
  // "oauth"`, which a null reading never is, so the null never reaches the math.
  const sinceResetPercent = snapshot.percentSinceReset;
  const anchorIso = snapshot.weeklyResetAnchor;

  if (anchorIso === null) {
    // No Weekly Reset Anchor → no curve to be ahead/behind of. Neutral.
    return { paceState: "on", targetPercent: 0, sinceResetPercent };
  }
  const currentMs = Date.parse(anchorIso);
  const nowMs = Date.parse(snapshot.generatedAt);
  if (!Number.isFinite(currentMs) || !Number.isFinite(nowMs)) {
    // Defensive: a malformed timestamp on a snapshot we own. Stay neutral
    // rather than projecting a NaN curve. Logged so the bad value is visible.
    logger.error(
      { weeklyResetAnchor: anchorIso, generatedAt: snapshot.generatedAt },
      "[usage-tracker] projectPacingCurve got an unparseable timestamp; treating Pacing Curve as neutral",
    );
    return { paceState: "on", targetPercent: 0, sinceResetPercent };
  }

  const fraction = Math.min(1, Math.max(0, (nowMs - currentMs) / WINDOW_7D_MS));
  const targetPercent = ceiling * 100 * fraction;

  // INV-4 (issue #3751, design-concept issue-3751): `paceState` is a CONSUMER of
  // `percentSinceReset`. During a meter outage the admission path serves
  // `percentSinceReset: 0` (the `unavailable()` fail-open shape,
  // eligibility-usage.ts); feeding that zero to the ahead/behind comparison
  // yields a false "behind" with `allow: true`, which launches the Pace Gate on
  // ABSENT evidence — falsifying the safety claim that the outage zeros "can
  // never be mistaken for a measured 0% used" (only `deriveHardStop` and
  // `fiveHourThrottleShed` actually guard on `usageSource`). Only the
  // AUTHORITATIVE OAuth meter may drive an ahead/behind verdict; a non-oauth
  // source (transcript estimate or the outage zeros) is the neutral "on".
  // `targetPercent` is a pure function of the Anchor + `now`, so it stays valid
  // (and is surfaced for observability) regardless of source — only the
  // comparison that READS `percentSinceReset` is guarded.
  if (snapshot.usageSource !== "oauth" || sinceResetPercent === null) {
    return { paceState: "on", targetPercent, sinceResetPercent };
  }

  let paceState: PaceState = "on";
  if (sinceResetPercent > targetPercent + PACE_STATE_TOLERANCE_PERCENT) {
    paceState = "ahead";
  } else if (sinceResetPercent < targetPercent - PACE_STATE_TOLERANCE_PERCENT) {
    paceState = "behind";
  }
  return { paceState, targetPercent, sinceResetPercent };
}

/**
 * Pure projection from a snapshot to an autopilot-facing eligibility
 * verdict. Surfaces three independent facts:
 *   - `allow` (the hard-stop signal)
 *   - `shed` (the soft-throttle list)
 *   - `reasons` (so callers can log *why* without re-deriving)
 *
 * Uncalibrated snapshots always return `{ allow: true, shed: [] }` —
 * the tracker stays out of the way until the operator's env-var
 * calibration confirms it's reading real ground truth.
 */
export function projectEligibility(snapshot: EligibilityUsageInput): UsageEligibility {
  // EITHER hard-stop (5h OR weekly) blocks every dispatch class. Both ride the
  // same allow=false drain path the operator pause uses.
  //
  // Paid overage joins them as a THIRD blocking reason — under the default
  // policy. It is not a quota signal: it says that when this account exhausts
  // a window, the overflow bills real money outside the subscription. #4075's
  // standing rule (never spend it; the account-side off switch is out of
  // Hydra's reach, so refuse to dispatch at all) is `HYDRA_EXTRA_USAGE_POLICY=
  // block`, the default. `allow` (issue #4560) is for an account whose overage
  // is plan-level and capped: armed is still REPORTED, but only the two hard
  // stops fold into `allow`. Keyed off the meter, it follows an account switch
  // automatically either way.
  const extraUsageArmed = snapshot.extraUsageArmed === true;
  const extraUsageBlocking = extraUsageArmed && getExtraUsagePolicy() === "block";
  const allow = !snapshot.emergencyStop && !snapshot.weeklyEmergencyStop && !extraUsageBlocking;
  const pacingShed = snapshot.pacingState === "over";
  // Two independent soft-throttles COMPOSE into the shed list (issue #1087):
  //   - the weekly-projection pacing shed (existing, `pacingState === "over"`)
  //   - the graduated 5h-utilization throttle (keyed off OAuth `percentLast5h`)
  // Union + de-dupe so a class shed by either path appears exactly once.
  // Read the 5h-throttle thresholds from the Cost env-reader leaf here and pass
  // the parsed fractions into the pure fold (issue #2550) — the same seam the
  // Pacing Ceiling already uses (getWeeklyPaceCeiling() → projectPacingCurve).
  const throttleShed = fiveHourThrottleShed(
    snapshot,
    getFiveHourThrottleT1(),
    getFiveHourThrottleT2(),
  );
  const fiveHourThrottleShed_ = throttleShed.length > 0;
  const shed =
    pacingShed || fiveHourThrottleShed_
      ? Object.freeze([
          ...new Set([
            ...(pacingShed ? PACING_SHEDDABLE_CLASSES : []),
            ...throttleShed,
          ]),
        ])
      : [];
  // Pacing Curve verdict (issue #857). ADDITIVE — does NOT touch allow/shed;
  // the Pace Gate that acts on paceState lands in #858. Reads the ceiling from
  // env here so callers (incl. the HTTP route) get the live verdict.
  const { paceState, targetPercent, sinceResetPercent } = projectPacingCurve(
    snapshot,
    getWeeklyPaceCeiling(),
  );
  return {
    allow,
    shed,
    reasons: {
      emergencyStop: snapshot.emergencyStop,
      weeklyEmergencyStop: snapshot.weeklyEmergencyStop,
      pacingShed,
      fiveHourThrottleShed: fiveHourThrottleShed_,
      calibrated: snapshot.calibrated,
      extraUsageArmed,
      extraUsageBlocking,
      // Default not-paused. The pause flag is a Redis read that does NOT
      // belong inside this pure projection — it is overlaid at the
      // route/collector seam via overlayPauseEligibility().
      paused: false,
      // Default no session block. Like `paused`, the recorded block-until is a
      // Redis read overlaid at the route/collector seam via
      // overlaySessionBlockEligibility() — not inside this pure projection.
      sessionBlockedUntil: null,
      // Default no workless hint (issue #2956). A Redis read overlaid at the
      // route/collector seam via overlayWorklessEligibility() — not inside this
      // pure projection, mirroring the pause + session-block flags.
      worklessUntil: null,
      // Default no post-quota cooldown (issue #4836). Overlaid at the
      // route/collector seam via overlayPostQuotaEligibility().
      postQuotaUntil: null,
      // Default not exhausted (issue #4585). A Redis read overlaid at the
      // route/collector seam via overlayModelExhaustedEligibility() — not
      // inside this pure projection, mirroring the flags above.
      fableExhaustedUntil: null,
      // Default meter-available. Like the flags above, the meter-read outcome is
      // overlaid at the route seam — projectEligibility is pure over its input
      // and cannot observe whether that input came from a live meter.
      meterUnavailable: false,
      // Default fresh / unknown age, for the same reason (issue #4165): the
      // freshness of the read is a property of HOW the input was obtained, which
      // this pure projection cannot see. Overlaid by
      // overlayMeterFreshnessEligibility at the route seam.
      meterStale: false,
      meterAgeMs: null,
    },
    paceState,
    targetPercent,
    sinceResetPercent,
    anchor: snapshot.weeklyResetAnchor,
    usage: snapshot,
  };
}

/**
 * The narrowed pacing-dashboard read-model — the seven-field structural slice
 * of {@link UsageEligibility} the Now-Console pacing surfaces consume (issue
 * #3108). Both the autopilot-status seam (`src/autopilot/status.ts`) and the
 * idle-diagnostics route (`src/api/autopilot-idle.ts`) surface exactly this
 * slice; they used to re-declare it independently as byte-identical local
 * interfaces. It is owned HERE — beside {@link projectEligibility}, the function
 * that produces the data — so a change to the pacing projection's output shape
 * surfaces the compile error in every importer, and a future consumer imports
 * the canonical type rather than adding a third re-declaration.
 *
 * Kept small (a projection, not the whole {@link UsageEligibility}) so a test
 * stub needn't build a whole {@link UsageSnapshot}.
 */
export interface EligibilityView {
  paceState: PaceState;
  targetPercent: number;
  sinceResetPercent: number;
  anchor: string | null;
  emergencyStop: boolean;
  calibrated: boolean;
  percentLast5h: number | null;
}

/**
 * Project a {@link UsageSnapshot} straight to the narrowed pacing-dashboard
 * {@link EligibilityView} (issue #3108). This is `projectEligibility` composed
 * with the seven-field narrowing both pacing surfaces need — the common body
 * that `src/autopilot/status.ts` and `src/api/autopilot-idle.ts` each used to
 * inline in their `defaultReadEligibility` helper (identical modulo `.then()`
 * vs `await`). Naming it here gives it a single, independently-testable surface
 * that does NOT require constructing a router or the status-seam deps bag.
 *
 * Pure (delegates to the pure {@link projectEligibility}): no IO, no Redis, no
 * `Date.now()`. Callers that read the snapshot from `getUsage()` compose
 * `getUsage()` → `projectEligibilityView()`.
 */
export function projectEligibilityView(snapshot: UsageSnapshot): EligibilityView {
  const e = projectEligibility(snapshot);
  return {
    paceState: e.paceState,
    targetPercent: e.targetPercent,
    anchor: e.anchor,
    emergencyStop: e.reasons.emergencyStop,
    calibrated: e.reasons.calibrated,
    // Read from the SNAPSHOT, not `e.usage`: this narrowing is snapshot-only.
    // `percentLast5h` is null when the plan carries no 5h window; the 7d and
    // since-reset percentages are always numeric on a snapshot.
    sinceResetPercent: snapshot.percentSinceReset,
    percentLast5h: snapshot.percentLast5h,
  };
}

/**
 * Overlay the operator-only **Autopilot pause** flag (issue #988) onto an
 * eligibility projection, at the caller/route seam.
 *
 * `projectEligibility` is a PURE function of its snapshot (no IO, no
 * `Date.now()`) — exactly as the emergency-brake is read at the
 * collector/health seam and never folded into the projection. The pause flag
 * is a Redis read, so the read happens in the caller (the
 * `/api/usage/eligibility` route, `autopilot-idle`, the Turn Snapshot via the
 * route) and the boolean is overlaid here, preserving the documented purity
 * contract while satisfying AC#3/AC#7 ("eligibility surfaces paused").
 *
 * When `paused` is true this returns a new eligibility object with
 * `allow=false` and `reasons.paused=true`, so EVERY dispatch class is blocked
 * for the turn (the same hard-stop path `emergencyStop` rides) — the autopilot
 * drains. When `paused` is false the input is returned UNCHANGED (no spurious
 * mutation): pause never *enables* anything a quota stop disabled. Pure: no IO,
 * no mutation of the input object.
 */
export function overlayPauseEligibility(
  eligibility: UsageEligibility,
  paused: boolean,
): UsageEligibility {
  if (!paused) return eligibility;
  return {
    ...eligibility,
    allow: false,
    reasons: { ...eligibility.reasons, paused: true },
  };
}

/**
 * Overlay the session-limit hard-block (issue #1089) onto an eligibility
 * projection, at the caller/route seam.
 *
 * The autopilot exits `code=1` the instant the Claude Code rolling SESSION
 * window is exhausted (`You've hit your session limit · resets <t>`). The
 * pace-gate then relaunches into the still-exhausted quota — dying instantly,
 * repeatedly — because the OAuth 5h meter (`emergencyStop`) reads below 90%
 * even while the session is hard-blocked. This overlay closes that skew: while
 * `blockedUntilMs` is a FUTURE instant relative to `nowMs`, it forces
 * `allow=false` (the same drain path `emergencyStop`/pause ride) so the
 * launcher skips relaunch, AND surfaces the ISO instant under
 * `reasons.sessionBlockedUntil` so the gate is a pure read of the snapshot.
 *
 * `blockedUntilMs` is a Redis read (durable across the process exit), kept OUT
 * of the pure `projectEligibility` exactly like the pause flag. `nowMs` is
 * injected so the future-vs-past comparison stays deterministic/testable. A
 * `null` block, or a block whose instant is already in the past, returns the
 * input UNCHANGED — the block self-clears the moment the reset passes, so a
 * stale block can never wedge autopilot off. Pure: no IO, no mutation.
 */
export function overlaySessionBlockEligibility(
  eligibility: UsageEligibility,
  blockedUntilMs: number | null,
  nowMs: number,
): UsageEligibility {
  if (blockedUntilMs === null || !Number.isFinite(blockedUntilMs) || blockedUntilMs <= nowMs) {
    return eligibility;
  }
  return {
    ...eligibility,
    allow: false,
    reasons: {
      ...eligibility.reasons,
      sessionBlockedUntil: new Date(blockedUntilMs).toISOString(),
    },
  };
}

/**
 * Overlay the workless-board backoff hint (issue #2956) onto an eligibility
 * projection, at the caller/route seam.
 *
 * When every autopilot class is on cooldown and no signals fire, a launched
 * session's first decide.py turn is wait-only with zero occupied slots and it
 * terminates cause=idle after ~2 minutes, having dispatched nothing. This
 * overlay surfaces the recorded backoff instant under `reasons.worklessUntil`
 * so the pace-gate can skip relaunch into that still-workless board.
 *
 * CRUCIALLY, unlike {@link overlaySessionBlockEligibility} and
 * {@link overlayPauseEligibility}, this overlay does NOT flip `allow`. decide.py
 * gates ALL dispatch on `!allow`, so forcing `allow=false` would drain an
 * already-launched or operator-launched session the instant a workless hint were
 * set — collapsing the ADMISSION-vs-work-selection boundary. The hint is a pure
 * ADVISORY consumed ONLY by the launcher (pace-gate.sh), leaving `allow` and the
 * pacing verdict untouched.
 *
 * `worklessUntilMs` is a Redis read (durable across the process exit), kept OUT
 * of the pure `projectEligibility` exactly like the pause + session-block flags.
 * `nowMs` is injected so the future-vs-past comparison stays
 * deterministic/testable. A `null` hint, or a hint whose instant is already in
 * the past, returns the input UNCHANGED — the hint self-clears the moment the
 * window passes, so a stale hint can never wedge the launcher off. Pure: no IO,
 * no mutation.
 */
export function overlayWorklessEligibility(
  eligibility: UsageEligibility,
  worklessUntilMs: number | null,
  nowMs: number,
): UsageEligibility {
  if (worklessUntilMs === null || !Number.isFinite(worklessUntilMs) || worklessUntilMs <= nowMs) {
    return eligibility;
  }
  return {
    ...eligibility,
    reasons: {
      ...eligibility.reasons,
      worklessUntil: new Date(worklessUntilMs).toISOString(),
    },
  };
}

/**
 * Overlay the post-quota admission cooldown (issue #4836) onto an eligibility
 * projection, at the caller/route seam. Surfaces the recorded instant as
 * `reasons.postQuotaUntil` for pace-gate.sh. Like {@link overlayWorklessEligibility}
 * it is launcher-only: it NEVER flips `allow` or touches `shed`, so decide.py's
 * in-run behaviour is unchanged. A `null`, non-finite or past instant returns the
 * input UNCHANGED (fail SAFE to no hint). Pure: no IO, no mutation.
 */
export function overlayPostQuotaEligibility(
  eligibility: UsageEligibility,
  postQuotaUntilMs: number | null,
  nowMs: number,
): UsageEligibility {
  if (postQuotaUntilMs === null || !Number.isFinite(postQuotaUntilMs) || postQuotaUntilMs <= nowMs) {
    return eligibility;
  }
  return {
    ...eligibility,
    reasons: {
      ...eligibility.reasons,
      postQuotaUntil: new Date(postQuotaUntilMs).toISOString(),
    },
  };
}

/**
 * Overlay the MODEL-SCOPED exhaustion flag onto an eligibility projection, at
 * the caller/route seam (issue #4585).
 *
 * CRUCIALLY, like {@link overlayWorklessEligibility} and UNLIKE
 * {@link overlaySessionBlockEligibility} / {@link overlayPauseEligibility},
 * this overlay does NOT flip `allow`. A Fable-only credits exhaustion must
 * never stop a launch — Opus/Sonnet/Haiku are fully available — so the flag is
 * a pure REDIRECT consumed by the launcher (pace-gate.sh passes
 * `--model <fallback>` while it is future) and the playbook's dispatch step
 * (pre-resolves `fable` rows to the fallback). Folding it into `.allow` would
 * idle the autopilot for the flag's lifetime, the exact "keeps running on
 * Opus" failure the #4585 design concept rejects — and #4583's crash-streak
 * backstop already nets genuinely unrecognisable exhaustion strings.
 *
 * `modelExhaustedUntilMs` is a Redis read (durable across the process exit),
 * kept OUT of the pure `projectEligibility` exactly like the flags above.
 * `nowMs` is injected so the future-vs-past comparison stays
 * deterministic/testable. A `null` flag, or one whose instant is already past,
 * returns the input UNCHANGED — the expiry IS the return-to-Fable re-probe
 * (measured ~free: a 0-token 429 in <0.5s), so a stale value can never wedge
 * the launcher on the fallback model. Pure: no IO, no mutation.
 */
export function overlayModelExhaustedEligibility(
  eligibility: UsageEligibility,
  modelExhaustedUntilMs: number | null,
  nowMs: number,
): UsageEligibility {
  if (
    modelExhaustedUntilMs === null ||
    !Number.isFinite(modelExhaustedUntilMs) ||
    modelExhaustedUntilMs <= nowMs
  ) {
    return eligibility;
  }
  return {
    ...eligibility,
    reasons: {
      ...eligibility.reasons,
      fableExhaustedUntil: new Date(modelExhaustedUntilMs).toISOString(),
    },
  };
}

/**
 * Overlay the meter-unavailable BLOCK onto an eligibility projection, at the
 * caller/route seam (2026-07-30).
 *
 * POLICY CHANGE, made deliberately by the operator. Issue #1124 made the hard
 * stop FAIL OPEN: `deriveHardStop` gates on `usageSource === "oauth"`, so when
 * the meter could not be read the weekly/5h stops silently did not engage and
 * dispatch continued unbraked. That is how the system ran at `percentLast7d`
 * 95.7% with `weeklyEmergencyStop: false` — the brake was not holding, it was
 * disabled, and nothing said so.
 *
 * The replacement rule is: if quota cannot be measured, do not spend it.
 *
 * Why this is not as aggressive as it sounds. `readOAuthCached` already absorbs
 * transient failures — it serves the last-good meter value for up to
 * `HYDRA_OAUTH_USAGE_MAX_STALE_MS` (default 30 min) past the TTL (default 5
 * min) as the HEADLINE, behind an exponential backoff gate; and past that cliff
 * `eligibility-usage.ts` keeps gating on the last real reading until it is older
 * than `HYDRA_ELIGIBILITY_LAST_GOOD_MAX_AGE_MS` (default 60 min, issue #4165).
 * So `meterUnavailable` does NOT mean "a GET returned 429" (observed 76 times in
 * one 24h window, essentially all absorbed); it means there is no reading at all
 * recent enough to gate spend on.
 *
 * ISSUE #4165 REMOVED THE CONSECUTIVE-FAILURE ESCAPE HATCH. This flag used to
 * also require 3+ consecutive failed reads whenever the cache was cold (#3821),
 * on the theory that a post-deploy blip should not halt the autopilot. But the
 * backoff ladder RESUMES from Redis across a restart while the in-memory
 * last-good does NOT, so "cold cache, fewer than 3 failures" is reachable
 * mid-outage — and in that state the verdict reported zeroed usage with
 * `meterUnavailable: false` and `allow: true`. Measured 2026-08-19: admitted a
 * run at ~92% real weekly usage, past the 90% weekly stop, which then reached
 * turn 5 / 221k tokens. A failure COUNT is not evidence of headroom; only a
 * reading is. The blip protection now comes from the last-good window above,
 * which rides out a 429 burst on a real number instead of on an unmeasured
 * `false`.
 *
 * The failure mode this accepts, stated plainly: a sustained meter outage now
 * stops the autopilot instead of letting it run blind. That is the operator's
 * chosen trade, and it is a SKIP rather than a halt — `pace-gate.sh` re-consults
 * every tick and admission resumes on the first successful read.
 * `reasons.meterUnavailable` makes the cause explicit in the verdict the pace
 * gate already logs, so this can never present as the silent "healthy but idle"
 * state that motivated the change.
 *
 * DO NOT reinstate a fail-open default here by analogy with
 * `design-concept-reconcile-check`, which fails open on transport miss on
 * purpose (#3650). That is right for a MERGE GATE — failing closed on an infra
 * blip wedges the merge queue for zero safety gain — and exactly wrong for a
 * spend governor, where failing open spends real money.
 *
 * Pure: no IO, no mutation. `false` returns the input UNCHANGED.
 */
export function overlayMeterUnavailableEligibility(
  eligibility: UsageEligibility,
  meterUnavailable: boolean,
): UsageEligibility {
  if (!meterUnavailable) return eligibility;
  return {
    ...eligibility,
    allow: false,
    reasons: { ...eligibility.reasons, meterUnavailable: true },
  };
}

/**
 * Overlay the FRESHNESS of the meter reading that backed this verdict (issue
 * #4165) — whether it was a stale last-good, and how old it was.
 *
 * Deliberately separate from {@link overlayMeterUnavailableEligibility}, and
 * deliberately NOT gating: staleness is an observability fact about a REAL
 * reading, unavailability is the absence of one. A stale reading still drives
 * genuine hard stops (weekly utilization only rises within a window, so a recent
 * last-good is a lower bound on current spend), so blocking on `stale` would
 * turn every rate-limit burst into a halt for no safety gain. Keeping the two
 * overlays apart is what stops a future edit from conflating "old" with
 * "absent" — the conflation that produced the 2026-08-19 incident in the first
 * place, only in the opposite direction.
 *
 * Pure: no IO, no mutation of the input object.
 */
export function overlayMeterFreshnessEligibility(
  eligibility: UsageEligibility,
  stale: boolean,
  ageMs: number | null,
): UsageEligibility {
  return {
    ...eligibility,
    reasons: { ...eligibility.reasons, meterStale: stale, meterAgeMs: ageMs },
  };
}
