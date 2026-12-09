/**
 * Regression tests for `scripts/autopilot/decide.py` — the L2 decision
 * brain (issue #426).
 *
 * decide() is a pure function: input is `(state, candidates, events)`,
 * output is a JSON `Plan` object containing a typed action list. The
 * autopilot model executes each action via the right tool. The function's
 * job is to pick the right actions for the current world state.
 *
 * We exercise decide.py through its `decide` CLI subcommand
 * (`python3 decide.py decide <state> <candidates> <events>`) so the tests
 * also pin the JSON wire contract — that's what the playbook prose
 * consumes. Each test writes the three input JSON files to a tempdir,
 * runs the script, and asserts on the parsed Plan.
 *
 * The tests are grouped by what the AC of #426 calls out:
 *
 *   1. Pipeline-protected dispatch (qa_orch / dev_orch / research_orch / ...)
 *   2. Confidence threshold + research force-dispatch
 *   3. Option C merge policy (T1-T4 monotonic ladder, mechanical carve-out, scope-justif)
 *   4. Scope filter (exclusion mask, INV-008)
 *   5. Completion reap + INV-006 ordering
 *   6. Termination (budget / wall-clock / idle / failure backstop)
 *   7. Signal classes (cooldowns + presence)
 *   8. Idle fallback / heartbeat wait
 *
 * The test count is intentionally generous (~50) — each is a single
 * pinned behaviour, easier to triage than one fat assertion.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { turnSnapshot, withTurnSnapshot } from "./_helpers/turn-snapshot-state.mts";
import { seedRelaunchedState } from "./_helpers/relaunch-seed.mts";
import { DECIDE, ledgerState, makeTmp, runDecide, runDecideOnFiles, spawnDecideOnFiles, decideSpawn, writeDecideInputs, type LedgerOverrides, type Tmp } from "./_helpers/decide-harness.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPTS = join(REPO_ROOT, "scripts", "autopilot");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function actionTypes(plan: any): string[] {
  return (plan.actions ?? []).map((a: any) => a.type);
}

function findAction(plan: any, predicate: (a: any) => boolean): any | undefined {
  return (plan.actions ?? []).find(predicate);
}

describe("decide harness — ledger-seeded state", () => {
  test("an override naming a field the Run Ledger does not declare throws", () => {
    assert.throws(() => ledgerState({ not_a_ledger_field: 1 }), /not a Run Ledger field or limit/);
  });

  test("the state comes from the run_ledger.py seed, not a hand-written literal", () => {
    const state = ledgerState();
    assert.equal(state.limits.schema_version, 2);
    assert.equal(typeof state.run_id, "string");
  });
});

describe("one home for the decide test harness (epic #5800)", () => {
  // Assembled from fragments so this file never matches its own scan.
  const NAMES = ["base" + "State", "run" + "Decide"].join("|");
  const FN = "func" + "tion";
  const PATTERNS = [
    new RegExp(`(async\\s+)?${FN}\\s*\\*?\\s*(${NAMES})\\b`),
    new RegExp(`(const|let|var)\\s+(${NAMES})\\s*[=:]`),
  ];
  const declares = (src: string): boolean => src.split("\n").some((line) => PATTERNS.some((re) => re.test(line)));

  test("no test file outside test/_helpers declares its own baseState or runDecide", () => {
    const dir = join(REPO_ROOT, "test");
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith(".test.mts"))
      .filter((f) => declares(readFileSync(join(dir, f), "utf-8")))
      .sort();
    assert.deepEqual(offenders, []);
  });

  test("the declaration patterns match declarations and not calls or imports", () => {
    const decl = (name: string) => `${FN} ${name}(state) {`;
    const constDecl = (name: string) => `const ${name} = (state) => state;`;
    assert.ok(declares(decl("base" + "State")));
    assert.ok(declares(decl("run" + "Decide")));
    assert.ok(declares(constDecl("run" + "Decide")));
    assert.ok(declares(`async ${decl("run" + "Decide")}`));
    assert.ok(!declares("const plan = run" + "Decide(state);"));
    assert.ok(!declares("import { run" + "Decide } from \"./_helpers/decide-harness.mts\";"));
  });
});

// ---------------------------------------------------------------------------
// 1. Pipeline-protected dispatch
// ---------------------------------------------------------------------------

describe("decide.py — pipeline dispatch (issue #426 AC: 6-slot pipeline)", () => {
  // ISSUE #458: dev_orch no longer reads /api/anchor/candidates — it fires
  // on the `orch_work_available` signal, which the playbook turn sets when
  // the Turn Snapshot reports `ready_for_agent > 0` on the orchestrator GH
  // board. hydra-dev picks its own issue from `gh issue list`.
  test("dispatches dev_orch when slot free and orch_work_available signal set (#458)", () => {
    const state = ledgerState({ signals: { orch_work_available: true } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.ok(dispatch, "expected a dev_orch dispatch action on orch_work_available");
    assert.equal(dispatch.skill, "hydra-dev");
    // dev_orch no longer carries a target-side anchor (#458 was specifically
    // about NOT routing target candidates through dev_orch).
    assert.equal(dispatch.intent.kind, "Fresh");
    assert.equal(dispatch.intent.anchor, undefined,
      "dev_orch must not receive an anchor from /api/anchor/candidates (#458)");
  });

  test("does NOT dispatch dev_orch when orch_work_available signal is absent (#458)", () => {
    const state = ledgerState();  // no signals
    // Even a high-scoring target candidate must NOT trigger dev_orch — the
    // exact misroute symptom that motivated #458.
    const cands = { candidates: [{ issue: 267, anchorRef: "item-267", score: 0.85 }], research_recommended: false };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.equal(dispatch, undefined,
      "target-product candidate must NOT trigger dev_orch (#458 — was causing hydra-dev misroute escalations)");
  });

  test("does NOT dispatch dev_orch when slot is busy", () => {
    const state = ledgerState({
      slots: {
        dev_orch: { skill: "hydra-dev", started: "t0", partial_tokens: 50_000 },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
      },
      signals: { orch_work_available: true },
    });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.equal(dispatch, undefined, "busy slot must not receive a new dispatch (INV-002)");
  });

  test("dispatches qa_orch when needs_qa_orch signal present", () => {
    const state = ledgerState({ signals: { needs_qa_orch: true } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "qa_orch");
    assert.ok(dispatch, "needs_qa_orch must trigger qa_orch dispatch");
    assert.equal(dispatch.skill, "hydra-qa");
  });

  // Issue #3829 / #5318: an issue that repeatably cannot reach a QA verdict
  // used to be capped by a per-run counter in state.json. The cap is now the
  // lifecycle seam's qa-stall cap, which PARKS the issue; the selector
  // just drops parked numbers from the lane (dedicated coverage in
  // test/decide-guards.test.mts).
  test("qa_orch (#5318): a PARKED head drops out of the lane even though needs_qa_orch stays true", () => {
    const state = ledgerState({
      signals: { needs_qa_orch: true, needs_qa_numbers: "3841", orch_parked_issues: [3841] },
    });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "qa_orch");
    assert.equal(
      dispatch,
      undefined,
      "a parked head issue must not be re-dispatched, even though the coarse needs_qa_orch boolean is still true",
    );
  });

  test("dispatches qa_target when needs_qa_target signal present", () => {
    const state = ledgerState({ signals: { needs_qa_target: true } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "qa_target");
    assert.ok(dispatch);
    assert.deepEqual(dispatch.intent, { kind: "TargetReviewSelfSelect" });
    assert.equal("prompt_args" in dispatch, false);
  });

  test("dispatches qa_target with the Target PR ref AND head in the TargetReviewPr intent (#5383)", () => {
    const url = "https://github.com/o/t/pull/9";
    const state = ledgerState({ signals: { needs_qa_target: true, target_needs_qa_pr_ref: url, target_needs_qa_pr_head: "feature/x" } });
    const dispatch = findAction(runDecide(state, null), (a) => a.type === "dispatch" && a.slot === "qa_target");
    assert.deepEqual(dispatch.intent, { kind: "TargetReviewPr", pr_ref: url, head: "feature/x" });
    const noHead = ledgerState({ signals: { needs_qa_target: true, target_needs_qa_pr_ref: url } });
    const d2 = findAction(runDecide(noHead, null), (a) => a.type === "dispatch" && a.slot === "qa_target");
    assert.deepEqual(d2.intent, { kind: "TargetReviewPr", pr_ref: url });
  });

  test("dispatches dev_target on target_board_work_available signal", () => {
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch);
    assert.equal(dispatch.skill, "hydra-target-build");
  });

  test("target_research_due alone dispatches NOTHING — the legacy reader is gone (#4607)", () => {
    // #4607: the `target_research_due` read had no producer (the retired
    // Redis substrate, ADR-0031) — research_target's live trigger is the
    // produced `target_board_research_due` mirror, pinned in
    // test/decide-signal-classes.test.mts's target-board-dispatch block.
    // REMOVAL-ORDERING (CLAUDE.md): this case asserted the removed read
    // ("dispatches research_target on target_research_due") and was flipped
    // to assert the new invariant BEFORE the reader was deleted.
    const state = ledgerState({ signals: { target_research_due: true } });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target"),
      undefined,
      "the producerless target_research_due read is deleted — only target_board_research_due fires research_target (#4607)",
    );
  });
});

// ---------------------------------------------------------------------------
// 1a. design_concept_orch fires on orch_pending_grill_anchor ALONE — no
//     orch_work_available precondition (issue #3870)
// ---------------------------------------------------------------------------

describe("decide.py — design_concept_orch anchor-only trigger (#3870)", () => {
  // ISSUE #3870 regression: `orch_work_available` (dev_orch's authoring-pool
  // signal) used to gate `design_concept_orch` too. Under a live GLM
  // dev-drainer partition, `orch_work_available` excludes `glm-eligible`
  // issues from its count (#3754), so it could be ABSENT even though a
  // glm-eligible anchor genuinely needed a design concept — the anchor sat
  // unfired (observed: `orch_pending_grill_anchor=issue-3785` across turns
  // 2-3 of run 2bcba309). This test MUST FAIL against unmodified decide.py
  // (i.e. before this fix, with the precondition still in place).
  test("dispatches design_concept_orch on orch_pending_grill_anchor alone, with orch_work_available ABSENT (#3870)", () => {
    const state = ledgerState({ signals: { orch_pending_grill_anchor: "issue-3785" } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "design_concept_orch");
    assert.ok(
      dispatch,
      "design_concept_orch must fire on orch_pending_grill_anchor alone, even with orch_work_available absent (#3870 — the GLM-partition starvation bug)",
    );
    assert.equal(dispatch.skill, "hydra-grill");
    assert.deepEqual(dispatch.intent, { kind: "Grill", anchor: "issue-3785" });
    assert.equal("prompt_args" in dispatch, false, "typed intent replaces prompt_args (#5384)");
    assert.equal(dispatch.anchor, "issue-3785", "top-level anchor projection kept for dashboard/retro joins");
  });

  // The fix removes a redundant precondition; it must not make the selector
  // fire unconditionally. An empty/absent anchor still yields no dispatch,
  // regardless of orch_work_available.
  test("does NOT dispatch design_concept_orch when orch_pending_grill_anchor is absent, regardless of orch_work_available (#3870)", () => {
    const withSignal = ledgerState({ signals: { orch_work_available: true } });
    const planWith = runDecide(withSignal, null);
    assert.equal(
      findAction(planWith, (a) => a.type === "dispatch" && a.slot === "design_concept_orch"),
      undefined,
      "orch_work_available alone must not trigger design_concept_orch — the anchor is the only trigger",
    );

    const noneAnchor = ledgerState({
      signals: { orch_work_available: true, orch_pending_grill_anchor: "none" },
    });
    const planNone = runDecide(noneAnchor, null);
    assert.equal(
      findAction(planNone, (a) => a.type === "dispatch" && a.slot === "design_concept_orch"),
      undefined,
      "literal 'none' anchor must normalise to no dispatch",
    );

    const nothing = ledgerState();
    const planNothing = runDecide(nothing, null);
    assert.equal(
      findAction(planNothing, (a) => a.type === "dispatch" && a.slot === "design_concept_orch"),
      undefined,
      "an empty board (no signals at all) must not dispatch design_concept_orch",
    );
  });

  // dev_orch's own `orch_work_available` precondition (a textually distinct
  // gate in the `cls == "dev_orch"` branch) is explicitly UNCHANGED by this
  // fix — pinned here, separately from the design_concept_orch assertions
  // above, so a future edit cannot let the two gates drift back together.
  test("dev_orch's own orch_work_available gate is unaffected by the design_concept_orch fix (#3870)", () => {
    // orch_pending_grill_anchor present but orch_work_available absent:
    // design_concept_orch fires (per the fix above), dev_orch must still
    // yield — its gate is untouched.
    const state = ledgerState({ signals: { orch_pending_grill_anchor: "issue-3785" } });
    const plan = runDecide(state, null);
    const devDispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.equal(
      devDispatch,
      undefined,
      "dev_orch must still yield when orch_work_available is absent, even though design_concept_orch now fires on the anchor alone (#3870 must not leak across classes)",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Retired candidate-feed no longer forces research_target (#3832)
// ---------------------------------------------------------------------------

describe("decide.py — retired candidate-feed no longer forces research_target (#3832)", () => {
  // ISSUE #3832: /api/anchor/candidates was RETIRED in #3455, so
  // the Turn Snapshot now produces no candidate payload at all.
  // research_recommended()'s fail-open default (None payload → True) then
  // forced research_target on EVERY turn until the INV-010 daily cap tripped
  // — self-refuting churn (~181k tokens/cycle) that immediately re-fired on
  // completion and masked the live target_board_research_due signal. The
  // candidate-feed forced-research branch was removed from the research_target
  // selector; after #4607 only ONE board-derived trigger remains
  // (target_board_research_due — pinned in test/decide-signal-classes
  // .test.mts's target-board-dispatch block; the producerless
  // target_research_due reader was deleted by #4607).
  //
  // REMOVAL-ORDERING (CLAUDE.md): every case below previously asserted a
  // candidate-feed FORCED dispatch and was rewritten to assert its absence,
  // then watched go red against unchanged code before the branch was removed.
  //
  // The INV-010 machinery (_research_force_allowed / _research_force_stamp /
  // RESEARCH_FORCE_DAILY_CAP) is intentionally RETAINED in decide.py even
  // though it is now caller-less from this selector — its removal is
  // Verifier-Core-adjacent and out of scope for #3832.
  test("empty candidates no longer forces research_target (#3832)", () => {
    const state = ledgerState();
    const cands = { candidates: [], research_recommended: true };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(dispatch, undefined,
      "an empty candidate feed must NOT force research_target — the retired-feed branch was removed (#3832)");
  });

  test("research_recommended=true no longer forces research_target even with a strong candidate (#3832)", () => {
    const state = ledgerState();
    // Strong top score (0.9) AND the feed recommends research. Under the old
    // code this forced research_target; the feed is retired, so the flag no
    // longer drives the research_target selector at all.
    const cands = { candidates: [{ issue: 7, anchorRef: "x", score: 0.9 }], research_recommended: true };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(dispatch, undefined,
      "the retired candidate feed must not force research_target regardless of score or the research_recommended flag");
  });

  test("empty candidate-payload object ({}) no longer fails open to forced research_target (#3832)", () => {
    // THE ROOT-CAUSE REPRO: post-#3455 the retired /api/anchor/candidates feed
    // yields a falsy non-None payload (`{}`), which hit research_recommended()'s
    // `if not candidates_payload: return True` fail-open every turn (None is
    // already caught by the selector's `candidates is not None` guard, so the
    // bug is the empty-object shape, not absence). With the branch gone the
    // empty payload is simply not a research trigger.
    const state = ledgerState();
    const plan = runDecide(state, {});
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(dispatch, undefined,
      "an empty candidate-payload object must not fail open to forced research_target (#3832)");
  });

  test("retired-feed trigger stays silent regardless of the daily force counter (#3832)", () => {
    // The INV-010 cap used to gate the forced dispatch; with the trigger gone
    // the counter is moot. An UNDER-cap counter (ledgerState defaults to {})
    // must not resurrect the removed branch.
    const state = ledgerState();
    const cands = { candidates: [], research_recommended: true };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(dispatch, undefined,
      "an under-cap force counter must not force research_target once the candidate-feed branch is removed");
  });

  test("would-have-forced input now persists only the #1769 turn bump (#1666, #3832)", () => {
    // The feed recommends research (would-have-forced + stamped the counter
    // under the old code). The research_target selector now stays silent, so
    // the ONLY state-file mutation is the #1769 single-writer turn bump — in
    // particular research_force_counter is NOT stamped and the in-memory
    // mutations decide() makes (slot_history, failure_log) do NOT ride along.
    const t = makeTmp();
    try {
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(ledgerState())));
      writeFileSync(t.cands, JSON.stringify({ candidates: [], research_recommended: true }));
      writeFileSync(t.events, JSON.stringify([]));
      const before = JSON.parse(readFileSync(t.state, "utf-8"));
      const plan = runDecideOnFiles(t);
      const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
      assert.equal(dispatch, undefined);
      const after = JSON.parse(readFileSync(t.state, "utf-8"));
      delete after.last_dispatch_by_class; // #5323: the decide-owned dispatch record is expected
      assert.deepEqual(
        after,
        { ...before, turn: before.turn + 1 },
        "the persisted state must differ from the input by EXACTLY the turn bump (no force-counter stamp)",
      );
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("low-score candidate does NOT force research_orch (#458)", () => {
    // Inverse guard retained: the candidate-driven force always lived on
    // research_target (post-#458), never research_orch. research_orch fires
    // only on the explicit needs_research signal (next case).
    const state = ledgerState();
    const cands = { candidates: [], research_recommended: true };
    const plan = runDecide(state, cands);
    const research_orch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_orch");
    assert.equal(research_orch, undefined,
      "candidate-driven force must NOT fire research_orch — research_orch is needs_research-gated only");
  });

  test("needs_research signal triggers research_orch with hydra-issue-research", () => {
    const state = ledgerState({
      signals: { needs_research: true, orch_work_available: true },
    });
    const plan = runDecide(state, null);
    // dev_orch should dispatch on orch_work_available, AND research_orch
    // should dispatch on the needs_research signal — they're separate slots.
    const dev = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    const research = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_orch");
    assert.ok(dev);
    assert.ok(research);
    assert.equal(research.skill, "hydra-issue-research");
  });
});

// ---------------------------------------------------------------------------
// 3. Option C merge policy
// ---------------------------------------------------------------------------

describe("decide.py — policy collapse merge policy (#742)", () => {
  function qaEvent(o: { pr: number; tier: number; mechanical?: boolean | string; sj?: boolean; verdict?: string }): any {
    return {
      type: "qa-verdict",
      pr_number: o.pr,
      tier: o.tier,
      mechanical: o.mechanical ?? null,
      has_scope_justification: o.sj ?? false,
      verdict: o.verdict ?? "PASS",
    };
  }

  // After the #742 policy collapse, should_auto_merge() returns only
  // "auto-merge" or "hold". No tier resolves to queue-decision or
  // apply-operator-approved — operator escalation arrives solely via the
  // Deep-QA Remediation Loop (#740), never from tier authority.

  test("Tier 1 -> auto-merge", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 100, tier: 1 })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 100));
  });

  test("Tier 2 -> auto-merge", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 101, tier: 2 })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 101));
  });

  test("Tier 3 without scope-justification -> auto-merge", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 102, tier: 3, sj: false })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 102));
  });

  test("Tier 3 WITH scope-justification -> auto-merge (no tier-triggered queue-decision)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 103, tier: 3, sj: true })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 103));
    assert.equal(findAction(plan, (x) => x.type === "queue-decision" && x.pr_number === 103), undefined);
  });

  // ADR-0020 Slice 2 (#743): the T4 arm flips to auto-merge on PASS, identical
  // in shape to T1/T2/T3. decide.py trusts the verdict and stays pure (it
  // cannot see the Deep-QA PASS marker); the base-ref `deep-qa-gate` required
  // CI check independently enforces the marker and fails closed if absent.
  test("T4 (Verifier Core) PASS -> auto-merge (ADR-0020 flip; CI enforces the marker)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 200, tier: 4, mechanical: true })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 200), "T4 PASS now auto-merges");
  });

  test("T4 (Verifier Core) PASS -> auto-merge regardless of mechanical signal", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 201, tier: 4, mechanical: false })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 201));
  });

  test("T4 (Verifier Core) FAIL -> hold (INV-007 preserved)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 202, tier: 4, verdict: "FAIL" })]);
    assert.equal(findAction(plan, (x) => x.pr_number === 202), undefined, "non-PASS T4 holds — never bad-merged");
  });

  test("T4 (Verifier Core) PENDING -> hold (INV-007 preserved)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 203, tier: 4, verdict: "PENDING" })]);
    assert.equal(findAction(plan, (x) => x.pr_number === 203), undefined);
  });

  test("no tier produces a tier-triggered queue-decision or apply-operator-approved", () => {
    const events = [
      qaEvent({ pr: 400, tier: 1 }),
      qaEvent({ pr: 401, tier: 2 }),
      qaEvent({ pr: 402, tier: 3, sj: true }),
      qaEvent({ pr: 403, tier: 4, mechanical: true }),
      qaEvent({ pr: 404, tier: 4, mechanical: false }),
    ];
    const plan = runDecide(ledgerState(), null, events);
    assert.equal(findAction(plan, (x) => x.type === "queue-decision"), undefined, "policy collapse removed tier-triggered queue-decision");
    assert.equal(findAction(plan, (x) => x.type === "apply-operator-approved"), undefined, "policy collapse removed tier-triggered apply-operator-approved");
  });

  test("QA verdict FAIL -> no merge action", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 300, tier: 1, verdict: "FAIL" })]);
    assert.equal(findAction(plan, (x) => x.pr_number === 300), undefined, "FAIL verdict must not produce any merge action");
  });

  test("QA verdict PENDING -> no merge action (INV-007 guard)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 301, tier: 2, verdict: "PENDING" })]);
    assert.equal(findAction(plan, (x) => x.pr_number === 301), undefined);
  });
});

// ---------------------------------------------------------------------------
// 3b. Emergency brake (issue #744)
//
// The operator-only emergency brake overrides the ADR-0015 depth-gated
// verdict at the decide() auto-merge sweep call site (NOT inside
// should_auto_merge). When engaged: ZERO auto-merge actions + exactly ONE
// route-prs-to-review action. When disengaged/absent (default-off): behaviour
// is byte-identical to the depth-gated sweep. decide() never reads/writes the
// brake from Redis — it arrives as the read-only `state.emergency_brake`
// field, and there is no engage/disengage action type (operator-only).
// ---------------------------------------------------------------------------

describe("decide.py — emergency brake (#744)", () => {
  function qaEvent(o: { pr: number; tier: number; verdict?: string }): any {
    return {
      type: "qa-verdict",
      pr_number: o.pr,
      tier: o.tier,
      mechanical: null,
      has_scope_justification: false,
      verdict: o.verdict ?? "PASS",
    };
  }
  function withBrake(engaged: boolean): any {
    const s = ledgerState();
    s.emergency_brake = { engaged };
    return s;
  }

  test("engaged + qa-verdict PASS -> NO auto-merge, exactly one route-prs-to-review", () => {
    const plan = runDecide(withBrake(true), null, [qaEvent({ pr: 100, tier: 1 })]);
    assert.equal(
      findAction(plan, (x) => x.type === "auto-merge"),
      undefined,
      "brake engaged must suppress ALL auto-merge regardless of tier/verdict",
    );
    const routes = (plan.actions ?? []).filter((a: any) => a.type === "route-prs-to-review");
    assert.equal(routes.length, 1, "exactly one route-prs-to-review action when engaged");
  });

  test("engaged overrides EVERY mergeable tier (T1/T2/T3) in one tick", () => {
    const plan = runDecide(withBrake(true), null, [
      qaEvent({ pr: 1, tier: 1 }),
      qaEvent({ pr: 2, tier: 2 }),
      qaEvent({ pr: 3, tier: 3 }),
    ]);
    assert.equal(findAction(plan, (x) => x.type === "auto-merge"), undefined);
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "route-prs-to-review").length, 1,
      "still exactly one route action even with multiple PASS verdicts");
  });

  test("disengaged (explicit) -> normal depth-gated auto-merge (regression guard)", () => {
    const plan = runDecide(withBrake(false), null, [qaEvent({ pr: 100, tier: 1 })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 100),
      "default-off: T1 PASS must still auto-merge");
    assert.equal(findAction(plan, (x) => x.type === "route-prs-to-review"), undefined,
      "no route action when disengaged");
  });

  test("absent emergency_brake field -> default-off, normal auto-merge (back-compat)", () => {
    // ledgerState() has no emergency_brake key at all (pre-#744 state.json).
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 102, tier: 3 })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 102));
    assert.equal(findAction(plan, (x) => x.type === "route-prs-to-review"), undefined);
  });

  test("malformed emergency_brake -> fail-safe to disengaged (auto-merge proceeds)", () => {
    const s = ledgerState();
    s.emergency_brake = "ENGAGED";  // wrong type — must NOT be treated as engaged
    const plan = runDecide(s, null, [qaEvent({ pr: 103, tier: 1 })]);
    assert.ok(findAction(plan, (x) => x.type === "auto-merge" && x.pr_number === 103),
      "a non-dict brake field must fail safe to disengaged, never wedge auto-merge off");
  });

  test("engaged suppresses a T4 PASS auto-merge (brake overrides the ADR-0020 flip)", () => {
    // Post-#743 a T4 PASS auto-merges (decide.py flip). The emergency brake
    // must still suppress it: the brake is the operator override that beats
    // the depth-gated verdict at the sweep call site, for every tier incl. T4.
    const plan = runDecide(withBrake(true), null, [qaEvent({ pr: 200, tier: 4 })]);
    assert.equal(findAction(plan, (x) => x.type === "auto-merge"), undefined);
  });

  test("decide() emits NO brake-write action under any input (operator-only structural guarantee)", () => {
    // There is no engage/disengage action type. Exercise both engaged and
    // disengaged paths and confirm no action mutates the brake.
    for (const engaged of [true, false]) {
      const plan = runDecide(withBrake(engaged), null, [qaEvent({ pr: 1, tier: 1 })]);
      for (const a of plan.actions ?? []) {
        assert.notEqual(a.type, "engage-brake");
        assert.notEqual(a.type, "disengage-brake");
        assert.notEqual(a.type, "set-emergency-brake");
        // The only brake-related action is the read-and-route one.
        if (String(a.type).includes("brake")) {
          assert.fail(`decide() emitted an unexpected brake action: ${a.type}`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Scope filter (exclusion mask, INV-008)
// ---------------------------------------------------------------------------

describe("decide.py — scope filter exclusion mask (INV-008)", () => {
  test("orch-only scope drops dev_target / research_target / qa_target/sweep_target/discover_target", () => {
    const state = ledgerState({
      scope: "orch-only",
      signals: {
        target_board_work_available: true,
        target_board_research_due: true,
        needs_qa_target: true,
        needs_triage_target: true,
        target_backfill_idle: true,
      },
    });
    const plan = runDecide(state, null);
    const types = (plan.actions ?? []).map((a: any) => a.slot ?? null);
    assert.equal(types.includes("dev_target"), false);
    assert.equal(types.includes("research_target"), false);
    assert.equal(types.includes("qa_target"), false);
    assert.equal(types.includes("sweep_target"), false);
    assert.equal(types.includes("discover_target"), false);
  });

  test("target-only scope drops dev_orch / research_orch / qa_orch/sweep_orch/discover_orch", () => {
    const state = ledgerState({
      scope: "target-only",
      signals: {
        needs_qa_orch: true,
        needs_research: true,
        needs_triage_orch: true,
        orch_backfill_idle: true,
      },
    });
    const cands = { candidates: [{ issue: 1, anchorRef: "x", score: 0.95 }] };
    const plan = runDecide(state, cands);
    const types = (plan.actions ?? []).map((a: any) => a.slot ?? null);
    assert.equal(types.includes("dev_orch"), false);
    assert.equal(types.includes("research_orch"), false);
    assert.equal(types.includes("qa_orch"), false);
    assert.equal(types.includes("sweep_orch"), false);
    assert.equal(types.includes("discover_orch"), false);
  });

  test("health is scope-agnostic — always allowed", () => {
    const state = ledgerState({ scope: "target-only", signals: { health_fail: true } });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, (a) => a.type === "dispatch" && a.slot === "health"));
  });

  test("scope=all is the identity filter", () => {
    const state = ledgerState({
      scope: "all",
      signals: { needs_qa_orch: true, target_board_work_available: true },
    });
    const plan = runDecide(state, null);
    const slots = (plan.actions ?? []).map((a: any) => a.slot);
    assert.ok(slots.includes("qa_orch"));
    assert.ok(slots.includes("dev_target"));
  });
});

// ---------------------------------------------------------------------------
// 5. Completion reap + INV-006 ordering
// ---------------------------------------------------------------------------

describe("decide.py — completion reap ordering (INV-006)", () => {
  test("reap action emitted for completion event", () => {
    const state = ledgerState({
      slots: {
        dev_orch: { skill: "hydra-dev", started: "t0", partial_tokens: 0 },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
      },
    });
    const events = [{
      type: "completion",
      slot: "dev_orch",
      task_id: "task-X",
      total_tokens: 50_000,
      skill: "hydra-dev",
    }];
    const plan = runDecide(state, null, events);
    const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === "task-X");
    assert.ok(reap);
    assert.equal(reap.slot, "dev_orch");
    assert.equal(reap.total_tokens, 50_000);
  });

  test("reap precedes dispatch (INV-006) in the same plan", () => {
    const state = ledgerState({
      slots: {
        dev_orch: { skill: "hydra-dev", started: "t0", partial_tokens: 0 },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
      },
      signals: { needs_qa_orch: true },
    });
    const events = [{ type: "completion", slot: "dev_orch", task_id: "t-1", total_tokens: 10_000, skill: "hydra-dev" }];
    const plan = runDecide(state, null, events);
    const types = actionTypes(plan);
    const firstReap = types.indexOf("reap");
    const firstDispatch = types.indexOf("dispatch");
    assert.ok(firstReap !== -1, "expected at least one reap");
    assert.ok(firstDispatch !== -1, "expected at least one dispatch");
    assert.ok(firstReap < firstDispatch, `reap (${firstReap}) must precede dispatch (${firstDispatch}) per INV-006`);
  });

  // -------------------------------------------------------------------------
  // Signal-class completion reap (issue #432)
  // -------------------------------------------------------------------------
  //
  // Motivating observation (autopilot run 2026-05-15T17:57Z): two
  // signal-driven dispatches (discover_orch task aa6ce268f0b849876 and
  // sweep_orch task a0d9717fb4681215c) ran to completion and emitted
  // task-notifications, but the final state.json showed
  // `cumulative_tokens: 0` and `reaped_task_ids: []`. The reap path was
  // silently skipped for signal-class completions because the playbook /
  // model treated reap as pipeline-only (signal classes have no slot to
  // clear in state.slots, so the mental model was "nothing to reap").
  //
  // decide.py's reap-emission MUST fire for every completion event,
  // regardless of whether the class is one of the 6 PIPELINE_SLOTS or
  // one of the 5 SIGNAL_CLASSES. These tests pin that contract so the
  // bug cannot silently regress when the model is refactored.

  test("ISSUE-432: reap action emitted for discover_orch (signal) completion", () => {
    // Reproduces the failing case from 2026-05-15T17:57Z exactly:
    // a signal-driven dispatch completes and reports tokens. decide.py
    // must emit a reap action so reap.py increments cumulative_tokens
    // and appends the task_id to reaped_task_ids.
    const state = ledgerState();
    const events = [{
      type: "completion",
      slot: "discover_orch",
      task_id: "aa6ce268f0b849876",
      total_tokens: 42_500,
      skill: "hydra-discover",
    }];
    const plan = runDecide(state, null, events);
    const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === "aa6ce268f0b849876");
    assert.ok(reap, "decide.py MUST emit a reap action for signal-class completion (#432)");
    assert.equal(reap.slot, "discover_orch", "reap action must carry the signal class as its slot");
    assert.equal(reap.total_tokens, 42_500);
    assert.equal(reap.skill, "hydra-discover");
  });

  test("ISSUE-432: reap action emitted for sweep_orch (signal) completion", () => {
    // Second motivating task from the same run — pin both, not just one,
    // so a partial regression (e.g. a hardcoded class allowlist) is caught.
    const state = ledgerState();
    const events = [{
      type: "completion",
      slot: "sweep_orch",
      task_id: "a0d9717fb4681215c",
      total_tokens: 18_200,
      skill: "hydra-sweep",
    }];
    const plan = runDecide(state, null, events);
    const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === "a0d9717fb4681215c");
    assert.ok(reap, "decide.py MUST emit a reap action for sweep_orch completion (#432)");
    assert.equal(reap.slot, "sweep_orch");
    assert.equal(reap.total_tokens, 18_200);
  });

  test("ISSUE-432: reap fires for every signal class (parametric)", () => {
    // Parameterised across all 5 signal classes — protects against a
    // future refactor that hardcodes the pipeline subset.
    const SIGNAL_CLASSES = [
      "health", "sweep_orch", "sweep_target", "discover_orch", "discover_target",
    ];
    for (const cls of SIGNAL_CLASSES) {
      const events = [{
        type: "completion",
        slot: cls,
        task_id: `task-${cls}`,
        total_tokens: 1_000,
        skill: "test-skill",
      }];
      const plan = runDecide(ledgerState(), null, events);
      const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === `task-${cls}`);
      assert.ok(reap, `decide.py MUST emit a reap for signal class ${cls!} completion`);
      assert.equal(reap.slot, cls);
    }
  });

  test("ISSUE-432: reap fires when completion event uses `class` field instead of `slot`", () => {
    // decide.py accepts `slot` OR `class` for the class field — pin both
    // wire-formats so a caller emitting `class` (semantically natural for
    // signal classes) doesn't silently lose its completion.
    const events = [{
      type: "completion",
      class: "discover_target",       // ← `class`, not `slot`
      task_id: "task-class-key",
      total_tokens: 5_000,
      skill: "hydra-target-discover",
    }];
    const plan = runDecide(ledgerState(), null, events);
    const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === "task-class-key");
    assert.ok(reap, "decide.py must accept `class` as a synonym of `slot` on completion events");
    assert.equal(reap.slot, "discover_target");
  });

  test("ISSUE-432: pipeline + signal completions in the same tick BOTH produce reap actions", () => {
    // The realistic case during a busy autopilot tick: one pipeline
    // subagent and one signal subagent finish together. Both must reap.
    const state = ledgerState({
      slots: {
        dev_orch: { skill: "hydra-dev", started: "t0", partial_tokens: 0 },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
      },
    });
    const events = [
      { type: "completion", slot: "dev_orch", task_id: "pipe-1", total_tokens: 50_000, skill: "hydra-dev" },
      { type: "completion", slot: "discover_orch", task_id: "sig-1", total_tokens: 30_000, skill: "hydra-discover" },
    ];
    const plan = runDecide(state, null, events);
    const reapPipe = findAction(plan, (a) => a.type === "reap" && a.task_id === "pipe-1");
    const reapSig = findAction(plan, (a) => a.type === "reap" && a.task_id === "sig-1");
    assert.ok(reapPipe, "pipeline completion must produce a reap");
    assert.ok(reapSig, "signal completion in the same tick must ALSO produce a reap");
    assert.equal(reapPipe.slot, "dev_orch");
    assert.equal(reapSig.slot, "discover_orch");
  });

  test("ISSUE-432: signal class in burned_classes is NOT re-dispatched", () => {
    // Latent bug spotted while fixing #432: the signal-class dispatch
    // loop in decide.py didn't check `burned_classes`. After reap.py
    // burns a signal class on a soft-cap trip, the next tick would
    // happily re-dispatch the runaway. This test pins the suppression.
    const state = ledgerState({
      burned_classes: ["discover_orch"],
      signals: { orch_backfill_idle: true },  // would trigger discover_orch (issue #959)
    });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "discover_orch");
    assert.equal(dispatch, undefined, "burned signal class must not be re-dispatched");
  });
});

// ---------------------------------------------------------------------------
// 6. Termination
// ---------------------------------------------------------------------------

describe("decide.py — termination paths", () => {
  test("budget exhausted -> terminate(cause=budget)", () => {
    const state = ledgerState({ cumulative_tokens: 2_000_001 });
    const plan = runDecide(state, null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "budget");
  });

  test("wall_clock exceeded -> terminate(cause=wall_clock)", () => {
    const state = ledgerState({
      started_epoch: Math.floor(Date.now() / 1000) - 100,
      wall_clock_max_sec: 60,
    });
    const plan = runDecide(state, null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "wall_clock");
  });

  // Issue #2429 (ported from the deleted term-check.py twin, #5070): the budget
  // gate is a live `>=` comparison on state.json's cumulative_tokens.
  test("budget: just below the token_budget keeps iterating (#2429)", () => {
    const plan = runDecide(ledgerState({ cumulative_tokens: 1_999_999 }), null);
    assert.equal(findAction(plan, (a) => a.type === "terminate"), undefined);
  });

  test("budget: exactly AT the token_budget terminates (#2429)", () => {
    const plan = runDecide(ledgerState({ cumulative_tokens: 2_000_000 }), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "budget");
  });

  // Issue #5070: the `idle_turns` termination arm was deleted — nothing ever
  // incremented the counter, so it could never fire. A stale value in state.json
  // must NOT terminate; idle ends via the wait-only-turn rule (#1352).
  test("a stale idle_turns counter at the drain threshold does not terminate (#5070)", () => {
    const stale = ledgerState({ idle_drain_turns: 5 });
    stale.idle_turns = 5; // retired counter: no longer a ledger field, set directly
    const plan = runDecide(stale, null);
    const t = findAction(plan, (a) => a.type === "terminate" && a.cause === "idle" && /idle_turns=/.test(String(a.reason)));
    assert.equal(t, undefined);
  });

  test("5 consecutive failures of same pattern -> failure_backstop terminate", () => {
    const state = ledgerState({
      failure_log: Array.from({ length: 5 }, () => ({
        pattern: "verification-failure",
        ts: Date.now() / 1000,
        slot: "dev_orch",
        cue: "tests failed",
      })),
    });
    const plan = runDecide(state, null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "failure_backstop");
    assert.match(t.reason, /verification-failure/);
  });

  test("after terminate is emitted, no other actions follow", () => {
    const state = ledgerState({ cumulative_tokens: 5_000_000 });
    const cands = { candidates: [{ issue: 1, anchorRef: "x", score: 0.9 }] };
    const plan = runDecide(state, cands);
    assert.equal(plan.actions.length, 1, "terminate must be the only action when budget is blown");
    assert.equal(plan.actions[0].type, "terminate");
  });

  // Issue #3787 — periodic session-restart cadence. Full coverage (default
  // value, disabling, custom cadence, budget-priority, occupied-slot
  // behaviour, turn_end) lives in the dedicated
  // test/decide-context-compaction-restart.test.mts; this single case just
  // pins the cause alongside its siblings above for anyone scanning this
  // describe block for "every terminate cause".
  test("periodic-restart cadence reached -> terminate(cause=context_compaction)", () => {
    const state = ledgerState({ context_compaction_turns: 8 });
    (state as any).turn = 7; // CLI bump (#1769) -> 8, a multiple of the cadence.
    const plan = runDecide(state, null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "context_compaction");
  });
});

// ---------------------------------------------------------------------------
// 7. Signal classes (cooldowns)
// ---------------------------------------------------------------------------

describe("decide.py — signal classes with cooldowns", () => {
  test("health fires on health_fail signal", () => {
    const state = ledgerState({ signals: { health_fail: true } });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "health");
    assert.ok(a);
    assert.equal(a.skill, "hydra-doctor");
  });

  test("sweep_orch fires on needs_triage_orch signal when cooled", () => {
    const state = ledgerState({ signals: { needs_triage_orch: true } });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_orch"));
  });

  test("sweep_orch suppressed when recently fired (within cooldown)", () => {
    const now = Math.floor(Date.now() / 1000);
    const state = ledgerState({
      signals: { needs_triage_orch: true },
      signal_last_fired: { health: 0, sweep_orch: now - 60, sweep_target: 0, discover_orch: 0, discover_target: 0 },
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_orch"), undefined,
      "60s ago is within the 900s sweep cooldown");
  });

  // Issue #2426: untriaged-orphans triage backstop. An open issue carrying
  // none of the actionable/lifecycle labels is invisible to both the
  // dev_orch (ready-for-agent) and the needs_triage_orch sweep paths.
  // The Turn Snapshot emits an `untriaged_orphans` count; the playbook maps
  // `untriaged_orphans > 0` → the boolean `untriaged_orphans_orch` signal,
  // which sweep_orch reads as a secondary trigger to route the orphans
  // through hydra-sweep.
  test("sweep_orch fires on untriaged_orphans_orch signal when cooled (#2426)", () => {
    const state = ledgerState({ signals: { untriaged_orphans_orch: true } });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "sweep_orch");
    assert.ok(a, "untriaged_orphans_orch must dispatch a sweep_orch triage pass");
    assert.equal(a.skill, "hydra-sweep");
  });

  test("untriaged_orphans_orch sweep respects the sweep_orch cooldown (#2426)", () => {
    const now = Math.floor(Date.now() / 1000);
    const state = ledgerState({
      signals: { untriaged_orphans_orch: true },
      signal_last_fired: { health: 0, sweep_orch: now - 60, sweep_target: 0, discover_orch: 0, discover_target: 0 },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_orch"),
      undefined,
      "60s ago is within the 900s sweep cooldown — the backstop must not busy-loop",
    );
  });

  test("sweep_orch stays idle with no triage or orphan signal (#2426)", () => {
    const state = ledgerState();  // no signals
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_orch"),
      undefined,
      "no needs_triage_orch and no untriaged_orphans_orch → no sweep dispatch",
    );
  });

  test("discover_target fires on target_backfill_idle when cooled (#4607)", () => {
    // #4607: discover_target's old gate (`target_idle`) had NO producer — the
    // class could never fire. The selector was rewired onto the PRODUCED
    // Target board-empty signal `target_backfill_idle` (the Turn Snapshot's
    // triage==0 && queued==0 && work_queue==0 conjunction, the exact twin of
    // how cleanup_target gates). REMOVAL-ORDERING (CLAUDE.md): this case
    // asserted the dead read ("fires on target_idle") and was flipped before
    // the selector changed.
    const state = ledgerState({ signals: { target_backfill_idle: true } });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, (a) => a.type === "dispatch" && a.slot === "discover_target"));
  });

  test("discover_target does NOT fire on the dead target_idle name (#4607)", () => {
    // The reader is gone: a state still carrying the retired (never-produced)
    // name must not dispatch — one predicate, one emit line (the #959
    // anti-alias-drift stance).
    const state = ledgerState({ signals: { target_idle: true } });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "discover_target"),
      undefined,
      "target_idle is no longer read — target_backfill_idle is discover_target's only gate (#4607)",
    );
  });

  // -------------------------------------------------------------------------
  // Issue #485 (Phase B of /hydra-tool-scout). `scout_orch` is a signal
  // class with a 7-day cooldown. It fires on `scout_walk_due` AND when the
  // orch board isn't saturated (`scout_board_saturated` suppresses it).
  // -------------------------------------------------------------------------

  test("scout_orch fires on scout_walk_due signal (issue #485)", () => {
    const state = ledgerState({ signals: { scout_walk_due: true } });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "scout_orch");
    assert.ok(a, "scout_orch must dispatch on scout_walk_due");
    assert.equal(a.skill, "hydra-tool-scout");
    assert.equal(a.prompt_args.trigger, "calendar",
      "calendar-driven dispatch must pass trigger=calendar to the skill");
  });

  test("scout_orch DOES NOT fire without scout_walk_due signal", () => {
    const state = ledgerState();  // no signals
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      "scout_orch must not dispatch when the calendar isn't due",
    );
  });

  test("scout_orch suppressed when scout_board_saturated is set (issue #485)", () => {
    const state = ledgerState({
      signals: { scout_walk_due: true, scout_board_saturated: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      ">20 open enhancement issues → operator drains queue before more scouts",
    );
  });

  test("scout_orch suppressed when recently fired (within 7d cooldown)", () => {
    const now = Math.floor(Date.now() / 1000);
    const state = ledgerState({
      signals: { scout_walk_due: true },
      // Fired 1 day ago → inside the 7-day cooldown.
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        scout_orch: now - 24 * 60 * 60,
      } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      "1d ago is well inside the 7d scout_orch cooldown",
    );
  });

  // -------------------------------------------------------------------------
  // Issue #486 Phase C alert-driven arm RETIRED in #5054 (the pattern:* alerts
  // it consumed never had a producer). Only the calendar arm remains.
  // -------------------------------------------------------------------------

  test("scout_orch dispatches only the calendar trigger; no scout_orch action ever carries trigger=alert (#5054)", () => {
    const calendar = runDecide(ledgerState({ signals: { scout_walk_due: true } }), null);
    const a = findAction(calendar, (x) => x.type === "dispatch" && x.slot === "scout_orch");
    assert.ok(a, "scout_walk_due must still dispatch scout_orch");
    assert.equal(a.skill, "hydra-tool-scout");
    assert.equal(a.prompt_args.trigger, "calendar");

    const bad = findAction(calendar, (x) => x.slot === "scout_orch" && x.prompt_args?.trigger === "alert");
    assert.equal(bad, undefined, "no scout_orch action may carry trigger=alert");

    const none = runDecide(ledgerState({ signals: {} }), null);
    assert.equal(
      findAction(none, (x) => x.type === "dispatch" && x.slot === "scout_orch"),
      undefined,
      "without scout_walk_due nothing dispatches",
    );
  });

  test("scout_orch calendar path is suppressed by scout_board_saturated", () => {
    const state = ledgerState({ signals: { scout_walk_due: true, scout_board_saturated: true } });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      "saturated board suppresses the calendar trigger",
    );
  });

  test("scout_orch fires after 7d cooldown elapses", () => {
    const now = Math.floor(Date.now() / 1000);
    const state = ledgerState({
      signals: { scout_walk_due: true },
      // 8 days ago → past the 7-day cooldown.
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        scout_orch: now - 8 * 24 * 60 * 60,
      } as any,
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      "scout_orch must fire once the 7d cooldown has elapsed",
    );
  });

  test("scout_orch is excluded by target-only scope (orch-scope by definition)", () => {
    const state = ledgerState({
      scope: "target-only",
      signals: { scout_walk_due: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      "target-only scope must exclude scout_orch (INV-008)",
    );
  });

  test("scout_orch is allowed under orch-only scope", () => {
    const state = ledgerState({
      scope: "orch-only",
      signals: { scout_walk_due: true },
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      "orch-only must NOT exclude scout_orch",
    );
  });

  test("scout_orch in burned_classes is NOT re-dispatched (mirrors #432)", () => {
    const state = ledgerState({
      burned_classes: ["scout_orch"],
      signals: { scout_walk_due: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "scout_orch"),
      undefined,
      "burned signal class scout_orch must not be re-dispatched",
    );
  });

  test("scout_orch completion event produces a reap (mirrors #432)", () => {
    const events = [{
      type: "completion",
      slot: "scout_orch",
      task_id: "scout-task-1",
      total_tokens: 35_000,
      skill: "hydra-tool-scout",
    }];
    const plan = runDecide(ledgerState(), null, events);
    const reap = findAction(plan, (a) => a.type === "reap" && a.task_id === "scout-task-1");
    assert.ok(reap, "scout_orch completion must produce a reap");
    assert.equal(reap.slot, "scout_orch");
    assert.equal(reap.skill, "hydra-tool-scout");
  });
});

// ---------------------------------------------------------------------------
// 6d. Orch-realm weekly-share guard (issue #4161)
// ---------------------------------------------------------------------------
//
// The USD-denominated cost gates were removed (issue #5175): their spend
// counters were permanently $0. The one live budget-split signal is the orch-vs-target REALM share of the rolling weekly window:
//
//  - the Turn Snapshot folds /api/usage bySkillByModel over the taxonomy's
//    scope column (scripts/autopilot/classes.json) and emits ONE pre-qualified
//    line, `orch_realm_weekly_share=<0..1 fraction | unavailable>` — the
//    enumeration seam (issue #4161 AC1).
//  - decide.py reads that signal verbatim from
//    `state.signals.orch_realm_weekly_share` and stays a pure function of
//    (state, events, now) — the policy seam (AC2).
//  - The guard suppresses ORCH-scope dispatch only (pipeline AND signal
//    classes with taxonomy scope "orch"); target-scope and "both"-scope
//    (health) classes are never touched — the guard is one-directional by
//    design (AC3/AC5).
//  - `state.limits.orch_realm_weekly_share_cap` configures the ceiling; 0 / absent /
//    unparseable / >1 means DISABLED (the default), matching ADR-0021 D5 —
//    per-run limits stay subordinate to the Pace Gate and never become a
//    second governor switched on behind the operator's back (AC4).
//  - Fail-open: an absent / unparseable / out-of-range signal value leaves
//    the guard disabled — an unreadable meter must never suppress dispatch
//    (AC1, same direction ADR-0032 chose for the drainer heartbeat).
//
// New TOP-LEVEL describe with its own lifecycle (decide.py is a pure CLI over
// temp state files — nothing shared to tear down — kept top-level per the
// CLAUDE.md authoring rule).
describe("decide.py — orch-realm weekly-share guard (issue #4161)", () => {
  function realmState(o: {
    maxShare?: number;
    share?: number | string;
    signals?: Record<string, unknown>;
    signalLastFired?: Record<string, number>;
  }): any {
    // orch_work_available arms dev_orch; target_board_work_available arms dev_target,
    // so one fixture can pin both directions of the one-directional guard.
    const s = ledgerState({
      signals: o.signals ?? { orch_work_available: true, target_board_work_available: true },
    });
    if (o.maxShare !== undefined) s.limits.orch_realm_weekly_share_cap = o.maxShare;
    if (o.share !== undefined) s.signals.orch_realm_weekly_share = o.share;
    if (o.signalLastFired !== undefined) s.signal_last_fired = o.signalLastFired;
    return s;
  }

  test("no-op when the share knob is absent (default disabled — issue #4161 AC4, ADR-0021 D5)", () => {
    const state = realmState({ share: 0.99 });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "absent orch_realm_weekly_share_cap = disabled — a 99% orch share must NOT suppress dev_orch",
    );
  });

  test("no-op when the share knob is 0 (explicit disabled)", () => {
    const state = realmState({ maxShare: 0, share: 0.99 });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "orch_realm_weekly_share_cap=0 = disabled — dev_orch must dispatch",
    );
  });

  test("suppresses orch-scope dispatch when orch share >= max (issue #4161 AC3/AC5)", () => {
    const state = realmState({ maxShare: 0.5, share: 0.9 });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      undefined,
      "orch share 0.9 over the 0.5 ceiling must suppress dev_orch (orch-scope pipeline class)",
    );
    assert.ok(plan.debug?.orch_realm_share_skipped,
      "plan.debug should record the share-guard skip for operator audit");
    assert.ok(
      plan.events?.some(
        (e: any) => e.event === "dispatch_decision" && e.class === "dev_orch" && e.outcome === "budget",
      ),
      "the skip should surface as a budget-outcome dispatch_decision event",
    );
  });

  test("boundary: share == max suppresses (>= semantics, mirroring the scout cost-cap)", () => {
    const state = realmState({ maxShare: 0.5, share: 0.5 });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      undefined,
      "share exactly at the ceiling counts as exceeded (>=), like scout_cost_cap_exceeded",
    );
  });

  test("allows orch-scope dispatch when share below max", () => {
    const state = realmState({ maxShare: 0.9, share: 0.5 });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "orch share 0.5 under the 0.9 ceiling must allow dev_orch",
    );
    assert.equal(plan.debug?.orch_realm_share_skipped, undefined,
      "no skip stamp when the guard passes");
  });

  test("one-directional: target-scope dispatch is NEVER suppressed by an over-share orch realm (issue #4161 AC5)", () => {
    const state = realmState({ maxShare: 0.5, share: 0.9 });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      undefined,
      "orch-scope dev_orch suppressed by the over-share orch realm",
    );
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target"),
      "target-scope dev_target must still dispatch — the guard suppresses orch only",
    );
  });

  test("suppresses orch-scope SIGNAL classes too (sweep_orch) while target-scope sweep_target fires", () => {
    // sweep_orch fires on needs_triage_orch; sweep_target on needs_triage_target
    // (both 900s-cooldown signal classes). With the orch realm over share,
    // sweep_orch must be skipped and sweep_target unaffected.
    const state = realmState({
      maxShare: 0.5,
      share: 0.9,
      signals: {
        needs_triage_orch: true,
        needs_triage_target: true,
      },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_orch"),
      undefined,
      "orch-scope signal class sweep_orch must be suppressed by the share guard",
    );
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "sweep_target"),
      "target-scope signal class sweep_target must be unaffected",
    );
  });

  test("fail-open: an unparseable signal value (the Turn Snapshot 'unavailable') leaves the guard disabled (issue #4161 AC1)", () => {
    const state = realmState({ maxShare: 0.5, share: "unavailable" });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "'unavailable' share = unreadable meter = guard disabled — never suppress dispatch on it",
    );
  });

  test("fail-open: an absent signal key leaves the guard disabled", () => {
    const state = realmState({ maxShare: 0.5 });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "no orch_realm_weekly_share signal = guard disabled (legacy state shapes keep today's behaviour)",
    );
  });

  test("string share parses — a signal event can carry the share as a string", () => {
    const state = realmState({ maxShare: 0.5, share: "0.9" });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      undefined,
      "a numeric-string share (a signal event value verbatim) must arm the guard",
    );
  });

  test("misconfigured max_share > 1 disables the guard (fail-open)", () => {
    const state = realmState({ maxShare: 1.5, share: 0.9 });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "a share ceiling above 100% is unparseable config — disabled, never a silent always-armed guard",
    );
  });
});

// ---------------------------------------------------------------------------
// 7b. architecture_orch signal class (issue #790, parent #787;
//     unified board-idle signal + 1h cadence by issue #959, epic #958)
// ---------------------------------------------------------------------------
//
// architecture_orch is a board-idle backfill that dispatches the headless
// /hydra-architecture-scan wrapper (#788). Issue #959 repointed it from the
// old `arch_fallback_due` signal to the unified `orch_backfill_idle` signal
// and dropped its class cooldown from 24h to 1h. It fires when
// `orch_backfill_idle` is present AND `arch_board_saturated` is absent;
// arch_board_saturated stays the FIRST gate (primary suppressor) and the 1h
// class cooldown is the back-stop. It is orch-scope only
// (SCOPE_TARGET_ONLY_EXCLUDE; no architecture_target mirror).
//
// NOTE on test isolation: discover_orch (issue #959) is now ALSO a backfill
// class keyed off the SAME orch_backfill_idle signal and iterates BEFORE
// architecture_orch. The one-per-turn stagger guard therefore lets discover_orch
// win a fully-idle turn, staggering architecture_orch out. Tests that want to
// observe architecture_orch dispatching put discover_orch inside its 1h cooldown
// (signal_last_fired.discover_orch = now) so architecture_orch is the only
// eligible backfill class — exactly the round-robin state of the SECOND idle turn.
// The Turn Snapshot (#789/#959) owns signal emission; decide.py only reads them.
// ---------------------------------------------------------------------------

describe("decide.py — architecture_orch signal class (issue #790, #959)", () => {
  const now = Math.floor(Date.now() / 1000);
  // discover_orch just fired → inside its 1h cooldown, so architecture_orch is
  // the only eligible backfill class (the "turn N+1" round-robin state).
  const discoverCooling = { discover_orch: now } as any;

  test("architecture_orch fires on orch_backfill_idle (discover_orch cooling)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "architecture_orch");
    assert.ok(a, "architecture_orch must dispatch on orch_backfill_idle");
    assert.equal(a.skill, "hydra-architecture-scan");
  });

  test("architecture_orch DOES NOT fire without orch_backfill_idle signal", () => {
    const state = ledgerState();  // no signals
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "architecture_orch must not dispatch when the board is not idle",
    );
  });

  test("architecture_orch suppressed when arch_board_saturated is set (cap is FIRST gate)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true, arch_board_saturated: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "saturated arch board → suppress backfill (anti-feedback-loop guard, checked before cooldown + stagger)",
    );
  });

  test("architecture_orch is excluded by target-only scope (orch-scope by definition)", () => {
    const state = ledgerState({
      scope: "target-only",
      signals: { orch_backfill_idle: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "target-only scope must exclude architecture_orch (INV-008)",
    );
  });

  test("architecture_orch is allowed under orch-only scope", () => {
    const state = ledgerState({
      scope: "orch-only",
      signals: { orch_backfill_idle: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      "orch-only must NOT exclude architecture_orch",
    );
  });

  test("architecture_orch suppressed when recently fired (within 1h cooldown)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      // Fired 30m ago → inside the new 1h cooldown.
      signal_last_fired: { architecture_orch: now - 30 * 60, discover_orch: now } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "30m ago is inside the 1h architecture_orch cooldown (issue #959)",
    );
  });

  test("architecture_orch fires after the 1h cooldown elapses", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      // 61m ago → past the 1h cooldown. discover_orch still cooling.
      signal_last_fired: { architecture_orch: now - 61 * 60, discover_orch: now } as any,
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      "architecture_orch must fire once the 1h cooldown has elapsed (issue #959)",
    );
  });

  test("architecture_orch counts as a real dispatch (no idle-heartbeat wait emitted)", () => {
    // A real dispatch sets dispatched_any=True, which suppresses the idle
    // heartbeat `wait` action so idle_turns does not accumulate while a
    // fallback is eligible. The observable proof is the ABSENCE of a
    // heartbeat wait alongside the PRESENCE of the dispatch.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "architecture_orch");
    assert.ok(a, "architecture_orch dispatch must be present");
    assert.equal(
      findAction(plan, (x) => x.type === "wait" && x.reason === "idle heartbeat"),
      undefined,
      "a real dispatch turn must NOT emit the idle-heartbeat wait",
    );
  });

  test("architecture_orch in burned_classes is NOT re-dispatched (mirrors #432)", () => {
    const state = ledgerState({
      burned_classes: ["architecture_orch"],
      signals: { orch_backfill_idle: true },
      signal_last_fired: discoverCooling,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "burned signal class architecture_orch must not be re-dispatched",
    );
  });
});

// ---------------------------------------------------------------------------
// 7c. Board-idle backfill set: discover_orch revival + one-per-turn stagger
//     (issue #959, epic #958)
// ---------------------------------------------------------------------------
//
// Issue #959 unifies the board-empty predicate behind a single canonical
// `orch_backfill_idle` signal and points BOTH backfill-set classes
// (discover_orch + architecture_orch) at it on a 1h cadence:
//   - discover_orch was DEAD: it keyed off `orch_idle`, a signal collect-state
//     never emitted. It now reads orch_backfill_idle.
//   - A one-per-turn stagger guard in _rule_signals ensures the two never both
//     dispatch on the same idle turn; round-robin across turns emerges from the
//     per-class 1h cooldowns with NO new persistent state.
// ---------------------------------------------------------------------------

describe("decide.py — board-idle backfill set (issue #959)", () => {
  const now = Math.floor(Date.now() / 1000);

  test("discover_orch is REVIVED: dispatches on orch_backfill_idle", () => {
    const state = ledgerState({ signals: { orch_backfill_idle: true } });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "discover_orch");
    assert.ok(a, "discover_orch must dispatch on orch_backfill_idle (was dead on orch_idle)");
    assert.equal(a.skill, "hydra-discover");
  });

  test("discover_orch does NOT fire on the dead orch_idle signal anymore", () => {
    // The old (never-emitted) signal must no longer trigger discover_orch —
    // the seam is orch_backfill_idle now. discover_orch is seeded as
    // recently-fired-but-cooled (2h ago: past the 1h cooldown, inside the 7d
    // #4114 staleness floor) so the class is eligible on EVERY axis except
    // the signal itself — no dispatch proves the dead name is not honored.
    const state = ledgerState({
      signals: { orch_idle: true },
      signal_last_fired: {
        discover_orch: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
      } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "discover_orch"),
      undefined,
      "orch_idle is a dead signal; discover_orch must key off orch_backfill_idle",
    );
  });

  test("stagger: on a fully-idle turn with BOTH cooled, exactly ONE backfill class dispatches", () => {
    // Both discover_orch and architecture_orch are eligible (idle board, both
    // cooled). The one-per-turn guard must let only one through — discover_orch
    // iterates first, so it wins this turn and architecture_orch is staggered.
    const state = ledgerState({ signals: { orch_backfill_idle: true } });
    const plan = runDecide(state, null);
    const backfillDispatches = (plan.actions ?? []).filter(
      (a: any) => a.type === "dispatch" && (a.slot === "discover_orch" || a.slot === "architecture_orch"),
    );
    assert.equal(backfillDispatches.length, 1, "exactly one backfill class may dispatch per turn");
    assert.equal(backfillDispatches[0].slot, "discover_orch", "discover_orch iterates first → wins turn 1");
  });

  test("stagger round-robin: turn N+1 (discover_orch cooling) dispatches architecture_orch", () => {
    // Simulate the second consecutive idle turn: discover_orch fired last turn
    // so it is inside its 1h cooldown; architecture_orch is the only eligible
    // backfill class. No persistent rotation cursor — the cooldown IS the cursor.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { discover_orch: now } as any,
    });
    const plan = runDecide(state, null);
    const backfillDispatches = (plan.actions ?? []).filter(
      (a: any) => a.type === "dispatch" && (a.slot === "discover_orch" || a.slot === "architecture_orch"),
    );
    assert.equal(backfillDispatches.length, 1, "still exactly one backfill class on turn N+1");
    assert.equal(
      backfillDispatches[0].slot,
      "architecture_orch",
      "discover_orch cooling → architecture_orch is the only eligible backfill class",
    );
  });

  test("staggered class records a `stagger` dispatch_decision (not a real dispatch)", () => {
    const state = ledgerState({ signals: { orch_backfill_idle: true } });
    const plan = runDecide(state, null);
    const staggerEvents = (plan.events ?? []).filter(
      (e: any) => e.event === "dispatch_decision" && e.outcome === "stagger" && e.class === "architecture_orch",
    );
    assert.equal(staggerEvents.length, 1, "the held-back architecture_orch must record a stagger decision");
  });

  test("stagger NEVER bypasses the saturation cap: saturated arch board still suppresses", () => {
    // discover_orch cooling so architecture_orch would be the winner, BUT the
    // board is saturated → suppressed at the FIRST gate, before the stagger.
    const state = ledgerState({
      signals: { orch_backfill_idle: true, arch_board_saturated: true },
      signal_last_fired: { discover_orch: now } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "architecture_orch"),
      undefined,
      "saturation cap is the first gate — a saturated class never consumes the stagger slot",
    );
  });
});

// ---------------------------------------------------------------------------
// 7c-bis. Board-idle backfill STARVATION FLOOR (issue #2428)
// ---------------------------------------------------------------------------
//
// The one-per-turn stagger guard (issue #959) can starve a backfill class:
// on a busy run a staggered class (discover_orch / architecture_orch) loses
// the round-robin slot every idle turn and goes fully dark for >24h. The
// starvation floor forces a class that has not fired in >24h through the
// stagger, while NEVER bypassing the saturation cap / cooldown / scope / burned
// gates (those are checked FIRST and the floor only overrides the stagger).
// The `now` is pinned per the AC so the >24h boundary is deterministic.
// ---------------------------------------------------------------------------

describe("decide.py — backfill starvation floor (issue #2428)", () => {
  // The decide CLI resolves `now` from wall-clock (int(time.time())), so the
  // floor boundary is exercised deterministically via offsets from the same
  // clock the CLI reads (the established pattern in the #959 backfill tests).
  // A few-seconds test↔CLI skew is irrelevant against the 24h/1h windows, so
  // the >24h boundary stays effectively pinned.
  const now = Math.floor(Date.now() / 1000);
  const DAY = 24 * 60 * 60;

  function backfillDispatches(plan: any) {
    return (plan.actions ?? []).filter(
      (a: any) =>
        a.type === "dispatch" &&
        (a.slot === "discover_orch" || a.slot === "architecture_orch"),
    );
  }

  test("starved architecture_orch (>24h) is FORCED through even though discover_orch wins the stagger", () => {
    // discover_orch is fresh (never-fired → it wins the stagger slot this turn).
    // architecture_orch last fired 25h ago → past the 24h floor → forced through.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - 25 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    const dispatched = backfillDispatches(plan).map((a: any) => a.slot).sort();
    assert.deepEqual(
      dispatched,
      ["architecture_orch", "discover_orch"],
      "both must dispatch: discover_orch wins the stagger, architecture_orch is forced by the starvation floor",
    );
  });

  test("forced dispatch is annotated with the starvation-floor reason (audit trail)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - 25 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    const arch = findAction(
      plan,
      (a: any) => a.type === "dispatch" && a.slot === "architecture_orch",
    );
    assert.ok(arch, "architecture_orch must be force-dispatched");
    assert.match(
      String(arch.reason),
      /starvation floor/,
      "forced dispatch reason must name the starvation floor, not the round-robin",
    );
  });

  test("a backfill class just UNDER the 24h floor (23h) is NOT forced — normal stagger holds", () => {
    // architecture_orch fired 23h ago → inside the floor window → no force.
    // discover_orch (fresh) wins the stagger; architecture_orch is staggered out.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - 23 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    const dispatched = backfillDispatches(plan).map((a: any) => a.slot);
    assert.deepEqual(
      dispatched,
      ["discover_orch"],
      "23h < 24h floor → no force; exactly one backfill class dispatches (the stagger winner)",
    );
  });

  test("the floor boundary is inclusive at exactly 24h", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - DAY } as any,
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(
        plan,
        (a: any) => a.type === "dispatch" && a.slot === "architecture_orch",
      ),
      "exactly 24h since last fire is starved (>= floor) → forced through",
    );
  });

  test("starvation floor NEVER bypasses the saturation cap (cap is the FIRST gate)", () => {
    // architecture_orch is starved (>24h) AND the arch board is saturated.
    // The saturation cap is checked before the stagger/floor, so the class is
    // suppressed at the selector — the floor must not resurrect a capped class.
    const state = ledgerState({
      signals: { orch_backfill_idle: true, arch_board_saturated: true },
      signal_last_fired: { architecture_orch: now - 25 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(
        plan,
        (a: any) => a.type === "dispatch" && a.slot === "architecture_orch",
      ),
      undefined,
      "a saturated class is suppressed before the floor — the cap stays the hardest limit",
    );
  });

  test("starvation floor NEVER bypasses the per-class cooldown", () => {
    // Construct a case where the floor would WANT to force a class that is still
    // inside its 1h cooldown. signal_starved keys on the SAME timestamp as the
    // cooldown, so a class inside its cooldown is by definition NOT >24h stale —
    // but pin it explicitly: discover_orch fired 30m ago (cooling), so even
    // though it is the stagger winner it must not dispatch this turn.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { discover_orch: now - 30 * 60, architecture_orch: now } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(
        plan,
        (a: any) => a.type === "dispatch" && a.slot === "discover_orch",
      ),
      undefined,
      "a class inside its 1h cooldown is never starved (same timestamp source) and never forced",
    );
  });

  test("starvation floor NEVER bypasses the burned-class soft-cap", () => {
    const state = ledgerState({
      burned_classes: ["architecture_orch"],
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - 25 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(
        plan,
        (a: any) => a.type === "dispatch" && a.slot === "architecture_orch",
      ),
      undefined,
      "a burned class is suppressed before the floor — starvation does not override the soft-cap",
    );
  });

  test("starvation floor NEVER bypasses scope exclusion", () => {
    const state = ledgerState({
      scope: "target-only",
      signals: { orch_backfill_idle: true },
      signal_last_fired: { architecture_orch: now - 25 * 60 * 60 } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(
        plan,
        (a: any) => a.type === "dispatch" && a.slot === "architecture_orch",
      ),
      undefined,
      "target-only scope excludes architecture_orch before the floor is ever consulted",
    );
  });

  test("an UNSEEN backfill class (no signal_last_fired entry) is NOT force-dispatched (cold-start ≠ starvation)", () => {
    // On a fresh state every backfill class is unseen. Treating never-fired as
    // starved would force them ALL through every turn and defeat the stagger, so
    // signal_starved returns False for an unseen class — the stagger round-robin
    // drains the cold start fairly over successive turns instead. discover_orch
    // wins turn 1; architecture_orch (also unseen) is staggered out, NOT forced.
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: {} as any,
    });
    const plan = runDecide(state, null);
    const dispatched = backfillDispatches(plan).map((a: any) => a.slot);
    assert.deepEqual(
      dispatched,
      ["discover_orch"],
      "cold-start unseen classes obey the normal stagger (exactly one dispatch) — the floor needs a real prior last-fired time",
    );
  });
});

// ---------------------------------------------------------------------------
// 7d. cleanup_orch signal class (issue #960, parent #958)
// ---------------------------------------------------------------------------
//
// cleanup_orch is the high-confidence mechanical backfill class: it dispatches
// the headless /hydra-cleanup skill (a deterministic dead-code / simplification
// detector) on the SAME unified `orch_backfill_idle` signal as the backfill set,
// with a 1h cooldown. Its anti-flood cap is `cleanup_board_saturated`
// (mirroring arch_board_saturated), checked FIRST. It is orch-scope only
// (SCOPE_TARGET_ONLY_EXCLUDE; no cleanup_target mirror).
//
// CRITICAL DIFFERENCE from architecture_orch / discover_orch: cleanup_orch is
// deliberately NOT in BACKFILL_SIGNAL_CLASSES, so it is EXEMPT from the
// one-per-turn stagger guard and CO-FIRES with a staggered backfill class on the
// same idle turn (it runs hot — epic #958). The tests below pin that co-firing.
// ---------------------------------------------------------------------------

describe("decide.py — cleanup_orch signal class (issue #960)", () => {
  const now = Math.floor(Date.now() / 1000);

  test("cleanup_orch fires on orch_backfill_idle", () => {
    const state = ledgerState({ signals: { orch_backfill_idle: true } });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "cleanup_orch");
    assert.ok(a, "cleanup_orch must dispatch on orch_backfill_idle");
    assert.equal(a.skill, "hydra-cleanup");
  });

  test("cleanup_orch DOES NOT fire without orch_backfill_idle signal", () => {
    const state = ledgerState();  // no signals
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      undefined,
      "cleanup_orch must not dispatch when the board is not idle",
    );
  });

  test("cleanup_orch suppressed when cleanup_board_saturated is set (cap is FIRST gate)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true, cleanup_board_saturated: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      undefined,
      "saturated cleanup board → suppress backfill (anti-feedback-loop guard, checked before cooldown)",
    );
  });

  test("cleanup_orch is excluded by target-only scope (orch-scope by definition)", () => {
    const state = ledgerState({
      scope: "target-only",
      signals: { orch_backfill_idle: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      undefined,
      "target-only scope must exclude cleanup_orch (INV-008)",
    );
  });

  test("cleanup_orch is allowed under orch-only scope", () => {
    const state = ledgerState({
      scope: "orch-only",
      signals: { orch_backfill_idle: true },
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      "orch-only must NOT exclude cleanup_orch",
    );
  });

  test("cleanup_orch suppressed when recently fired (within 1h cooldown)", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      // Fired 30m ago → inside the 1h cooldown.
      signal_last_fired: { cleanup_orch: now - 30 * 60 } as any,
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      undefined,
      "30m ago is inside the 1h cleanup_orch cooldown (issue #960)",
    );
  });

  test("cleanup_orch fires after the 1h cooldown elapses", () => {
    const state = ledgerState({
      signals: { orch_backfill_idle: true },
      signal_last_fired: { cleanup_orch: now - 61 * 60 } as any,
    });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      "cleanup_orch must fire once the 1h cooldown has elapsed (issue #960)",
    );
  });

  test("cleanup_orch in burned_classes is NOT re-dispatched (mirrors #432)", () => {
    const state = ledgerState({
      burned_classes: ["cleanup_orch"],
      signals: { orch_backfill_idle: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch"),
      undefined,
      "burned signal class cleanup_orch must not be re-dispatched",
    );
  });

  test("cleanup_orch CO-FIRES with a staggered backfill class (NOT in BACKFILL_SIGNAL_CLASSES)", () => {
    // On a fully-idle turn with everything cooled, discover_orch wins the
    // stagger slot for the backfill set, AND cleanup_orch dispatches in the
    // same turn because it is exempt from the one-per-turn stagger guard.
    const state = ledgerState({ signals: { orch_backfill_idle: true } });
    const plan = runDecide(state, null);
    const cleanup = findAction(plan, (a) => a.type === "dispatch" && a.slot === "cleanup_orch");
    const backfill = (plan.actions ?? []).filter(
      (a: any) => a.type === "dispatch" && (a.slot === "discover_orch" || a.slot === "architecture_orch"),
    );
    assert.ok(cleanup, "cleanup_orch must dispatch on a fully-idle turn");
    assert.equal(backfill.length, 1, "the staggered backfill set still emits exactly one dispatch");
    assert.equal(
      backfill[0].slot,
      "discover_orch",
      "the staggered set's winner is unchanged by cleanup_orch co-firing",
    );
  });
});

// ---------------------------------------------------------------------------
// 7b. retro_orch signal class (issue #3871, correcting the original #920
// design per the 2026-08-19 operator grill).
//
// `retro_run_available` alone used to be sufficient to dispatch /hydra-retro
// once a day. The observed 2026-08-05 run (2bcba309) showed that answer is
// too coarse: a COMPLETED run existing does not mean it has anything to
// analyse, and the agent burned 115k tokens / 28 tool calls discovering that
// on its own. `retro_run_drillable` (precomputed by the Turn Snapshot from
// the same candidate run's retro bundle) now gates the dispatch too, with two
// correctness backstops from the grill: (a) a clean-run SKIP must never stamp
// the cooldown (or a later run with real findings could be starved out), and
// (b) a mandatory weekly override fires regardless of drillability, so a
// silently broken predicate can never permanently blind the learning loop.
// ---------------------------------------------------------------------------

describe("decide.py — retro_orch signal class (issue #3871)", () => {
  const now = Math.floor(Date.now() / 1000);

  // Run against a tmp state file WITHOUT deleting it before reading it back —
  // lets these tests assert on signal_last_fired post-run (issue #1666
  // write-back), mirroring runOrchGuard's {plan, stateAfter} shape above.
  function runRetro(state: any): { plan: any; stateAfter: any } {
    const t = makeTmp();
    writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
    writeFileSync(t.cands, JSON.stringify(null));
    writeFileSync(t.events, JSON.stringify([]));
    const plan = runDecideOnFiles(t);
    const stateAfter = JSON.parse(readFileSync(t.state, "utf-8"));
    rmSync(t.dir, { recursive: true, force: true });
    return { plan, stateAfter };
  }

  const retroDispatch = (a: any) => a.type === "dispatch" && a.slot === "retro_orch";

  test("AC #1: retro_run_available=true + retro_run_drillable=false -> no dispatch, and the cooldown stamp is UNCHANGED (correction (a))", () => {
    // 25h in the past: past the 24h SIGNAL_COOLDOWNS gate (so the handler is
    // actually reached) but well inside the 7d weekly-override window (so the
    // override does not mask what we're testing).
    const priorStamp = now - 25 * 60 * 60;
    const state = ledgerState({
      signals: { retro_run_available: true, retro_run_drillable: false },
      signal_last_fired: { retro_orch: priorStamp },
    });
    const { plan, stateAfter } = runRetro(state);
    assert.equal(
      findAction(plan, retroDispatch),
      undefined,
      "a clean (non-drillable) run must not dispatch retro_orch — this is the whole point of #3871",
    );
    assert.equal(
      stateAfter.signal_last_fired.retro_orch,
      priorStamp,
      "a skipped (non-drillable, non-override) turn must leave signal_last_fired.retro_orch untouched — " +
        "stamping here would let a clean run's skip suppress a LATER run that carries genuine findings",
    );
  });

  test("a clean-run day performs zero retro_orch dispatches", () => {
    const state = ledgerState({
      signals: { retro_run_available: true, retro_run_drillable: false },
      signal_last_fired: { retro_orch: now - 25 * 60 * 60 },
    });
    const plan = runDecide(state, null);
    assert.equal(
      (plan.actions ?? []).filter(retroDispatch).length,
      0,
      "a clean run must produce zero retro_orch dispatches",
    );
  });

  test("AC #2: retro_run_available=true + retro_run_drillable=true -> dispatch unchanged from today", () => {
    const state = ledgerState({
      signals: { retro_run_available: true, retro_run_drillable: true },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, retroDispatch);
    assert.ok(a, "retro_orch must dispatch when the candidate run is drillable");
    assert.equal(a.skill, "hydra-retro");
    assert.deepEqual(a.prompt_args, { apply: true }, "issue #1078: apply:true must still be threaded");
  });

  test("AC #3: retro_run_drillable=false but no retro_orch dispatch within 7 days -> dispatches anyway (correction (b))", () => {
    const state = ledgerState({
      signals: { retro_run_available: true, retro_run_drillable: false },
      signal_last_fired: { retro_orch: now - 8 * 24 * 60 * 60 },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, retroDispatch);
    assert.ok(
      a,
      "retro_orch must dispatch via the weekly override when dark >=7d, even though the candidate run is not drillable",
    );
    assert.match(a.reason, /weekly/i, "the override-triggered reason must be distinguishable in the audit trail");
  });

  test("weekly override does NOT fire while still under the 7-day floor (6d dark, not drillable)", () => {
    const state = ledgerState({
      signals: { retro_run_available: true, retro_run_drillable: false },
      signal_last_fired: { retro_orch: now - 6 * 24 * 60 * 60 },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, retroDispatch),
      undefined,
      "6 days dark is inside the 7-day weekly-override floor — must still skip",
    );
  });

  test("no dispatch at all when retro_run_available is false, even if retro_run_drillable is true", () => {
    const state = ledgerState({
      signals: { retro_run_available: false, retro_run_drillable: true },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, retroDispatch),
      undefined,
      "nothing to retro (no completed run) must suppress the dispatch regardless of drillable",
    );
  });
});

// ---------------------------------------------------------------------------
// 8. Idle fallback / heartbeat wait
// ---------------------------------------------------------------------------

describe("decide.py — idle fallback / heartbeat", () => {
  test("nothing to do, all slots empty -> clean terminate(idle), not a heartbeat wait (#1352)", () => {
    // The print-mode session exits the moment the model emits its final
    // message — a wait-only plan was never honoured, the process died and
    // the reap backstop stamped the run `interrupted` (the retro-starvation
    // mechanism of issue #1352). A wait-only turn with zero occupied slots
    // now records the designed exit as a clean idle drain.
    //
    // discover_orch seeded as fired-just-now: post-#4114 a never-fired
    // discover_orch dispatches via the staleness floor, which would make
    // this turn dispatch-bearing and mask the idle-drain path under test.
    const plan = runDecide(ledgerState({
      signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
    }), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t, "wait-only turn with empty slots must terminate cleanly");
    assert.equal(t.cause, "idle");
    assert.equal(
      findAction(plan, (a) => a.type === "wait"),
      undefined,
      "no wait action alongside the clean idle drain",
    );
  });

  test("nothing new to dispatch but slot busy -> short busy-wait nap (no terminate)", () => {
    // Background dispatches hold the print-mode process alive and re-invoke
    // it on completion — the busy-wait nap is real there, and terminating
    // would orphan the in-flight slot.
    //
    // discover_orch seeded as fired-just-now (see the terminate(idle) test
    // above): the #4114 staleness floor would otherwise add a dispatch.
    const state = ledgerState({
      slots: {
        dev_orch: { skill: "hydra-dev", started: "t0", partial_tokens: 100_000 },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
      },
      signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
    });
    const plan = runDecide(state, null);
    const w = findAction(plan, (a) => a.type === "wait");
    assert.ok(w);
    assert.equal(w.seconds, 60);
    assert.equal(
      findAction(plan, (a) => a.type === "terminate"),
      undefined,
      "in-flight slots must never trigger the idle drain",
    );
  });

  test("idle-drain terminate carries no merged_prs field (#5070: nothing writes the counter)", () => {
    // discover_orch seeded as fired-just-now so the #4114 staleness floor
    // does not turn this into a dispatch-bearing turn.
    const state = ledgerState({
      signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
    });
    (state as any).merged_prs = 3;
    const plan = runDecide(state, null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal("merged_prs" in t, false);
  });

  test("housekeeping-only turn (auto-merge, no dispatch, empty slots) keeps the heartbeat wait", () => {
    // A turn that emitted other actions (here: an auto-merge from a
    // qa-verdict) but no dispatch must NOT terminate — only a true
    // wait-only turn drains. The heartbeat wait stays so the model
    // finishes the housekeeping before the session ends.
    //
    // discover_orch seeded as fired-just-now so the #4114 staleness floor
    // keeps this a HOUSEKEEPING-ONLY turn (no dispatch).
    const events = [{
      type: "qa-verdict", pr_number: 555, tier: 1,
      mechanical: null, has_scope_justification: false, verdict: "PASS",
    }];
    const plan = runDecide(ledgerState({
      signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
    }), null, events);
    assert.ok(
      findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 555),
      "fixture must produce an auto-merge action",
    );
    assert.equal(
      findAction(plan, (a) => a.type === "terminate"),
      undefined,
      "a turn with housekeeping actions must not idle-drain",
    );
    assert.ok(
      findAction(plan, (a) => a.type === "wait" && a.reason === "idle heartbeat"),
      "housekeeping turn keeps the heartbeat wait",
    );
  });
});

// ---------------------------------------------------------------------------
// 8.2 Degraded orch board read (issue #4130)
// ---------------------------------------------------------------------------
//
// A GraphQL-only GitHub outage (REST healthy, 2026-08-17) made every
// the Turn Snapshot orch board read silently render as 0/none, so decide.py
// concluded "no work": wait-only turns drained runs to a clean terminate:idle
// with 15 eligible issues on the board, and the same fake zeros satisfied the
// orch_backfill_idle conjunction (inverse-fire backfill against a FULL board).
// The Turn Snapshot now emits an observable `orch_board_signals_degraded` flag
// (the orch mirror of target_board_signals_degraded); these tests pin the
// decide.py side: a degraded snapshot withholds BOTH terminate:idle producers
// and every orch_backfill_idle-driven backfill dispatch, stamps the turn
// record, and leaves a genuinely-empty board's behaviour byte-identical.
// ---------------------------------------------------------------------------

describe("decide.py — degraded orch board read (issue #4130)", () => {
  // Seed discover_orch as fired 2h ago everywhere a WAIT-ONLY turn is needed:
  // past the 1h cooldown, inside the 7d #4114 staleness floor — eligible on
  // every axis except a trigger, so no dispatch masks the paths under test
  // (same seeding trick as the "dead orch_idle" case above).
  const COOLED = { discover_orch: Math.floor(Date.now() / 1000) - 2 * 60 * 60 } as any;

  test("degraded wait-only turn takes the heartbeat wait, NOT terminate:idle", () => {
    const state = ledgerState({
      signals: { orch_board_signals_degraded: true },
      signal_last_fired: COOLED,
    });
    const plan = runDecide(state, null);
    const w = findAction(plan, (a) => a.type === "wait");
    assert.ok(w, "a degraded wait-only turn must wait, not terminate");
    assert.equal(w.seconds, 900, "the degraded turn waits one heartbeat cadence");
    assert.match(String(w.reason), /degraded/, "the wait's reason must name the degraded read");
    assert.equal(
      findAction(plan, (a) => a.type === "terminate"),
      undefined,
      "blindness is not quiet — a degraded read must never be recorded as a clean idle drain",
    );
    assert.equal(
      plan.debug?.idle_fallback,
      "degraded-board-wait",
      "the idle_fallback debug hint must distinguish the degraded wait",
    );
  });

  test("contrast: the same wait-only turn WITHOUT the flag still terminate:idle (#1352 unchanged)", () => {
    const plan = runDecide(ledgerState({ signal_last_fired: COOLED }), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t, "a genuinely quiet board still drains");
    assert.equal(t.cause, "idle");
  });

  test("degraded snapshot suppresses EVERY orch_backfill_idle backfill dispatch", () => {
    // The board-empty conjunction is carried as a (possibly stale) true while
    // the read itself failed — belt-and-braces: the Turn Snapshot emits
    // orch_backfill_idle=false on a failed read, and decide.py independently
    // refuses to act on it while degraded. architecture_orch / cleanup_orch
    // are left NEVER-fired so no starvation/stagger floor can sneak a
    // dispatch through a suppressed signal.
    const state = ledgerState({
      signals: { orch_backfill_idle: true, orch_board_signals_degraded: true },
      signal_last_fired: COOLED,
    });
    const plan = runDecide(state, null);
    const backfill = (plan.actions ?? []).filter(
      (a: any) =>
        a.type === "dispatch" &&
        ["discover_orch", "architecture_orch", "cleanup_orch", "skill_prune"].includes(a.slot),
    );
    assert.deepEqual(
      backfill.map((a: any) => a.slot),
      [],
      "no backfill class may fire off a board read that failed",
    );
  });

  test("contrast: orch_backfill_idle WITHOUT degradation still dispatches backfill (unchanged)", () => {
    const state = ledgerState({ signals: { orch_backfill_idle: true }, signal_last_fired: COOLED });
    const plan = runDecide(state, null);
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "discover_orch"),
      "a genuinely idle board still backfills — the flag must not over-suppress",
    );
  });

  test("the degraded flag is readable from the event stream too (the _signal_present seam)", () => {
    // Pre-resolved signals arrive either on state.signals or as signal events;
    // the gate must honor both, mirroring every other Turn Snapshot signal.
    const state = ledgerState({ signal_last_fired: COOLED });
    const plan = runDecide(state, null, [
      { type: "signal", name: "orch_board_signals_degraded", value: true },
    ]);
    assert.equal(
      findAction(plan, (a) => a.type === "terminate"),
      undefined,
      "an event-borne degraded flag must suppress terminate:idle the same way",
    );
  });

  test("a degraded turn stamps the turn record (plan.debug.orch_board_read_degraded)", () => {
    // AC visibility: the degraded condition rides the persisted plan JSON on
    // EVERY turn decided against a degraded snapshot — not only the ones whose
    // dispatches were suppressed by it. A busy-but-degraded turn must carry
    // the stamp too, so a retro can see the outage from the turn record.
    const state = ledgerState({
      signals: { orch_work_available: true, orch_board_signals_degraded: true },
      signal_last_fired: COOLED,
    });
    const plan = runDecide(state, null);
    assert.equal(
      plan.debug?.orch_board_read_degraded,
      true,
      "the turn record must name the degraded read, even on a dispatch-bearing turn",
    );
    // And the healthy snapshot never carries it.
    const healthy = runDecide(
      ledgerState({ signals: { orch_work_available: true }, signal_last_fired: COOLED }),
      null,
    );
    assert.equal(
      healthy.debug?.orch_board_read_degraded,
      undefined,
      "a healthy board read must not be stamped degraded",
    );
  });

  test("purity: the degraded gating needs NO gh/curl — decide.py only reads pre-resolved signals", () => {
    // Design-concept issue-4130 INV-3 (a MUST NOT): decide.py must not shell
    // out to gh/curl to verify a degraded read itself. Behavioural proof:
    // run the CLI with a PATH stripped to a directory containing ONLY the
    // python3 binary — every other executable (gh, curl, sh, jq) is
    // unresolvable, so a decide.py that verified the board itself would fail
    // or change its plan. The suppressed plan must come out identical to the
    // normal run above: terminate withheld, degraded heartbeat wait emitted.
    const which = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf-8",
    });
    assert.equal(which.status, 0, "could not resolve the python3 executable");
    const pyAbs = which.stdout.trim();
    const binDir = mkdtempSync(join(tmpdir(), "decide-pure-path-"));
    symlinkSync(pyAbs, join(binDir, "python3"));
    const t = makeTmp();
    writeDecideInputs(t, ledgerState({ signals: { orch_board_signals_degraded: true }, signal_last_fired: COOLED }));
    try {
      const r = spawnDecideOnFiles(t, { env: { PATH: binDir } });
      assert.equal(r.status, 0, `decide.py failed on the stripped PATH: ${r.stderr}`);
      const plan = JSON.parse(r.stdout);
      assert.equal(
        findAction(plan, (a) => a.type === "terminate"),
        undefined,
        "with every external binary unresolvable, the degraded gate still suppresses terminate:idle — the verdict came from the input files, not the network",
      );
      assert.ok(
        findAction(plan, (a) => a.type === "wait"),
        "the degraded heartbeat wait survives the stripped PATH",
      );
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 8.3 Usage hard-stop is starvation, not an idle drain (issue #4699)
// ---------------------------------------------------------------------------
//
// Run 103dcefb (2026-09-26): a post-deploy cold OAuth cache left
// /api/usage/eligibility at allow=false + meterUnavailable=true while two
// QA-ready PRs sat on the board. Every class was skipped before its selector
// ran, the wait-only zero-slot turn collapsed into terminate:idle (#1352),
// and endRun stamped the workless-board backoff on a board with work. These
// tests pin the #4130-shaped exception: under a usage hard-stop both
// terminate:idle producers are withheld, and budget / wall_clock still end
// the run under their own causes.
// ---------------------------------------------------------------------------

describe("decide.py — usage hard-stop withholds the idle conclusion (issue #4699)", () => {
  // Same wait-only seeding as the #4130 suite: discover_orch past its
  // cooldown but untriggered, so no dispatch masks the paths under test.
  const COOLED = { discover_orch: Math.floor(Date.now() / 1000) - 2 * 60 * 60 } as any;
  const BLIND = { allow: false, shed: [], reasons: { meterUnavailable: true }, usage: {} };
  const CAPPED = { allow: false, shed: [], reasons: { weekly: true }, usage: { percentSinceReset: 91 } };
  const OPEN = { allow: true, shed: [], reasons: {}, usage: {} };
  const withUsage = (usage_eligibility: any, o: any = {}) => ({
    ...ledgerState({ signal_last_fired: COOLED, ...o }),
    usage_eligibility,
  });

  test("blind meter + wait-only turn takes the heartbeat wait, NOT terminate:idle", () => {
    const plan = runDecide(withUsage(BLIND), null);
    const w = findAction(plan, (a) => a.type === "wait");
    assert.ok(w, "a usage-blocked wait-only turn must wait, not terminate");
    assert.equal(w.seconds, 900, "the blocked turn waits one heartbeat cadence");
    assert.match(String(w.reason), /hard-stop/, "the wait names the hard-stop");
    assert.match(
      String(w.reason),
      /hold:usage-meter-unavailable/,
      "a blind meter carries the hold:usage-meter-unavailable token",
    );
    assert.equal(
      findAction(plan, (a) => a.type === "terminate"),
      undefined,
      "starvation must never be recorded as a clean idle drain",
    );
    assert.equal(plan.debug?.idle_fallback, "usage-blocked-wait");
    assert.equal(plan.debug?.idle_withheld_usage_meter_unavailable, true);
  });

  test("a measured cap (allow=false, meter readable) is withheld too, and named as a hard-stop", () => {
    const plan = runDecide(withUsage(CAPPED), null);
    const w = findAction(plan, (a) => a.type === "wait");
    assert.ok(w);
    assert.match(String(w.reason), /hard-stop/);
    assert.doesNotMatch(
      String(w.reason),
      /hold:usage-meter-unavailable/,
      "a readable meter must not be reported as blind",
    );
    assert.equal(findAction(plan, (a) => a.type === "terminate"), undefined);
    assert.equal(plan.debug?.idle_withheld_usage_meter_unavailable, false);
  });

  test("the incident shape: QA-ready work on the board + blind meter → no dispatch, no terminate", () => {
    const plan = runDecide(
      withUsage(BLIND, { signals: { orch_work_available: true, needs_qa: true } }),
      null,
    );
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch"),
      undefined,
      "the usage gate still blocks every dispatch (#4165 unchanged)",
    );
    assert.equal(findAction(plan, (a) => a.type === "terminate"), undefined);
    assert.ok(findAction(plan, (a) => a.type === "wait"));
  });

  test("budget still terminates under its own cause while usage is blocked", () => {
    const plan = runDecide(withUsage(BLIND, { cumulative_tokens: 2_000_000 }), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t, "an exhausted budget ends the run regardless of the usage gate");
    assert.equal(t.cause, "budget");
  });

  test("wall_clock still terminates under its own cause while usage is blocked", () => {
    const plan = runDecide(
      withUsage(BLIND, { started_epoch: Math.floor(Date.now() / 1000) - 30_000 }),
      null,
    );
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "wall_clock");
  });

  test("contrast: an open gate (allow=true) still drains a quiet board to terminate:idle", () => {
    const plan = runDecide(withUsage(OPEN), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t, "a genuinely quiet board with an open usage gate still drains");
    assert.equal(t.cause, "idle");
  });

  test("precedence: a degraded board read wins over the usage-blocked wait (#4130 first)", () => {
    const plan = runDecide(
      withUsage(BLIND, { signals: { orch_board_signals_degraded: true } }),
      null,
    );
    assert.equal(plan.debug?.idle_fallback, "degraded-board-wait");
    assert.equal(findAction(plan, (a) => a.type === "terminate"), undefined);
  });

  test("a soft shed throttle alone (allow=true) does NOT withhold idle", () => {
    const shedOnly = { allow: true, shed: ["research_orch", "discover_orch"], reasons: {}, usage: {} };
    const plan = runDecide(withUsage(shedOnly), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t, "a shed-only throttle is not a hard-stop — the quiet board still drains");
    assert.equal(t.cause, "idle");
  });

  test("contrast: a malformed usage payload fails open and still drains to terminate:idle", () => {
    const plan = runDecide(withUsage("not-a-dict"), null);
    const t = findAction(plan, (a) => a.type === "terminate");
    assert.ok(t);
    assert.equal(t.cause, "idle");
  });
});

// ---------------------------------------------------------------------------
// 8.5 Terminate run-end POST (#1352) — the CLI records a clean run-end for
//     any decide-side terminate BEFORE the print-mode session exits, so the
//     reap backstop's `interrupted` stamp becomes an idempotent no-op.
// ---------------------------------------------------------------------------

describe("decide.py — terminate run-end POST (#1352)", () => {
  const RUN_ID = "11111111-2222-3333-4444-555555555555";

  interface Captured { url: string; method: string; body: Record<string, unknown> }

  async function withCaptureServer(
    fn: (baseUrl: string, requests: Captured[]) => Promise<void>,
  ): Promise<void> {
    const requests: Captured[] = [];
    const server: Server = createServer((req, res) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        requests.push({
          url: req.url ?? "",
          method: req.method ?? "",
          body: buf ? JSON.parse(buf) : {},
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      await fn(`http://127.0.0.1:${port}`, requests);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  // Async spawn (NOT spawnSync): the local capture server must be able to
  // answer the CLI's POST, and spawnSync would block the event loop.
  function spawnDecideAsync(
    state: unknown,
    env: Record<string, string>,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const t = makeTmp();
    writeDecideInputs(t, state);
    return new Promise((resolveSpawn) => {
      const spec = decideSpawn(t, { env });
      const child = spawn("python3", spec.args, { env: spec.env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => {
        rmSync(t.dir, { recursive: true, force: true });
        resolveSpawn({ code, stdout, stderr });
      });
    });
  }

  test("a terminating plan POSTs run-end with the plan's cause before exit", async () => {
    await withCaptureServer(async (baseUrl, requests) => {
      // wait-only turn → terminate(idle). discover_orch seeded as
      // fired-just-now so the #4114 staleness floor does not add a dispatch.
      const state = ledgerState({
        signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
      });
      (state as any).run_id = RUN_ID;
      const out = await spawnDecideAsync(state, {
        HYDRA_API_BASE: baseUrl,
        HYDRA_AUTOPILOT_RUN_END_POST: "",
      });
      assert.equal(out.code, 0, out.stderr);
      const plan = JSON.parse(out.stdout);
      assert.ok(
        (plan.actions as any[]).some((a) => a.type === "terminate"),
        "fixture must produce a terminating plan",
      );
      assert.equal(requests.length, 1, "exactly one run-end POST");
      assert.equal(requests[0].method, "POST");
      assert.equal(requests[0].url, "/api/autopilot/run-end");
      assert.equal(requests[0].body.run_id, RUN_ID);
      assert.equal(requests[0].body.cause, "idle");
      assert.ok(
        Number.isInteger(requests[0].body.ended_epoch),
        "ended_epoch must be an integer epoch",
      );
    });
  });

  test("no run_id in state -> no POST (test fixtures / isolated runs)", async () => {
    await withCaptureServer(async (baseUrl, requests) => {
      const out = await spawnDecideAsync(ledgerState(), {
        HYDRA_API_BASE: baseUrl,
        HYDRA_AUTOPILOT_RUN_END_POST: "",
      });
      assert.equal(out.code, 0, out.stderr);
      assert.equal(requests.length, 0, "no run_id → no run-end POST");
    });
  });

  test("HYDRA_AUTOPILOT_RUN_END_POST=off -> no POST even with run_id + terminate", async () => {
    await withCaptureServer(async (baseUrl, requests) => {
      const state = ledgerState();
      (state as any).run_id = RUN_ID;
      const out = await spawnDecideAsync(state, {
        HYDRA_API_BASE: baseUrl,
        HYDRA_AUTOPILOT_RUN_END_POST: "off",
      });
      assert.equal(out.code, 0, out.stderr);
      assert.equal(requests.length, 0, "off-switch must suppress the POST");
    });
  });

  test("non-terminating plan -> no POST", async () => {
    await withCaptureServer(async (baseUrl, requests) => {
      const state = ledgerState({ signals: { orch_work_available: true } });
      (state as any).run_id = RUN_ID;
      const out = await spawnDecideAsync(state, {
        HYDRA_API_BASE: baseUrl,
        HYDRA_AUTOPILOT_RUN_END_POST: "",
      });
      assert.equal(out.code, 0, out.stderr);
      const plan = JSON.parse(out.stdout);
      assert.ok(
        (plan.actions as any[]).some((a) => a.type === "dispatch"),
        "fixture must dispatch (non-terminating turn)",
      );
      assert.equal(requests.length, 0, "no terminate in plan → no POST");
    });
  });
});

// ---------------------------------------------------------------------------
// 9. Plan shape contract
// ---------------------------------------------------------------------------

describe("decide.py — plan shape contract", () => {
  test("plan JSON has actions + reasons + debug fields", () => {
    const plan = runDecide(ledgerState(), null);
    assert.ok(Array.isArray(plan.actions), "plan.actions must be an array");
    assert.ok(Array.isArray(plan.reasons), "plan.reasons must be an array");
    assert.ok(plan.debug && typeof plan.debug === "object", "plan.debug must be an object");
  });

  /**
   * Issue #1732 — the plan carries a (run_id, turn) freshness stamp so
   * heartbeat.py post_turn can refuse to attribute a stale default-path
   * plan (a previous run's dispatch actions were misattributed into the
   * turn records of runs ebcfebd2/b2422e61 on 2026-06-11).
   *
   * Issue #1769 — the CLI bumps state.turn BEFORE decide() runs, so the
   * stamp carries the BUMPED value (input turn + 1) and always equals the
   * persisted state.json turn.
   */
  test("plan JSON is stamped with the state's run_id + bumped turn (#1732/#1769)", () => {
    const state = ledgerState();
    (state as any).run_id = "stamp-run-1732";
    (state as any).turn = 4;
    const plan = runDecide(state, null);
    assert.equal(plan.run_id, "stamp-run-1732", "plan.run_id mirrors state.run_id");
    assert.equal(plan.turn, 5, "plan.turn mirrors the CLI-bumped state.turn (4 + 1)");
  });

  test("plan stamp degrades to run_id=null (turn still bumps) when state has no run_id (#1732)", () => {
    const plan = runDecide(ledgerState({ run_id: undefined }), null); // no run_id, turn: 0
    assert.equal(plan.run_id, null, "no state.run_id → plan.run_id null");
    assert.equal(plan.turn, 1, "state.turn 0 → CLI bump → plan.turn 1");
  });

  test("every action carries the expected `type` literal", () => {
    const VALID = new Set([
      "dispatch", "auto-merge", "apply-operator-approved",
      "update-branch", "reap", "terminate", "wait", "wait-for-api",
      // Issue #744: emergency-brake route-to-review action.
      "route-prs-to-review",
    ]);
    const plans = [
      runDecide(ledgerState({ cumulative_tokens: 5_000_000 })),                                  // terminate
      runDecide(ledgerState({ signals: { needs_qa_orch: true } })),                              // dispatch
      runDecide(ledgerState({ signals: { orch_work_available: true } })),                        // dispatch dev_orch (#458)
      runDecide(ledgerState(), { candidates: [{ issue: 1, anchorRef: "x", score: 0.9 }] }),      // dispatch (research-related)
      runDecide(ledgerState(), null, [{                                                          // auto-merge
        type: "qa-verdict", pr_number: 1, tier: 1, verdict: "PASS",
      }]),
      runDecide(ledgerState(), null, [{                                                          // T4 -> hold (no action)
        type: "qa-verdict", pr_number: 2, tier: 4, mechanical: false, verdict: "PASS",
      }]),
    ];
    for (const plan of plans) {
      for (const a of plan.actions ?? []) {
        assert.ok(VALID.has(a.type), `unexpected action type: ${a.type}`);
      }
    }
  });

  test("smoke subcommand prints action catalog", () => {
    const r = spawnSync("python3", [DECIDE, "smoke"], { encoding: "utf-8" });
    assert.equal(r.status, 0);
    const firstLine = JSON.parse((r.stdout.split("\n")[0] ?? "{}"));
    // Issue #466 (Phase B of #437) added the 7th pipeline slot.
    assert.deepEqual(firstLine.pipeline_slots.sort(), [
      "design_concept_orch",
      "dev_orch", "dev_target", "experiment_target", "qa_orch", "qa_target", "research_orch", "research_target",
    ]);
    // Issue #509 added the 10th action type `wait_or_reap` — the silent-
    // wedge fallback emitted when an active slot ages past
    // subagent_max_wall_seconds with no matching SubagentStop event.
    // Issue #744 added the 11th, `route-prs-to-review` (emergency brake).
    // Issue #4240 added the 12th, `surface-pr` (PR-gate surfacing).
    // ADR-0034 §8.1 / #4621 retired `queue-decision` (13th minus one),
    // dropping the catalog back to 11.
    assert.equal(firstLine.action_types.length, 11, "exactly 11 action types (queue-decision retired by #4621)");
    assert.ok(!firstLine.action_types.includes("queue-decision"), "queue-decision must be gone from the catalog (#4621)");
    assert.ok(firstLine.action_types.includes("wait_or_reap"), "wait_or_reap must be in the catalog");
    assert.ok(firstLine.action_types.includes("route-prs-to-review"), "route-prs-to-review must be in the catalog (#744)");
    assert.ok(firstLine.action_types.includes("surface-pr"), "surface-pr must be in the catalog (#4240)");
  });
});

// ---------------------------------------------------------------------------
// 9b. Single-writer turn counter (issue #1769)
//
// The decide CLI is the SINGLE writer of state.turn: main() bumps it by one
// and persists the bumped state atomically BEFORE calling decide(), so the
// plan's turn stamp equals the persisted state.json turn by construction.
// heartbeat.py's plan-stale guard keeps STRICT (run_id, turn) equality on
// top of this — run 69442b4c (2026-06-11) zeroed turns 2-9's action ledgers
// because a session-improvised increment raced the heartbeat; the rejected
// alternative (a tolerance window in heartbeat.py, PR #1777) reopened the
// #1732 misattribution class and was bounced by QA.
// ---------------------------------------------------------------------------

describe("decide.py — single-writer turn counter (#1769)", () => {
  test("decide CLI bumps state.turn and persists it to the state file", () => {
    const t = makeTmp();
    try {
      const state = ledgerState(); // turn: 0
      (state as any).run_id = "single-writer-run";
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      runDecideOnFiles(t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.turn, 1, "state file must carry the bumped turn (0 → 1)");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("plan.turn equals the persisted state.json turn — equality by construction", () => {
    const t = makeTmp();
    try {
      const state = ledgerState();
      (state as any).run_id = "single-writer-run";
      (state as any).turn = 6;
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const plan = runDecideOnFiles(t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.turn, 7, "persisted turn is the bumped value");
      assert.equal(
        plan.turn,
        persisted.turn,
        "plan stamp and persisted state.turn must be equal by construction — " +
          "this is the invariant heartbeat.py's strict freshness guard relies on",
      );
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("consecutive CLI invocations yield turn 1 then 2 (monotonic, no session writer needed)", () => {
    const t = makeTmp();
    try {
      const state = ledgerState(); // turn: 0
      (state as any).run_id = "single-writer-run";
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const plan1 = runDecideOnFiles(t);
      assert.equal(plan1.turn, 1, "first invocation stamps turn 1");
      const plan2 = runDecideOnFiles(t);
      assert.equal(plan2.turn, 2, "second invocation reads the persisted bump and stamps turn 2");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.turn, 2, "state file ends at turn 2");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("missing/null turn key is treated as 0 and bumps to 1", () => {
    const t = makeTmp();
    try {
      const state = ledgerState();
      delete (state as any).turn; // legacy state shape without the counter
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const plan = runDecideOnFiles(t);
      assert.equal(plan.turn, 1, "absent turn coerces to 0 and bumps to 1");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.turn, 1);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 10. should_auto_merge (direct policy table)
//     Exposed indirectly through qa-verdict events. These tests pin the
//     exact table from the merge-policy docstring.
// ---------------------------------------------------------------------------

describe("decide.py — should_auto_merge() policy table", () => {
  function qaEvent(o: { pr: number; tier: number | string; mechanical?: any; sj?: boolean; verdict?: string }): any {
    return {
      type: "qa-verdict",
      pr_number: o.pr,
      tier: o.tier,
      mechanical: o.mechanical ?? null,
      has_scope_justification: o.sj ?? false,
      verdict: o.verdict ?? "PASS",
    };
  }

  test("unknown tier -> hold (fail-safe: required depth unprovable)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 999, tier: "weird" })]);
    // Policy collapse (#742): an unparseable tier holds rather than emitting
    // a tier-triggered queue-decision — the required depth cannot be proven.
    assert.equal(findAction(plan, (a) => a.pr_number === 999), undefined);
  });

  test("multiple qa-verdict events in one tick: every tier (incl. T4) auto-merges on PASS", () => {
    // ADR-0020 Slice 2 (#743): the T4 arm flips — a T4 PASS now auto-merges
    // identically to T1/T2/T3. decide.py trusts the verdict; the base-ref
    // deep-qa-gate CI check independently enforces the Deep-QA PASS marker.
    const events = [
      qaEvent({ pr: 1, tier: 1 }),
      qaEvent({ pr: 2, tier: 2 }),
      qaEvent({ pr: 3, tier: 4, mechanical: true }),
    ];
    const plan = runDecide(ledgerState(), null, events);
    assert.ok(findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 1));
    assert.ok(findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 2));
    assert.ok(findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 3), "T4 PASS now auto-merges");
  });

  test("T4 with a non-PASS verdict still holds in the policy table (INV-007)", () => {
    const plan = runDecide(ledgerState(), null, [qaEvent({ pr: 4, tier: 4, verdict: "FAIL" })]);
    assert.equal(findAction(plan, (a) => a.pr_number === 4), undefined);
  });
});

// ---------------------------------------------------------------------------
// 11. ISSUE #458 — dev_orch vs dev_target candidate-feed routing
// ---------------------------------------------------------------------------
//
// Symptom (2026-05-15 ~22:09Z autopilot tick): decide.py dispatched
// `dev_orch` (hydra-dev) on anchor `item-267` — a target-product Settings-
// page task whose files live in `~/hydra-betting/web/src/`. hydra-dev
// correctly identified the work as target-only and escalated, but the
// dispatch consumed budget and round-trip latency for a routing decision
// the brain should have made up front.
//
// Root cause: `_select_for_slot('dev_orch')` previously read the top
// /api/anchor/candidates entry, but in this deployment the candidates
// feed is structurally the target-product backlog (item-26x are all
// hydra-betting work). dev_orch had no orch/target scope filter and kept
// picking target items, blocking productive orchestrator-side dispatches
// (8 orch GH `ready-for-agent` issues sat idle: #449, #448, #443, ...).
//
// Fix: dev_orch consumes the orchestrator GH board via the
// `orch_work_available` signal; dev_target keeps target_board_work_available
// AND surfaces the top candidate as an anchor hint; the
// candidate-driven research force moved from research_orch to
// research_target.
//
// These tests pin every leg of the routing change so a future refactor
// can't silently regress to the misroute.

describe("decide.py — ISSUE #458 dev_orch / dev_target routing", () => {
  test("ISSUE-458 reproduction: target-product candidate must NOT trigger dev_orch", () => {
    // The exact misroute that motivated #458 — `item-267` is target-product
    // work but was being routed to dev_orch (hydra-dev) for orchestrator
    // dispatch. After the fix, only an explicit `orch_work_available`
    // signal can trigger dev_orch; the candidate feed is ignored by it.
    const state = ledgerState();  // no signals — fresh tick
    const cands = {
      candidates: [
        { issue: 267, anchorRef: "item-267", score: 0.85, title: "Settings page: editable kill switch" },
        { issue: 266, anchorRef: "item-266", score: 0.80, title: "Slippage alarm on dashboard" },
        { issue: 264, anchorRef: "item-264", score: 0.75, title: "Settlement orphan detection" },
      ],
      research_recommended: false,
    };
    const plan = runDecide(state, cands);

    const devOrch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.equal(devOrch, undefined,
      "target-product candidate must NOT trigger dev_orch (was the #458 misroute)");

    // The same candidates SHOULD NOT trigger dev_target either, because
    // target_board_work_available signal isn't set — the candidate feed is a
    // hint, not a trigger.
    const devTarget = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.equal(devTarget, undefined,
      "dev_target needs target_board_work_available signal, not just candidates");
  });

  test("ISSUE-458: dev_orch dispatches on orch_work_available signal with NO target anchor", () => {
    // The fixed path: the playbook sets `orch_work_available=true` from
    // the Turn Snapshot's `ready_for_agent` count, and dev_orch fires.
    // No anchor is carried — hydra-dev picks its own issue from the GH
    // board, which is the only correct source for orch-side work.
    const state = ledgerState({ signals: { orch_work_available: true } });
    // Even with a target-product candidate present, dev_orch must not
    // carry it through as an anchor.
    const cands = { candidates: [{ issue: 267, anchorRef: "item-267", score: 0.85 }] };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.ok(dispatch, "orch_work_available must fire dev_orch");
    assert.equal(dispatch.skill, "hydra-dev");
    assert.deepEqual(dispatch.intent, { kind: "Fresh" },
      "dev_orch must NOT pass a target-product anchor or candidate score — that's the bug #458 fixes");
    assert.equal(dispatch.prompt_args, undefined);
  });

  test("ISSUE-458: dev_target dispatches on target_board_work_available AND carries top candidate as anchor", () => {
    // The candidates feed IS the target backlog — when dev_target fires,
    // the top `issue-N` entry is surfaced as the TargetFresh intent's anchor so
    // hydra-target-build gets a clear pointer (#5383: an intent, no prompt_args).
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const cands = {
      candidates: [{ issue: 267, anchorRef: "issue-267", score: 0.85 }],
    };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch, "target_board_work_available must fire dev_target");
    assert.equal(dispatch.skill, "hydra-target-build");
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh", anchor: "issue-267" },
      "dev_target must surface the top candidate as its anchor (#458)");
    assert.equal("prompt_args" in dispatch, false);
  });

  test("ISSUE-458/#5383: a non-issue-ref candidate hint (item-267) dispatches an UNPINNED TargetFresh", () => {
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const cands = { candidates: [{ issue: 267, anchorRef: "item-267", score: 0.85 }] };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch);
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh" });
    assert.equal("prompt_args" in dispatch, false);
  });

  test("ISSUE-458/#1129: dev_target with a research-recommended board fires WITHOUT an anchor hint", () => {
    // The feed's `research_recommended` flag — not a private score threshold
    // — gates the anchor hint. When the feed judges the board too weak to
    // steer (research_recommended=true), dev_target fires bare. The flag still
    // gates this dev-steer hint even though #3832 retired the research_target
    // force it used to pair with (the candidate feed no longer drives the
    // research_target selector — see the "#3832" suite above).
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const cands = { candidates: [{ issue: 1, anchorRef: "x", score: 0.3 }], research_recommended: true };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch);
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh" },
      "a research-recommended board must NOT be surfaced as a dev_target anchor");
  });

  test("ISSUE #1129 (finished): research_recommended=true suppresses the dev_target anchor hint even with a high candidate score", () => {
    // The dev-steer half of the boundary now reads the SAME feed flag the
    // research_target slot does (mirrors the #1129 research_target tests).
    // A strong score (0.9) that the feed nonetheless flags for research must
    // NOT be steered — keying both slots off the one flag eliminates the
    // dead-zone / double-fire risk the original #1129 comment only mitigated.
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const cands = { candidates: [{ issue: 42, anchorRef: "item-42", score: 0.9 }], research_recommended: true };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch, "dev_target must still dispatch on the work signal");
    assert.equal(dispatch.skill, "hydra-target-build");
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh" },
      "research_recommended=true must suppress the anchor hint regardless of score (#1129)");
    assert.equal("prompt_args" in dispatch, false, "no score hint when the feed recommends research");
  });

  test("ISSUE #1129 (finished): research_recommended=false attaches the dev_target anchor hint even with a low candidate score", () => {
    // The inverse: the boundary is the flag, not the score. A weak score
    // (0.4) the feed does NOT flag for research IS steerable — under the
    // unified semantics decide.py no longer second-guesses the feed with a
    // private 0.5 cutoff.
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const cands = { candidates: [{ issue: 43, anchorRef: "issue-43", score: 0.4 }], research_recommended: false };
    const plan = runDecide(state, cands);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch);
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh", anchor: "issue-43" },
      "research_recommended=false must surface the candidate as a dev_target anchor regardless of score (#1129)");
  });

  test("ISSUE-458: dev_target with NO candidates feed fires bare (no anchor)", () => {
    // candidates=null is the bootstrap / API-down case. dev_target should
    // still dispatch on the signal — it has its own queue to consult.
    const state = ledgerState({ signals: { target_board_work_available: true } });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch);
    assert.deepEqual(dispatch.intent, { kind: "TargetFresh" });
  });

  test("ISSUE-458/#3832: empty candidates force NEITHER research_target nor research_orch", () => {
    // Post-#458 the candidate-driven force lived on research_target (never
    // research_orch). Post-#3832 the retired candidate feed drives NEITHER:
    // /api/anchor/candidates was retired in #3455, so an empty feed is no
    // longer a research trigger at all (the fail-open forced-research branch
    // was removed). Only the board-derived signals fire research_target now.
    const state = ledgerState();
    const cands = { candidates: [], research_recommended: true };
    const plan = runDecide(state, cands);

    const researchTarget = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(researchTarget, undefined,
      "empty candidates must NOT force research_target — the retired-feed branch was removed (#3832)");

    const researchOrch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_orch");
    assert.equal(researchOrch, undefined,
      "candidate-driven force must NOT fire research_orch (it is needs_research-gated only, #458)");
  });

  test("ISSUE-458: research_orch still fires on explicit needs_research signal", () => {
    // The orch-side research path is intact — it just no longer fires
    // off the candidates feed. An explicit `needs_research` signal from
    // the orch GH board still triggers research_orch.
    const state = ledgerState({ signals: { needs_research: true } });
    const plan = runDecide(state, null);
    const research = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_orch");
    assert.ok(research);
    assert.equal(research.skill, "hydra-issue-research");
  });

  test("ISSUE-458: realistic post-fix tick — both dev_orch and dev_target fire correctly", () => {
    // Simulates the autopilot tick from the issue's evidence AFTER the
    // fix: GH board has ready-for-agent issues AND the target queue is
    // hot AND the candidates feed has a strong target item. dev_orch
    // picks from GH; dev_target picks the candidate. No misroute.
    const state = ledgerState({
      signals: { orch_work_available: true, target_board_work_available: true },
    });
    const cands = { candidates: [{ issue: 267, anchorRef: "issue-267", score: 0.85 }] };
    const plan = runDecide(state, cands);

    const devOrch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    const devTarget = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");

    assert.ok(devOrch, "dev_orch must fire on the orch board signal");
    assert.equal(devOrch.skill, "hydra-dev");
    assert.equal(devOrch.intent.kind, "Fresh");
    assert.equal(devOrch.intent.anchor, undefined,
      "dev_orch carries no target anchor");

    assert.ok(devTarget, "dev_target must fire on the target queue signal");
    assert.equal(devTarget.skill, "hydra-target-build");
    assert.equal(devTarget.intent.anchor, "issue-267",
      "dev_target picks up the target-product candidate");
  });

  test("ISSUE-458/#3832: empty candidates drive neither slot regardless of the force counters", () => {
    // Post-#3832 the candidate feed is retired, so an empty feed is not a
    // research trigger regardless of research_force_counter — the removed
    // forced-research branch was the only reader of that counter from the
    // research_target selector. research_orch stays needs_research-gated, so
    // the two slots' counters are independent and both stay unused here.
    const today = new Date().toISOString().slice(0, 10);
    const state = ledgerState({
      research_force_counter: { [today]: { research_target: 4, research_orch: 0 } },
    });
    const cands = { candidates: [], research_recommended: true };
    const plan = runDecide(state, cands);

    const researchTarget = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_target");
    assert.equal(researchTarget, undefined,
      "an empty retired feed must not force research_target regardless of the force counter (#3832)");

    // No needs_research signal -> research_orch also idle, but for an
    // unrelated reason. That's expected.
    const researchOrch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "research_orch");
    assert.equal(researchOrch, undefined);
  });

  test("ISSUE-458: scope=orch-only does not break dev_orch's new signal-based trigger", () => {
    // Belt-and-braces: the scope filter still passes dev_orch through under
    // orch-only, and the new signal-based dispatch path works inside the
    // restricted scope.
    const state = ledgerState({
      scope: "orch-only",
      signals: { orch_work_available: true, target_board_work_available: true },
    });
    const plan = runDecide(state, null);
    const devOrch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    const devTarget = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(devOrch, "dev_orch must still fire under orch-only scope");
    assert.equal(devTarget, undefined, "dev_target is excluded by orch-only scope");
  });
});

// ---------------------------------------------------------------------------
// ISSUE #527 — stamp `worktreeBranch` on dispatch actions so the dashboard's
// slice-4 "Watch stream" cross-link (PR #526) renders end-to-end.
//
// The dashboard reads `action.worktreeBranch` (with a defensive fallback to
// `outcome.worktreeBranch`) to scope `/agents/stream?agent=<branch>`. Before
// #527 the field was never stamped anywhere consumers could see, so the link
// silently omitted itself on every row.
//
// Schema-closure invariant (slice-2 AC10 / slice-3 AC12 / slice-4 AC9): the
// stamp goes on the action inside the turn-row JSON, NOT as a new top-level
// field on `hydra:autopilot:run:<id>`. That invariant is asserted in
// test/autopilot-turns.test.mts and test/autopilot-history.test.mts; this
// suite only checks the producer side (decide.py emits the field).
// ---------------------------------------------------------------------------

describe("decide.py — worktreeBranch stamping (issue #527)", () => {
  test("dev_orch dispatch carries a stamped worktreeBranch", () => {
    const state = ledgerState({ signals: { orch_work_available: true } });
    (state as any).run_id = "abcdef12-3456-7890-abcd-ef1234567890";
    (state as any).turn = 7;
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.ok(dispatch, "expected dev_orch dispatch");
    assert.ok(dispatch.worktreeBranch, "worktreeBranch field must be stamped");
    // Prefix matches the Turn Snapshot's recognised set so the dashboard's
    // active_dev_orch detector keeps working.
    assert.ok(
      dispatch.worktreeBranch.startsWith("worktree-agent-"),
      `worktreeBranch must start with worktree-agent- prefix, got: ${dispatch.worktreeBranch}`,
    );
    assert.ok(
      dispatch.worktreeBranch.includes("dev_orch"),
      "worktreeBranch must embed the slot for AgentStream filtering",
    );
    assert.ok(
      dispatch.worktreeBranch.includes("t8"),
      "worktreeBranch must embed the turn number (input turn 7 + CLI bump per #1769)",
    );
  });

  test("dispatch worktreeBranch is deterministic across re-runs", () => {
    const baseSignals = { orch_work_available: true };
    const stateA = ledgerState({ signals: baseSignals });
    (stateA as any).run_id = "abcdef12-3456-7890-abcd-ef1234567890";
    (stateA as any).turn = 3;
    const planA = runDecide(stateA, null);
    const dispatchA = findAction(planA, (a) => a.type === "dispatch" && a.slot === "dev_orch");

    const stateB = ledgerState({ signals: baseSignals });
    (stateB as any).run_id = "abcdef12-3456-7890-abcd-ef1234567890";
    (stateB as any).turn = 3;
    const planB = runDecide(stateB, null);
    const dispatchB = findAction(planB, (a) => a.type === "dispatch" && a.slot === "dev_orch");

    assert.equal(
      dispatchA.worktreeBranch,
      dispatchB.worktreeBranch,
      "same (run_id, turn, slot) must produce identical worktreeBranch",
    );
  });

  test("AgentStream cross-link href is well-formed from stamped branch", () => {
    // Mirror the dashboard consumer's resolution rule (Autopilot.jsx:236-237)
    // — action.worktreeBranch || action.worktree_branch || action.branch ||
    // outcome?.worktreeBranch — and confirm the resulting href is valid.
    const state = ledgerState({ signals: { target_board_work_available: true } });
    (state as any).run_id = "11223344-aaaa-bbbb-cccc-ddddeeeeffff";
    (state as any).turn = 12;
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target");
    assert.ok(dispatch, "expected dev_target dispatch");

    const branch =
      dispatch.worktreeBranch ||
      dispatch.worktree_branch ||
      dispatch.branch ||
      null;
    assert.ok(branch, "dashboard's resolution chain must surface a branch");
    const href = `/agents/stream?agent=${encodeURIComponent(branch)}`;
    assert.ok(
      href.startsWith("/agents/stream?agent=worktree-agent-"),
      `href must point at AgentStream with worktree-agent-* filter, got: ${href}`,
    );
  });

  test("non-dispatch actions are not stamped with worktreeBranch", () => {
    // The idle fallback fires when nothing dispatches (a clean
    // terminate(idle) since #1352) — confirm the stamping loop is
    // dispatch-scoped and doesn't leak the field onto other action types
    // (which would confuse the schema-additivity gates).
    // discover_orch seeded as fired-just-now so the #4114 staleness floor
    // does not make this a dispatch-bearing turn.
    const state = ledgerState({
      signal_last_fired: { discover_orch: Math.floor(Date.now() / 1000) } as any,
    }); // no signals → idle drain terminate
    const plan = runDecide(state, null);
    const idleAction = findAction(plan, (a) => a.type === "terminate");
    assert.ok(idleAction, "idle path must emit a terminate action");
    assert.equal(
      (idleAction as any).worktreeBranch,
      undefined,
      "non-dispatch actions must NOT carry worktreeBranch",
    );
  });

  test("missing run_id in state still produces a valid prefix", () => {
    // Legacy / test callers may omit run_id; the synthesiser falls back to
    // a `local` token so the branch name stays grep-able. This protects the
    // ~50 existing decide-tests that don't seed run_id from breaking.
    const state = ledgerState({ signals: { orch_work_available: true }, run_id: undefined });
    const plan = runDecide(state, null);
    const dispatch = findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch");
    assert.ok(dispatch);
    assert.ok(
      dispatch.worktreeBranch.startsWith("worktree-agent-local-"),
      `fallback prefix should be worktree-agent-local-*, got: ${dispatch.worktreeBranch}`,
    );
  });

  test("dispatch action with caller-supplied worktreeBranch is preserved", () => {
    // The stamping loop is additive — if a future selector learns the
    // harness-generated branch name and supplies it, we must not clobber it.
    // We exercise this via the decide.py CLI by injecting a slot_event that
    // simulates a make_dispatch caller already setting the field… but the
    // simpler path is to import make_dispatch directly. Since this test file
    // shells out to Python, we instead assert the empirical behaviour: the
    // loop's `if action.get("worktreeBranch"): continue` guard.
    //
    // Sanity check: the field IS present on every dispatch in the plan and
    // matches our synth formula — that pins the contract for the only path
    // the autopilot uses today (no callers pre-set it yet).
    const state = ledgerState({ signals: { needs_qa_orch: true } });
    (state as any).run_id = "deadbeef-1234-5678-9abc-def012345678";
    (state as any).turn = 1;
    const plan = runDecide(state, null);
    const qa = findAction(plan, (a) => a.type === "dispatch" && a.slot === "qa_orch");
    assert.ok(qa);
    // Match the formula: worktree-agent-<runtoken>-t<turn>-<slot>
    // (input turn 1 + the #1769 CLI bump → t2)
    assert.equal(
      qa.worktreeBranch,
      "worktree-agent-deadbeef-t2-qa_orch",
      "worktreeBranch must match the deterministic synth formula",
    );
  });
});

// ---------------------------------------------------------------------------
// wire_or_retire_target signal class (issue #2722, epic #2720)
// ---------------------------------------------------------------------------
//
// The JUDGMENT counterpart to cleanup_target's mechanical sweep. When the
// Target triage lane holds open `wire-or-retire` decision items, collect-state.sh
// emits `wire_or_retire_target_available`; decide.py dispatches the headless
// /hydra-wire-or-retire resolver (24h cooldown, at most 2 items/run) to turn each
// into a WIRE / RETIRE / UNCLEAR verdict.
//
// Contract points this suite pins:
//  - fires on wire_or_retire_target_available, dispatching hydra-wire-or-retire
//  - is a NO-OP without the signal
//  - respects the 24h cooldown (SIGNAL_COOLDOWNS["wire_or_retire_target"])
//  - is target-scope: EXCLUDED under orch-only, ALLOWED under target-only + all
//  - OMITS the model param (inherit parent per #1093 — judgment work; the
//    Haiku-premature-exit failure mode is documented)
//
// New TOP-LEVEL describe with its own lifecycle (no shared-Redis teardown to
// piggyback on; decide.py is a pure CLI over temp files, so there is nothing to
// tear down — but the suite is kept top-level per the CLAUDE.md authoring rule).
// ---------------------------------------------------------------------------
describe("decide.py — wire_or_retire_target signal class (issue #2722)", () => {
  const DAY = 24 * 60 * 60;
  const now = Math.floor(Date.now() / 1000);

  function worState(over: Record<string, unknown> = {}): any {
    // signal_last_fired must include the class key at 0 (cooled) by default so
    // the cooldown gate does not spuriously suppress the dispatch.
    return ledgerState({
      signals: { wire_or_retire_target_available: true },
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wire_or_retire_target: 0,
      },
      ...over,
    });
  }

  test("fires hydra-wire-or-retire on wire_or_retire_target_available", () => {
    const plan = runDecide(worState(), null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "wire_or_retire_target must dispatch when the signal is present and cooled");
    assert.equal(a.skill, "hydra-wire-or-retire");
  });

  test("does NOT fire without the wire_or_retire_target_available signal", () => {
    const state = worState({ signals: {} });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "no triage wire-or-retire items → no resolver dispatch",
    );
  });

  test("OMITS the model param — inherit parent per #1093 (judgment work)", () => {
    const plan = runDecide(worState(), null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "expected a wire_or_retire_target dispatch");
    // The dispatch action must carry NO `model` key at all — the resolver
    // inherits the parent session's model. A pinned Haiku here is the
    // documented premature-exit failure mode.
    assert.equal("model" in a, false, "wire_or_retire_target dispatch must not pin a model (#1093)");
    assert.equal(a.prompt_args?.model, undefined, "no model in prompt_args either");
  });

  test("stamps prompt_args {apply, max_items, risk_carveout} sourced from the manifest surface — design concept Invariant 9 (#4411)", () => {
    // Regression pin for the QA-failed defect: the dispatch shipped with NO
    // prompt_args, so the class ran as a silent dry-run no-op (the retro #1078 /
    // cleanup_orch pattern) and its risk carve-out was prose-only (the exact
    // item-685/687 laundering failure mode the epic exists to fix).
    //
    // Issue #4411 re-sourced `risk_carveout` off `state.target_risk_surface`
    // (the Target Manifest's `riskCritical.surface`, appSubdir-joined by
    // `print-target-facts.ts`) instead of a decide.py hardcoded constant —
    // this case was FLIPPED from asserting the old literal
    // `web/src/lib/risk/` / `web/src/lib/kalshi/kalshi-executor.ts` tuple to
    // asserting the manifest-sourced fixture surface `worState()` now
    // defaults to (CLAUDE.md flip-before-add order: this case was run red
    // against the old hardcoded constant before the code change, confirming
    // it really pinned the old behaviour, before the withheld-path cases
    // below were added).
    const plan = runDecide(worState(), null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "expected a wire_or_retire_target dispatch");
    assert.ok(a.prompt_args, "dispatch must carry prompt_args (never the empty-args dry-run no-op)");

    // apply:true — the autopilot maps apply=true → --apply; without it every
    // dispatched run is a headless dry-run that resolves nothing.
    assert.equal(a.prompt_args.apply, true, "prompt_args.apply must be true (anti-dry-run-no-op, retro #1078)");

    // max_items:2 — the per-run resolution cap (oldest-first).
    assert.equal(a.prompt_args.max_items, 2, "prompt_args.max_items must be 2 (per-run cap)");

    // risk_carveout — machine-readable carve-out list, not prose, and it must
    // equal EXACTLY the appSubdir-joined fixture surface `worState()` seeds
    // via `state.target_risk_surface.surfaceRepoRelative` — decide.py performs
    // no path logic of its own (Invariant 2).
    assert.deepEqual(
      a.prompt_args.risk_carveout,
      ["web/src/lib/execution/", "web/src/bin/"],
      "risk_carveout must equal state.target_risk_surface.surfaceRepoRelative verbatim, not a decide.py constant",
    );
  });

  test("threads a DIFFERENT manifest surface verbatim (no decide.py constant left to fall back to)", () => {
    // Proves the carve-out is genuinely state-sourced, not a re-labelled
    // constant that happens to match the default fixture in the case above.
    const state = worState({
      target_risk_surface: {
        ok: true,
        appSubdir: "",
        surface: ["lib/providers/", "lib/settlement/"],
        surfaceRepoRelative: ["lib/providers/", "lib/settlement/"],
      },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "expected a wire_or_retire_target dispatch");
    assert.deepEqual(a.prompt_args.risk_carveout, ["lib/providers/", "lib/settlement/"]);
  });

  test("withholds the dispatch when target_risk_surface is ABSENT — fail closed (Invariant 3, #4411)", () => {
    const state = worState({ target_risk_surface: undefined });
    // worState's default merge (`o.target_risk_surface ?? {...}`) would
    // resurrect the fixture default for `undefined`, so delete the key
    // post-construction to simulate a genuinely absent field (pre-#4411
    // state.json, or a Turn Snapshot turn that dropped the line).
    delete state.target_risk_surface;
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "an absent target_risk_surface must withhold the dispatch, never fall back to an empty/hardcoded carve-out",
    );
    assert.ok(
      typeof plan.debug?.wire_or_retire_withheld === "string",
      "plan.debug.wire_or_retire_withheld must record the withhold reason for operator audit",
    );
  });

  test("withholds the dispatch when target_risk_surface.ok is false — fail closed (#4411)", () => {
    const state = worState({
      target_risk_surface: { ok: false, errors: ["[target-manifest] manifest not found"] },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "ok:false must withhold the dispatch",
    );
    assert.ok(typeof plan.debug?.wire_or_retire_withheld === "string");
  });

  test("withholds the dispatch when the manifest surface resolved but is EMPTY — fail closed (#4411)", () => {
    // An empty surface must never be threaded as an empty risk_carveout —
    // that would silently disable the risk/live-execution guard entirely.
    const state = worState({
      target_risk_surface: {
        ok: true,
        appSubdir: "web",
        surface: [],
        surfaceRepoRelative: [],
      },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "an empty surface must withhold the dispatch rather than dispatch with an empty carve-out",
    );
    assert.ok(typeof plan.debug?.wire_or_retire_withheld === "string");
  });

  test("respects the 24h cooldown (SIGNAL_COOLDOWNS)", () => {
    // Fired 1h ago → still inside the 24h window → suppressed.
    const state = worState({
      started_epoch: now,
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wire_or_retire_target: now - 3600,
      },
    });
    const plan = runDecide(state, null, [], undefined);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "within the 24h cooldown window the resolver must not re-dispatch",
    );
  });

  test("fires again once the 24h cooldown has elapsed", () => {
    const state = worState({
      started_epoch: now,
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wire_or_retire_target: now - (DAY + 60),
      },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "past the 24h cooldown the resolver dispatches again");
    assert.equal(a.skill, "hydra-wire-or-retire");
  });

  test("is EXCLUDED under orch-only scope (target-scope class)", () => {
    const state = worState({ scope: "orch-only" });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wire_or_retire_target"),
      undefined,
      "orch-only scope must exclude the target-scope wire_or_retire_target class",
    );
  });

  test("is ALLOWED under target-only scope", () => {
    const state = worState({ scope: "target-only" });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wire_or_retire_target");
    assert.ok(a, "target-only scope must allow the target-scope wire_or_retire_target class");
    assert.equal(a.skill, "hydra-wire-or-retire");
  });
});

// ---------------------------------------------------------------------------
// wayfinder_orch signal class (issue #3351, epic #3350, ADR-0029)
// ---------------------------------------------------------------------------
//
// The single AFK working class for wayfinder maps. The Turn Snapshot owns the
// native GraphQL frontier enumeration and pre-resolves the next AFK-typed,
// unblocked, unclaimed frontier ticket into two signals — `wayfinder_orch_frontier`
// (an `issue-<N>` ref, or `none`) and `wayfinder_orch_ticket_type` (research|task).
// decide.py stays PURE: it reads those precomputed signals verbatim (AC #3 — no
// gh/curl/GraphQL inside decide.py) and emits a pure `dispatch` action referencing
// the pre-resolved ticket, threading the ticket ref + type into prompt_args so the
// playbook can resolve ticket-type -> skill at dispatch time.
//
// This suite is the decide.py-golden-fixture half of AC #2: frontier-available
// signal present + cooldown satisfied -> wayfinder_orch dispatch action; absent
// signal -> no dispatch.
//
// Contract points this suite pins:
//  - fires on wayfinder_orch_frontier (an issue-<N> ref), dispatching with the
//    ticket + ticket_type threaded into prompt_args
//  - is a NO-OP without the signal, and when the signal is the literal `none`
//  - respects the 1h cooldown (SIGNAL_COOLDOWNS["wayfinder_orch"])
//  - is orch-scope: EXCLUDED under target-only, ALLOWED under orch-only + all
//  - OMITS the model param (inherit parent per #1093 — authoring/judgment work)
//  - defaults ticket_type to "research" when the Turn Snapshot didn't stamp one
//
// New TOP-LEVEL describe with its own lifecycle (decide.py is a pure CLI over
// temp files — nothing to tear down — but kept top-level per the CLAUDE.md
// authoring rule).
// ---------------------------------------------------------------------------
describe("decide.py — wayfinder_orch signal class (issue #3351)", () => {
  const HOUR = 60 * 60;
  const now = Math.floor(Date.now() / 1000);

  function wfState(over: Record<string, unknown> = {}): any {
    // signal_last_fired must include the class key at 0 (cooled) by default so
    // the 1h cooldown gate does not spuriously suppress the dispatch.
    return ledgerState({
      signals: {
        wayfinder_orch_frontier: "issue-4242",
        wayfinder_orch_ticket_type: "research",
      },
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wayfinder_orch: 0,
      },
      ...over,
    });
  }

  test("fires on wayfinder_orch_frontier (research) — threads ticket + type into prompt_args", () => {
    const plan = runDecide(wfState(), null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "wayfinder_orch must dispatch when a frontier ticket is pre-resolved and cooled");
    assert.equal(a.skill, "hydra-issue-research");
    assert.deepEqual(a.intent, { kind: "WayfinderResearch", ticket: "issue-4242" });
    assert.equal("prompt_args" in a, false, "typed intent replaces prompt_args (#5384)");
    assert.equal("anchor" in a, false, "a wayfinder ticket is not an anchor: no top-level projection");
  });

  test("carries the task ticket_type verbatim for task frontier tickets", () => {
    const state = wfState({
      signals: {
        wayfinder_orch_frontier: "issue-4243",
        wayfinder_orch_ticket_type: "task",
      },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "wayfinder_orch must dispatch on a task-typed frontier ticket");
    assert.deepEqual(a.intent, { kind: "WayfinderTask", ticket: "issue-4243" });
    assert.equal(a.skill, "hydra-dev", "the brain resolves the task ticket's skill from the intent kind (#5384 INV-4)");
  });

  test("does NOT fire without the wayfinder_orch_frontier signal (AC #2 absent-signal arm)", () => {
    const state = wfState({ signals: {} });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch"),
      undefined,
      "no pre-resolved frontier ticket → no wayfinder dispatch",
    );
  });

  test("does NOT fire when the frontier signal is the literal `none`", () => {
    const state = wfState({
      signals: { wayfinder_orch_frontier: "none" },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch"),
      undefined,
      "a `none` frontier (no eligible ticket on any approved map) must not dispatch",
    );
  });

  test("defaults ticket_type to research when the Turn Snapshot did not stamp one", () => {
    const state = wfState({
      signals: { wayfinder_orch_frontier: "issue-4244" },  // no ticket_type
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "an unstamped ticket_type must still dispatch (default research)");
    assert.equal(a.intent.kind, "WayfinderResearch", "missing ticket_type defaults to research (matches the taxonomy default skill)");
  });

  test("OMITS the model param — inherit parent per #1093 (authoring/judgment work)", () => {
    const plan = runDecide(wfState(), null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "expected a wayfinder_orch dispatch");
    assert.equal("model" in a, false, "wayfinder_orch dispatch must not pin a model (#1093)");
    assert.equal(a.prompt_args?.model, undefined, "no model in prompt_args either");
  });

  test("respects the 1h cooldown (SIGNAL_COOLDOWNS)", () => {
    // Fired 30m ago → still inside the 1h window → suppressed.
    const state = wfState({
      started_epoch: now,
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wayfinder_orch: now - 30 * 60,
      },
    });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch"),
      undefined,
      "within the 1h cooldown window wayfinder_orch must not re-dispatch",
    );
  });

  test("fires again once the 1h cooldown has elapsed", () => {
    const state = wfState({
      started_epoch: now,
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wayfinder_orch: now - (HOUR + 60),
      },
    });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "past the 1h cooldown wayfinder_orch dispatches again");
    assert.equal(a.skill, "hydra-issue-research");
  });

  test("is EXCLUDED under target-only scope (orch-scope class)", () => {
    const state = wfState({ scope: "target-only" });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch"),
      undefined,
      "target-only scope must exclude the orch-scope wayfinder_orch class",
    );
  });

  test("is ALLOWED under orch-only scope", () => {
    const state = wfState({ scope: "orch-only" });
    const plan = runDecide(state, null);
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    assert.ok(a, "orch-only scope must allow the orch-scope wayfinder_orch class");
    assert.equal(a.skill, "hydra-issue-research");
  });

  test("wayfinder_orch in burned_classes is NOT re-dispatched (mirrors #432)", () => {
    const state = wfState({ burned_classes: ["wayfinder_orch"] });
    const plan = runDecide(state, null);
    assert.equal(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch"),
      undefined,
      "burned signal class wayfinder_orch must not be re-dispatched",
    );
  });
});

// ---------------------------------------------------------------------------
// The wayfinder staleness sweep is REMOVED (issue #4181)
// ---------------------------------------------------------------------------
//
// The sweep used to emit three signals — `wayfinder_stale_maps`,
// `wayfinder_stale_hitl`, `wayfinder_staleness_threshold_sec` — and this file
// used to golden-fixture its two PURE jq age filters by extracting them from
// collect-state.sh at runtime.
//
// #4179 deleted /hydra-review's §0.5/§0.6 buckets, which held the STALE column
// that was the signals' only documented reader. Verified at removal time that
// NOTHING else consumed them: decide.py has no signal-wiring row and no dispatch
// class for any of the three, and the source comment's claim that "the digest"
// also read them was never implemented (hydra-digest.md contains zero wayfinder
// references). What remained was a closed loop — the sole consumer of a signal
// was the assertion that it was emitted — costing one `gh issue list` plus one
// `gh api graphql` PER APPROVED MAP on every collector run, against a `gh` quota
// a running autopilot shares, to compute counts nothing read.
//
// These cases replace that suite. They pin the removal in BOTH directions,
// because the dangerous half of this change is not the deletion — it is the
// producer sitting immediately above it.
// The producer side now lives in the typed Turn Snapshot collectors and its
// zod schema (ADR-0043; collect-state.sh was deleted with the kv wire in
// #4934), so the pins read those sources.
describe("Turn Snapshot — wayfinder staleness sweep removed (issue #4181)", () => {
  const TS_DIR = join(resolve(import.meta.dirname, ".."), "src", "autopilot", "turn-snapshot");
  const src = [
    ...readdirSync(TS_DIR).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(TS_DIR, f), "utf-8")),
    readFileSync(join(resolve(import.meta.dirname, ".."), "src", "schemas", "turn-snapshot.ts"), "utf-8"),
  ].join("\n");

  test("none of the three staleness signals is emitted any more", () => {
    for (const sig of [
      "wayfinder_stale_maps",
      "wayfinder_stale_hitl",
      "wayfinder_staleness_threshold_sec",
      "WAYFINDER_STALENESS_THRESHOLD_SEC",
      "HYDRA_WAYFINDER_STALENESS_SEC",
      "WF_STALE_HITL",
    ]) {
      assert.ok(
        !src.includes(sig),
        `${sig} must be gone from the Turn Snapshot collectors — #4181 removed the sweep; a signal nothing reads is pure cost on every collector run`,
      );
    }
  });

  test("the wayfinder_orch FRONTIER collector survives — it is a live dispatch path", () => {
    // The trap this guards: the sweep REUSED WF_MAPS_JSON / WF_MAP_NUMS, but the
    // frontier collector immediately above it PRODUCES them, and decide.py
    // genuinely dispatches wayfinder_orch on the frontier signals. Deleting "the
    // wayfinder block" wholesale would take out a working autopilot class.
    assert.ok(
      src.includes("wayfinder_orch_frontier"),
      "wayfinder_orch_frontier must still be emitted — decide.py dispatches on it",
    );
    assert.ok(
      src.includes("wayfinder_orch_ticket_type"),
      "wayfinder_orch_ticket_type must still be emitted — the playbook reads it to pick the ticket lane",
    );
    // ADR-0043 slice 5B (#4933): the producer is the typed
    // `wayfinder-frontier` Turn Snapshot collector, run by every JSON emit.
    assert.ok(
      src.includes('"wayfinder-frontier"'),
      "the Turn Snapshot must still run the wayfinder-frontier collector — the map list is produced there",
    );
  });
});

// ---------------------------------------------------------------------------
// Saturation guards — global cap <=2 (issue #3354, epic #3350, ADR-0029 Dec. 2)
// ---------------------------------------------------------------------------
//
// A live `wayfinder_orch` worker CLAIMS its ticket by self-assigning it (dispatch
// protocol, hydra-autopilot.md). The Turn Snapshot counts open, assigned, AFK-typed
// tickets across all approved maps into `wayfinder_orch_inflight_global`; decide.py
// reads that counter VERBATIM (staying PURE — no gh/GraphQL) and suppresses a new
// dispatch once two workers are in flight. These golden fixtures pin the decide.py
// half of the guard: dispatch at 0/1 in flight, suppress at >=2, and fail-open on
// an absent/garbage counter (the structural per-map single-flight guard in
// the Turn Snapshot still holds; the cap must not block on missing evidence).
//
// New TOP-LEVEL describe with its own lifecycle (per the CLAUDE.md authoring rule)
// — decide.py runs are pure over temp state files, nothing shared to tear down.
// ---------------------------------------------------------------------------
describe("decide.py — wayfinder_orch global-cap saturation guard (issue #3354)", () => {
  function wfStateCap(inflight: unknown, over: Record<string, unknown> = {}): any {
    const signals: Record<string, unknown> = {
      wayfinder_orch_frontier: "issue-5000",
      wayfinder_orch_ticket_type: "research",
    };
    // Only stamp the counter when a value is supplied — omit it entirely for the
    // absent-signal arm (mirrors the Turn Snapshot emitting nothing).
    if (inflight !== undefined) signals.wayfinder_orch_inflight_global = inflight;
    return ledgerState({
      signals,
      signal_last_fired: {
        health: 0, sweep_orch: 0, sweep_target: 0,
        discover_orch: 0, discover_target: 0,
        wayfinder_orch: 0,
      },
      ...over,
    });
  }

  function wfDispatch(plan: any): any {
    return findAction(plan, (a) => a.type === "dispatch" && a.slot === "wayfinder_orch");
  }

  test("dispatches at 0 in-flight (global cap not reached)", () => {
    const plan = runDecide(wfStateCap("0"), null);
    assert.ok(wfDispatch(plan), "0 in-flight workers must not suppress a wayfinder_orch dispatch");
  });

  test("dispatches at 1 in-flight (one slot still free under the cap)", () => {
    const plan = runDecide(wfStateCap("1"), null);
    assert.ok(wfDispatch(plan), "1 in-flight worker leaves one slot free — dispatch must proceed");
  });

  test("SUPPRESSES at 2 in-flight (global cap of <=2 reached)", () => {
    const plan = runDecide(wfStateCap("2"), null);
    assert.equal(
      wfDispatch(plan), undefined,
      "two workers already in flight — the global cap must suppress a third wayfinder_orch dispatch",
    );
  });

  test("SUPPRESSES above the cap (>=2 is a ceiling, not an equality)", () => {
    const plan = runDecide(wfStateCap("5"), null);
    assert.equal(
      wfDispatch(plan), undefined,
      "an over-cap counter (defensive) must also suppress — the guard is >= 2, not == 2",
    );
  });

  test("fail-open on an ABSENT counter (default 0 — never block on missing evidence)", () => {
    // the Turn Snapshot emitted no counter (older state / gh hiccup). The cap must
    // NOT block: absence is treated as 0, and the structural per-map single-flight
    // guard still prevents double-dispatch of a single ticket.
    const plan = runDecide(wfStateCap(undefined), null);
    assert.ok(
      wfDispatch(plan),
      "an absent in-flight counter must default to 0 (fail-open), not suppress the frontier",
    );
  });

  test("fail-open on a GARBAGE counter (non-numeric → 0)", () => {
    const plan = runDecide(wfStateCap("not-a-number"), null);
    assert.ok(
      wfDispatch(plan),
      "a malformed counter must default to 0 (fail-open on the parse), not suppress the frontier",
    );
  });

  // Fail CLOSED on a degraded counter (#4934 review): a failed per-map read
  // contributes 0 to the global count, so a degraded collector's count may be
  // partial — the cap is treated as reached for that turn.
  function wfDegraded(marker: Record<string, string>): any {
    const { signals, ...rest } = wfStateCap("0");
    const snap = turnSnapshot(signals);
    snap.degraded = [marker];
    return { ...rest, turn_snapshot: snap };
  }

  test("fail-CLOSED: a degraded wayfinder-frontier collector suppresses the dispatch even at 0 in-flight", () => {
    const plan = runDecide(wfDegraded({ collector: "wayfinder-frontier", field: "wayfinderMap:5001", reason: "read-failed" }), null);
    assert.equal(wfDispatch(plan), undefined, "a partial in-flight count must not be trusted under the global cap");
  });

  test("fail-CLOSED: a repaired (schema-invalid) wayfinder_orch_inflight_global suppresses the dispatch", () => {
    const plan = runDecide(wfDegraded({ collector: "turn-snapshot", field: "wayfinder_orch_inflight_global", reason: "schema-invalid" }), null);
    assert.equal(wfDispatch(plan), undefined);
  });

  test("an unrelated collector's degraded marker does not suppress the dispatch", () => {
    const plan = runDecide(wfDegraded({ collector: "scout", field: "scout", reason: "read-failed" }), null);
    assert.ok(wfDispatch(plan), "only the wayfinder collector's (or the counter's own) degradation closes the cap");
  });

  test("guard order is FRONTIER-FIRST: no frontier ticket → no dispatch regardless of the counter", () => {
    // Even at 0 in-flight, a `none` frontier means there is nothing to work — the
    // cap check never runs because the frontier guard returns first.
    const state = wfStateCap("0", { signals: { wayfinder_orch_frontier: "none", wayfinder_orch_inflight_global: "0" } });
    const plan = runDecide(state, null);
    assert.equal(
      wfDispatch(plan), undefined,
      "a `none` frontier must not dispatch even under the cap — the frontier guard is checked first",
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #3939 — sweep_orch per-item verdict-stability guard (orch mirror of
// the sweep_target #3729 guard). `needs_triage_orch` is a coarse presence
// boolean (`needs_triage > 0`); a needs-triage issue that is a STANDING
// re-check trigger parks in the lane indefinitely, so sweep_orch re-fired every
// 900s to re-make the identical no-op decision (~200-300K tokens/hour of churn).
// The fix AND-composes a per-item eligibility gate — SHARED with sweep_target
// via the lane-parameterized helpers — so a re-fire happens only when an item
// is new or its ORCH_TRIAGE_BACKOFF_SEC window has elapsed. Two orch-specific
// nuances vs sweep_target: (INV-6) suppression FALLS THROUGH to the
// untriaged_orphans_orch trigger (never drops a live orphan opportunity), and
// (INV-7) the orphan trigger itself gets NO per-item guard.
//
// Exercised through the `decide` CLI with a frozen `--now` clock and a short
// HYDRA_ORCH_TRIAGE_BACKOFF_SEC (same harness shape as the dedicated
// test/autopilot-sweep-target-signal.test.mts suite).
// ---------------------------------------------------------------------------

const ORCH_BACKOFF_SEC = 60;
const ORCH_NOW = 10_000_000;

interface OrchGuardTmp { dir: string; state: string; cands: string; events: string }

function makeOrchGuardTmp(): OrchGuardTmp {
  const dir = mkdtempSync(join(tmpdir(), "decide-sweep-orch-guard-"));
  return { dir, state: join(dir, "state.json"), cands: join(dir, "cands.json"), events: join(dir, "events.json") };
}

interface OrchGuardStateOverrides {
  scope?: string;
  signal_last_fired?: Record<string, number>;
  signals?: Record<string, unknown>;
  orch_triage_item_stamps?: Record<string, number>;
}

function orchGuardBaseState(o: OrchGuardStateOverrides = {}): any {
  return {
    // started_epoch near the frozen NOW so the wall-clock termination check
    // never trips.
    started_epoch: ORCH_NOW - 1000,
    limits: {
      token_budget: 2_000_000,
      wall_clock_max_sec: 28_800,
      idle_drain_turns: 5,
      context_compaction_turns: 0,
      scope: o.scope ?? "all",
      subagent_max_tokens: 400_000,
      subagent_hard_max_tokens: 800_000,
    },
    cumulative_tokens: 0,
    dispatches: 0,
    idle_turns: 0,
    turn: 0,
    burned_classes: [],
    reaped_task_ids: [],
    failure_log: [],
    slots: {
      dev_orch: null, qa_orch: null, research_orch: null,
      dev_target: null, qa_target: null, research_target: null,
      design_concept_orch: null,
    },
    signal_last_fired: o.signal_last_fired ?? {
      health: 0, sweep_orch: 0, sweep_target: 0,
      discover_orch: 0, discover_target: 0,
    },
    signals: o.signals ?? {},
    research_force_counter: {},
    ...(o.orch_triage_item_stamps
      ? { orch_triage_item_stamps: o.orch_triage_item_stamps }
      : {}),
  };
}

interface OrchGuardRunResult { plan: any; stateAfter: any }

function runOrchGuard(state: any, events: any[] = []): OrchGuardRunResult {
  const t = makeOrchGuardTmp();
  try {
    writeDecideInputs(t, state, null, events);
    const plan = runDecideOnFiles(t, {
      now: ORCH_NOW,
      env: { HYDRA_ORCH_TRIAGE_BACKOFF_SEC: String(ORCH_BACKOFF_SEC) },
    });
    return { plan, stateAfter: JSON.parse(readFileSync(t.state, "utf-8")) };
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
}

const sweepOrchDispatch = (a: any) => a.type === "dispatch" && a.slot === "sweep_orch";
function findSweepOrch(plan: any): any | undefined {
  return (plan.actions ?? []).find(sweepOrchDispatch);
}

describe("decide.py — sweep_orch per-item verdict-stability guard (issue #3939)", () => {
  test("AC1 (direction a): all current items freshly stamped → no sweep_orch dispatch", () => {
    // Both items were examined within the backoff window, so re-dispatching
    // would re-confirm the same verdict (the churn the guard stops). The coarse
    // needs_triage_orch boolean stays TRUE (INV-3) — only per-item eligibility
    // suppresses the dispatch.
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921 3953" },
      orch_triage_item_stamps: { "3921": ORCH_NOW - 10, "3953": ORCH_NOW - 5 },
    });
    const { plan, stateAfter } = runOrchGuard(state);
    assert.equal(
      findSweepOrch(plan),
      undefined,
      "a lane whose every item was checked inside the backoff window must not re-dispatch",
    );
    // No fire → no write-back of the stamp map (stays exactly as seeded).
    assert.deepEqual(
      stateAfter.orch_triage_item_stamps,
      { "3921": ORCH_NOW - 10, "3953": ORCH_NOW - 5 },
      "a suppressed turn must not mutate the stamp map",
    );
  });

  test("AC2 (direction b): an unstamped item in the set → sweep_orch dispatches", () => {
    // 3953 is new to the lane (no stamp) → immediately eligible (INV-2), even
    // though 3921 was checked moments ago. A per-item clock (not class-wide) is
    // the whole point: a fresh item is never starved by a sibling.
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921 3953" },
      orch_triage_item_stamps: { "3921": ORCH_NOW - 10 },
    });
    const { plan, stateAfter } = runOrchGuard(state);
    const a = findSweepOrch(plan);
    assert.ok(a, "an unstamped item in the set must dispatch sweep_orch");
    assert.equal(a.skill, "hydra-sweep");
    // On fire, EVERY item in the current set is stamped (uniform clock reset).
    assert.deepEqual(
      stateAfter.orch_triage_item_stamps,
      { "3921": ORCH_NOW, "3953": ORCH_NOW },
      "on fire, every current item is stamped to now (INV-5)",
    );
  });

  test("direction b: an item with a stamp older than the backoff window → dispatches", () => {
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921" },
      orch_triage_item_stamps: { "3921": ORCH_NOW - (ORCH_BACKOFF_SEC + 60) },
    });
    const { plan } = runOrchGuard(state);
    assert.ok(
      findSweepOrch(plan),
      "an item whose stamp aged past the backoff window is eligible again",
    );
  });

  test("#3939 pruning: stamps for items absent from the current set are dropped on fire (INV-5)", () => {
    // 999 left the needs-triage lane; 3921 aged out and is eligible. On fire the
    // stamp map is rebuilt from the CURRENT set only, so 999 is pruned.
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921" },
      orch_triage_item_stamps: { "3921": ORCH_NOW - (ORCH_BACKOFF_SEC + 60), "999": ORCH_NOW - 10 },
    });
    const { stateAfter } = runOrchGuard(state);
    assert.deepEqual(
      stateAfter.orch_triage_item_stamps,
      { "3921": ORCH_NOW },
      "a fire rebuilds the stamp map from the current set, pruning departed items",
    );
  });

  test("#3939 the 900s class cooldown remains a necessary condition (INV-1)", () => {
    // An eligible (unstamped) item, but sweep_orch fired 100s ago — inside its
    // 900s class cooldown. The per-item guard is AND-composed with the cooldown,
    // never a replacement, so the dispatch is suppressed by the cooldown.
    const state = orchGuardBaseState({
      signal_last_fired: {
        health: 0,
        sweep_orch: ORCH_NOW - 100, // inside the 900s class cooldown
        sweep_target: 0,
        discover_orch: 0,
        discover_target: 0,
      },
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921" },
      // 3921 has no stamp → eligible by the per-item guard.
    });
    const { plan } = runOrchGuard(state);
    assert.equal(
      findSweepOrch(plan),
      undefined,
      "the class-level 900s cooldown must still suppress even an eligible item",
    );
  });

  test("fail-open on absence: items absent + needs_triage_orch true → dispatches (no dead-arm)", () => {
    // A degraded board read (or a pre-#3939 playbook) emits the coarse count but
    // not the per-item list. Suppressing here would re-dead-arm sweep_orch, so
    // the guard fails OPEN on absence (INV-9).
    const state = orchGuardBaseState({ signals: { needs_triage_orch: true } });
    const { plan, stateAfter } = runOrchGuard(state);
    assert.ok(
      findSweepOrch(plan),
      "with no per-item list, sweep_orch must fire on the coarse boolean alone",
    );
    assert.equal(
      stateAfter.orch_triage_item_stamps,
      undefined,
      "firing on the coarse boolean alone stamps nothing (no item set known)",
    );
  });

  test("no needs_triage_orch signal → no sweep_orch dispatch", () => {
    const state = orchGuardBaseState({ signals: { orch_needs_triage_items: "3921" } });
    const { plan } = runOrchGuard(state);
    assert.equal(
      findSweepOrch(plan),
      undefined,
      "an empty orch triage lane must not dispatch sweep_orch",
    );
  });

  test("an item list emitted but empty → fail-open dispatch (consistent with absence)", () => {
    // the Turn Snapshot emits `orch_needs_triage_items=` (empty) on a degraded read.
    // decide.py treats an empty set the same as absence: no per-item granularity,
    // so fall back to the coarse boolean (fail open).
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "" },
    });
    const { plan } = runOrchGuard(state);
    assert.ok(
      findSweepOrch(plan),
      "an empty emitted item list must fail open, not dead-arm the sweep",
    );
  });

  test("events override state.signals for the item set (precedence, like every signal)", () => {
    // state.signals says all-fresh, but the live event stream carries a new
    // unstamped item 3954. Events take precedence (the _signal_present contract).
    const state = orchGuardBaseState({
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921" },
      orch_triage_item_stamps: { "3921": ORCH_NOW - 5 }, // 3921 fresh
    });
    const events = [
      { type: "signal", name: "orch_needs_triage_items", value: "3921 3954" },
    ];
    const { plan, stateAfter } = runOrchGuard(state, events);
    assert.ok(findSweepOrch(plan), "the event-supplied new item 3954 makes the set eligible");
    assert.deepEqual(
      stateAfter.orch_triage_item_stamps,
      { "3921": ORCH_NOW, "3954": ORCH_NOW },
      "the event-overridden current set is what gets stamped on fire",
    );
  });

  test("#3939 per-item suppression falls through to the untriaged_orphans_orch trigger (INV-6)", () => {
    // The orch-specific nuance: sweep_orch has TWO OR-composed triggers. Here
    // needs_triage_orch is present but every item is inside its backoff window
    // (suppressed), AND untriaged_orphans_orch is also present. The needs_triage
    // branch must NOT short-circuit return None — control FALLS THROUGH to the
    // orphan check, which dispatches. The orphan dispatch proves the fall-through
    // happened; the unchanged stamp map proves the needs_triage branch was
    // suppressed (it would have stamped on fire).
    const state = orchGuardBaseState({
      signals: {
        needs_triage_orch: true,
        orch_needs_triage_items: "3921",
        untriaged_orphans_orch: true,
      },
      orch_triage_item_stamps: { "3921": ORCH_NOW - 5 }, // 3921 fresh → suppress
    });
    const { plan, stateAfter } = runOrchGuard(state);
    const a = findSweepOrch(plan);
    assert.ok(a, "a live orphan-routing opportunity must still dispatch when the triage lane is parked");
    assert.equal(
      a.reason,
      "untriaged orphans on orch board (no actionable label)",
      "the dispatch came from the FALL-THROUGH orphan branch, not the suppressed triage branch",
    );
    assert.deepEqual(
      stateAfter.orch_triage_item_stamps,
      { "3921": ORCH_NOW - 5 },
      "the suppressed triage branch stamped nothing; the orphan branch never stamps",
    );
  });

  test("#3939 untriaged_orphans_orch bypasses the per-item guard entirely (INV-7)", () => {
    // The orphan trigger receives NO per-item stamp/backoff guard. With no
    // needs_triage_orch signal at all and no item set, the orphan branch still
    // dispatches unconditionally (orphans are structurally self-resolving).
    const state = orchGuardBaseState({
      signals: { untriaged_orphans_orch: true },
    });
    const { plan, stateAfter } = runOrchGuard(state);
    const a = findSweepOrch(plan);
    assert.ok(a, "untriaged_orphans_orch must dispatch with no per-item guard in the path");
    assert.equal(
      stateAfter.orch_triage_item_stamps,
      undefined,
      "the orphan path never touches the per-item stamp map",
    );
  });

  test("relaunch (#5717): a run seeded --carry-from a prior doc with every item stamped fires no sweep_orch; one new item fires exactly one", () => {
    const prior = { orch_triage_item_stamps: { "5649": ORCH_NOW - 20, "5658": ORCH_NOW - 20 } };
    const items = { needs_triage_orch: true, orch_needs_triage_items: "5649 5658" };
    const quiet = seedRelaunchedState(prior, ORCH_NOW - 1);
    quiet.signals = items;
    assert.equal(findSweepOrch(runOrchGuard(quiet).plan), undefined, "the guard spans the relaunch");

    const fresh = seedRelaunchedState(prior, ORCH_NOW - 1);
    fresh.signals = { ...items, orch_needs_triage_items: "5649 5658 5700" };
    const { plan } = runOrchGuard(fresh);
    assert.equal((plan.actions ?? []).filter(sweepOrchDispatch).length, 1, "a new item still fires once (#3939 INV-2)");
  });

  test("relaunch (#5717): a carried stamp older than the backoff reads as absent and fires", () => {
    const prior = { orch_triage_item_stamps: { "5649": ORCH_NOW - (ORCH_BACKOFF_SEC + 60) } };
    const state = seedRelaunchedState(prior, ORCH_NOW - 1);
    state.signals = { needs_triage_orch: true, orch_needs_triage_items: "5649" };
    assert.ok(findSweepOrch(runOrchGuard(state).plan));
  });

  test("sweep_orch excluded under target-only scope (the guard never bypasses scope)", () => {
    const state = orchGuardBaseState({
      scope: "target-only",
      signals: { needs_triage_orch: true, orch_needs_triage_items: "3921" },
    });
    const { plan } = runOrchGuard(state);
    assert.equal(
      findSweepOrch(plan),
      undefined,
      "target-only scope must exclude the orch sweep class regardless of eligibility",
    );
  });
});

// ---------------------------------------------------------------------------
// PR gate — absent check-runs made readable (issue #4240)
//
// "No checks reported" was unreadable to the loop: a conflicting (DIRTY) PR, a
// repo-wide push/pull_request trigger outage, and "CI has not started yet" all
// presented identically (PR #4236 sat permanently unmergeable and silent for
// 3h). The Turn Snapshot now pre-resolves per-PR gate state into four signals
// — orch_prs_dirty / orch_prs_unchecked / orch_prs_behind (space-separated PR
// numbers) + orch_ci_trigger_stale (boolean) — and decide.py acts on them
// PURELY: state them in debug.pr_gate every turn, hold auto-merge for
// dirty/unchecked PRs, surface-pr dirty/unchecked PRs, and update-branch
// quiescent BEHIND PRs (the ADR-0007 action type that had zero emitters).
// Design-concept issue-4240 (INV-A..INV-J).
// ---------------------------------------------------------------------------

describe("decide.py — PR gate: absent check-runs made readable (issue #4240)", () => {
  function qaPass(pr: number, tier = 1): any {
    return {
      type: "qa-verdict",
      pr_number: pr,
      tier,
      mechanical: null,
      has_scope_justification: false,
      verdict: "PASS",
    };
  }

  test("#4240 INV-A: empty signals -> debug.pr_gate present with all four keys (absence is never silent)", () => {
    const plan = runDecide(ledgerState(), null);
    const gate = plan.debug?.pr_gate;
    assert.ok(gate, "every plan must carry debug.pr_gate");
    assert.deepEqual(
      Object.keys(gate).sort(),
      ["behind", "ci_trigger_stale", "dirty", "unchecked"],
      "all four keys present even when every bucket is empty",
    );
    assert.deepEqual(gate.dirty, []);
    assert.deepEqual(gate.unchecked, []);
    assert.deepEqual(gate.behind, []);
    assert.equal(gate.ci_trigger_stale, false);
  });

  test("#4240 INV-A edge: the stamp survives a TERMINATING turn (every plan, not just busy ones)", () => {
    // A budget-exhausted state terminates the turn at step 1 — the
    // pr_gate stamp must already be on the plan by then.
    const plan = runDecide(ledgerState({ cumulative_tokens: 2_000_001 }), null);
    assert.ok(findAction(plan, (a) => a.type === "terminate"), "sanity: this turn terminates");
    assert.ok(plan.debug?.pr_gate, "a terminating plan carries debug.pr_gate too");
  });

  test("#4240 INV-B: qa-verdict PASS for a dirty PR -> NO auto-merge, reasons name hold:#N:dirty", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4236" } }),
      null,
      [qaPass(4236)],
    );
    assert.equal(
      findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 4236),
      undefined,
      "auto-merge on a DIRTY PR arms --auto on a branch that can never go green",
    );
    assert.ok(
      (plan.reasons ?? []).includes("hold:#4236:dirty"),
      "the reasons list must name the hold: hold:#4236:dirty",
    );
  });

  test("#4240 INV-B: same hold for an unchecked PR (hold:#N:unchecked)", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_unchecked: "4237" } }),
      null,
      [qaPass(4237)],
    );
    assert.equal(
      findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 4237),
      undefined,
      "nothing can go green on a PR with zero check-runs",
    );
    assert.ok((plan.reasons ?? []).includes("hold:#4237:unchecked"));
  });

  test("#4240 INV-B contrast: the same PASS for a PR in NO bucket still auto-merges", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4236" } }),
      null,
      [qaPass(5000)],
    );
    assert.ok(
      findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 5000),
      "an unaffected PR must not inherit the hold",
    );
  });

  test("#4807 INV-7: orch_prs_dirty alone (the whole bucket) -> hold only, ZERO surface-pr", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_dirty: "4236" } }), null);
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.equal(surfaces.length, 0);
  });

  test("#4807 INV-7: orch_prs_dirty_surface pair -> surface-pr cause dirty carrying closing_issue", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4236 4300", orch_prs_dirty_surface: "4236:4100 4300:none" } }),
      null,
    );
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.equal(surfaces.length, 2);
    assert.equal(surfaces[0].pr_number, 4236);
    assert.equal(surfaces[0].cause, "dirty");
    assert.equal(surfaces[0].closing_issue, 4100);
    assert.equal(surfaces[1].pr_number, 4300);
    assert.equal("closing_issue" in surfaces[1], false, "an ambiguous anchor carries no closing_issue");
  });

  test("#4807 INV-7: malformed orch_prs_dirty_surface tokens are dropped (fail-closed, never surfaced)", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_dirty_surface: "abc 12:x :5 7:8:9" } }), null);
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length, 0);
  });

  test("#5400 INV-6: one surface-pr cause no-closing-issue per flagged PR, no closing_issue handoff", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_no_closing_issue: "5375 5386" } }), null);
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.deepEqual(surfaces.map((a: any) => a.pr_number), [5375, 5386]);
    assert.ok(surfaces.every((a: any) => a.cause === "no-closing-issue" && !("closing_issue" in a)));
  });

  test("#5400 INV-6: a PR in both unchecked and no-closing-issue gets ONE surface-pr (unchecked); sibling keeps no-closing-issue", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_unchecked: "5375", orch_prs_no_closing_issue: "5375 5386" } }), null);
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.deepEqual(surfaces.map((a: any) => [a.pr_number, a.cause]), [[5375, "unchecked"], [5386, "no-closing-issue"]]);
  });

  test("#5400 INV-6: while ci_trigger_stale the unchecked arm is held, so the no-closing-issue surface still fires", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_unchecked: "5375", orch_ci_trigger_stale: true, orch_prs_no_closing_issue: "5375" } }), null);
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.deepEqual(surfaces.map((a: any) => [a.pr_number, a.cause]), [[5375, "no-closing-issue"]]);
  });

  test("#4240 INV-C: unchecked + healthy trigger arm -> surface-pr with cause unchecked", () => {
    const plan = runDecide(ledgerState({ signals: { orch_prs_unchecked: "4236" } }), null);
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.equal(surfaces.length, 1);
    assert.equal(surfaces[0].pr_number, 4236);
    assert.equal(surfaces[0].cause, "unchecked");
  });

  test("#4240 INV-C: unchecked + ci_trigger_stale -> ZERO surface-pr, reasons hold:ci-trigger-stale, dispatch NOT suppressed (INV-E)", () => {
    // During a repo-wide trigger outage, surfacing every unchecked PR floods
    // ready-for-human with things no PR-level action fixes — hold instead.
    // ci_trigger_stale must never gate a dispatch (#4130's lesson).
    const state = ledgerState({
      signals: {
        orch_prs_unchecked: "4236 4237",
        orch_ci_trigger_stale: true,
        orch_work_available: true,
      },
    });
    const plan = runDecide(state, null);
    assert.equal(
      (plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length,
      0,
      "no surface-pr for unchecked PRs while the trigger arm is stale",
    );
    assert.ok((plan.reasons ?? []).includes("hold:ci-trigger-stale"));
    assert.ok(
      findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_orch"),
      "ci_trigger_stale must not suppress dispatch of any class (INV-E)",
    );
  });

  test("#4240 INV-D: three behind PRs -> exactly two update-branch actions, lowest numbers first", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_behind: "4290 4246 4311" } }),
      null,
    );
    const updates = (plan.actions ?? []).filter((a: any) => a.type === "update-branch");
    assert.equal(updates.length, 2, "capped at 2 per turn");
    assert.deepEqual(
      updates.map((a: any) => a.pr_number),
      [4246, 4290],
      "oldest-first = lowest PR number first",
    );
  });

  test("no-rebase-style signals arrive pre-filtered — decide.py never re-derives bucket membership", () => {
    // INV-G: decide.py is pure. Bucket membership (drafts, UNKNOWN, the grace
    // window, ready-for-human / no-rebase labels) is the Turn Snapshot's job; a PR
    // absent from the signals lands in NO bucket here. Pin that a PR that is
    // BOTH dirty-listed and qa-PASSED is held, while a sibling clean PR in the
    // SAME turn still merges — the buckets are per-PR, never a global brake.
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4236" } }),
      null,
      [qaPass(4236), qaPass(4238)],
    );
    assert.equal(findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 4236), undefined);
    assert.ok(findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === 4238));
  });

  test("signal events take precedence over state.signals (the _signal_present seam)", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty_surface: "4236:none" } }),
      null,
      [{ type: "signal", name: "orch_prs_dirty_surface", value: "4299:none" }],
    );
    const surfaces = (plan.actions ?? []).filter((a: any) => a.type === "surface-pr");
    assert.equal(surfaces.length, 1);
    assert.equal(surfaces[0].pr_number, 4299, "the event-borne bucket wins");
  });

  test("#4240 INV-B under the emergency brake: still zero auto-merge, exactly one route-prs-to-review (no regression)", () => {
    const s = ledgerState({ signals: { orch_prs_dirty: "4236", orch_prs_unchecked: "4237" } });
    s.emergency_brake = { engaged: true };
    const plan = runDecide(s, null, [qaPass(4236), qaPass(4237)]);
    assert.equal(
      (plan.actions ?? []).filter((a: any) => a.type === "auto-merge").length,
      0,
      "the brake still overrides every depth verdict",
    );
    const routes = (plan.actions ?? []).filter((a: any) => a.type === "route-prs-to-review");
    assert.equal(routes.length, 1, "the brake's route-prs-to-review is unchanged by the PR gate");
  });
});

// ---------------------------------------------------------------------------
// Issues #4460 + #5058 — the red-CI arm of the provenance-agnostic resume
// pick (dev_orch selector) + the cap-exhausted surface-pr (_rule_pr_gate).
// The pick sits AFTER the #3866 dev_resume_pending drain and BEFORE the
// orch_work_available gate — placement IS the deliberate bypass of the
// grill yield and pool-sizing. A pick listed in `orch_prs_red_resume` (red
// on a required check, closing issue NOT needs-dev-resume) is capped at
// RED_FORWARD_FIX_CAP per PR; any provenance qualifies (#5058).
// ---------------------------------------------------------------------------

describe("decide.py — red-CI forward-fix arm of the unified resume pick (issues #4460, #5058)", () => {
  const FIX_SIGNAL = "issue-4240:4433:worktree-agent-glm-4240-1789";

  function glmState(overrides: LedgerOverrides = {}): any {
    // The pick + its red-CI cap scope first, then the case's own signals
    // layered on top, so a case can add e.g. orch_pending_grill_anchor.
    const merged: LedgerOverrides = { ...overrides };
    merged.signals = {
      orch_dev_resume_pick: FIX_SIGNAL,
      orch_prs_red_resume: "4433",
      ...(overrides.signals ?? {}),
    };
    return ledgerState(merged);
  }

  function devOrchDispatches(plan: any): any[] {
    return (plan.actions ?? []).filter(
      (a: any) => a.type === "dispatch" && a.slot === "dev_orch",
    );
  }

  test("#4460 INV-6: a red-arm pick pins dev_orch with anchor/resume/resume_branch/forward_fix_pr", () => {
    // Deliberately NO orch_work_available — the stranded anchor is not
    // ready-for-agent; honouring the gate here is exactly the zero-owner
    // strand #4460 closed.
    const s = glmState();
    assert.equal(s.signals.orch_work_available, undefined);
    const plan = runDecide(s, null);
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1, `expected exactly one pinned dispatch: ${JSON.stringify(d)}`);
    assert.equal(d[0].skill, "hydra-dev");
    assert.deepEqual(d[0].intent, {
      kind: "ForwardFixRed",
      anchor: "issue-4240",
      branch: "worktree-agent-glm-4240-1789",
      pr: 4433,
    });
    assert.equal(d[0].prompt_args, undefined, "an intent action carries no prompt_args bag");
    assert.match(d[0].reason, /red PR forward-fix/);
    assert.match(d[0].reason, /#5058/);
  });

  test("#5058: a NON-GLM red PR gets the identical capped forward-fix (no provenance gate)", () => {
    const s = glmState({ signals: { orch_dev_resume_pick: "issue-4240:4433:worktree-agent-a5706403c05633ec3" } });
    const d = devOrchDispatches(runDecide(s, null));
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.branch, "worktree-agent-a5706403c05633ec3");
    assert.match(d[0].reason, /red PR forward-fix/);
  });

  test("#5318 INV-7: no per-run tracker and no surface-pr exhaustion arm - a stale tracker value changes nothing", () => {
    // The old cap (RED_FORWARD_FIX_CAP=2) is the seam's red-ci-forward-fix Live
    // Cap now: it parks the issue at the third claim and the parked issue falls
    // out of the resume pick. decide.py keeps no counter, so even a leftover
    // `red_forward_fix_attempts` at/over the old cap still dispatches, and no
    // `surface-pr red-forward-fix-exhausted` is ever emitted.
    for (const attempts of [0, 1, 2, 5]) {
      const s = glmState();
      (s as any).red_forward_fix_attempts = { "4433": attempts };
      const plan = runDecide(s, null);
      assert.equal(devOrchDispatches(plan).length, 1, `attempts=${attempts}`);
      assert.equal((plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length, 0);
    }
  });

  test("#5058: the needs-dev-resume arm dispatches without the red-CI reason and never surfaces", () => {
    const s = glmState({ signals: { orch_prs_red_resume: "" } });
    const plan = runDecide(s, null);
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1);
    assert.match(d[0].reason, /durable dev resume/);
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length, 0);
  });

  test("#5319 belt: a red-arm pick whose issue is parked (the red-ci-forward-fix cap's outcome) never dispatches", () => {
    const s = glmState({ signals: { orch_parked_issues: [4240] } });
    const plan = runDecide(s, null);
    assert.equal(devOrchDispatches(plan).length, 0);
  });

  test("#4460 INV-6 sequencing: a pending dev_resume_pending record outranks the red-arm pick (the #3866 drain runs first)", () => {
    const s = glmState();
    s.dev_resume_pending = [{ anchor: "issue-100", branch: "worktree-agent-glm-100-1" }];
    const plan = runDecide(s, null);
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.kind, "ResumeBranch");
    assert.equal(d[0].intent.anchor, "issue-100", "the resume record must win");
  });

  test("#4460 INV-6 bypass: a pending grill anchor does NOT yield the pin (the stranded PR's artifact already exists)", () => {
    const s = glmState({
      signals: { orch_pending_grill_anchor: "issue-999" },
    });
    const plan = runDecide(s, null);
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.pr, 4433);
  });

  test("`none` / absent / malformed signal spellings are fully dormant", () => {
    for (const bad of ["none", "", "issue-4240:4433", "4240:4433:branch", "issue-x:4433:branch", "issue-0:4433:branch"]) {
      const plan = runDecide(
        ledgerState({ signals: { orch_dev_resume_pick: bad, orch_prs_red_resume: "4433" } }),
        null,
      );
      assert.equal(devOrchDispatches(plan).length, 0, `signal "${bad}" must never pin`);
      assert.equal(
        (plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length,
        0,
        `signal "${bad}" must never surface`,
      );
    }
    // Absent key entirely.
    const plan = runDecide(ledgerState(), null);
    assert.equal(devOrchDispatches(plan).length, 0);
  });

  test("signal EVENTS take precedence over state.signals (the _pr_gate_numbers seam, mirrored)", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_dev_resume_pick: "none", orch_prs_red_resume: "4433" } }),
      null,
      [{ type: "signal", name: "orch_dev_resume_pick", value: FIX_SIGNAL }],
    );
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1, "the event-borne signal wins");
    assert.equal(d[0].intent.pr, 4433);
  });

  test("#5318 INV-7: main() persists NO red_forward_fix_attempts tracker after the turn", () => {
    const t = makeTmp();
    try {
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(glmState())));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      runDecideOnFiles(t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(
        persisted.red_forward_fix_attempts,
        undefined,
        "the per-run tracker is retired: the seam's cap owns the count",
      );
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a busy dev_orch slot means no pin and no bump (the pin rides the normal slot-free pipeline)", () => {
    const s = glmState({
      slots: {
        dev_orch: { task_id: "abc", status: "running" },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
        design_concept_orch: null,
      },
    });
    const plan = runDecide(s, null);
    assert.equal(devOrchDispatches(plan).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Issue #4518 — the Claude-lane durable resume pick. INV-2 of the approved
// design concept: a `needs-dev-resume` issue with an open non-draft PR pins a
// dev_orch resume from the LABEL + PR ledger (the Turn Snapshot's
// `orch_dev_resume_pick`), independent of `orch_work_available` and of
// whether `state.dev_resume_pending` still holds a record — state.json is a
// cache that a Pace Gate relaunch or a quota-capped run loses. Ordered AFTER
// the in-state #3866 drain. Since #5058 it is the ONE provenance-agnostic
// pick (the GLM-only #4460 pin is folded in).
// ---------------------------------------------------------------------------

describe("decide.py — durable dev resume pick (issues #4518, #5058)", () => {
  const RESUME_PICK = "issue-4510:4532:worktree-agent-a5706403c05633ec3";

  function resumeState(overrides: LedgerOverrides = {}): any {
    const merged: LedgerOverrides = { ...overrides };
    merged.signals = {
      orch_dev_resume_pick: RESUME_PICK,
      ...(overrides.signals ?? {}),
    };
    return ledgerState(merged);
  }

  function devOrchDispatches(plan: any): any[] {
    return (plan.actions ?? []).filter(
      (a: any) => a.type === "dispatch" && a.slot === "dev_orch",
    );
  }

  test("a label-derived pick pins a dev_orch resume with no orch_work_available and no dev_resume_pending record", () => {
    const s = resumeState();
    assert.equal(s.signals.orch_work_available, undefined);
    assert.deepEqual(s.dev_resume_pending, []);
    const d = devOrchDispatches(runDecide(s, null));
    assert.equal(d.length, 1, `expected exactly one pinned dispatch: ${JSON.stringify(d)}`);
    assert.equal(d[0].skill, "hydra-dev");
    assert.deepEqual(d[0].intent, {
      kind: "ForwardFixRed",
      anchor: "issue-4510",
      branch: "worktree-agent-a5706403c05633ec3",
      pr: 4532,
    });
    assert.match(d[0].reason, /#4518/);
  });

  test("ordering: an in-state dev_resume_pending record outranks the label-derived pick", () => {
    const s = resumeState();
    s.dev_resume_pending = [{ anchor: "issue-100", branch: "worktree-agent-abc" }];
    const d = devOrchDispatches(runDecide(s, null));
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.kind, "ResumeBranch");
    assert.equal(d[0].intent.anchor, "issue-100", "the in-state drain runs first");
  });

  test("a label-arm pick (not in orch_prs_red_resume) never bumps the red-CI cap tracker", () => {
    const t = makeTmp();
    try {
      const s = resumeState({ signals: { orch_prs_red_resume: "4433" } });
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(s)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const d = devOrchDispatches(runDecideOnFiles(t));
      assert.equal(d.length, 1);
      assert.equal(d[0].intent.anchor, "issue-4510");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(
        persisted.red_forward_fix_attempts,
        undefined,
        "the red-CI cap tracker belongs to the red arm alone",
      );
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("the pick bypasses a pending grill anchor (the PR exists; so does its artifact)", () => {
    const s = resumeState({ signals: { orch_pending_grill_anchor: "issue-999" } });
    const d = devOrchDispatches(runDecide(s, null));
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.anchor, "issue-4510");
  });

  test("`none` / absent / malformed resume-pick spellings fail closed to no pin", () => {
    for (const bad of ["none", "", "issue-4510:4532", "4510:4532:branch", "issue-x:4532:branch", "issue-0:4532:branch", "issue-4510:0:branch"]) {
      const plan = runDecide(ledgerState({ signals: { orch_dev_resume_pick: bad } }), null);
      assert.equal(devOrchDispatches(plan).length, 0, `signal "${bad}" must never pin`);
    }
    assert.equal(devOrchDispatches(runDecide(ledgerState(), null)).length, 0);
  });

  test("signal EVENTS take precedence over state.signals for the resume pick", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_dev_resume_pick: "none" } }),
      null,
      [{ type: "signal", name: "orch_dev_resume_pick", value: RESUME_PICK }],
    );
    const d = devOrchDispatches(plan);
    assert.equal(d.length, 1, "the event-borne signal wins");
    assert.equal(d[0].intent.pr, 4532);
  });

  test("a busy dev_orch slot means no resume pin (the pick rides the normal slot-free pipeline)", () => {
    const s = resumeState({
      slots: {
        dev_orch: { task_id: "abc", status: "running" },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
        design_concept_orch: null,
      },
    });
    assert.equal(devOrchDispatches(runDecide(s, null)).length, 0);
  });

  test("a red-arm pick (in orch_prs_red_resume) pins the forward-fix and writes no tracker", () => {
    const t = makeTmp();
    try {
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(ledgerState({ signals: { orch_dev_resume_pick: "issue-4240:4433:worktree-agent-glm-4240-1789", orch_prs_red_resume: "4433" } }))));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const d = devOrchDispatches(runDecideOnFiles(t));
      assert.equal(d.length, 1);
      assert.equal(d[0].intent.pr, 4433);
      assert.match(d[0].reason, /red PR forward-fix/);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.red_forward_fix_attempts, undefined);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// QA merge guard — a PASS is bound to the PR's current head SHA (issue #4737)
//
// #4380: a PASS armed auto-merge, a fix was pushed, the re-review FAILed, and
// GitHub merged 4s later. INV-007 (`qa_verdict == PASS`) never checked that
// the PASS was for the head actually merging. A qa-verdict event now MAY carry
// `verdict_sha` (the trailer's `sha=`) + `head_sha`; when either is present a
// PASS auto-merges only when verdict_sha is a hex prefix of head_sha
// (`sha=unknown` never matches). Neither field -> legacy INV-007-only path.
// ---------------------------------------------------------------------------

describe("decide.py — QA merge guard: stale-SHA PASS holds (issue #4737)", () => {
  const HEAD = "0123456789abcdef0123456789abcdef01234567";
  function qaPass(pr: number, extra: Record<string, unknown> = {}): any {
    return {
      type: "qa-verdict",
      pr_number: pr,
      tier: 3,
      mechanical: null,
      has_scope_justification: false,
      verdict: "PASS",
      ...extra,
    };
  }
  const armed = (plan: any, pr: number) =>
    findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === pr);

  test("#4737: PASS whose verdict_sha is the current head -> auto-merge", () => {
    const plan = runDecide(ledgerState(), null, [
      qaPass(4801, { verdict_sha: HEAD.slice(0, 12), head_sha: HEAD, verdict_at_head: true }),
    ]);
    assert.ok(armed(plan, 4801), "a PASS bound to the current head must auto-merge");
    assert.ok(!(plan.reasons ?? []).includes("hold:#4801:stale-verdict"));
  });

  test("#4737: PASS reviewed at an older head -> NO auto-merge, reasons name hold:#N:stale-verdict", () => {
    const plan = runDecide(ledgerState(), null, [
      qaPass(4802, { verdict_sha: "fedcba987654", head_sha: HEAD, verdict_at_head: false }),
    ]);
    assert.equal(armed(plan, 4802), undefined, "a stale-SHA PASS must never arm auto-merge");
    assert.ok((plan.reasons ?? []).includes("hold:#4802:stale-verdict"));
  });

  test("#4737: sha=unknown never counts as a match -> hold", () => {
    const plan = runDecide(ledgerState(), null, [
      qaPass(4803, { verdict_sha: "unknown", head_sha: HEAD, verdict_at_head: false }),
    ]);
    assert.equal(armed(plan, 4803), undefined);
    assert.ok((plan.reasons ?? []).includes("hold:#4803:stale-verdict"));
  });

  test("#4737: SHA evidence with a missing or blank head -> hold (fail closed)", () => {
    const plan = runDecide(ledgerState(), null, [
      qaPass(4804, { verdict_sha: HEAD.slice(0, 12), verdict_at_head: false }),
      qaPass(4805, { verdict_sha: HEAD.slice(0, 12), head_sha: "", verdict_at_head: false }),
    ]);
    assert.equal(armed(plan, 4804), undefined);
    assert.equal(armed(plan, 4805), undefined);
  });

  test("#4737 contrast: an event with neither SHA field keeps the legacy INV-007 path", () => {
    const plan = runDecide(ledgerState(), null, [qaPass(4806)]);
    assert.ok(armed(plan, 4806), "legacy producers without SHA fields still auto-merge on PASS");
  });

  test("#5078 INV-7: SHA evidence without verdict_at_head is STALE (fail closed); decide.py never re-derives the sha rule", () => {
    const plan = runDecide(ledgerState(), null, [
      // Matching SHAs, but the producer did not bind them: must not arm.
      qaPass(4808, { verdict_sha: HEAD.slice(0, 12), head_sha: HEAD }),
    ]);
    assert.equal(armed(plan, 4808), undefined);
    assert.ok((plan.reasons ?? []).includes("hold:#4808:stale-verdict"));
  });

  test("#4737: a FAIL is still held by INV-007 regardless of SHA fields", () => {
    const plan = runDecide(ledgerState(), null, [
      qaPass(4807, { verdict: "FAIL", verdict_sha: HEAD.slice(0, 12), head_sha: HEAD, verdict_at_head: true }),
    ]);
    assert.equal(armed(plan, 4807), undefined);
  });
});

// ---------------------------------------------------------------------------
// research_target 6h re-fire interval (issue #4611)
//
// `target_board_research_due` (= 0 ready-for-agent on the Target board) is also
// true whenever the board is PR-saturated, so research_target re-dispatched on
// every free decide turn. decide.py now stamps
// `signal_last_fired.research_target` at plan time and suppresses the slot
// (outcome `cooldown`) until RESEARCH_TARGET_REFIRE_SEC (default 6h) elapses.
// ---------------------------------------------------------------------------

describe("decide.py — research_target re-fire interval (issue #4611)", () => {
  const isResearchTarget = (a: any) => a.type === "dispatch" && a.slot === "research_target";
  const rtDecision = (plan: any) =>
    (plan.events ?? []).find(
      (e: any) => e.event === "dispatch_decision" && e.class === "research_target",
    );
  const nowSec = () => Math.floor(Date.now() / 1000);

  test("stamp within 6h suppresses research_target with a cooldown dispatch_decision naming #4611", () => {
    const state = ledgerState({
      signals: { target_board_research_due: true },
      signal_last_fired: { health: 0, research_target: nowSec() - 3600 },
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isResearchTarget), undefined,
      "research_target must not re-dispatch inside its 6h re-fire interval");
    const ev = rtDecision(plan);
    assert.ok(ev, "a dispatch_decision event must be emitted for research_target");
    assert.equal(ev.outcome, "cooldown");
    assert.match(String(ev.reason), /4611/, "the reason must name issue #4611");
  });

  test("stamp older than 6h dispatches and persists a fresh plan-time stamp", () => {
    const t = makeTmp();
    try {
      const before = nowSec();
      const state = ledgerState({
        signals: { target_board_research_due: true },
        signal_last_fired: { health: 0, research_target: before - 7 * 3600 },
      });
      const plan = runDecide(state, null, [], t);
      const dispatch = findAction(plan, isResearchTarget);
      assert.ok(dispatch, "research_target must dispatch once the interval has elapsed");
      assert.equal(dispatch.skill, "hydra-target-research");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.ok(persisted.signal_last_fired.research_target >= before,
        "decide.py must persist signal_last_fired.research_target at plan time (#4611 INV-3/INV-4)");
      // The very next turn (same state file, signal still present) is suppressed.
      const next = runDecideOnFiles(t);
      assert.equal(findAction(next, isResearchTarget), undefined,
        "the turn after a research_target dispatch must be inside the re-fire interval");
      assert.equal(rtDecision(next)?.outcome, "cooldown");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("absent stamp is a cold start — research_target dispatches immediately", () => {
    const state = ledgerState({ signals: { target_board_research_due: true } });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, isResearchTarget),
      "a never-fired research_target (no stamp) must be eligible (#4611 INV-2)");
  });

  test("HYDRA_RESEARCH_TARGET_REFIRE_SEC env override is honoured", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        signals: { target_board_research_due: true },
        signal_last_fired: { health: 0, research_target: nowSec() - 120 },
      });
      writeDecideInputs(t, state);
      const plan = runDecideOnFiles(t, { env: { HYDRA_RESEARCH_TARGET_REFIRE_SEC: "60" } });
      assert.ok(findAction(plan, isResearchTarget),
        "a 60s override with a 120s-old stamp must dispatch");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("inside the interval the outcome is cooldown even without the trigger signal", () => {
    const state = ledgerState({
      signals: {},
      signal_last_fired: { health: 0, research_target: nowSec() - 3600 },
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isResearchTarget), undefined);
    assert.equal(rtDecision(plan)?.outcome, "cooldown",
      "cooldown-first attribution, mirroring _select_for_signal");
  });

  test("orch-only scope: an excluded research_target neither dispatches nor gets stamped", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        scope: "orch-only",
        signals: { target_board_research_due: true },
      });
      const plan = runDecide(state, null, [], t);
      assert.equal(findAction(plan, isResearchTarget), undefined);
      assert.notEqual(rtDecision(plan)?.outcome, "cooldown",
        "scope exclusion runs before the re-fire interval gate (#4611 INV-8)");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.signal_last_fired.research_target, state.signal_last_fired.research_target,
        "no stamp may be written for a scope-excluded research_target: the persisted value must equal the pre-turn seeded value");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4611 INV-8: the re-fire interval never gates dev_target", () => {
    const state = ledgerState({
      signals: { target_board_work_available: true, target_board_research_due: true },
      signal_last_fired: { health: 0, research_target: nowSec() - 60 },
    });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, (a) => a.type === "dispatch" && a.slot === "dev_target"),
      "dev_target dispatches unaffected by research_target's stamp");
    assert.equal(findAction(plan, isResearchTarget), undefined);
  });
});

// ---------------------------------------------------------------------------
// Issue #4807 — DIRTY-PR conflict fix-forward pin (dev_orch selector).
// ---------------------------------------------------------------------------

describe("decide.py — dirty PR conflict fix-forward pin (issue #4807)", () => {
  const DIRTY_FIX = "issue-4511:4818:worktree-agent-abc123";
  const RESUME_PICK = "issue-4510:4532:worktree-agent-a5706403c05633ec3";

  function devOrch(plan: any): any[] {
    return (plan.actions ?? []).filter((a: any) => a.type === "dispatch" && a.slot === "dev_orch");
  }

  test("orch_dirty_forward_fix pins a conflict_fix hydra-dev dispatch and no surface-pr", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4818", orch_dirty_forward_fix: DIRTY_FIX } }),
      null,
    );
    const d = devOrch(plan);
    assert.equal(d.length, 1);
    assert.equal(d[0].skill, "hydra-dev");
    assert.deepEqual(d[0].intent, {
      kind: "ForwardFixConflict",
      anchor: "issue-4511",
      branch: "worktree-agent-abc123",
      pr: 4818,
    });
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "surface-pr").length, 0);
  });

  test("a QA FAIL pending at the pinned PR's head selects the two-phase arm (issue #5253)", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4818", orch_dirty_forward_fix: DIRTY_FIX, orch_dirty_forward_fix_fail_pr: 4818 } }),
      null,
    );
    const d = devOrch(plan);
    assert.equal(d.length, 1);
    assert.deepEqual(d[0].intent, {
      kind: "ForwardFixConflictWithFail",
      anchor: "issue-4511",
      branch: "worktree-agent-abc123",
      pr: 4818,
    });
    assert.match(d[0].reason, /#4807/);
    assert.match(d[0].reason, /#5253/);
    assert.match(d[0].reason, /two-phase/);
  });

  test("a null or mismatched fail-pr field keeps the conflict-only arm byte-stable (issue #5253)", () => {
    for (const failPr of [null, 9999, "nonsense"]) {
      const plan = runDecide(
        ledgerState({ signals: { orch_prs_dirty: "4818", orch_dirty_forward_fix: DIRTY_FIX, orch_dirty_forward_fix_fail_pr: failPr } }),
        null,
      );
      const d = devOrch(plan);
      assert.equal(d.length, 1);
      assert.equal(d[0].intent.kind, "ForwardFixConflict", `fail_pr=${String(failPr)}`);
      assert.match(d[0].reason, /^dirty PR conflict fix-forward: PR 4818 \(issue #4511\) on worktree-agent-abc123 — merge origin\/master, one attempt per PR \(issue #4807\)$/);
    }
  });

  test("the conflict-fix pin outranks the #4518 resume pick", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_dirty_forward_fix: DIRTY_FIX, orch_dev_resume_pick: RESUME_PICK } }),
      null,
    );
    const d = devOrch(plan);
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.kind, "ForwardFixConflict");
  });

  test("`none` / malformed orch_dirty_forward_fix pins nothing", () => {
    for (const bad of ["none", "", "garbage", "issue-x:1:b", "issue-1:2"]) {
      const plan = runDecide(ledgerState({ signals: { orch_dirty_forward_fix: bad } }), null);
      assert.equal(devOrch(plan).length, 0, `value ${JSON.stringify(bad)} must not dispatch`);
    }
  });

  test("the sweep hold on a dirty PR is unchanged while a conflict fix is pinned", () => {
    const plan = runDecide(
      ledgerState({ signals: { orch_prs_dirty: "4818", orch_dirty_forward_fix: DIRTY_FIX } }),
      null,
      [{ type: "qa-verdict", pr_number: 4818, tier: 1, mechanical: null, has_scope_justification: false, verdict: "PASS" }],
    );
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "auto-merge").length, 0);
    assert.ok((plan.reasons ?? []).includes("hold:#4818:dirty"));
  });
});

// ---------------------------------------------------------------------------
// Issue #4808 — the no-PR durable resume pin (dev_orch selector). A
// `needs-dev-resume` issue with NO open PR referencing it is invisible to the
// #4518/#5058 pick (keys off an open PR);
// the Turn Snapshot's `orch_dev_resume_nopr_anchor` (lowest-numbered
// needs-dev-resume issue, in-flight-excluded, quiescent, fail-closed
// upstream) is the durable owner. Ordered AFTER the #3866 in-state drain and
// BEFORE the #4807/#4518 PR-keyed pins; NO state key — the durable cap
// is enforced at reap time (reap_stall.py), not here.
// ---------------------------------------------------------------------------

describe("decide.py — no-PR durable resume pin (issue #4808)", () => {
  const NOPR_ANCHOR = "issue-4806";
  const RESUME_PICK = "issue-4510:4532:worktree-agent-a5706403c05633ec3";
  const DIRTY_FIX = "issue-4511:4818:worktree-agent-abc123";

  function noprState(overrides: LedgerOverrides = {}): any {
    const merged: LedgerOverrides = { ...overrides };
    merged.signals = {
      orch_dev_resume_nopr_anchor: NOPR_ANCHOR,
      ...(overrides.signals ?? {}),
    };
    return ledgerState(merged);
  }

  function devOrch(plan: any): any[] {
    return (plan.actions ?? []).filter((a: any) => a.type === "dispatch" && a.slot === "dev_orch");
  }

  test("no-PR resume pin (#4808): dispatches hydra-dev with anchor+resume only, before the #4807/#4518 pins", () => {
    // Both PR-keyed pins are simultaneously live and LOSE to the no-PR
    // pin — placement before them is what makes the picks disjoint.
    const s = noprState({
      signals: {
        orch_dirty_forward_fix: DIRTY_FIX,
        orch_dev_resume_pick: RESUME_PICK,
        orch_prs_red_resume: "4532",
      },
    });
    const d = devOrch(runDecide(s, null));
    assert.equal(d.length, 1, `expected exactly one pinned dispatch: ${JSON.stringify(d)}`);
    assert.equal(d[0].skill, "hydra-dev");
    // INV-6: EXACTLY a ResumeSalvage - no branch, no PR (there is no PR to
    // name; the cap is reap-time, not here).
    assert.deepEqual(d[0].intent, { kind: "ResumeSalvage", anchor: NOPR_ANCHOR });
    assert.match(d[0].reason, /#4808/);
  });

  test("the pin fires with orch_work_available false and bypasses a pending grill anchor", () => {
    const s = noprState({
      signals: { orch_work_available: false, orch_pending_grill_anchor: "issue-999" },
    });
    const d = devOrch(runDecide(s, null));
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.anchor, NOPR_ANCHOR);
  });

  test("ordering: an in-state dev_resume_pending record outranks the no-PR pin (the #3866 drain runs first)", () => {
    const s = noprState();
    s.dev_resume_pending = [{ anchor: "issue-100", branch: "worktree-agent-abc" }];
    const d = devOrch(runDecide(s, null));
    assert.equal(d.length, 1, "the drain pops its record and returns — never two resumes in one turn");
    assert.equal(d[0].intent.anchor, "issue-100");
    assert.equal(d[0].intent.branch, "worktree-agent-abc");
  });

  test("`none` / absent spellings pin nothing", () => {
    for (const bad of ["none", ""] ) {
      const plan = runDecide(ledgerState({ signals: { orch_dev_resume_nopr_anchor: bad } }), null);
      assert.equal(devOrch(plan).length, 0, `signal "${bad}" must never pin`);
    }
    assert.equal(devOrch(runDecide(ledgerState(), null)).length, 0);
  });

  test("a malformed anchor value never pins (anchor_ref collapses non-positive/non-int)", () => {
    const t = makeTmp();
    try {
      const s = ledgerState();
      delete s.signals;
      s.turn_snapshot = turnSnapshot({});
      (s.turn_snapshot.signals as Record<string, unknown>).orch_dev_resume_nopr_anchor = "garbage";
      writeFileSync(t.state, JSON.stringify(s));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      assert.equal(devOrch(runDecideOnFiles(t)).length, 0);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a busy dev_orch slot means no pin (the anchor rides the normal slot-free pipeline)", () => {
    const s = noprState({
      slots: {
        dev_orch: { task_id: "abc", status: "running" },
        qa_orch: null, research_orch: null,
        dev_target: null, qa_target: null, research_target: null,
        design_concept_orch: null,
      },
    });
    assert.equal(devOrch(runDecide(s, null)).length, 0);
  });

  test("the pin writes NO state: nothing is queued into dev_resume_pending and no cap tracker exists", () => {
    const t = makeTmp();
    try {
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(noprState())));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      const d = devOrch(runDecideOnFiles(t));
      assert.equal(d.length, 1);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.deepEqual(persisted.dev_resume_pending, [], "the durable cap lives at reap time (INV-8), not in state");
      assert.equal(persisted.red_forward_fix_attempts, undefined);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// discover_target zero-yield back-off ladder (issue #4999)
//
// `target_backfill_idle` stays true whenever a discover_target dispatch finds
// NOTHING (the board stays idle), bootstrap re-arms the class's
// signal_last_fired to 0 every run (ALWAYS_ON_REARMED, by design), so the
// 30m class cooldown was the only gate — and it never held across the ~15-min
// pace-gate relaunch: 14 straight runs re-fired the class every ~30 minutes
// at ~73k tokens each, 0 filed. decide.py now keeps a per-class
// `state.zero_yield_backoff.<cls> = {streak, last_fired}` ladder:
// streak 0-2 → base behaviour, 3-5 → 4h between fires, 6+ → 24h (the #4302
// starvation floor — never fully dark). The streak resets ONLY on positive
// non-idle evidence (a needs-triage finding a productive pass files resets it
// on the next snapshot — no agent-output parsing).
// ---------------------------------------------------------------------------
describe("decide.py — discover_target zero-yield back-off (issue #4999)", () => {
  const isDiscoverTarget = (a: any) => a.type === "dispatch" && a.slot === "discover_target";
  const dtDecision = (plan: any) =>
    (plan.events ?? []).find(
      (e: any) => e.event === "dispatch_decision" && e.class === "discover_target",
    );
  const nowSec = () => Math.floor(Date.now() / 1000);
  const HOUR = 3600;

  function zy(streak: number, lastFired: number) {
    return { discover_target: { streak, last_fired: lastFired } };
  }

  test("#4999 INV-9: absent zero_yield_backoff behaves exactly like today — dispatch + first stamp", () => {
    const t = makeTmp();
    try {
      const before = nowSec();
      const state = ledgerState({ signals: { target_backfill_idle: true } });
      const plan = runDecide(state, null, [], t);
      assert.ok(findAction(plan, isDiscoverTarget),
        "a never-fired class (streak 0) must dispatch on the idle signal");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.discover_target.streak, 1,
        "the dispatch stamps streak=1 at plan time (INV-4)");
      assert.ok(persisted.zero_yield_backoff.discover_target.last_fired >= before,
        "the dispatch stamps last_fired=now at plan time (INV-4)");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4999 INV-1: streak < 3 is the base rung — recent last_fired still dispatches", () => {
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(2, nowSec() - 60),
    });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, isDiscoverTarget),
      "streak 2 → required_sec 0 → no back-off suppression");
  });

  test("#4999 INV-1: streak 3-5 inside 4h suppresses with a dedicated cooldown reason + debug payload", () => {
    const last = nowSec() - HOUR;
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(3, last),
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isDiscoverTarget), undefined,
      "streak 3 inside the 4h rung must not dispatch");
    const ev = dtDecision(plan);
    assert.ok(ev, "a dispatch_decision event must be emitted for discover_target");
    assert.equal(ev.outcome, "cooldown");
    assert.match(String(ev.reason), /zero-yield back-off \(#4999\): streak=3, \d+s remaining/,
      "the reason must name the back-off and the streak (INV-8), not the generic no-signal attribution");
    assert.deepEqual(plan.debug.discover_target_backoff, {
      streak: 3,
      last_fired: last,
      required_sec: 4 * HOUR,
    }, "plan.debug.discover_target_backoff records {streak, last_fired, required_sec} (INV-8)");
  });

  test("#4999 INV-1/INV-8: streak 3 past 4h dispatches, annotates the reason with the streak, persists streak=4", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        signals: { target_backfill_idle: true },
        zero_yield_backoff: zy(3, nowSec() - 5 * HOUR),
      });
      const plan = runDecide(state, null, [], t);
      const dispatch = findAction(plan, isDiscoverTarget);
      assert.ok(dispatch, "a rung whose wait elapsed must dispatch (never dark past the rung)");
      assert.match(String(dispatch.reason), /zero-yield back-off rung elapsed, streak=4/,
        "a dispatch on a rung above 0 annotates its reason with the streak (INV-8)");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.discover_target.streak, 4,
        "the dispatch increments the persisted streak (INV-4)");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4999 INV-1/INV-2: streak >= 6 waits 24h (the top rung equals the #4302 starvation floor)", () => {
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(6, nowSec() - 5 * HOUR),
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isDiscoverTarget), undefined,
      "streak 6 past the 4h rung but inside 24h must stay suppressed");
    assert.equal(plan.debug.discover_target_backoff.required_sec, 24 * HOUR,
      "the top rung is exactly 24h — no rung exceeds the starvation floor (INV-2)");
  });

  test("#4999 INV-2: streak >= 6 past 24h dispatches — the back-off never goes fully dark", () => {
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(6, nowSec() - 25 * HOUR),
    });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, isDiscoverTarget),
      "while the board stays idle the class still fires at least once per 24h (#4302)");
  });

  test("#4999 INV-2: a FUTURE last_fired stamp fails open — never suppresses past the floor", () => {
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(6, nowSec() + 10 * 24 * HOUR),
    });
    const plan = runDecide(state, null);
    assert.ok(findAction(plan, isDiscoverTarget),
      "a corrupt/future last_fired must not yield negative elapsed and wedge the class dark");
  });

  test("#4999 INV-3: the 1800s signal cooldown stays an independent necessary condition", () => {
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      // Back-off SATISFIED (streak 3, fired 5h ago) …
      zero_yield_backoff: zy(3, nowSec() - 5 * HOUR),
      // … but the ordinary 1800s class cooldown is ACTIVE (stamped by
      // stamp-slot.py at playbook time — decide.py only reads it).
      signal_last_fired: { health: 0, discover_target: nowSec() - 60 },
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isDiscoverTarget), undefined,
      "a satisfied back-off must not bypass the ordinary class cooldown");
    const ev = dtDecision(plan);
    assert.equal(ev.outcome, "cooldown");
    assert.match(String(ev.reason), /signal cooldown active/,
      "the ordinary cooldown keeps its own attribution (the back-off ANDs, never replaces)");
    assert.equal(plan.debug.discover_target_backoff, undefined,
      "no back-off debug payload on a turn the back-off did not suppress");
  });

  test("#4999 INV-4: a suppressed turn never increments — only a dispatch stamps", () => {
    const t = makeTmp();
    try {
      const last = nowSec() - HOUR;
      const state = ledgerState({
        signals: { target_backfill_idle: true },
        zero_yield_backoff: zy(3, last),
      });
      runDecide(state, null, [], t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.deepEqual(persisted.zero_yield_backoff.discover_target, { streak: 3, last_fired: last },
        "a back-off-suppressed turn must leave the ladder state byte-identical");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4999 INV-5: positive non-idle evidence resets the streak (a filed pass un-arms the ladder)", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        // A productive pass files needs-triage → the NEXT snapshot carries
        // needs_triage_target (idle is definitionally false then).
        signals: { needs_triage_target: true },
        zero_yield_backoff: zy(5, nowSec() - HOUR),
      });
      runDecide(state, null, [], t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.discover_target.streak, 0,
        "positive evidence zeroes the streak on the very turn it appears");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4999 INV-5: the reset runs before the scope skip — an orch-only scope still resets", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        scope: "orch-only",
        signals: { target_board_work_available: true },
        zero_yield_backoff: zy(5, nowSec() - HOUR),
      });
      runDecide(state, null, [], t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.discover_target.streak, 0,
        "the reset is independent of the cooldown/scope/burned/budget skips inside the loop");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("#4999 INV-5: a degraded board read HOLDS the ladder — no positive evidence, no reset", () => {
    const t = makeTmp();
    try {
      const last = nowSec() - HOUR;
      const state = ledgerState({
        // No idle signal AND no positive signal: the failed-read shape. The
        // three reset signals fail closed to false, so the streak must hold.
        signals: {},
        zero_yield_backoff: zy(5, last),
      });
      runDecide(state, null, [], t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.deepEqual(persisted.zero_yield_backoff.discover_target, { streak: 5, last_fired: last },
        "an outage must not silently restart the back-off clock");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("end to end: three consecutive idle fires arm the 4h rung against the fourth", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({ signals: { target_backfill_idle: true } });
      writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
      writeFileSync(t.cands, JSON.stringify(null));
      writeFileSync(t.events, JSON.stringify([]));
      // Fires 1-3: each dispatches (decide.py does not stamp
      // signal_last_fired for signal classes — stamp-slot.py does, at
      // playbook time — so consecutive CLI turns stay "cooled" here).
      for (let i = 1; i <= 3; i++) {
        const plan = runDecideOnFiles(t);
        assert.ok(findAction(plan, isDiscoverTarget), `fire ${i} must dispatch`);
        const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
        assert.equal(persisted.zero_yield_backoff.discover_target.streak, i);
      }
      // Fire 4, moments later: suppressed by the ladder (the observed
      // 14-run refire loop is what this rung stops).
      const suppressed = runDecideOnFiles(t);
      assert.equal(findAction(suppressed, isDiscoverTarget), undefined,
        "the 4th consecutive idle fire must hit the 4h rung");
      assert.match(String(dtDecision(suppressed)?.reason), /zero-yield back-off/);
      const held = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(held.zero_yield_backoff.discover_target.streak, 3,
        "the suppressed turn does not further increment");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// cleanup_target zero-yield back-off (issue #5051) — enrolled in the #4999 ladder
// ---------------------------------------------------------------------------
describe("decide.py — cleanup_target zero-yield back-off (issue #5051)", () => {
  const isCleanup = (a: any) => a.type === "dispatch" && a.slot === "cleanup_target";
  const decision = (plan: any) =>
    (plan.events ?? []).find(
      (e: any) => e.event === "dispatch_decision" && e.class === "cleanup_target",
    );
  const nowSec = () => Math.floor(Date.now() / 1000);
  const HOUR = 3600;
  const zy = (streak: number, lastFired: number) => ({
    cleanup_target: { streak, last_fired: lastFired },
  });

  test("#5051 INV-G: absent state dispatches and stamps streak=1", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({ signals: { target_backfill_idle: true } });
      const plan = runDecide(state, null, [], t);
      assert.ok(findAction(plan, isCleanup));
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.cleanup_target.streak, 1);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("streak 3 inside 4h suppresses with a cooldown decision naming the back-off", () => {
    const last = nowSec() - 2 * HOUR;
    const state = ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(3, last),
    });
    const plan = runDecide(state, null);
    assert.equal(findAction(plan, isCleanup), undefined);
    const ev = decision(plan);
    assert.equal(ev.outcome, "cooldown");
    assert.match(String(ev.reason), /zero-yield back-off \(#4999\): streak=3, \d+s remaining/);
    assert.deepEqual(plan.debug.cleanup_target_backoff, {
      streak: 3, last_fired: last, required_sec: 4 * HOUR,
    });
  });

  test("streak 3 past 4h dispatches with an annotated reason and apply=true", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        signals: { target_backfill_idle: true },
        zero_yield_backoff: zy(3, nowSec() - 5 * HOUR),
      });
      const plan = runDecide(state, null, [], t);
      const d = findAction(plan, isCleanup);
      assert.ok(d);
      assert.match(String(d.reason), /demote-only dead-export backfill/);
      assert.match(String(d.reason), /zero-yield back-off rung elapsed, streak=4/);
      assert.equal(d.prompt_args.apply, true);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.cleanup_target.streak, 4);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("streak 6 waits 24h, then dispatches", () => {
    const suppressed = runDecide(ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(6, nowSec() - 5 * HOUR),
    }), null);
    assert.equal(findAction(suppressed, isCleanup), undefined);
    assert.equal(suppressed.debug.cleanup_target_backoff.required_sec, 24 * HOUR);
    const fired = runDecide(ledgerState({
      signals: { target_backfill_idle: true },
      zero_yield_backoff: zy(6, nowSec() - 25 * HOUR),
    }), null);
    assert.ok(findAction(fired, isCleanup));
  });

  test("#5051 INV-D: a saturated skip never stamps", () => {
    const t = makeTmp();
    try {
      const state = ledgerState({
        signals: { target_backfill_idle: true, target_cleanup_board_saturated: true },
        zero_yield_backoff: zy(1, nowSec() - 5 * HOUR),
      });
      const plan = runDecide(state, null, [], t);
      assert.equal(findAction(plan, isCleanup), undefined);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.cleanup_target.streak, 1);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("positive evidence resets the streak; a degraded read holds it", () => {
    const t1 = makeTmp();
    const t2 = makeTmp();
    try {
      runDecide(ledgerState({
        signals: { needs_triage_target: true },
        zero_yield_backoff: zy(5, nowSec() - HOUR),
      }), null, [], t1);
      assert.equal(
        JSON.parse(readFileSync(t1.state, "utf-8")).zero_yield_backoff.cleanup_target.streak, 0);
      const last = nowSec() - HOUR;
      runDecide(ledgerState({ signals: {}, zero_yield_backoff: zy(5, last) }), null, [], t2);
      assert.deepEqual(
        JSON.parse(readFileSync(t2.state, "utf-8")).zero_yield_backoff.cleanup_target,
        { streak: 5, last_fired: last });
    } finally {
      rmSync(t1.dir, { recursive: true, force: true });
      rmSync(t2.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Durable QA-verdict recheck (issue #5052): a PASS-pending-CI PR the session
// forgot lands from the Turn Snapshot's orch_qa_verdict_recheck signal.
// ---------------------------------------------------------------------------

describe("decide.py — durable QA-verdict recheck (#5052)", () => {
  const HEAD = "0123456789abcdef0123456789abcdef01234567";
  const entry = (pr: number, extra: Record<string, unknown> = {}) => ({
    pr,
    tier: 3,
    verdict: "PASS",
    verdict_sha: HEAD.slice(0, 12),
    head_sha: HEAD,
    verdict_at_head: true,
    ...extra,
  });
  const armed = (plan: any, pr: number) => findAction(plan, (a) => a.type === "auto-merge" && a.pr_number === pr);
  const withRecheck = (entries: unknown[], extra: Record<string, unknown> = {}, o: LedgerOverrides = {}) =>
    ledgerState({ ...o, signals: { orch_qa_verdict_recheck: entries, ...extra } });

  test("#5052 INV-1/INV-9: a head-bound PASS recheck entry auto-merges with no session event, reason qa-recheck:#N", () => {
    const plan = runDecide(withRecheck([entry(5001)]), null, []);
    assert.ok(armed(plan, 5001), "the recheck entry must arm auto-merge");
    assert.ok((plan.reasons ?? []).includes("qa-recheck:#5001"));
    assert.ok((plan.reasons ?? []).includes("auto-merge:#5001"));
  });

  test("#5052 INV-4: a stale-SHA recheck entry holds (hold:#N:stale-verdict), never merges", () => {
    const plan = runDecide(withRecheck([entry(5002, { verdict_sha: "fedcba987654", verdict_at_head: false })]), null, []);
    assert.equal(armed(plan, 5002), undefined);
    assert.ok((plan.reasons ?? []).includes("hold:#5002:stale-verdict"));
  });

  test("#5052 INV-4: an unknown verdict_sha (unreadable guard) never merges", () => {
    const plan = runDecide(withRecheck([entry(5003, { verdict_sha: "unknown", verdict: "PENDING", verdict_at_head: false })]), null, []);
    assert.equal(armed(plan, 5003), undefined);
  });

  test("#5052 INV-4: FAIL and PENDING recheck entries never merge", () => {
    const plan = runDecide(withRecheck([entry(5004, { verdict: "FAIL" }), entry(5005, { verdict: "PENDING" })]), null, []);
    assert.equal(armed(plan, 5004), undefined);
    assert.equal(armed(plan, 5005), undefined);
  });

  test("#5052 INV-4: the dirty hold applies to recheck entries exactly as to session events", () => {
    const plan = runDecide(withRecheck([entry(5006)], { orch_prs_dirty: [5006] }), null, []);
    assert.equal(armed(plan, 5006), undefined);
    assert.ok((plan.reasons ?? []).includes("hold:#5006:dirty"));
  });

  test("#5052 INV-4: the emergency brake overrides recheck entries (zero auto-merge)", () => {
    const s = withRecheck([entry(5007)]);
    s.emergency_brake = { engaged: true };
    const plan = runDecide(s, null, []);
    assert.equal(armed(plan, 5007), undefined);
    assert.ok(findAction(plan, (a) => a.type === "route-prs-to-review"));
  });

  test("#5052 INV-5: a PR named by a session qa-verdict event is skipped by the recheck (event wins, one action)", () => {
    const sessionEvent = { type: "qa-verdict", pr_number: 5008, tier: 3, verdict: "PASS", verdict_sha: HEAD.slice(0, 12), head_sha: HEAD, verdict_at_head: true };
    const plan = runDecide(withRecheck([entry(5008), entry(5009)]), null, [sessionEvent]);
    const merges = (plan.actions ?? []).filter((a: any) => a.type === "auto-merge" && a.pr_number === 5008);
    assert.equal(merges.length, 1);
    assert.ok(!(plan.reasons ?? []).includes("qa-recheck:#5008"));
    assert.ok(armed(plan, 5009), "an unnamed recheck PR still lands the same turn");
  });

  test("#5052 INV-3/INV-7: a malformed recheck signal fails closed to no entries; the plan never raises", () => {
    for (const bad of ["5010", [{ pr: "x" }], [{ pr: 5011, tier: 9, verdict: "PASS", verdict_sha: "a", head_sha: "a" }], null]) {
      const plan = runDecide(ledgerState({ signals: { orch_qa_verdict_recheck: bad } }), null, []);
      assert.equal(armed(plan, 5010), undefined);
      assert.equal(armed(plan, 5011), undefined);
    }
  });

  test("#5052 INV-3: with no recheck signal at all (all-degraded) nothing merges", () => {
    const plan = runDecide(ledgerState(), null, []);
    assert.equal((plan.actions ?? []).filter((a: any) => a.type === "auto-merge").length, 0);
  });
});

// ---------------------------------------------------------------------------
// Terminating turn keeps its QA PASS (issue #5144, refs #4839): a turn whose
// termination rule trips still runs the auto-merge sweep, so a head-bound PASS
// fed that turn (session qa-verdict event OR #5052 recheck entry) becomes an
// `auto-merge` action in the SAME plan, with `terminate` LAST. Before the fix
// the plan was a lone `terminate` and the unattended parent hand-ran
// `gh pr merge --auto` after it (runs 23ad3521 / e8210e1a / 3c1beafe).
// ---------------------------------------------------------------------------

describe("decide.py — a terminating turn still arms its QA PASS (#5144)", () => {
  const HEAD = "89abcdef0123456789abcdef0123456789abcdef";
  const passEvent = (pr: number, extra: Record<string, unknown> = {}) => ({
    type: "qa-verdict",
    pr_number: pr,
    tier: 3,
    verdict: "PASS",
    verdict_sha: HEAD.slice(0, 12),
    head_sha: HEAD,
    verdict_at_head: true,
    ...extra,
  });
  const merges = (plan: any) => (plan.actions ?? []).filter((a: any) => a.type === "auto-merge");
  const lastIsTerminate = (plan: any, cause: string) => {
    const actions = plan.actions ?? [];
    assert.ok(actions.length > 0, "plan must carry actions");
    const last = actions[actions.length - 1];
    assert.equal(last.type, "terminate", `terminate must be the LAST action, got ${JSON.stringify(actions.map((a: any) => a.type))}`);
    assert.equal(last.cause, cause);
    assert.equal((actions as any[]).filter((a) => a.type === "terminate").length, 1, "exactly one terminate");
  };
  const noDispatchOrReap = (plan: any) => {
    const kinds = (plan.actions ?? []).map((a: any) => a.type);
    assert.ok(!kinds.includes("dispatch"), "a terminating turn must never dispatch");
    assert.ok(!kinds.includes("reap"), "a terminating turn must never reap");
  };
  // Dispatchable work present on every case, so a regression that let the
  // whole decision pipeline run on a terminating turn would show up as a
  // dispatch, not pass silently.
  const busyBoard = { orch_work_available: true };

  test("budget trip + session PASS in the same turn -> auto-merge then terminate(budget)", () => {
    const state = ledgerState({ cumulative_tokens: 2_000_001, signals: busyBoard });
    const plan = runDecide(state, null, [passEvent(4968)]);
    const m = merges(plan);
    assert.equal(m.length, 1, "the turn's PASS must be armed in the terminating plan");
    assert.equal(m[0].pr_number, 4968);
    assert.equal(m[0].tier, 3);
    lastIsTerminate(plan, "budget");
    noDispatchOrReap(plan);
    assert.ok((plan.reasons ?? []).includes("auto-merge:#4968"));
    assert.ok((plan.reasons ?? []).includes("termination"));
  });

  test("context_compaction turn cap + session PASS in the same turn -> auto-merge then terminate (the e8210e1a / 3c1beafe shape)", () => {
    const state = ledgerState({ context_compaction_turns: 8, signals: busyBoard });
    (state as any).turn = 7; // CLI bump (#1769) -> 8, a multiple of the cadence.
    const plan = runDecide(state, null, [passEvent(5066)]);
    assert.deepEqual(merges(plan).map((a: any) => a.pr_number), [5066]);
    lastIsTerminate(plan, "context_compaction");
    noDispatchOrReap(plan);
  });

  test("a #5052 recheck entry on a terminating turn is armed too (durable carry is not dropped by terminate)", () => {
    const state = ledgerState({
      cumulative_tokens: 2_000_001,
      signals: {
        ...busyBoard,
        orch_qa_verdict_recheck: [
          { pr: 4881, tier: 3, verdict: "PASS", verdict_sha: HEAD.slice(0, 12), head_sha: HEAD, verdict_at_head: true },
        ],
      },
    });
    const plan = runDecide(state, null, []);
    assert.deepEqual(merges(plan).map((a: any) => a.pr_number), [4881]);
    assert.ok((plan.reasons ?? []).includes("qa-recheck:#4881"));
    lastIsTerminate(plan, "budget");
    noDispatchOrReap(plan);
  });

  test("holds still apply on a terminating turn: stale-SHA, FAIL and dirty PASS never arm; terminate stays the only action", () => {
    const state = ledgerState({ cumulative_tokens: 2_000_001, signals: { ...busyBoard, orch_prs_dirty: [7003] } });
    const plan = runDecide(state, null, [
      passEvent(7001, { verdict_sha: "fedcba987654", verdict_at_head: false }),
      passEvent(7002, { verdict: "FAIL" }),
      passEvent(7003),
    ]);
    assert.equal(merges(plan).length, 0);
    assert.deepEqual(actionTypes(plan), ["terminate"]);
    const reasons = plan.reasons ?? [];
    assert.ok(reasons.includes("hold:#7001:stale-verdict"));
    assert.ok(reasons.includes("hold:#7003:dirty"));
  });

  test("the emergency brake overrides on a terminating turn too (zero auto-merge, terminate last)", () => {
    const state = ledgerState({ cumulative_tokens: 2_000_001, signals: busyBoard });
    state.emergency_brake = { engaged: true };
    const plan = runDecide(state, null, [passEvent(7004)]);
    assert.equal(merges(plan).length, 0);
    lastIsTerminate(plan, "budget");
  });
});

// ---------------------------------------------------------------------------
// Issue #5319 - decide.py skips parked work (ADR-0047 Decision 6, INV-6 belt)
// ---------------------------------------------------------------------------

describe("decide.py - parked issues are never dispatched or armed (issue #5319)", () => {
  const PARKED = 5319;
  const RESUME_PICK = `issue-${PARKED}:5400:worktree-agent-abc123`;
  const DIRTY_FIX = `issue-${PARKED}:5401:worktree-agent-def456`;

  const devOrch = (plan: any): any[] => (plan.actions ?? []).filter((a: any) => a.type === "dispatch" && a.slot === "dev_orch");
  const namesParked = (plan: any): boolean => JSON.stringify(plan.actions ?? []).includes(String(PARKED));

  test("fixture snapshot: pins, no-PR anchor, queued resume and a qa-verdict for a parked issue produce no action naming it", () => {
    const s = ledgerState({
      signals: {
        orch_parked_issues: [PARKED],
        orch_dev_resume_pick: RESUME_PICK,
        orch_dirty_forward_fix: DIRTY_FIX,
        orch_dev_resume_nopr_anchor: `issue-${PARKED}`,
        orch_work_available: false,
      },
    });
    s.dev_resume_pending = [{ anchor: `issue-${PARKED}`, branch: "worktree-agent-abc" }]; // dropped, never dispatched
    const events = [
      { type: "qa-verdict", pr_number: 5400, tier: 3, closing_issue: PARKED, mechanical: null, has_scope_justification: false, verdict: "PASS" },
    ];
    const plan = runDecide(s, null, events);
    assert.equal(namesParked(plan), false, `no action may name the parked issue: ${JSON.stringify(plan.actions)}`);
    assert.equal(findAction(plan, (a) => a.type === "auto-merge"), undefined);
    assert.ok((plan.reasons ?? []).includes(`parked:#${PARKED}`), "the auto-merge hold is named, not silent");
  });

  test("control: the same snapshot WITHOUT the parked set dispatches the no-PR anchor", () => {
    const s = ledgerState({ signals: { orch_dev_resume_nopr_anchor: `issue-${PARKED}`, orch_work_available: false } });
    const d = devOrch(runDecide(s, null));
    assert.equal(d.length, 1);
    assert.equal(d[0].intent.anchor, `issue-${PARKED}`);
  });

  test("a parked resume pick does not shadow an unparked one-turn-later pick: the pin is simply declined", () => {
    const s = ledgerState({ signals: { orch_parked_issues: [PARKED], orch_dev_resume_pick: RESUME_PICK } });
    assert.equal(devOrch(runDecide(s, null)).filter((a) => a.intent?.pr === 5400).length, 0);
  });

  test("an unparked sibling qa-verdict still auto-merges next to a parked one", () => {
    const events = [
      { type: "qa-verdict", pr_number: 5400, tier: 1, closing_issue: PARKED, mechanical: null, has_scope_justification: false, verdict: "PASS" },
      { type: "qa-verdict", pr_number: 5402, tier: 1, closing_issue: 5320, mechanical: null, has_scope_justification: false, verdict: "PASS" },
    ];
    const plan = runDecide(ledgerState({ signals: { orch_parked_issues: [PARKED] } }), null, events);
    const merged = (plan.actions ?? []).filter((a: any) => a.type === "auto-merge").map((a: any) => a.pr_number);
    assert.deepEqual(merged, [5402]);
  });

  // QA round 1 (PR #5374) findings, one red-without-the-fix test each + sibling pins.
  const qaOrch = (plan: any): any[] => (plan.actions ?? []).filter((a: any) => a.type === "dispatch" && a.slot === "qa_orch");
  const realEvent = (pr: number) => ({ type: "qa-verdict", pr_number: pr, tier: 1, mechanical: null, has_scope_justification: false, verdict: "PASS" });

  test("QA r1 #1: qa_orch never dispatches when every needs-qa issue is parked", () => {
    const s = ledgerState({ signals: { needs_qa_orch: true, needs_qa_numbers: String(PARKED), orch_parked_issues: [PARKED] } });
    assert.equal(qaOrch(runDecide(s, null)).length, 0);
  });

  test("QA r1 #1 sibling: qa_orch still dispatches when the needs-qa issue is not parked", () => {
    const s = ledgerState({ signals: { needs_qa_orch: true, needs_qa_numbers: "3841", orch_parked_issues: [PARKED] } });
    assert.equal(qaOrch(runDecide(s, null)).length, 1);
  });

  test("QA r1 #2: the REAL qa-verdict event shape (pr_number only) is held via orch_parked_prs", () => {
    const plan = runDecide(ledgerState({ signals: { orch_parked_prs: [5400] } }), null, [realEvent(5400)]);
    assert.equal(findAction(plan, (a) => a.type === "auto-merge"), undefined);
    assert.ok((plan.reasons ?? []).includes("parked:#5400"));
  });

  test("QA r1 #2 sibling: an unparked PR with the real event shape still auto-merges", () => {
    const plan = runDecide(ledgerState({ signals: { orch_parked_prs: [5400] } }), null, [realEvent(5402)]);
    const merged = (plan.actions ?? []).filter((a: any) => a.type === "auto-merge").map((a: any) => a.pr_number);
    assert.deepEqual(merged, [5402]);
  });

  test("QA r1 #3: a degraded parked read fails closed - no resume drain, no auto-merge, no qa_orch", () => {
    const s = ledgerState({
      signals: { orch_parked_unreadable: true, orch_parked_issues: [], orch_dev_resume_nopr_anchor: "issue-777", orch_work_available: false, needs_qa_orch: true, needs_qa_numbers: "3841" },
    });
    s.dev_resume_pending = [{ anchor: "issue-778", branch: "worktree-agent-abc" }];
    const plan = runDecide(s, null, [realEvent(5402)]);
    assert.equal(devOrch(plan).length, 0);
    assert.equal(qaOrch(plan).length, 0);
    assert.equal(findAction(plan, (a) => a.type === "auto-merge"), undefined);
  });

  test("QA r1 #3 sibling: a healthy EMPTY parked read (degraded=false) leaves dispatch and auto-merge open", () => {
    const s = ledgerState({ signals: { orch_parked_unreadable: false, orch_parked_issues: [], orch_dev_resume_nopr_anchor: "issue-777", orch_work_available: false } });
    assert.equal(devOrch(runDecide(s, null)).length, 1);
    const merged = (runDecide(ledgerState({ signals: { orch_parked_unreadable: false } }), null, [realEvent(5402)]).actions ?? []).filter((a: any) => a.type === "auto-merge");
    assert.equal(merged.length, 1);
  });

  // QA round 2 (PR #5374).
  test("QA r2 #1: a degraded parked read does NOT pop the queued dev_resume_pending entry", () => {
    const s = ledgerState({ signals: { orch_parked_unreadable: true, orch_parked_issues: [], orch_work_available: false } });
    s.dev_resume_pending = [{ anchor: "issue-778", branch: "worktree-agent-abc" }];
    const t = makeTmp();
    runDecide(s, null, [], t);
    const after = JSON.parse(readFileSync(t.state, "utf-8"));
    rmSync(t.dir, { recursive: true, force: true });
    assert.deepEqual(after.dev_resume_pending, [{ anchor: "issue-778", branch: "worktree-agent-abc" }]);
  });

  test("QA r2 #1 sibling: a healthy read still drains an unparked entry and drops a parked one", () => {
    const s = ledgerState({ signals: { orch_parked_unreadable: false, orch_parked_issues: [PARKED] } });
    s.dev_resume_pending = [{ anchor: "issue-778", branch: "b" }];
    assert.equal(devOrch(runDecide(s, null)).filter((a) => a.intent?.anchor === "issue-778").length, 1);
    const p = ledgerState({ signals: { orch_parked_unreadable: false, orch_parked_issues: [PARKED] } });
    p.dev_resume_pending = [{ anchor: `issue-${PARKED}`, branch: "b" }];
    const t = makeTmp();
    runDecide(p, null, [], t);
    const after = JSON.parse(readFileSync(t.state, "utf-8"));
    rmSync(t.dir, { recursive: true, force: true });
    assert.deepEqual(after.dev_resume_pending, []);
  });

  test("QA r2 #2: qa_orch names the parked-filtered head in a ReviewLane intent", () => {
    const s = ledgerState({ signals: { needs_qa_orch: true, needs_qa_numbers: `${PARKED} 3841`, orch_parked_issues: [PARKED] } });
    const q = qaOrch(runDecide(s, null));
    assert.equal(q.length, 1);
    assert.equal(q[0].intent.kind, "ReviewLane");
    assert.equal(q[0].intent.anchor, "issue-3841");
    assert.deepEqual(q[0].intent.rest, []);
    assert.equal("prompt_args" in q[0], false);
    assert.equal(q[0].anchor, "issue-3841");
  });

  test("QA r2 #2 sibling: an unparked head still yields ReviewLane with the parked tail filtered out; no numbers -> ReviewSelfSelect (#5382)", () => {
    const u = qaOrch(runDecide(ledgerState({ signals: { needs_qa_orch: true, needs_qa_numbers: `3841 ${PARKED}`, orch_parked_issues: [PARKED] } }), null));
    assert.equal(u[0].intent.kind, "ReviewLane");
    assert.equal(u[0].intent.anchor, "issue-3841");
    assert.deepEqual(u[0].intent.rest, [], "the parked tail is filtered even when the head was not parked");
    assert.equal("prompt_args" in u[0], false);
    const m = qaOrch(runDecide(ledgerState({ signals: { needs_qa_orch: true, needs_qa_numbers: "3841 3842 3843" } }), null));
    assert.deepEqual(m[0].intent, { kind: "ReviewLane", anchor: "issue-3841", rest: ["issue-3842", "issue-3843"] });
    const q = qaOrch(runDecide(ledgerState({ signals: { needs_qa_orch: true, orch_parked_unreadable: false } }), null));
    assert.equal(q.length, 1);
    assert.deepEqual(q[0].intent, { kind: "ReviewSelfSelect" });
    assert.equal("prompt_args" in q[0], false);
  });

  test("QA r2 #3: degraded parked read blocks qa_orch even with absent needs_qa_numbers", () => {
    const s = ledgerState({ signals: { needs_qa_orch: true, orch_parked_unreadable: true } });
    assert.equal(qaOrch(runDecide(s, null)).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Dispatch Intent slice 4 (issue #5384): research kinds, brain-resolved skill, admission stamp
// ---------------------------------------------------------------------------
describe("decide.py — design_concept / wayfinder / research intents (issue #5384)", () => {
  test("research_orch and research_target dispatches carry their kind and no prompt_args", () => {
    const orch = findAction(
      runDecide(ledgerState({ signals: { needs_research: true, orch_work_available: true } }), null),
      (a) => a.type === "dispatch" && a.slot === "research_orch",
    );
    assert.ok(orch, "research_orch dispatches on needs_research");
    {
      assert.deepEqual(orch.intent, { kind: "ResearchNeeded" });
      assert.equal("prompt_args" in orch, false);
    }
    const target = findAction(
      runDecide(ledgerState({ signals: { target_board_research_due: true } }), null),
      (a) => a.type === "dispatch" && a.slot === "research_target",
    );
    assert.ok(target, "research_target dispatches on target_board_research_due");
    {
      assert.deepEqual(target.intent, { kind: "TargetResearchDue" });
      assert.equal("prompt_args" in target, false);
    }
  });

  test("the wayfinder skill is READ from classes.json skill_by_ticket_type, not hardcoded (#4592 AC3, moved here by #5384)", () => {
    const rows = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "autopilot", "classes.json"), "utf-8"));
    const row = rows.classes.find((c: { name: string }) => c.name === "wayfinder_orch");
    // #5473: every routed skill must be some row's default skill, so mutate to real ones.
    row.skill_by_ticket_type = { research: "hydra-sweep", task: "hydra-doctor" };
    row.skill = "hydra-sweep";
    const t = makeTmp();
    const mutated = join(t.dir, "classes.json");
    writeFileSync(mutated, JSON.stringify(rows));
    writeDecideInputs(t, ledgerState({ signals: { wayfinder_orch_frontier: "issue-4243", wayfinder_orch_ticket_type: "task" } }));
    const plan = runDecideOnFiles(t, { env: { HYDRA_CLASSES_JSON: mutated } });
    const a = findAction(plan, (x) => x.type === "dispatch" && x.slot === "wayfinder_orch");
    rmSync(t.dir, { recursive: true, force: true });
    assert.ok(a, "wayfinder_orch dispatches");
    assert.equal(a.skill, "hydra-doctor");
  });

  test("step 7 stamps action.admission verbatim from the usage blob on every dispatch, and omits it when the blob has none", () => {
    const admission = { launchModel: "opus", primaryModel: "fable", fallbackModel: "opus", modelFallbackReason: "out-of-credits" };
    const withAdm = {
      ...ledgerState({ signals: { orch_pending_grill_anchor: "issue-3785" } }),
      usage_eligibility: { allow: true, shed: [], reasons: {}, usage: {}, admission },
    };
    const dispatches = (runDecide(withAdm, null).actions ?? []).filter((a: any) => a.type === "dispatch");
    assert.ok(dispatches.length > 0);
    for (const d of dispatches) assert.deepEqual(d.admission, admission, d.slot);
    const without = (runDecide(ledgerState({ signals: { orch_pending_grill_anchor: "issue-3785" } }), null).actions ?? []).filter(
      (a: any) => a.type === "dispatch",
    );
    assert.ok(without.length > 0);
    for (const d of without) assert.equal("admission" in d, false, d.slot);
  });
});

// ---------------------------------------------------------------------------
// dev_target zero-yield back-off (issue #5957) — enrolled in the #4999 ladder.
// Idle = work available and no resume pin; reset = the Target R/P set changed.
// ---------------------------------------------------------------------------
describe("decide.py — dev_target zero-yield back-off (issue #5957)", () => {
  const isDevTarget = (a: any) => a.type === "dispatch" && a.slot === "dev_target";
  const decision = (plan: any) =>
    (plan.events ?? []).find((e: any) => e.event === "dispatch_decision" && e.class === "dev_target");
  const nowSec = () => Math.floor(Date.now() / 1000);
  const HOUR = 3600;
  const FP = "r=813,814|p=815,816";
  const sets = { target_ready_issue_numbers: [814, 813, 813], target_open_pr_numbers: [816, 815] };
  const idle = { target_board_work_available: true, ...sets };
  const zy = (streak: number, lastFired: number, fingerprint?: string) => ({
    dev_target: { streak, last_fired: lastFired, ...(fingerprint === undefined ? {} : { fingerprint }) },
  });

  test("a first TargetFresh dispatch stamps streak=1 with the canonical fingerprint (set order and duplicates never change it)", () => {
    const t = makeTmp();
    try {
      const plan = runDecide(ledgerState({ signals: idle }), null, [], t);
      assert.ok(findAction(plan, isDevTarget), "streak 0 dispatches");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.equal(persisted.zero_yield_backoff.dev_target.streak, 1);
      assert.equal(persisted.zero_yield_backoff.dev_target.fingerprint, FP);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("streak 3 inside 4h with an unchanged R/P set suppresses with a cooldown naming the back-off", () => {
    const last = nowSec() - 2 * HOUR;
    const plan = runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(3, last, FP) }), null);
    assert.equal(findAction(plan, isDevTarget), undefined);
    const ev = decision(plan);
    assert.equal(ev.outcome, "cooldown");
    assert.match(String(ev.reason), /zero-yield back-off \(#4999\): streak=3, \d+s remaining/);
    assert.deepEqual(plan.debug.dev_target_backoff, { streak: 3, last_fired: last, required_sec: 4 * HOUR });
  });

  test("streak 3 past 4h dispatches, annotates the reason with the new streak and persists streak=4", () => {
    const t = makeTmp();
    try {
      const plan = runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(3, nowSec() - 5 * HOUR, FP) }), null, [], t);
      const d = findAction(plan, isDevTarget);
      assert.ok(d);
      assert.match(String(d.reason), /target work queue non-empty/);
      assert.match(String(d.reason), /zero-yield back-off rung elapsed, streak=4/);
      assert.equal(JSON.parse(readFileSync(t.state, "utf-8")).zero_yield_backoff.dev_target.streak, 4);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("streak 6 waits the 24h top rung, then dispatches (never dark)", () => {
    const held = runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(6, nowSec() - 5 * HOUR, FP) }), null);
    assert.equal(findAction(held, isDevTarget), undefined);
    assert.equal(held.debug.dev_target_backoff.required_sec, 24 * HOUR);
    const fired = runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(6, nowSec() - 25 * HOUR, FP) }), null);
    assert.ok(findAction(fired, isDevTarget));
  });

  test("a changed ready set resets the streak, so the class dispatches inside the 4h window", () => {
    const t = makeTmp();
    try {
      const signals = { ...idle, target_ready_issue_numbers: [813, 814, 900] };
      const plan = runDecide(ledgerState({ signals, zero_yield_backoff: zy(5, nowSec() - HOUR, FP) }), null, [], t);
      assert.ok(findAction(plan, isDevTarget), "a new ready issue is evidence the lane moved");
      assert.equal(JSON.parse(readFileSync(t.state, "utf-8")).zero_yield_backoff.dev_target.streak, 1,
        "reset to 0 then the dispatch stamps 1");
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a changed open-PR set resets the streak", () => {
    const signals = { ...idle, target_open_pr_numbers: [815] };
    const plan = runDecide(ledgerState({ signals, zero_yield_backoff: zy(5, nowSec() - HOUR, FP) }), null);
    assert.ok(findAction(plan, isDevTarget));
  });

  test("a failed ready-set read (null) HOLDS the ladder: no reset, the class stays suppressed", () => {
    const last = nowSec() - HOUR;
    const signals = { ...idle, target_ready_issue_numbers: null };
    const plan = runDecide(ledgerState({ signals, zero_yield_backoff: zy(5, last, FP) }), null);
    assert.equal(findAction(plan, isDevTarget), undefined);
    assert.equal(plan.debug.dev_target_backoff.streak, 5);
  });

  test("a failed open-PR read (null) HOLDS the ladder", () => {
    const signals = { ...idle, target_open_pr_numbers: null };
    const plan = runDecide(ledgerState({ signals, zero_yield_backoff: zy(5, nowSec() - HOUR, FP) }), null);
    assert.equal(findAction(plan, isDevTarget), undefined);
  });

  test("an entry with no stored fingerprint never resets on a set read", () => {
    const plan = runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(5, nowSec() - HOUR) }), null);
    assert.equal(findAction(plan, isDevTarget), undefined);
    assert.equal(plan.debug.dev_target_backoff.streak, 5);
  });

  test("a stamp on an unreadable set read keeps the stored fingerprint", () => {
    const t = makeTmp();
    try {
      const signals = { ...idle, target_open_pr_numbers: null };
      runDecide(ledgerState({ signals, zero_yield_backoff: zy(1, nowSec() - HOUR, FP) }), null, [], t);
      const entry = JSON.parse(readFileSync(t.state, "utf-8")).zero_yield_backoff.dev_target;
      assert.equal(entry.streak, 2);
      assert.equal(entry.fingerprint, FP);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a stamp on a readable set read replaces the stored fingerprint", () => {
    const t = makeTmp();
    try {
      runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(1, nowSec() - HOUR, "r=1|p=2") }), null, [], t);
      assert.equal(JSON.parse(readFileSync(t.state, "utf-8")).zero_yield_backoff.dev_target.fingerprint, FP);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a suppressed turn never increments the streak", () => {
    const t = makeTmp();
    try {
      const last = nowSec() - 2 * HOUR;
      runDecide(ledgerState({ signals: idle, zero_yield_backoff: zy(3, last, FP) }), null, [], t);
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.deepEqual(persisted.zero_yield_backoff.dev_target, { streak: 3, last_fired: last, fingerprint: FP });
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("a Target resume pin is never suppressed by the ladder and never stamps it", () => {
    const t = makeTmp();
    try {
      const last = nowSec() - HOUR;
      const signals = { ...idle, target_dev_resume_pick: { issue: 812, pr: 815, branch: "feature/resume-812" } };
      const plan = runDecide(ledgerState({ signals, zero_yield_backoff: zy(6, last, FP) }), null, [], t);
      const d = findAction(plan, isDevTarget);
      assert.ok(d, "the resume dispatches inside the 24h rung");
      assert.equal(d.intent.kind, "TargetResume");
      const persisted = JSON.parse(readFileSync(t.state, "utf-8"));
      assert.deepEqual(persisted.zero_yield_backoff.dev_target, { streak: 6, last_fired: last, fingerprint: FP });
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("without work available the ladder gate stays silent (generic idle attribution)", () => {
    const plan = runDecide(ledgerState({
      signals: { target_board_work_available: false, ...sets },
      zero_yield_backoff: zy(6, nowSec() - HOUR, FP),
    }), null);
    assert.equal(plan.debug.dev_target_backoff, undefined);
  });
});
