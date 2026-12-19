/**
 * turn-snapshot/json-snapshot.ts — the JSON Turn Snapshot builder (ADR-0043
 * Decision 5, issue #4934).
 *
 * `turn-snapshot.ts --format json` runs every collector in one process and
 * hands their TYPED values here. {@link buildTurnSnapshot} projects them onto
 * the schema in src/schemas/turn-snapshot.ts and {@link serializeTurnSnapshot}
 * validates the document on emit — repairing it PER FIELD, never discarding
 * it whole unless it is structurally unusable — and prints it. Never throws.
 *
 * Signal derivations keep the semantics decide.py has always planned on
 * (Plan parity over test/fixtures/turn-snapshot-parity/ pins them), with one
 * deliberate #4949 change: the degraded (gh-derived) orch board counts now
 * feed the four orch board signals by field — the retired kv wire's
 * line-prefix rule never parsed the sorted-keys fallback line, so a degraded
 * data plane read as an empty board. One quirk inherited on purpose:
 * `scout_walk_due` parses the ISO-8601 subset `datetime.fromisoformat`
 * accepts, naive timestamps in local time.
 *
 * Blobs (`usage_eligibility`, `emergency_brake`, `class_stats`, `slot_events`,
 * `target_risk_surface`) are spliced in as the exact JSON text the service
 * returned, so Python sees the same int/float lexemes (`85.0` stays a float).
 */

import { DEGRADE, degradeDetail, type Classified, type DegradedMarker } from "./collector.ts";
import {
  CLASS_STATS_FALLBACK,
  EMERGENCY_BRAKE_FALLBACK,
  SLOT_EVENTS_FALLBACK,
  stallBand,
  USAGE_ELIGIBILITY_FALLBACK,
  type HealthValue,
  type RecommendationsValue,
  type SchedulerValue,
} from "./passthrough.ts";
import { parseJsonRead } from "./github-port.ts";
import type { PrPick } from "./dev-resume.ts";
import type { PrGateSnapshot } from "./pr-gate.ts";
import type { AllocationSnapshot } from "../../schemas/allocation-query.ts";
import type { PicksSnapshot } from "./picks.ts";
import type { OrchBoardSnapshot } from "./orch-board.ts";
import type { TargetBoardSnapshot } from "./target-board.ts";
import type { TargetScanSnapshot } from "./target-scan-boards.ts";
import type { TargetRiskSurfaceSnapshot } from "./target-risk-surface.ts";
import { targetExperimentFallbackSnapshot, type TargetExperimentSnapshot } from "./target-experiment.ts";
import { BOARD_SIGNALS_SUPPRESSED, type ArchBoardsValue, type HitlGrillValue, type ScoutValue } from "./board-saturation.ts";
import type { RetroValue, WayfinderValue } from "./afk-frontier.ts";
import {
  ALL_DEGRADED_SIGNALS,
  TURN_SNAPSHOT_SCHEMA_VERSION,
  TARGET_SIGNAL_KEYS,
  TurnSnapshotSchema,
  type TargetFleetEntry,
  type TargetSignals,
  type TurnSnapshotDoc,
  type TurnSnapshotPin,
  type TurnSnapshotSignals,
} from "../../schemas/turn-snapshot.ts";

/** Every collector's typed value for one turn — what the JSON is built from. */
export interface TurnSnapshotValues {
  readonly health: HealthValue;
  readonly directionDrift: boolean;
  readonly orchBoard: OrchBoardSnapshot;
  readonly targetBoard: TargetBoardSnapshot;
  readonly untriagedOrphans: Classified<number>;
  readonly needsQaNumbers: Classified<readonly number[]>;
  readonly prGate: PrGateSnapshot;
  readonly picks: PicksSnapshot;
  readonly scout: ScoutValue;
  readonly archBoards: ArchBoardsValue;
  readonly hitlGrill: Classified<HitlGrillValue>;
  readonly targetScan: TargetScanSnapshot;
  readonly targetRiskSurface: TargetRiskSurfaceSnapshot;
  /** #5829 / #5936: the experiment_target signals and operator pause; absent reads as the all-closed fallback. */
  readonly targetExperiment?: TargetExperimentSnapshot;
  readonly retro: RetroValue;
  readonly wayfinder: WayfinderValue;
  readonly tickets: Classified<string | null>;
  readonly realmShare: Classified<number>;
  readonly usageEligibility: Classified<string>;
  readonly emergencyBrake: Classified<string>;
  readonly classStats: Classified<string>;
  readonly allocation: Classified<AllocationSnapshot>;
  readonly scheduler: SchedulerValue;
  readonly recommendations: Classified<RecommendationsValue>;
  readonly slotEvents: Classified<string>;
}

/** A degraded field, attributed to the collector that reported it. */
export interface SnapshotDegraded extends DegradedMarker {
  readonly collector: string;
}

/** One active Target's typed collector values and its own degraded markers (ADR-0048 D1, #6066). */
export interface FleetTargetValues {
  readonly id: string;
  readonly targetBoard: TargetBoardSnapshot;
  readonly targetScan: TargetScanSnapshot;
  readonly targetRiskSurface: TargetRiskSurfaceSnapshot;
  readonly targetExperiment?: TargetExperimentSnapshot;
  /** The Target's operator pause (#6067); true also when the read failed (fail closed). */
  readonly paused: boolean;
  readonly degraded: readonly SnapshotDegraded[];
}

/** The document plus the raw JSON text of each spliced blob. */
export interface BuiltTurnSnapshot {
  /** The document with each spliced blob's PARSED value (what the schema validates). */
  readonly doc: TurnSnapshotDoc;
  /** Blob name → the exact JSON text spliced into the printed document. */
  readonly rawBlobs: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Python-compatible scalar reads (the derivations decide.py has planned on)
// ---------------------------------------------------------------------------

/** `int(str(raw).strip())`, else `0`. */
function intOrZero(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const m = /^\s*([+-]?\d+(?:_\d+)*)\s*$/.exec(raw);
  return m ? Number((m[1] as string).replace(/_/g, "")) : 0;
}

const FROMISO =
  /^(\d{4})-?(\d{2})-?(\d{2})(?:.(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,6}))?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2}(?:\.\d{1,6})?)?)?)?)?$/su;

/**
 * `datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()` for the
 * extended/basic calendar forms (naive = local time), or `null` when Python
 * would raise. Week dates and other exotic forms read as unparseable.
 */
export function isoEpochSeconds(raw: string): number | null {
  const m = FROMISO.exec(raw);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const ms = m[7] === undefined ? 0 : Number(`0.${m[7]}`) * 1000;
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59 || y < 1) return null;
  const tz = m[8];
  let epochMs: number;
  if (tz === undefined) {
    const local = new Date(y, mo - 1, d, h, mi, s, ms);
    if (local.getFullYear() !== y || local.getMonth() !== mo - 1 || local.getDate() !== d) return null;
    epochMs = local.getTime();
  } else {
    const utc = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
    if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return null;
    let offsetSec = 0;
    if (tz !== "Z") {
      const t = /^([+-])(\d{2}):?(\d{2})?:?(\d{2}(?:\.\d+)?)?$/.exec(tz);
      if (!t) return null;
      const sign = t[1] === "-" ? -1 : 1;
      const oh = Number(t[2]);
      const om = Number(t[3] ?? 0);
      const os = Number(t[4] ?? 0);
      if (oh > 23 || om > 59 || os >= 60) return null;
      offsetSec = sign * (oh * 3600 + om * 60 + os);
    }
    epochMs = utc.getTime() - offsetSec * 1000;
  }
  return epochMs / 1000;
}

/** `stale_days`: empty or unparseable → stale. */
export function staleDays(raw: string, days: number, nowMs: number): boolean {
  const s = raw.trim();
  if (s === "") return true;
  const then = isoEpochSeconds(s.replaceAll("Z", "+00:00"));
  if (then === null) return true;
  return nowMs / 1000 - then > days * 86400;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

const issueRef = /^[1-9]\d*$/;

/** A pin as decide.py's legacy parser would accept it, else `null`. */
function pin(p: PrPick | null): TurnSnapshotPin | null {
  if (p === null) return null;
  const branch = p.headRefName.trim();
  if (!Number.isInteger(p.issue) || p.issue <= 0 || !Number.isInteger(p.pr) || p.pr <= 0) return null;
  if (branch === "" || p.headRefName.includes(":")) return null;
  return { issue: p.issue, pr: p.pr, branch };
}

/** The health rule: the first token of `<status> redis=<redis>` != `ok`, or a failed hydra unit. */
function healthFail(h: HealthValue): boolean {
  if (h.failedServices > 0) return true;
  if (!h.service.ok) return true;
  // The first LINE of `<status> redis=<redis>` (a string verbatim, anything else as JSON — whose text never
  // reads `ok` and holds no raw newline); an empty value reads as `ok`.
  const text = (x: unknown): string => (typeof x === "string" ? x : JSON.stringify(x));
  const line = `${text(h.service.value.status)} redis=${text(h.service.value.redis)}`.split("\n")[0] as string;
  const first = line.trim().split(/\s+/)[0] || "ok";
  return first !== "ok";
}

/**
 * An orch board count, read BY FIELD from whichever branch produced the
 * counts — the board-state service body or the degraded path's
 * `deriveBoardState` values (#4949). The retired kv wire keyed on the
 * counts line's `{"needs_qa"` prefix, so the sorted-keys fallback line was
 * never parsed and the four orch board signals read false exactly when the
 * data plane was degraded. Both `BoardCounts` value variants carry the same
 * keys, so one field read serves both; only a withheld counts read
 * (`source: "none"`) reads as 0 (#4130).
 */
/** The four count keys the orch board signals read — never the array-valued stale lists (#4949). */
type OrchBoardCountKey = "needs_qa" | "ready_for_agent" | "needs_triage" | "needs_research";

function orchBoardCount(s: OrchBoardSnapshot, key: OrchBoardCountKey): number {
  if (s.counts.source === "none") return 0;
  const v = (s.counts.values as Readonly<Record<string, unknown>>)[key];
  return intOrZero(v === undefined ? undefined : JSON.stringify(v));
}

/** An orch board stale list (`stale_in_progress` / `stale_blocked`, #5344): ascending distinct positive ints; non-array or source 'none' → []. */
function orchStaleList(s: OrchBoardSnapshot, key: "stale_in_progress" | "stale_blocked"): number[] {
  if (s.counts.source === "none") return [];
  const raw = (s.counts.values as Readonly<Record<string, unknown>>)[key];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((n): n is number => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
}

/** A Target count line's value (`<key>=<value>`, the last one wins), or `0` when not printed. */
function targetCount(s: TargetBoardSnapshot, key: string): number {
  if (!s.counts.ok) return 0;
  let raw: string | undefined;
  for (const [k, v] of s.counts.value) if (k === key) raw = v;
  return intOrZero(raw);
}

/**
 * The `target_risk_surface` blob: the resolved Target Manifest facts, or the
 * fail-closed `{ok: false, errors}` object naming why they could not be read
 * (decide.py's wire_or_retire_target dispatch then carries no carve-out, #4411).
 */
export function targetRiskSurfaceBlob(s: TargetRiskSurfaceSnapshot): unknown {
  const m = s.manifest;
  return "reason" in m ? { ok: false, errors: [`target_risk_surface_json: ${m.reason}`] } : m.value;
}

/** The text of one Classified body, or the fail-open fallback literal. */
function blobText(b: Classified<string>, fallback: string): string {
  return b.ok ? b.value : fallback;
}

/**
 * The ONE mapping from a Target's collector values to its signals (ADR-0048 D1,
 * #6066): used for the legacy flat projection and for every `targets[<id>]`
 * entry, so the two can never disagree. Returns exactly {@link TARGET_SIGNAL_KEYS}.
 */
export function targetSignals(
  v: Pick<TurnSnapshotValues, "targetBoard" | "targetScan">,
  experiment: TargetExperimentSnapshot,
): TargetSignals {
  const wip = v.targetBoard.wip.ok ? v.targetBoard.wip.value : null;
  const scan = v.targetScan.signals.ok ? v.targetScan.signals.value : null;
  return {
    target_board_work_available: targetCount(v.targetBoard, "target_ready_for_agent") > 0,
    target_board_research_due: targetCount(v.targetBoard, "target_ready_for_agent") === 0,
    target_wip_saturated: wip?.saturated ?? false,
    target_ready_issue_numbers: v.targetBoard.readyNumbers === null ? null : [...v.targetBoard.readyNumbers], // #5957
    target_open_pr_numbers: v.targetBoard.openPrNumbers === null ? null : [...v.targetBoard.openPrNumbers], // #5957
    needs_qa_target: targetCount(v.targetBoard, "target_needs_qa") > 0 && v.targetBoard.needsQaPr.allSkipped !== true, // #4796: every needs-qa issue fully PASSed at head (unknown/truncated → kept)
    target_needs_qa_pr_ref: v.targetBoard.needsQaPr.ref,
    target_needs_qa_pr_head: v.targetBoard.needsQaPr.head,
    target_dev_resume_pick: pin(v.targetBoard.devResumePick.ok ? v.targetBoard.devResumePick.value : null),
    needs_triage_target: targetCount(v.targetBoard, "target_needs_triage") > 0,
    target_needs_triage_items: scan ? [...scan.needsTriageItems] : [],
    target_stale_in_progress_items: [...(v.targetBoard.staleInProgress ?? [])], // #5167
    target_blocked_items: [...(scan?.blockedItems ?? [])], // #5167
    target_backfill_idle: scan?.backfillIdle ?? false,
    target_cleanup_board_saturated: scan?.cleanupSaturated ?? true,
    wire_or_retire_target_available: (scan?.wireOrRetireTriage ?? 0) > 0,
    design_qa_target_due: scan ? !scan.designQaSaturated && v.targetScan.adrPresent : false,
    design_qa_target_saturated: scan?.designQaSaturated ?? true,
    experiment_target_due: experiment.due,
    experiment_target_escalation_drift: experiment.escalationDrift,
    experiment_target_operator_paused: experiment.operatorPause.paused,
  };
}

/** The legacy flat Target signals when several Targets are active: every key at its all-degraded value. */
function ambiguousTargetSignals(): TargetSignals {
  return Object.fromEntries(TARGET_SIGNAL_KEYS.map((k) => [k, structuredClone(ALL_DEGRADED_SIGNALS[k])])) as TargetSignals;
}

/** The legacy `target_risk_surface` blob when several Targets are active. */
const AMBIGUOUS_RISK_SURFACE = { ok: false, errors: [`target_risk_surface_json: ${DEGRADE.AMBIGUOUS_ACTIVE_TARGET}`] };

export function buildTurnSnapshot(v: TurnSnapshotValues, opts: { nowMs: number; degraded?: readonly SnapshotDegraded[]; fleet?: readonly FleetTargetValues[] }): BuiltTurnSnapshot {
  const degraded: SnapshotDegraded[] = [...(opts.degraded ?? [])];
  const anchor = (collector: string, field: string, raw: string | number | null): number | null => {
    if (raw === null) return null;
    const s = String(raw).trim();
    if (issueRef.test(s)) return Number(s);
    degraded.push({ collector, field, reason: DEGRADE.NOT_AN_ISSUE_NUMBER });
    return null;
  };

  const dirtyFix = v.prGate.dirtyFix.ok ? v.prGate.dirtyFix.value : { pick: null, surface: [] };
  const board = v.archBoards.board.ok ? v.archBoards.board.value : BOARD_SIGNALS_SUPPRESSED;
  const hitl = v.hitlGrill.ok ? v.hitlGrill.value : { open: 0, saturated: true };
  const ticketsPick = v.tickets.ok ? v.tickets.value : null;
  // `float(f"{share:.4f}")`: the double's exact value rounded to 4 places, an exact tie to EVEN. `toFixed`
  // rounds a tie away from zero; a tie is exactly a share whose share·2^5 is an odd integer, and then an
  // odd last digit steps down to its even neighbour (no borrow). A non-finite share reads NaN (repaired to null).
  let share: number | null = null;
  if (v.realmShare.ok) {
    const x = v.realmShare.value;
    const fixed = Number.isFinite(x) ? x.toFixed(4) : "NaN";
    const tie = Number.isInteger(x * 2 ** 5) && Math.abs(x * 2 ** 5) % 2 === 1;
    share = Number(tie && /[13579]$/.test(fixed) ? `${fixed.slice(0, -1)}${Number(fixed.slice(-1)) - 1}` : fixed);
  }
  const experiment = v.targetExperiment ?? targetExperimentFallbackSnapshot();
  const fleet = opts.fleet;
  // Several active Targets and decide.py names no Target id yet: the flat Target signals fail closed (#6066 INV-3).
  const ambiguous = fleet !== undefined && fleet.length > 1;
  const t: TargetSignals = ambiguous ? ambiguousTargetSignals() : targetSignals(v, experiment);
  const lastWalk = v.scout.lastWalkIso.ok ? (v.scout.lastWalkIso.value ?? "").replaceAll('"', "") : "";

  const signals: TurnSnapshotSignals = {
    // #5423: the base count minus ready rows an open PR already covers (same shape as the Target's adjustedReadyForAgent).
    orch_work_available: Math.max(0, orchBoardCount(v.orchBoard, "ready_for_agent") - v.picks.readyInflightExcluded.length) > 0,
    needs_qa_orch: orchBoardCount(v.orchBoard, "needs_qa") > 0,
    needs_research: orchBoardCount(v.orchBoard, "needs_research") > 0,
    needs_triage_orch: orchBoardCount(v.orchBoard, "needs_triage") > 0,
    needs_qa_numbers: v.needsQaNumbers.ok ? [...v.needsQaNumbers.value] : [],
    orch_needs_triage_items: v.orchBoard.needsTriageItems.ok ? [...v.orchBoard.needsTriageItems.value] : [],
    orch_stale_in_progress_items: orchStaleList(v.orchBoard, "stale_in_progress"), // #5344
    orch_stale_blocked_items: orchStaleList(v.orchBoard, "stale_blocked"), // #5344
    untriaged_orphans_orch: (v.untriagedOrphans.ok ? v.untriagedOrphans.value : 0) > 0,

    target_board_work_available: t.target_board_work_available,
    target_board_research_due: t.target_board_research_due,
    target_wip_saturated: t.target_wip_saturated,
    target_ready_issue_numbers: t.target_ready_issue_numbers,
    target_open_pr_numbers: t.target_open_pr_numbers,
    needs_qa_target: t.needs_qa_target,
    target_needs_qa_pr_ref: t.target_needs_qa_pr_ref,
    target_needs_qa_pr_head: t.target_needs_qa_pr_head,
    target_dev_resume_pick: t.target_dev_resume_pick,
    needs_triage_target: t.needs_triage_target,
    target_needs_triage_items: t.target_needs_triage_items,
    target_stale_in_progress_items: t.target_stale_in_progress_items,
    target_blocked_items: t.target_blocked_items,

    health_fail: healthFail(v.health),
    scout_walk_due: staleDays(lastWalk, 7, opts.nowMs),
    scout_board_saturated: intOrZero(v.scout.openEnhancements.ok ? v.scout.openEnhancements.value : "0") > 20,

    orch_backfill_idle: board.backfillIdle,
    arch_board_saturated: board.archSaturated,
    hitl_grill_open: hitl.open,
    hitl_grill_saturated: hitl.saturated,
    orch_board_signals_degraded: v.archBoards.orchBoardDegraded === "1",
    cleanup_board_saturated: board.cleanupSaturated,
    skill_prune_board_saturated: board.skillPruneSaturated,
    target_backfill_idle: t.target_backfill_idle,
    target_cleanup_board_saturated: t.target_cleanup_board_saturated,
    wire_or_retire_target_available: t.wire_or_retire_target_available,
    design_qa_target_due: t.design_qa_target_due,
    design_qa_target_saturated: t.design_qa_target_saturated,
    experiment_target_due: t.experiment_target_due,
    experiment_target_escalation_drift: t.experiment_target_escalation_drift,
    experiment_target_operator_paused: t.experiment_target_operator_paused,
    retro_run_available: v.retro.runs.ok && v.retro.runs.value.available,
    retro_run_drillable: v.retro.drillable === true,
    review_retro_due: v.retro.reviewDue === true,

    // #5319: the parked issue set (sorted); [] on degrade (the collector marks `parkedIssues`).
    orch_parked_issues: v.prGate.parkedIssues.ok ? [...v.prGate.parkedIssues.value].sort((a, b) => a - b) : [],
    orch_parked_prs: [...v.prGate.parkedPrs].sort((a, b) => a - b),
    orch_parked_unreadable: !v.prGate.parkedIssues.ok,
    orch_prs_dirty: [...v.prGate.dirty],
    orch_prs_unchecked: [...v.prGate.unchecked],
    orch_prs_behind: [...v.prGate.behind],
    // #5400: open PRs with no closing issue (unreachable by every PR lane)
    orch_prs_no_closing_issue: [...v.prGate.noClosingIssue],
    orch_ci_trigger_stale: v.prGate.ciTriggerStale.ok && v.prGate.ciTriggerStale.value,
    orch_prs_red_resume: v.prGate.redResume.ok ? [...v.prGate.redResume.value] : [],
    orch_dev_resume_pick: pin(v.prGate.devResumePick.ok ? v.prGate.devResumePick.value : null),
    // #4808: a bare anchor, not a pin — there is no PR, branch or head to name.
    orch_dev_resume_nopr_anchor: v.prGate.devResumeNoprPick.ok ? v.prGate.devResumeNoprPick.value : null,
    orch_dirty_forward_fix: pin(dirtyFix.pick),
    // #5253: the pick's PR number iff a QA FAIL is pending at its head (two-phase arm), else null.
    orch_dirty_forward_fix_fail_pr: v.prGate.dirtyFixFailPr,
    orch_prs_dirty_surface: dirtyFix.surface.map((e) => ({ pr: e.pr, closing_issue: e.closingIssue })),
    // #5052: fail closed - a degraded recheck renders [] (the collector already marked it).
    orch_qa_verdict_recheck: v.prGate.qaVerdictRecheck.ok
      ? v.prGate.qaVerdictRecheck.value.map((e) => ({ pr: e.pr, tier: e.tier, verdict: e.verdict, verdict_sha: e.verdictSha, head_sha: e.headSha, verdict_at_head: e.verdictAtHead }))
      : [],

    orch_pending_grill_anchor: anchor("picks", "orch_pending_grill_anchor", v.picks.grillPick),
    orch_dev_ready_anchor: anchor("picks", "orch_dev_ready_anchor", v.picks.devReadyPick),

    wayfinder_orch_frontier: anchor("wayfinder-frontier", "wayfinder_orch_frontier", v.wayfinder.frontier),
    wayfinder_orch_ticket_type: v.wayfinder.ticketType,
    wayfinder_orch_inflight_global: v.wayfinder.inflightGlobal,
    tickets_available: ticketsPick !== null,
    tickets_orch_pending_spec: anchor("tickets", "tickets_orch_pending_spec", ticketsPick),

    orch_realm_weekly_share: share,
  };

  // Blobs: the exact JSON text the service returned; absent when it does not parse.
  const rawBlobs: Record<string, string> = {};
  const blobs: TurnSnapshotDoc["blobs"] = {};
  const addBlob = (name: "usage_eligibility" | "emergency_brake" | "class_stats" | "slot_events" | "target_risk_surface", collector: string, text: string) => {
    const parsed = parseJsonRead(text);
    if (parsed.kind !== "ok") {
      degraded.push({ collector, field: name, reason: DEGRADE.UNPARSEABLE_BODY });
      return;
    }
    rawBlobs[name] = text;
    (blobs as Record<string, unknown>)[name] = parsed.data; // shape-checked by the per-field repair on emit
  };
  addBlob("usage_eligibility", "usage-eligibility", blobText(v.usageEligibility, USAGE_ELIGIBILITY_FALLBACK));
  addBlob("emergency_brake", "emergency-brake", blobText(v.emergencyBrake, EMERGENCY_BRAKE_FALLBACK));
  addBlob("class_stats", "class-stats", blobText(v.classStats, CLASS_STATS_FALLBACK));
  addBlob("slot_events", "slot-events", blobText(v.slotEvents, SLOT_EVENTS_FALLBACK));
  // decide.py has always read this blob as Python `json.dumps` text — `", "` / `": "` separators and every
  // character outside printable ASCII as a lowercase `\uXXXX` code unit. JSON.stringify's indented form
  // puts raw newlines ONLY between tokens (a string's own are escaped), so collapsing them yields exactly
  // those separators; an `undefined` value prints as null.
  addBlob(
    "target_risk_surface",
    "target-risk-surface",
    JSON.stringify(ambiguous ? AMBIGUOUS_RISK_SURFACE : targetRiskSurfaceBlob(v.targetRiskSurface), (_k, x: unknown) => (x === undefined ? null : x), 1)
      .replace(/,\n */g, ", ")
      .replace(/\n */g, "")
      .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );
  blobs.candidate_exclusions = v.picks.candidateExclusions.map((r) => ({ ...r }));

  if (ambiguous) degraded.push({ collector: "turn-snapshot", field: "targets", reason: DEGRADE.AMBIGUOUS_ACTIVE_TARGET });
  // #6066: the per-Target facts, one entry per active Target; emitted only when the caller passes a fleet.
  let targets: NonNullable<TurnSnapshotDoc["targets"]> | undefined;
  if (fleet !== undefined) {
    targets = {};
    for (const f of fleet) {
      targets[f.id] = {
        signals: targetSignals(f, f.targetExperiment ?? targetExperimentFallbackSnapshot()),
        risk_surface: targetRiskSurfaceBlob(f.targetRiskSurface),
        paused: f.paused,
        degraded: f.degraded.map((d) => ({ ...d })),
      };
    }
  }

  const doc: TurnSnapshotDoc = {
    schema_version: TURN_SNAPSHOT_SCHEMA_VERSION,
    generated_at: new Date(opts.nowMs).toISOString(),
    signals,
    blobs,
    degraded,
    validation: { ok: true },
    allocation: v.allocation,
    ...(targets === undefined ? {} : { targets }),
    observability: observability(v, experiment),
  };
  return { doc, rawBlobs };
}

/** The collector values no decide.py rule reads — the operator's per-turn record. */
function observability(v: TurnSnapshotValues, experiment: TargetExperimentSnapshot): Record<string, unknown> {
  const sched = v.scheduler.scheduler;
  return {
    health: v.health,
    direction_drift: v.directionDrift,
    scheduler: {
      codex_running: v.scheduler.codexRunning,
      scheduler: sched,
      stall: sched.ok ? stallBand(sched.value.nonMerges) : null,
    },
    recommendations: v.recommendations,
    // #412's live-PR count — the kv wire printed it for the session to read;
    // no decide.py rule gates on it (dev_orch gates on its slot + pick).
    active_dev_orch: v.picks.activeDevOrch,
    // #5936: the operator's class pause, verbatim. Never under `signals` or `blobs`.
    experiment_target_pause: experiment.operatorPause,
    // #5423: ready-for-agent issues held out of orch_work_available by an open PR.
    orch_ready_inflight_excluded: [...v.picks.readyInflightExcluded],
    // #5406: provenance for retro_run_drillable — which candidate and which
    // clause. Never under `blobs` (closed decide.py-normalised set).
    retro: {
      candidate: v.retro.runs.ok ? v.retro.runs.value.candidate : null,
      drillable: v.retro.drillable,
      drillableReason: v.retro.drillableReason,
    },
  };
}

// ---------------------------------------------------------------------------
// Validate on emit (per-field repair) + serialise
// ---------------------------------------------------------------------------

const RAW_TOKEN = (name: string) => `@@turn-snapshot-raw-blob:${name}@@`;
type Issue = { path: string; message: string };

const cloneSignals = (): TurnSnapshotSignals => structuredClone({ ...ALL_DEGRADED_SIGNALS }) as TurnSnapshotSignals;

/**
 * The all-degraded document (ADR-0043 Decision 5): every signal at its
 * {@link ALL_DEGRADED_SIGNALS} value, no blobs (decide.py keeps the previous
 * blob values on state), one marker naming why.
 */
export function allDegradedTurnSnapshot(generatedAt: string, reason: string): TurnSnapshotDoc {
  return {
    schema_version: TURN_SNAPSHOT_SCHEMA_VERSION,
    generated_at: generatedAt,
    signals: cloneSignals(),
    blobs: {},
    degraded: [{ collector: "turn-snapshot", field: "*", reason }],
    validation: { ok: true },
  };
}

/**
 * Repair `doc` from zod issues, field by field: an invalid or unknown signal
 * takes its all-degraded value (unknown keys are dropped); an invalid blob,
 * `observability` or `degraded` entry is dropped.
 * Returns null when an issue sits outside those fields (structural).
 */
function repairFields(doc: TurnSnapshotDoc, issues: readonly { path: readonly PropertyKey[]; code: string; message: string; keys?: readonly string[] }[]): {
  doc: TurnSnapshotDoc;
  rawDropped: Set<string>;
} | null {
  const signals = { ...(doc.signals as Record<string, unknown>) };
  const blobs = { ...(doc.blobs as Record<string, unknown>) };
  const dropDegraded = new Set<number>();
  const markers: SnapshotDegraded[] = [];
  const rawDropped = new Set<string>();
  let obs = doc.observability;
  let alloc = doc.allocation;
  let targetsObj: Record<string, TargetFleetEntry> | undefined = doc.targets === undefined ? undefined : { ...doc.targets };
  const mark = (field: string, message: string) => markers.push({ collector: "turn-snapshot", field, reason: degradeDetail(`schema-invalid: ${message}`) });
  for (const issue of issues) {
    const [head, key] = issue.path;
    if (head === "signals" && typeof signals === "object") {
      if (key === undefined && issue.code === "unrecognized_keys") {
        for (const k of issue.keys ?? []) {
          delete signals[k];
          mark(`signals.${k}`, issue.message);
        }
        continue;
      }
      if (typeof key === "string" && key in ALL_DEGRADED_SIGNALS) {
        signals[key] = structuredClone((ALL_DEGRADED_SIGNALS as Record<string, unknown>)[key]);
        mark(`signals.${key}`, issue.message);
        continue;
      }
      return null;
    }
    if (head === "blobs") {
      const names = key === undefined && issue.code === "unrecognized_keys" ? [...(issue.keys ?? [])] : typeof key === "string" ? [key] : null;
      if (names === null) return null;
      for (const name of names) {
        delete blobs[name];
        rawDropped.add(name);
        mark(`blobs.${name}`, issue.message);
      }
      continue;
    }
    if (head === "degraded" && typeof key === "number") {
      dropDegraded.add(key);
      continue;
    }
    if (head === "targets") {
      // #6066: per-field repair stays local to one Target. A bad signal takes its all-degraded value with a
      // marker in THAT Target's list; anything structural drops that one entry (one top-level marker).
      if (targetsObj === undefined) return null;
      if (key === undefined) {
        targetsObj = undefined;
        mark("targets", issue.message);
        continue;
      }
      const id = String(key);
      const entry = targetsObj[id];
      if (entry === undefined) {
        if (issue.code === "invalid_key") continue;
        return null;
      }
      const [, , section, sig] = issue.path;
      const own = (field: string) => ({ collector: "turn-snapshot", field, reason: degradeDetail(`schema-invalid: ${issue.message}`) });
      if (section === "signals" && typeof sig === "string" && sig in ALL_DEGRADED_SIGNALS) {
        targetsObj[id] = {
          ...entry,
          signals: { ...entry.signals, [sig]: structuredClone((ALL_DEGRADED_SIGNALS as Record<string, unknown>)[sig]) } as TargetSignals,
          degraded: [...entry.degraded, own(`signals.${sig}`)],
        };
        continue;
      }
      if (section === "paused" && sig === undefined) {
        // #6067: an invalid pause flag fails CLOSED (paused), marked in that Target's own list.
        targetsObj[id] = { ...entry, paused: true, degraded: [...entry.degraded, own("paused")] };
        continue;
      }
      if (section === "signals" && sig === undefined && issue.code === "unrecognized_keys") {
        const kept = { ...(entry.signals as Record<string, unknown>) };
        for (const k of issue.keys ?? []) delete kept[k];
        targetsObj[id] = { ...entry, signals: kept as TargetSignals, degraded: [...entry.degraded, own("signals")] };
        continue;
      }
      delete targetsObj[id];
      mark(`targets.${id}`, issue.message);
      continue;
    }
    if (head === "allocation") {
      alloc = undefined;
      mark("allocation", issue.message);
      continue;
    }
    if (head === "observability") {
      obs = undefined;
      mark("observability", issue.message);
      continue;
    }
    return null;
  }
  if (dropDegraded.size > 0) markers.push({ collector: "turn-snapshot", field: "degraded", reason: DEGRADE.MALFORMED_ENTRY_DROPPED });
  const { observability: _o, allocation: _a, targets: _t, ...rest } = doc;
  return {
    doc: {
      ...rest,
      signals: signals as TurnSnapshotSignals,
      blobs: blobs as TurnSnapshotDoc["blobs"],
      degraded: [...doc.degraded.filter((_, i) => !dropDegraded.has(i)), ...markers],
      validation: { ok: true },
      ...(alloc === undefined ? {} : { allocation: alloc }),
      ...(targetsObj === undefined ? {} : { targets: targetsObj }),
      ...(obs === undefined ? {} : { observability: obs }),
    },
    rawDropped,
  };
}

const describeIssues = (issues: readonly Issue[]) => issues.map((i) => `${i.path}: ${i.message}`).join("; ");

/**
 * Validate the document against the schema and print it. An invalid field is
 * repaired in place (see {@link repairFields}) with a `degraded` marker and a
 * stderr note; a document still invalid after that is replaced by the
 * {@link allDegradedTurnSnapshot} — never a throw (ADR-0043 Decision 5).
 */
export function serializeTurnSnapshot(built: BuiltTurnSnapshot): { text: string; valid: boolean; repaired: boolean; note: string | null } {
  let doc: TurnSnapshotDoc = built.doc;
  let raw: Record<string, string> = { ...built.rawBlobs };
  let note: string | null = null;
  let valid = true;
  let repaired = false;
  const first = TurnSnapshotSchema.safeParse(doc);
  if (!first.success) {
    const issues: Issue[] = first.error.issues.slice(0, 20).map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
    const fixed = repairFields(doc, first.error.issues as never);
    const second = fixed === null ? null : TurnSnapshotSchema.safeParse(fixed.doc);
    if (fixed !== null && second?.success) {
      doc = fixed.doc;
      for (const name of fixed.rawDropped) delete raw[name];
      repaired = true;
      note = `turn-snapshot: ${issues.length} field(s) failed schema validation (${describeIssues(issues)}) — each repaired to its degraded value with a marker; the rest of the snapshot stands (issue #4934)`;
    } else {
      valid = false;
      doc = allDegradedTurnSnapshot(built.doc.generated_at, `schema-invalid: ${describeIssues(issues)}`.slice(0, 500));
      raw = {};
      note = `turn-snapshot: the JSON snapshot is structurally invalid (${describeIssues(issues)}) — emitted the all-degraded snapshot instead (issue #4934)`;
    }
  }
  const blobs: Record<string, unknown> = { ...doc.blobs };
  for (const name of Object.keys(raw)) blobs[name] = RAW_TOKEN(name);
  let text = JSON.stringify({ ...doc, blobs });
  for (const [name, rawText] of Object.entries(raw)) text = text.replace(JSON.stringify(RAW_TOKEN(name)), () => rawText);
  return { text: `${text}\n`, valid, repaired, note };
}
