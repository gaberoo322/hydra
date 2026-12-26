/**
 * The JSON Turn Snapshot — the single source of truth for what `decide.py`
 * sees on one autopilot turn (ADR-0043 Decision 5, issue #4934).
 *
 * `scripts/autopilot/turn-snapshot.ts --format json` builds one document from
 * the collectors' typed values (src/autopilot/turn-snapshot/json-snapshot.ts),
 * validates it against {@link TurnSnapshotSchema} on emit, and prints it. A
 * validation failure never crashes the turn and never discards the whole
 * document: each invalid field is REPAIRED — a signal takes its
 * {@link ALL_DEGRADED_SIGNALS} value, a blob /
 * `observability` / `degraded` entry is dropped — with a `degraded` marker,
 * and the rest survives. Only a document still invalid after that (a
 * structural fault) is replaced by the all-degraded document, which is also
 * what `turn-snapshot.ts --all-degraded` prints when the collector run failed.
 * This file is the ONLY validator: `scripts/autopilot/turn_snapshot.py`, the
 * one Python reader, stores the emitted document as-is and holds no copy of
 * these shapes or defaults (#5083). No JSON Schema is generated from this
 * file and none is committed (ADR-0043 rejects that artifact) — the contract
 * test (test/turn-snapshot-json.test.mts) round-trips golden documents through
 * both this schema and the Python accessor instead.
 *
 * Field shapes (the PR's "Decisions taken"):
 *   - `signals` keys are decide.py's existing signal vocabulary (the names
 *     the retired kv wire promoted), so events, cooldown tables, plan reasons and
 *     the playbook keep one vocabulary. Values are typed — the packed strings
 *     of the kv wire are structured here:
 *       pins     `issue-N:PR:branch` / `none` → `{issue, pr, branch} | null`
 *       anchors  `issue-N` / `none`           → positive int | null
 *       lists    space-separated numbers      → int[]
 *       surface  `pr:issue|none` tokens       → `[{pr, closing_issue}]`
 *       share    `0.1234` / `unavailable`     → number | null
 *   - `blobs` carry the data-plane bodies decide.py normalises itself
 *     (usage eligibility, emergency brake, class stats, slot events, the
 *     Target risk surface): their shapes are owned by the service routes, so
 *     the schema guarantees presence and parseability, not inner shape. A
 *     blob whose body did not parse is ABSENT (the previous state value is
 *     kept), never a fabricated default.
 *   - `degraded` lists every field a collector could not read, with why —
 *     explicit, never a silent default (ADR-0043 Decision 4).
 *   - `observability` carries the collector values no decide.py rule reads
 *     (service health detail, the scheduler and its
 *     stall band, recommendations, the Redis queue depths) — the operator's
 *     per-turn record. Unvalidated inner shape; decide.py never reads it.
 */
import { z } from "zod";
import { AllocationSnapshotSchema } from "./allocation-query.ts";
import { TargetIdSchema } from "./target-registry.ts";

/** The one version decide.py's accessor reads; bump it on a breaking shape change. */
export const TURN_SNAPSHOT_SCHEMA_VERSION = 1;

const IssueNumber = z.number().int().positive();

const PinSchema = z
  .object({
    issue: IssueNumber,
    pr: IssueNumber,
    branch: z.string().min(1),
  })
  .strict();

const NumberList = z.array(IssueNumber);

const DirtySurfaceSchema = z.array(
  z
    .object({
      pr: IssueNumber,
      closing_issue: IssueNumber.nullable(),
    })
    .strict(),
);

/** #5052: one PR to re-evaluate for merge - the `qa-verdict-event.sh` stdout, head-bound by decide.py. */
const QaRecheckSchema = z.array(
  z
    .object({
      pr: IssueNumber,
      tier: z.number().int().min(1).max(4),
      verdict: z.string().min(1),
      verdict_sha: z.string(),
      head_sha: z.string(),
      verdict_at_head: z.boolean(),
    })
    .strict(),
);

const CandidateExclusionSchema = z
  .object({
    anchor: z.string(),
    member: z.enum(["target-scope-exclusion", "in-flight-dev-exclusion", "mechanical-exclusion", "trivial-anchor-exclusion"]),
    verdict: z.enum(["excluded", "survived"]),
    evidence: z.string(),
  })
  .strict();

/** Every signal decide.py reads, typed. Keys are its existing vocabulary. */
const SignalsSchema = z
  .object({
    // orch board (board-state counts) + the orch needs-triage set
    orch_work_available: z.boolean(),
    // #6170: R and P, the sets the dev_orch zero-yield back-off compares by value; null = the read failed
    orch_ready_issue_numbers: NumberList.nullable(),
    orch_open_pr_numbers: NumberList.nullable(),
    needs_qa_orch: z.boolean(),
    needs_research: z.boolean(),
    needs_triage_orch: z.boolean(),
    needs_qa_numbers: NumberList,
    orch_needs_triage_items: NumberList,
    orch_stale_in_progress_items: NumberList, // #5344
    orch_stale_blocked_items: NumberList, // #5344
    untriaged_orphans_orch: z.boolean(),
    // target lane
    target_board_work_available: z.boolean(),
    target_board_research_due: z.boolean(),
    target_wip_saturated: z.boolean(),
    // #5957: R and P, the sets the dev_target zero-yield back-off compares by value; null = the read failed
    target_ready_issue_numbers: NumberList.nullable(),
    target_open_pr_numbers: NumberList.nullable(),
    needs_qa_target: z.boolean(),
    target_needs_qa_pr_ref: z.string(),
    target_needs_qa_pr_head: z.string(),
    target_dev_resume_pick: PinSchema.nullable(),
    needs_triage_target: z.boolean(),
    target_needs_triage_items: NumberList,
    target_stale_in_progress_items: NumberList, // #5167
    target_blocked_items: NumberList, // #5167
    // health / scout
    health_fail: z.boolean(),
    scout_walk_due: z.boolean(),
    scout_board_saturated: z.boolean(),
    // backfill producers and their saturation caps
    orch_backfill_idle: z.boolean(),
    arch_board_saturated: z.boolean(),
    hitl_grill_open: z.number().int().nonnegative(),
    hitl_grill_saturated: z.boolean(),
    orch_board_signals_degraded: z.boolean(),
    cleanup_board_saturated: z.boolean(),
    skill_prune_board_saturated: z.boolean(),
    target_backfill_idle: z.boolean(),
    target_cleanup_board_saturated: z.boolean(),
    wire_or_retire_target_available: z.boolean(),
    design_qa_target_due: z.boolean(),
    design_qa_target_saturated: z.boolean(),
    // experiment_target (#5829): the Target loop-status fold and the operator pause (#5936); all default false
    experiment_target_due: z.boolean(),
    experiment_target_escalation_drift: z.boolean(),
    experiment_target_operator_paused: z.boolean(),
    retro_run_available: z.boolean(),
    retro_run_drillable: z.boolean(),
    review_retro_due: z.boolean(),
    // PR gate (#4240) and the resume / conflict-fix picks
    // #5319: open issues labelled `parked` (ADR-0047 Decision 6) - decide.py's belt filter set
    orch_parked_issues: NumberList,
    // #5319 QA r1: open PRs whose closing issue is parked (the qa-verdict event is PR-keyed)
    orch_parked_prs: NumberList,
    // #5319 QA r1: the parked read was unreadable - [] above is NOT a healthy empty set
    orch_parked_unreadable: z.boolean(),
    orch_prs_dirty: NumberList,
    orch_prs_unchecked: NumberList,
    orch_prs_behind: NumberList,
    // #5400: open PRs with no closing issue
    orch_prs_no_closing_issue: NumberList,
    orch_ci_trigger_stale: z.boolean(),
    // #5058: the provenance-agnostic resume pick (ex-#4460 GLM arm folded in)
    // and its red-CI-only subset — decide.py's per-PR forward-fix cap scope.
    orch_prs_red_resume: NumberList,
    orch_dev_resume_pick: PinSchema.nullable(),
    // #4808: the no-PR durable resume pick — a needs-dev-resume issue NO open
    // PR references, so the PR-keyed pins above structurally can't name it.
    orch_dev_resume_nopr_anchor: IssueNumber.nullable(),
    orch_dirty_forward_fix: PinSchema.nullable(),
    // #5253: the dirty pick's PR number iff a QA FAIL is pending at its head (two-phase arm)
    orch_dirty_forward_fix_fail_pr: IssueNumber.nullable(),
    orch_prs_dirty_surface: DirtySurfaceSchema,
    // #5052: open PRs whose QA verdict may now be mergeable - re-evaluated every turn
    orch_qa_verdict_recheck: QaRecheckSchema,
    // grill gate (#628 / #3711)
    orch_pending_grill_anchor: IssueNumber.nullable(),
    orch_dev_ready_anchor: IssueNumber.nullable(),
    // wayfinder / tickets stages (ADR-0029, ADR-0030)
    wayfinder_orch_frontier: IssueNumber.nullable(),
    wayfinder_orch_ticket_type: z.string(),
    wayfinder_orch_inflight_global: z.number().int().nonnegative(),
    tickets_available: z.boolean(),
    tickets_orch_pending_spec: IssueNumber.nullable(),
  })
  .strict();

/**
 * The signals that describe ONE Target (ADR-0048 Decisions 1 and 7), declared
 * once: the per-Target `targets[<id>].signals` object is `SignalsSchema.pick()`
 * over this list, and the builder's single Target-signal mapping returns
 * exactly these keys. The flat `signals` carry the same keys as the legacy
 * projection (decide.py reads them until it is keyed by Target id).
 */
export const TARGET_SIGNAL_KEYS = [
  "target_board_work_available",
  "target_board_research_due",
  "target_wip_saturated",
  "target_ready_issue_numbers",
  "target_open_pr_numbers",
  "needs_qa_target",
  "target_needs_qa_pr_ref",
  "target_needs_qa_pr_head",
  "target_dev_resume_pick",
  "needs_triage_target",
  "target_needs_triage_items",
  "target_stale_in_progress_items",
  "target_blocked_items",
  "target_backfill_idle",
  "target_cleanup_board_saturated",
  "wire_or_retire_target_available",
  "design_qa_target_due",
  "design_qa_target_saturated",
  "experiment_target_due",
  "experiment_target_escalation_drift",
  "experiment_target_operator_paused",
] as const satisfies readonly (keyof z.infer<typeof SignalsSchema>)[];
export type TargetSignalKey = (typeof TARGET_SIGNAL_KEYS)[number];

const TargetSignalsSchema = SignalsSchema.pick(Object.fromEntries(TARGET_SIGNAL_KEYS.map((k) => [k, true as const])) as Record<TargetSignalKey, true>);
export type TargetSignals = z.infer<typeof TargetSignalsSchema>;

/**
 * The ALL-DEGRADED signals: what decide.py reads when the turn's facts could
 * not be read at all, and the repair value of one invalid signal.
 * Conservative, never optimistic — no work is available, no board is idle or
 * due, every producer cap is saturated (so no backfill / scan / scout
 * producer fires on facts nobody read), no pin or anchor is resolved, and
 * `health_fail` + `orch_board_signals_degraded` are raised so the doctor runs
 * and the degradation is visible. A flag is raised here IFF its name ends
 * `_fail`, `_degraded` or `_saturated` — the convention the Python accessor
 * reads a document WITHOUT signals by (its marker, when node cannot run; #5083),
 * pinned in test/turn-snapshot-json.test.mts. A new fault / cap flag follows it.
 */
export const ALL_DEGRADED_SIGNALS: TurnSnapshotSignals = Object.freeze({
  orch_work_available: false,
  orch_ready_issue_numbers: null,
  orch_open_pr_numbers: null,
  needs_qa_orch: false,
  needs_research: false,
  needs_triage_orch: false,
  needs_qa_numbers: [],
  orch_needs_triage_items: [],
  orch_stale_in_progress_items: [],
  orch_stale_blocked_items: [],
  untriaged_orphans_orch: false,
  target_board_work_available: false,
  target_board_research_due: false,
  target_wip_saturated: true,
  target_ready_issue_numbers: null,
  target_open_pr_numbers: null,
  needs_qa_target: false,
  target_needs_qa_pr_ref: "",
  target_needs_qa_pr_head: "",
  target_dev_resume_pick: null,
  needs_triage_target: false,
  target_needs_triage_items: [],
  target_stale_in_progress_items: [],
  target_blocked_items: [],
  health_fail: true,
  scout_walk_due: false,
  scout_board_saturated: true,
  orch_backfill_idle: false,
  arch_board_saturated: true,
  hitl_grill_open: 0,
  hitl_grill_saturated: true,
  orch_board_signals_degraded: true,
  cleanup_board_saturated: true,
  skill_prune_board_saturated: true,
  target_backfill_idle: false,
  target_cleanup_board_saturated: true,
  wire_or_retire_target_available: false,
  design_qa_target_due: false,
  design_qa_target_saturated: true,
  experiment_target_due: false,
  experiment_target_escalation_drift: false,
  experiment_target_operator_paused: false,
  retro_run_available: false,
  retro_run_drillable: false,
  review_retro_due: false,
  orch_parked_issues: [],
  orch_parked_prs: [],
  orch_parked_unreadable: true, // an all-degraded marker turn has NO healthy parked read: the belt must fail closed (INV-4, QA r2)
  orch_prs_dirty: [],
  orch_prs_unchecked: [],
  orch_prs_behind: [],
  orch_prs_no_closing_issue: [],
  orch_ci_trigger_stale: false,
  orch_prs_red_resume: [],
  orch_dev_resume_pick: null,
  orch_dev_resume_nopr_anchor: null,
  orch_dirty_forward_fix: null,
  orch_dirty_forward_fix_fail_pr: null,
  orch_prs_dirty_surface: [],
  orch_qa_verdict_recheck: [],
  orch_pending_grill_anchor: null,
  orch_dev_ready_anchor: null,
  wayfinder_orch_frontier: null,
  wayfinder_orch_ticket_type: "",
  wayfinder_orch_inflight_global: 0,
  tickets_available: false,
  tickets_orch_pending_spec: null,
});

/** The data-plane bodies decide.py normalises itself. Absent = unparseable this turn (previous state value kept). */
const BlobsSchema = z
  .object({
    // decide.py indexes these two as mappings; a non-object is dropped
    // (previous state value kept) rather than read as "no verdict" / "brake off".
    usage_eligibility: z.record(z.string(), z.unknown()),
    emergency_brake: z.record(z.string(), z.unknown()),
    target_risk_surface: z.unknown(),
    class_stats: z.unknown(),
    slot_events: z.unknown(),
    candidate_exclusions: z.array(CandidateExclusionSchema),
  })
  .partial()
  .strict();

const DegradedSchema = z
  .object({
    collector: z.string().min(1),
    field: z.string().min(1),
    reason: z.string(),
  })
  .strict();

/** One active Target's facts (ADR-0048 D1, #6066): its own signals, risk surface and degraded markers. */
const TargetFleetEntrySchema = z
  .object({
    signals: TargetSignalsSchema,
    /** The Target Manifest risk surface body, same shape as `blobs.target_risk_surface`; normalised by decide_base.py. */
    risk_surface: z.unknown(),
    /** The Target's operator pause (#6067). True when paused OR the pause could not be read (fail closed). */
    paused: z.boolean(),
    degraded: z.array(DegradedSchema),
  })
  .strict();
export type TargetFleetEntry = z.infer<typeof TargetFleetEntrySchema>;

const ValidationSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      issues: z.array(z.object({ path: z.string(), message: z.string() }).strict()),
    })
    .strict(),
]);

const AllocationFieldSchema = z.union([
  z.object({ ok: z.literal(true), value: AllocationSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.string() }).strict(),
]);

export const TurnSnapshotSchema = z
  .object({
    schema_version: z.literal(TURN_SNAPSHOT_SCHEMA_VERSION),
    generated_at: z.string().min(1),
    signals: SignalsSchema,
    blobs: BlobsSchema,
    degraded: z.array(DegradedSchema),
    validation: ValidationSchema,
    /**
     * #6065: the allocation object `GET /api/allocation` serves, carried unchanged
     * (a Classified: the object, or the reason the read degraded). decide.py-readable.
     */
    allocation: AllocationFieldSchema.optional(),
    /**
     * #6066: per-Target facts keyed by Target id, one entry per `active` registry
     * Target. OPTIONAL and additive (schema_version stays 1): a document without
     * it (the plan-parity corpus, the all-degraded marker) stays valid.
     */
    targets: z.record(TargetIdSchema, TargetFleetEntrySchema).optional(),
    /** Collector values with no decide.py reader (the operator's per-turn record). */
    observability: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type TurnSnapshotDoc = z.infer<typeof TurnSnapshotSchema>;
export type TurnSnapshotSignals = z.infer<typeof SignalsSchema>;
export type TurnSnapshotPin = z.infer<typeof PinSchema>;
