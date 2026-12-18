/**
 * board-labels — the orchestrator board-label vocabulary + staleness windows,
 * defined ONCE as a pure cross-cutting leaf (issue #3484).
 *
 * This module holds the orchestrator's triage/dispatch label literals
 * ({@link ORCH_BOARD_LABELS}) and the two board-staleness windows
 * ({@link STALE_IN_PROGRESS_SECONDS} / {@link STALE_BLOCKED_SECONDS}). It is a
 * pure DATA leaf — no I/O, no Express, no decisions — so any consumer (the
 * `src/api/autopilot-board.ts` HTTP router, the `src/target-board-labels.ts`
 * vocabulary leaf, or a test) imports the constant WITHOUT dragging in the HTTP
 * layer.
 *
 * # Why a standalone leaf (issue #3484)
 *
 * These constants previously lived inside `src/api/autopilot-board.ts`, an HTTP
 * router module that imports Express and owns a `Router` instance. That forced
 * the pure `src/target-board-labels.ts` vocabulary leaf to import
 * `ORCH_BOARD_LABELS` *upward* from an HTTP controller — the only backward
 * group-boundary import in the codebase. A pure constant should flow from a leaf
 * to its consumers, not from a controller to a leaf. This leaf restores that
 * direction: the vocabulary lives at leaf depth (mirroring other cross-cutting
 * pure leaves like `src/settled-fold.ts`), and both the router and the Target
 * vocabulary leaf depend on it downward.
 */

/**
 * The triage/dispatch label literals the autopilot board projection counts.
 * Each maps a response field to the GitHub label name it counts. This is the
 * SINGLE place the bash `--jq` bucketing used to re-spell; a label rename is
 * now a one-line edit here, not a parallel edit in the Turn Snapshot.
 *
 * NOTE: this is the orchestrator's triage vocabulary (see
 * `docs/agents/triage-labels.md`), distinct from the Dispatch-Class Taxonomy
 * Module's provenance vocabulary (`PROVENANCE_LABELS` in
 * `src/taxonomy/classes.ts`) which buckets issues by *which filing pipeline
 * produced them*, not by *board state*.
 */
export const ORCH_BOARD_LABELS = {
  needs_qa: "needs-qa",
  ready_for_agent: "ready-for-agent",
  needs_triage: "needs-triage",
  needs_research: "needs-research",
  in_progress: "in-progress",
  blocked: "blocked",
  // The remaining lifecycle states (ADR-0047 Decision 2, issue #5312). Together
  // with the keys above they cover `OPEN_STATES` from `src/lifecycle` exactly;
  // `test/lifecycle-vocabulary-drift.test.mts` pins that. Non-counted keys: no
  // board-state bucket reads these yet.
  needs_info: "needs-info",
  hitl_grill: "hitl-grill",
  needs_tickets: "needs-tickets",
  needs_dev_resume: "needs-dev-resume",
  qa_passed: "qa-passed",
  ready_for_human: "ready-for-human",
  parked: "parked",
  // `target-backlog` is the routing label for Target work (code in
  // hydra-betting), NOT an orchestrator board state. It excludes an issue from
  // the orch `ready_for_agent` count so a Target-scope issue that also carries
  // `ready-for-agent` (e.g. #2701) is not counted as orch-pipeline work and
  // does not drive an orchestrator-scope grill / dispatch (issue #2704).
  target_backlog: "target-backlog",
  // `glm-eligible` is the ISSUE-side eligibility label for the GLM dev-drainer
  // worker lane (ADR-0032, issue #3687). An issue carries it when it is a
  // designed, shallow, in-fence `dev_orch` item the drainer may author. It
  // excludes the issue from the orch `ready_for_agent` count for exactly the
  // same reason `target-backlog` does: that count is the *Opus `dev_orch`
  // authoring* pool, and a glm-eligible issue is authored by the drainer on
  // z.ai's independent quota — counting it would drive a duplicate
  // orchestrator-scope dispatch onto work the drainer already owns.
  // `design_concept_orch` stays active on glm-eligible issues (the brain
  // designs, GLM authors — ADR-0032 Decision 1), so this is a `dev_orch`
  // authoring-count exclusion only.
  //
  // Its PR-side sibling `glm-authored` is deliberately NOT in this vocabulary:
  // ADR-0032 invariant 9 keeps the two label spaces distinct
  // (`glm-eligible` ↔ issues/`ready-for-agent`, `glm-authored` ↔
  // PRs/`active_dev_orch`), and this leaf is the *board-state* (issue) label
  // set. `glm-authored` is consumed by the `active_dev_orch` PR collector in
  // the Turn Snapshot picks collector (`src/autopilot/turn-snapshot/picks.ts`).
  glm_eligible: "glm-eligible",
  // `glm-withhold` is the sticky opt-out marker for the GLM dev-drainer worker
  // lane (ADR-0032, issue #3755). Where `glm-eligible` says "the drainer may
  // author this", `glm-withhold` says the OPPOSITE for one specific issue: "the
  // brain judges this single issue genuinely needs frontier capability — skip
  // it even though it looks glm-eligible." That is #3665's withhold clause (b),
  // "any single issue the brain judges genuinely needs frontier capability",
  // which a mechanical eligibility sweep cannot evaluate and so must read off a
  // label instead.
  //
  // It is STICKY for idempotency: hand-removing `glm-eligible` from an issue
  // does NOT withhold it, because the sweep re-adds the label on its next tick.
  // Only a separate marker the sweep reads and skips actually withholds — hence
  // a distinct `glm-withhold` label rather than the absence of `glm-eligible`.
  // It follows the `design-concept-exempt` naming shape (an `-exempt`/`-withhold`
  // opt-out alongside its opt-in sibling) already in the label vocabulary.
  //
  // This is NOT a safety boundary. `preflightBeforePr` in
  // `src/glm/drainer-runner.ts` already hard-blocks Verifier-Core and T4 on the
  // actual diff, which #3665 itself called the real fence. `glm-withhold` is an
  // efficiency and judgment hook that avoids spending a GLM run on an issue
  // known up front to need frontier capability. It is read (and skipped over)
  // by the eligibility sweep chore, NOT by this board-state projection — so,
  // unlike `glm-eligible`, it is not wired into the `ready_for_agent` exclusion
  // in `src/autopilot/board-state.ts` (that wiring is the sweep's follow-on,
  // out of scope of #3755).
  glm_withhold: "glm-withhold",
  // `glm-ab-control` (issue #4124, parent epic #4123) is a SIBLING of
  // `glm-withhold`, not a reuse of it: its ROUTING is deliberately identical
  // (skip the drainer, route to the Opus `dev_orch` lane) but its MEANING is
  // different. `glm-withhold` marks "the brain judges this single issue
  // genuinely needs frontier capability" (ADR-0032 withhold clause (b)) — a
  // population that is systematically harder than average. `glm-ab-control`
  // marks "a future randomiser (slice beta, out of scope here) assigned this
  // issue to the Claude control arm of a GLM-vs-Opus A/B measurement" — a
  // population that should be representative, not capability-fenced. Placing
  // A/B controls under `glm-withhold` would contaminate the control arm with
  // hard issues and bias the comparison in GLM's favour, and would collapse
  // two distinct reasons ("randomiser said so" vs "GLM can't do this") into
  // one indistinguishable signal. Hence a distinct label with the same
  // routing effect. This slice (alpha) wires the label + routing parity only
  // — no randomisation, no measurement.
  //
  // The label itself was never created on the real repo until issue #4363
  // (#4124 shipped the coin flip that writes it, but not the label), so every
  // control-arm write failed hourly with `'glm-ab-control' not found`. Created
  // as a one-shot operational step in #4363's fixing PR via:
  //   gh label create glm-ab-control --repo gaberoo322/hydra --color 1D76DB \
  //     --description "ADR-0032 (#4124): A/B control-arm marker, assigned by
  //     the randomiser (not a capability judgment)" --force
  // (the description above is truncated to fit GitHub's 100-char label-
  // description limit — see the created label for the exact string). This
  // colour/description pairing is the source of truth: `src/github/labels.ts`
  // (issue #4363) only ever READS the inventory to confirm this label exists;
  // nothing under `src/` re-creates or edits it.
  glm_ab_control: "glm-ab-control",
  // `cleanup-scan` and `needs-design-concept` (issue #4684, ADR-0040 Decision
  // 4) are NON-COUNTED keys, same precedent as `glm_withhold` /
  // `glm_ab_control`: no board-state bucket counts them. They live here so the
  // pure GLM eligibility predicate (`src/glm/eligibility.ts`) reads every label
  // name from this one leaf. `cleanup-scan` marks a mechanical, self-checking
  // dead-code removal (grill-exempt, #1230); `needs-design-concept` is the
  // explicit opt-in that forces a grill even on a T1-stamped issue (#1088).
  // Nothing spreads or iterates ORCH_BOARD_LABELS, so adding keys changes no
  // count. (Do not import the Target vocabulary's `cleanup_scan` for orch
  // predicates — `src/target-board-labels.ts` is a different domain.)
  cleanup_scan: "cleanup-scan",
  needs_design_concept: "needs-design-concept",
} as const;

/**
 * Prefix of the flag label an Orchestrator issue carries when it was filed from
 * Target work (ADR-0048 D8): `from-target:<id>`. One home — build the label with
 * {@link fromTargetLabel}, never by string concatenation. Documented in
 * `docs/agents/triage-labels.md`.
 */
export const FROM_TARGET_LABEL_PREFIX = "from-target:";

/** The `from-target:<id>` flag label for a Target id. */
export function fromTargetLabel(targetId: string): string {
  return `${FROM_TARGET_LABEL_PREFIX}${targetId}`;
}

/**
 * Staleness windows (seconds) — preserved verbatim from the retired collect-state.sh:
 * an `in-progress` issue untouched for 90 min, or a `blocked` issue untouched
 * for 12 h, is "stale" and listed by number so the autopilot can re-route it.
 */
export const STALE_IN_PROGRESS_SECONDS = 5400; // 90 min
export const STALE_BLOCKED_SECONDS = 43200; // 12 h
