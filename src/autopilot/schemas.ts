/**
 * Schemas for the four autopilot POST bodies — the orchestrator-side
 * boundary contract for what `scripts/autopilot/*` sends.
 *
 * Why `z.looseObject` and not `z.strictObject` (the queue-schema
 * pattern): the autopilot scripts evolved alongside the handlers
 * (state.json grew fields over the lifetime of issues #497-#500), and
 * the handlers were tolerant by design — they manually type-checked
 * the fields they cared about and let unknown fields slide. Switching
 * to strict in a retrofit PR would reject otherwise-valid payloads
 * when a script learned a new field before the schema did, breaking
 * the autopilot loop. Loose objects validate the *required* fields
 * and structurally type the known-optional ones; unknown fields pass
 * through and are ignored by the handlers, matching the prior runtime
 * behaviour exactly.
 *
 * For NEW endpoints, follow `src/schemas/queue.ts`'s strict pattern.
 */
import { z } from "zod";
import { RepoHandleSchema } from "../schemas/common.ts";

// ---------------------------------------------------------------------------
// Cycle record — POST /api/autopilot/cycle-record
// ---------------------------------------------------------------------------

export const CycleRecordBodySchema = z
  .looseObject({
    cycleId: z.string().trim().min(1, { message: "cycleId must be a non-empty string" }),
    status: z.string().optional(),
    source: z.string().optional(),
    startedAt: z.string().optional(),
    completedAt: z.string().optional(),
    total: z.union([z.number(), z.string()]).optional(),
    completed: z.union([z.number(), z.string()]).optional(),
    failed: z.union([z.number(), z.string()]).optional(),
    abandoned: z.union([z.number(), z.string()]).optional(),
    tasksMerged: z.union([z.number(), z.string()]).optional(),
    tasksFailed: z.union([z.number(), z.string()]).optional(),
    tasksAbandoned: z.union([z.number(), z.string()]).optional(),
    tasksAttempted: z.union([z.number(), z.string()]).optional(),
    totalDurationMs: z.union([z.number(), z.string()]).optional(),
    anchorType: z.string().optional(),
    anchorReference: z.string().optional(),
    taskTitle: z.string().optional(),
    prNumber: z.union([z.number(), z.string()]).optional(),
    abandonReason: z.string().optional(),
    regressionIntroduced: z.boolean().optional(),
    autopilotTurnId: z.string().optional(),
    worktreeBranch: z.string().optional(),
    // Issue #2063: the integer COUNT of files the merged PR changed
    // (`gh pr view --json files --jq '.files | length'`). OPTIONAL on purpose:
    // it is only knowable on the merged/auto-merge follow-up write (the PR
    // number is unknown at reap time — reap.py hardcodes pr_number=""), so the
    // reap-time write omits it and the later PR-aware write enriches the
    // already-recorded cycle. recordCycle maps it onto the metrics hash, where
    // it is a NUMERIC field (aggregate.ts reduces `m.filesChanged || 0`,
    // run-projections.ts reads `hash.filesChanged || null`). This is NOT the
    // string[] path list the capacity-floor reactor consumes — it is a
    // non-negative integer count. Accepts number|string for the same
    // loose-script-payload tolerance as the other count fields above; a genuine
    // zero-file cycle records 0 truthfully (distinguishable from never-written).
    filesChanged: z.union([z.number(), z.string()]).optional(),
    // Issue #2754: the test-suite counts captured from the dispatch's grounding
    // pass — `testsBefore`/`testsAfter` are the TOTAL test count (parseTestCounts'
    // `total`) at grounding-start and cycle-completion, `testsPassingBefore`/
    // `testsPassingAfter` the PASSING subset (`passed`). Plumbed exactly like
    // `reflectionSources`/`filesChanged`: the code-writing dispatch deposits its
    // grounding numbers to a task-scoped file, reap.py reads it and forwards it
    // here, so `testsAfter` stops recording `0` on every cycle (the coverage-trend
    // observability regression flagged by the 2026-07-02 architecture review).
    // OPTIONAL + number|string for the same loose-script-payload tolerance as the
    // other count fields; absent → stripped by recordCycle → the field stays
    // absent (truthful "unknown/never-written"), an explicit 0 records a measured
    // zero-test cycle. NUMERIC on the read side (NUMERIC_FIELD_NAMES in
    // src/metrics/record.ts / aggregate.ts).
    testsBefore: z.union([z.number(), z.string()]).optional(),
    testsAfter: z.union([z.number(), z.string()]).optional(),
    testsPassingBefore: z.union([z.number(), z.string()]).optional(),
    testsPassingAfter: z.union([z.number(), z.string()]).optional(),
    // Issue #3269: the per-phase wall-clock spans a code-writing dispatch
    // experienced — `groundingDurationMs` (groundProject's read-only deep-repo
    // inspection), `verificationDurationMs` (test/typecheck/build), and the
    // planning/execution spans of the dispatch itself. Plumbed exactly like
    // `testsBefore`/#2754 and `filesChanged`/#2063: the dispatch deposits the
    // spans to a task-scoped file, reap.py reads them and forwards them here, so
    // these NUMERIC_FIELD_NAMES slots (src/metrics/record.ts) stop recording null
    // on every cycle (the planning-performance monitoring gap flagged by the
    // 2026-07-13 discover pass). OPTIONAL + number|string for the same
    // loose-script-payload tolerance as the other span/count fields; absent →
    // stripped by recordCycle → the field stays absent (truthful
    // "unknown/never-written"), never persisted as 0 or "undefined". These four
    // are already declared MONOTONIC in record.ts (MONOTONIC_DURATION_FIELDS), so
    // a later 0-carrying enrichment write can never clobber a stored non-zero span
    // and a non-zero write upgrades a stored 0/absent.
    //
    // NOTE (design-concept issue-3269, #5025): the deposit side landed via #5025
    // for THREE spans: hydra-dev step 8a (`reflection-deposit.sh grounding
    // --from-log`) writes verification/planning/execution into the
    // hydra-grounding-tests-<task_id> deposit, reap forwards them. groundingDurationMs
    // has no in-cycle producer by design (it is groundProject's span; no dispatch
    // runs groundProject), so it stays a truthful absence.
    groundingDurationMs: z.union([z.number(), z.string()]).optional(),
    verificationDurationMs: z.union([z.number(), z.string()]).optional(),
    planningDurationMs: z.union([z.number(), z.string()]).optional(),
    executionDurationMs: z.union([z.number(), z.string()]).optional(),
    // Issue #3338: the three cycle-COORDINATION spans that partition a cycle's
    // wall-clock into the autopilot orchestration phases — decisionLatencyMs
    // (cycle-start → anchor-select), executionLatencyMs (anchor-select →
    // merge-ready), mergeLatencyMs (merge-ready → cycle-complete). A distinct
    // ALTITUDE from the #3269 per-dispatch phase spans above: these attribute a
    // slow cycle to dispatch decision-making vs executor work vs merge-wait, so
    // a stalled merge-poll loop (#2110) surfaces inline instead of only post-hoc.
    // Plumbed exactly like #3269/#2754: the writer deposits the spans, reap.py
    // forwards them here, recordCycle passes them through. OPTIONAL + number|string
    // for the same loose-script-payload tolerance; absent → stripped by recordCycle
    // → the field stays absent (truthful "unknown/never-written"), never persisted
    // as 0 or "undefined". Declared MONOTONIC in record.ts (MONOTONIC_DURATION_FIELDS),
    // so a later 0-carrying enrichment write can never clobber a stored non-zero span.
    // NOTE (mirrors #3269): this is the PLUMBING half — the schema+enrichment lands
    // first; the measurement/deposit-side wiring is a follow-up (schema-before-writer).
    decisionLatencyMs: z.union([z.number(), z.string()]).optional(),
    executionLatencyMs: z.union([z.number(), z.string()]).optional(),
    mergeLatencyMs: z.union([z.number(), z.string()]).optional(),
    // Issue #1136 (Slice 2 of #1119): the comma-separated reflection bucket
    // tokens (`per-anchor` / `by-file` / ...) the code-writing dispatch was
    // SERVED at planning time by `GET /api/reflections`, reported back so
    // `deriveReflectionMatchSource` (src/metrics/trend.ts) stops reading
    // 'none' on every cycle. OPTIONAL on purpose: the dispatch deposits the
    // string only when it served reflections, reap reads an absent deposit
    // file as empty, and every existing reap call / non-code-writing class
    // omits it entirely — so this is byte-for-byte backward compatible.
    // recordCycle is a pure PASS-THROUGH of this field (it never derives it);
    // the Slice-1 wrong-altitude guard (reap time has no planning-time
    // knowledge) stays intact because the string crosses the gap via the
    // dispatch's deposit file, not reap's own knowledge.
    reflectionSources: z.string().optional(),
    // Issue #2942: the dispatch's total token spend, forwarded by reap.py
    // (whose run_completion already holds the authoritative total_tokens) as
    // the 11th positional cycle-record arg. recordCycle stores it on the
    // durable per-dispatch outcome record. OPTIONAL on purpose: reap omits it
    // when no usage was parsed (0), and recordCycle then falls back to the
    // per-cycle token hash (src/redis/cost.ts) before recording a truthful
    // null. Accepts number|string for the same loose-script-payload tolerance
    // as the other count fields.
    tokens: z.union([z.number(), z.string()]).optional(),
    // Issue #3284 (cascade-routing telemetry): the escalation provenance of a
    // dispatch, forwarded by reap.py from a task-scoped deposit exactly like
    // #2754/#3269 (schema-before-writer groove). Present ONLY on a dispatch that
    // decide.py's `_rule_escalation` re-dispatched at a stronger model:
    //   - `escalationAttempt`  — the escalated attempt number (>= 2; the cheap
    //                            tier ran attempt 1). Its presence is the marker
    //                            "this dispatch WAS a cascade escalation".
    //   - `escalatedModel`     — the strong tier it escalated TO (e.g. `sonnet`).
    //   - `priorAttemptStatus` — the cheap-tier stop-status that TRIGGERED the
    //                            escalation (`subagent_noop` / `subagent_failure`).
    // OPTIONAL + byte-for-byte backward compatible: a non-escalated dispatch (the
    // overwhelming majority) omits all three, so recordCycle records a truthful
    // null and the cascade aggregation counts it as a non-escalation. This lets
    // the /metrics/cascade-routing endpoint derive cost-delta from the escalated
    // dispatch's ACTUAL recorded tokens (#2942) — the authoritative token plane
    // (ADR-0016), NOT a second static estimator (design-concept invariant 7).
    escalationAttempt: z.union([z.number(), z.string()]).optional(),
    escalatedModel: z.string().optional(),
    priorAttemptStatus: z.string().optional(),
  })
  // Issue #2852: reject cycle-record bodies whose IDENTITY-field VALUES are
  // CLI-flag tokens (a value literally beginning with `--`, e.g. `--cycle-id`,
  // `--status`, `--skill`). This is the argument-parsing-failure corruption
  // class the issue observed — a caller that used flag-style syntax against
  // dispatch.sh's positional parser (or a dropped shell interpolation that
  // shifted flag names left) POSTs the flag TOKENS as field values, and today
  // this z.looseObject accepts them cleanly (every identity field is a plain
  // optional string/union). Those records land in the metrics store as 100%-
  // empty phantom cycles keyed on `--cycle-id`, polluting anchorType/cost
  // observability (~12% of cycles when observed).
  //
  // This .superRefine() is the SINGLE defensive chokepoint per CLAUDE.md's
  // "HTTP request bodies validate through a zod schema" rule: it fires at the
  // CycleRecordBodySchema boundary, so it catches EVERY caller — dispatch.sh,
  // `hydra raw POST /autopilot/cycle-record`, reap.py, and direct curl — before
  // the record reaches recordCycle / recordCycleMetrics.
  //
  // The predicate is deliberately narrow (invariants 2-3 of the design-concept
  // artifact): it fires ONLY on a leading `--` in a field VALUE, never on the
  // presence of a flag-NAMED key and never on any broader format constraint. A
  // legitimate cycleId — a UUID, a worktree branch name (`agent-a3e14d2e…`), an
  // `issue-NNN` reference — lacks a `--` prefix and still passes; only a value
  // literally starting with `--` is refused. On failure the standard 400
  // `{code:"schema-validation-failed", issues}` response is produced by the
  // route handlers (which safeParse and forward `.error.issues`).
  .superRefine((body, ctx) => {
    const FLAG_SHAPED = /^--/;
    // The identity fields the corruption class overwrites. prNumber is a
    // union(number|string); the flag check only applies to its string form.
    const identityFields = [
      "cycleId",
      "anchorType",
      "anchorReference",
      "taskTitle",
      "prNumber",
    ] as const;
    for (const field of identityFields) {
      const value = (body as Record<string, unknown>)[field];
      if (typeof value === "string" && FLAG_SHAPED.test(value)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} value ${JSON.stringify(
            value,
          )} looks like a CLI flag token (starts with '--'); a leaked argument-parsing failure, not real data`,
        });
      }
    }
  });

export type CycleRecordBody = z.infer<typeof CycleRecordBodySchema>;

// ---------------------------------------------------------------------------
// Run lifecycle — POST /api/autopilot/run-start, /run-end
// ---------------------------------------------------------------------------

export const RunStartBodySchema = z
  .looseObject({
    run_id: z.string().trim().min(1, { message: "run_id must be a non-empty string" }),
    started: z.string().optional(),
    started_epoch: z.number().optional(),
    pid: z.number().optional(),
    trigger: z.string().optional(),
    limits: z.record(z.string(), z.unknown()).optional(),
  });

export type RunStartBody = z.infer<typeof RunStartBodySchema>;

/**
 * Structured crash snapshot captured at run-end for an abnormal termination
 * (issue #1079). Durable on the run hash so a crash is drillable AFTER the
 * ephemeral `/log` (`.log.prev`-bounded) and systemd journal have rotated.
 *
 * Every field is optional — the reap backstop fills what it can derive
 * (`signal` / `exit_code` from systemd, `log_tail` from the run log) and a
 * read-time sweep that never saw a POST may carry only the minimal shape.
 * `log_tail` is bounded by the writer (`bootstrap.sh` ships a small slice;
 * `endRun` re-truncates server-side as a defensive cap).
 */
const CrashDetailSchema = z
  .looseObject({
    /** Signal name that killed the process (e.g. `SEGV`, `KILL`), when known. */
    signal: z.string().optional(),
    /** Process exit code, when systemd reported one. */
    exit_code: z.number().optional(),
    /** Last action / phase the loop reached before dying, when known. */
    last_action: z.string().optional(),
    /** Bounded tail of the run log at crash time (survives log rotation). */
    log_tail: z.string().optional(),
  });

export type CrashDetail = z.infer<typeof CrashDetailSchema>;

export const RunEndBodySchema = z
  .looseObject({
    run_id: z.string().trim().min(1, { message: "run_id must be a non-empty string" }),
    cause: z.string().optional(),
    ended_epoch: z.number().optional(),
    exit_code: z.number().optional(),
    crash_detail: CrashDetailSchema.optional(),
  });

export type RunEndBody = z.infer<typeof RunEndBodySchema>;

/**
 * Run-TALLY amendment body — POST /api/autopilot/run-tally (issue #4551).
 *
 * The run-end record was frozen at the terminate decision: decide.py POSTs
 * run-end the instant it emits `terminate` (the FIRST-WINS cause of record,
 * #1352 — deliberately unchanged), while pipeline slots are still in flight;
 * the playbook's Phase 7 then reaps those slots and each reap advances
 * state.json `cumulative_tokens`, which never reaches the run hash. This
 * amend-only verb lets the two deterministic session-tail writers (drain.sh
 * at the Phase 7 tail; the ExecStopPost reap via `run_termination.py
 * post-run-end`'s follow-up) raise the TALLY fields monotonically:
 *
 *   run_id             — the run being amended. REQUIRED, non-empty.
 *   cumulative_tokens  — state.json's reap-advanced counter (the SAME value
 *                        heartbeat.py mirrors per turn, #2429 — never an
 *                        independent accounting). REQUIRED, integer >= 0 (a
 *                        measured zero is valid).
 *   ended_epoch        — stamped `now` by both writers. OPTIONAL, defaulting
 *                        server-side to the injected clock (the endRun
 *                        convention); `amendRunTally` applies max() so it can
 *                        only move a terminal row's end LATER, to the true
 *                        exit instant.
 *
 * Loose (the run-lifecycle family's tolerance): the writers are the sibling
 * autopilot scripts, and an unknown field passing through is the same
 * no-op it is for run-start/run-end. The verb carries NO cause fields and NO
 * merged count — `merged_count` is stamped by endRun (#4700 window merge
 * events; #4343 auto-merge-action count only as the unstamped-row fallback).
 */
export const RunTallyBodySchema = z
  .looseObject({
    run_id: z.string().trim().min(1, { message: "run_id must be a non-empty string" }),
    cumulative_tokens: z
      .number({ message: "cumulative_tokens must be a number" })
      .int({ message: "cumulative_tokens must be an integer" })
      .nonnegative({ message: "cumulative_tokens must be >= 0" }),
    ended_epoch: z.number().optional(),
  });

export type RunTallyBody = z.infer<typeof RunTallyBodySchema>;

// ---------------------------------------------------------------------------
// Turn — POST /api/autopilot/turn
// ---------------------------------------------------------------------------

/**
 * A single turn action. The runtime accepts any shape with a `type`
 * field; the orchestrator only inspects `type === "dispatch"` (to
 * count dispatches and join cycle outcomes). All other fields pass
 * through and are surfaced in the dashboard's turn timeline verbatim.
 */
const TurnActionSchema = z
  .looseObject({
    type: z.string().optional(),
  });

export const TurnBodySchema = z
  .looseObject({
    run_id: z.string().trim().min(1, { message: "run_id must be a non-empty string" }),
    turn_n: z.number({ message: "turn_n must be a number" }).int().nonnegative(),
    epoch: z.number().optional(),
    actions: z.array(TurnActionSchema).optional(),
    reasons: z.array(z.string()).optional(),
    slots_snapshot: z.record(z.string(), z.unknown()).optional(),
    signals_snapshot: z.record(z.string(), z.unknown()).optional(),
    tokens_after: z.number().optional(),
    idle_turns: z.number().optional(),
    // Issue #4635 (ADR-0034 §9.2, PR #4617) — the per-turn decision surface
    // heartbeat.py forwards from decide.py's plan: `decisions` is the folded
    // {class: {outcome, reason}} map from plan.events' dispatch_decision
    // entries; `burned_classes` / `usage_shed` are string lists (state-sourced
    // / plan.debug-sourced); `usage_allow` is false on a turn the global usage
    // gate blocked. Deliberately `z.unknown().optional()` — NOT a strict
    // shape: a malformed observability field must never 400 the whole turn
    // row (the row feeds the run tallies: turns, dispatches,
    // cumulative_tokens). recordTurn sanitises + logs instead (INV-2 of the
    // issue-4635 design concept; a future decide.py outcome value passes
    // through un-enum-checked). heartbeat OMITS decisions/usage_shed/
    // usage_allow entirely on a stale or empty plan — absence = no
    // information, never {} / true.
    decisions: z.unknown().optional(),
    burned_classes: z.unknown().optional(),
    usage_shed: z.unknown().optional(),
    usage_allow: z.unknown().optional(),
    // Issue #5324 (ADR-0047 Decision 9) — the per-turn mirror of the Run
    // Ledger's parent_exceptions rows (turn_n and turn_n-1) that heartbeat.py
    // forwards. `z.unknown()` for the same reason as above: recordTurn
    // sanitises and logs, a malformed field never 400s the turn row.
    parent_exceptions: z.unknown().optional(),
  });

export type TurnBody = z.infer<typeof TurnBodySchema>;

// ---------------------------------------------------------------------------
// Operator-control-flag schemas (emergency-brake + autopilot-pause) were
// extracted to the focused `src/autopilot/control-schemas.ts` leaf (issue
// #3410): they are strict-object, stable, operator-only toggle surfaces whose
// sole consumer is `src/api/autopilot-control.ts` — a different volatility axis
// from the loose lifecycle schemas that remain here. Import
// EmergencyBrakeBodySchema / AutopilotPauseBodySchema from there, not here.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Reflection record — POST /api/autopilot/reflection-record (issue #1119)
// ---------------------------------------------------------------------------

/**
 * Reap-side reflection-record body — the WRITE-gap fix for the severed
 * episodic-reflection learning loop (issue #1119, Slice 1).
 *
 * The reflection PRODUCERS (`recordAnchorReflection`/`recordReflection`) lost
 * their only live caller when #710 deleted the in-process planner; the
 * CONSUMERS stayed live but read an always-empty store (the #841
 * `GET /api/reflections?anchor=` injection path, `loadAnchorReflectionsRaw` in
 * anchor scoring, retro-bundle's `readAnchorReflections`). This endpoint
 * re-wires a producer onto the autopilot reap path: when a dispatch
 * terminalises on a NON-MERGED outcome, `scripts/autopilot/reap.py` POSTs the
 * classified failure here so the next attempt's pull is non-empty — restoring
 * the #193 retry-correctness invariant.
 *
 * STRICT (per the "For NEW endpoints, follow queue.ts's strict pattern" note
 * at the top of this file): an unknown field is a caller bug we want surfaced.
 * The shape mirrors `recordAnchorReflection`'s opts:
 *
 *   anchorRef  — the anchor reference (issue ref, e.g. "issue-1119"); the
 *                reflection store keys on this. REQUIRED, non-empty.
 *   taskTitle  — the human task title carried in the dispatch envelope.
 *   outcome    — the classified self-heal pattern ID (no-diff /
 *                verification-failure / scope-violation / ...). REQUIRED,
 *                non-empty: a reflection is a prior-FAILURE narrative, so the
 *                failure category must be present.
 *   reason     — the cue/note digest (the stderr-line / stage tag the wrapper
 *                captured). REQUIRED, non-empty.
 *   cycleId    — the autopilot task_id; OPTIONAL. Drives the producer's
 *                per-record dedup (re-invocation for the same reaped dispatch
 *                converges harmlessly). Defaults server-side when absent.
 *   scopeFiles — OPTIONAL `## Files in scope` paths, for the #326 by-file
 *                secondary index so retries on a DIFFERENT anchor that touched
 *                the same files also surface this narrative.
 */
export const ReflectionRecordBodySchema = z
  .strictObject({
    anchorRef: z.string().trim().min(1, { message: "anchorRef must be a non-empty string" }),
    taskTitle: z.string().optional(),
    outcome: z.string().trim().min(1, { message: "outcome must be a non-empty string" }),
    reason: z.string().trim().min(1, { message: "reason must be a non-empty string" }),
    cycleId: z.string().trim().min(1).optional(),
    scopeFiles: z.array(z.string()).optional(),
    /** Optional `owner/name` repo handle (ADR-0048 Decision 9); absent = the Orchestrator repo. */
    repo: RepoHandleSchema.optional(),
  });

export type ReflectionRecordBody = z.infer<typeof ReflectionRecordBodySchema>;
