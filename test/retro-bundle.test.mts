/**
 * Regression tests for the run-tree retro-bundle library (issue #918, epic
 * #917).
 *
 * The library (`src/autopilot/retro-bundle.ts`) is a never-throw, read-only
 * assembler. Every sub-source reader is injectable via the `deps` object, so
 * these tests pin behavior WITHOUT touching Redis — including the never-throw
 * contract, which is exercised by handing the assembler readers that reject.
 *
 * Coverage maps to the issue's acceptance criteria:
 *   AC1 — Given a run_id, returns a structured bundle covering the run
 *         record, dispatch decisions+reasons (turns), per-dispatch records,
 *         QA-verdict/why-it-failed reflections, stuck-signals, recs, and
 *         friction patterns.
 *   AC2 — `flagDispatchesForDrill` is a pure selector that picks the
 *         failed/regressed/errored subset and leaves the happy path out.
 *   AC3 — Never-throw: a rejecting sub-source yields a partial bundle plus a
 *         recorded `errors[]` entry, never a throw.
 *   (AC4 — the read endpoint + run_id validation — is covered by the route's
 *    schema/handler, exercised below at the library boundary.)
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  assembleRetroBundle,
  type RetroBundleDeps,
} from "../src/autopilot/retro-bundle.ts";
import { transcriptIdOf } from "../src/autopilot/retro-projections.ts";
import { isHarnessAgentId } from "../src/transcript-store.ts";
import {
  collectProvisionalCycleIds,
  confirmDrillableCycleIds,
  dedupByCanonicalCycleId,
  drillReasonOf,
  flagDispatchesForDrill,
  flagRunForDrill,
  novelStuckSignals,
  stuckSignalKey,
  projectDispatches,
  DEV_SHORT_CIRCUIT_MAX_MS,
  RUN_DRILL_TERM_REASONS,
  type RetroDispatch,
} from "../src/autopilot/retro-projections.ts";
// Issue #4856: the read-side four-way dispatch-outcome predicate (INV-2) and
// the taxonomy-derived PR-producing class set (INV-8) are exercised at their
// canonical homes, not through a hand-rolled local mirror.
import { bucketDispatchOutcome } from "../src/autopilot/cycle-status.ts";
import {
  PR_PRODUCING_SKILLS,
  CLASSES_PRODUCING_PRS,
  DISPATCH_CLASSES,
} from "../src/taxonomy/classes.ts";
// Issue #3785: exercises the REAL read-side join (not a hand-rolled `.outcome`
// fixture) so the worktreeBranch-preference regression is pinned at the exact
// point a stale synthetic-fallback join would silently reappear.
import {
  fetchTurnsWithJoins,
  type ProjectionDeps,
} from "../src/autopilot/run-projections.ts";
import { joinedTurnFromWire } from "../src/autopilot/turn-row.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function dispatch(over: Partial<RetroDispatch> = {}): RetroDispatch {
  return {
    cycleId: "c1",
    turn_n: 1,
    skill: "hydra-dev",
    anchorReference: "issue-918",
    prNumber: null,
    slot: null,
    occupancyId: null,
    transcriptId: null,
    status: "merged",
    bucket: "merged",
    abandonReason: null,
    regressionIntroduced: false,
    // Issue #4856: the three new projection fields. durationMs is filled by
    // the enrichment join (durable outcome record → sidecar); resume by the
    // action's prompt_args.resume; drillReason by the assemble loop.
    durationMs: null,
    resume: false,
    flagged: false,
    drillReason: null,
    undrillable: false,
    ...over,
  };
}

/**
 * A `deps` object whose every reader is a benign stub. Individual tests
 * override the readers they care about.
 */
function baseDeps(over: Partial<RetroBundleDeps> = {}): RetroBundleDeps {
  return {
    now: new Date("2026-06-02T12:00:00.000Z"),
    readRun: async () =>
      ({
        ok: true,
        run: { run_id: "run-1", status: "ended", term_reason: "budget", turns: 2, dispatches: 1 },
        turns: [
          {
            turn_n: 2,
            reasons: ["dispatched dev_orch for issue-918"],
            actions: [
              {
                type: "dispatch",
                skill: "hydra-dev",
                anchorReference: "issue-918",
                outcome: { cycleId: "c1", status: "merged", prNumber: "920" },
              },
            ],
          },
        ],
      }) as any,
    readCycleHash: async () => ({ status: "merged" }),
    readCycleMetrics: async () => ({}),
    // Issue #2942: default to "no durable records" so pre-existing cases keep
    // exercising the getCycleHash fallback join unchanged (and stay Redis-free).
    readDispatchOutcomes: async () => ({ ok: true as const, records: [] }),
    readRecommendations: async () => ({}),
    readAnchorReflections: async () => ({ content: "", count: 0 }),
    readFrictionPatterns: async () => [],
    readStuckSignals: async () => [],
    // Issue #5029: default to "no prior retro artifact" so cases stay Redis-free.
    readRecentRetroArtifacts: async () => [],
    // Issue #3972: default to an empty window so pre-existing cases stay
    // Redis-free and exercise the empty-trend path unchanged.
    readCrossRunTrend: async () => ({ ok: true as const, records: [] }),
    frictionSkills: ["hydra-dev"],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// AC2 — flagDispatchesForDrill (pure)
// ---------------------------------------------------------------------------

describe("flagDispatchesForDrill", () => {
  test("flags failed, regressed, and errored dispatches; skips happy path", () => {
    const merged = dispatch({ cycleId: "ok", status: "merged", bucket: "merged" });
    const failed = dispatch({ cycleId: "fail", status: "failed", bucket: "failed" });
    const regressed = dispatch({
      cycleId: "regress",
      status: "merged",
      bucket: "merged",
      regressionIntroduced: true,
    });
    const errored = dispatch({
      cycleId: "err",
      status: "merged",
      bucket: "merged",
      abandonReason: "verification-failure",
    });

    const flagged = flagDispatchesForDrill([merged, failed, regressed, errored]);
    const ids = flagged.map((d) => d.cycleId);
    assert.deepEqual(ids, ["fail", "regress", "err"]);
  });

  test("does not flag a pending dispatch (status null)", () => {
    const pending = dispatch({ cycleId: "p", status: null, bucket: null });
    assert.deepEqual(flagDispatchesForDrill([pending]), []);
  });

  test("preserves input order in the flagged subset", () => {
    const a = dispatch({ cycleId: "a", status: "failed", bucket: "failed" });
    const b = dispatch({ cycleId: "b", status: "aborted", bucket: "failed" });
    const flagged = flagDispatchesForDrill([a, b]);
    assert.deepEqual(flagged.map((d) => d.cycleId), ["a", "b"]);
  });

  // issue #1184 — a dispatch with a failure signal but an EMPTY cycleId has no
  // transcript handle to drill, so it must be EXCLUDED from the flagged subset
  // (it is recorded undrillable in the assembled bundle instead). This enforces
  // the invariant `flagged === true` ⟹ `cycleId !== ""`.
  test("excludes empty-cycleId dispatches even when they carry a failure signal (#1184)", () => {
    const drillableFailed = dispatch({ cycleId: "c1", status: "failed", bucket: "failed" });
    const undrillableAbandon = dispatch({
      cycleId: "",
      status: null,
      bucket: null,
      abandonReason: "run-interrupted",
    });
    const undrillableFailed = dispatch({ cycleId: "", status: "failed", bucket: "failed" });
    const undrillableRegressed = dispatch({
      cycleId: "",
      status: "merged",
      bucket: "merged",
      regressionIntroduced: true,
    });

    const flagged = flagDispatchesForDrill([
      drillableFailed,
      undrillableAbandon,
      undrillableFailed,
      undrillableRegressed,
    ]);
    // Only the cycleId-bearing failure is flagged; every empty-cycleId signal is
    // dropped (no transcript handle).
    assert.deepEqual(flagged.map((d) => d.cycleId), ["c1"]);
    // Invariant: nothing flagged has an empty cycleId.
    assert.ok(flagged.every((d) => d.cycleId !== ""), "flagged ⟹ cycleId !== ''");
  });

  test("a cycleId-bearing abandonReason is still flagged (the empty-cycleId exclusion is narrow) (#1184)", () => {
    const errored = dispatch({
      cycleId: "cReal",
      status: "merged",
      bucket: "merged",
      abandonReason: "verification-failure",
    });
    assert.deepEqual(flagDispatchesForDrill([errored]).map((d) => d.cycleId), ["cReal"]);
  });
});

// ---------------------------------------------------------------------------
// projectDispatches (pure)
// ---------------------------------------------------------------------------

/** Rebuild typed joined turns from wire-shaped fixtures (outcomes inline on the actions). */
const pd = (turns: Array<Record<string, unknown>>) =>
  projectDispatches(turns.flatMap((t) => joinedTurnFromWire(t) ?? []));

describe("projectDispatches", () => {
  const BRANCH = "worktree-agent-ab2331d4-t6-dev_orch";
  const dispatchAction = {
    type: "dispatch",
    skill: "hydra-dev",
    slot: "dev_orch",
    worktreeBranch: BRANCH,
    outcome: { cycleId: BRANCH, status: "completed" },
  };
  const slotAt = (taskId: string, dispatchId: string) => ({
    dev_orch: { skill: "hydra-dev", anchor: "issue-1", task_id: taskId, dispatch_id: dispatchId },
  });

  test("slot dispatch_id joins an earlier action with a null snapshot -> one row (#5369)", () => {
    const out = pd([
      { turn_n: 6, actions: [dispatchAction], slots_snapshot: { dev_orch: null } },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("a8e26dad6183e4a7b", BRANCH) },
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].turn_n, 6);
    assert.equal(out[0].cycleId, BRANCH);
    assert.equal(out[0].status, "completed");
    assert.equal(out[0].occupancyId, "id:a8e26dad6183e4a7b");
  });

  test("outcome-less action registered by worktreeBranch still joins (#5369)", () => {
    const out = pd([
      { turn_n: 6, actions: [{ ...dispatchAction, outcome: null }], slots_snapshot: {} },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("t1", BRANCH) },
    ]);
    assert.equal(out.length, 1);
  });

  test("same dispatch_id with a second distinct task_id emits a second row (#3834 preserved)", () => {
    const out = pd([
      { turn_n: 6, actions: [dispatchAction], slots_snapshot: { dev_orch: null } },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("taskA", BRANCH) },
      { turn_n: 8, actions: [], slots_snapshot: slotAt("taskB", BRANCH) },
    ]);
    assert.equal(out.length, 2);
  });

  test("turns passed newest-first project the same rows as ascending input", () => {
    const asc = [
      { turn_n: 6, actions: [dispatchAction], slots_snapshot: { dev_orch: null } },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("a8e26dad6183e4a7b", BRANCH) },
    ];
    const desc = [...asc].reverse();
    const out = pd(desc);
    assert.equal(out.length, 1);
    assert.equal(out[0].turn_n, 6);
    assert.equal(out[0].status, "completed");
    assert.equal(out[0].occupancyId, "id:a8e26dad6183e4a7b");
    assert.deepEqual(out, pd(asc));
  });

  test("distinct-occupancy rule holds for newest-first input", () => {
    const out = pd([
      { turn_n: 8, actions: [], slots_snapshot: slotAt("taskB", BRANCH) },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("taskA", BRANCH) },
      { turn_n: 6, actions: [dispatchAction], slots_snapshot: { dev_orch: null } },
    ]);
    assert.equal(out.length, 2);
    assert.deepEqual(out.map((r) => r.occupancyId).sort(), ["id:taskA", "id:taskB"]);
  });

  test("does not reorder or mutate the caller's turns array", () => {
    const joined = [8, 7, 6].flatMap(
      (n) => joinedTurnFromWire({ turn_n: n, actions: [], slots_snapshot: {} }) ?? [],
    );
    const before = joined.map((t) => t.turn_n);
    projectDispatches(joined);
    assert.deepEqual(joined.map((t) => t.turn_n), before);
  });

  test("outcome-less action newest-first still joins: one row at the dispatching turn with the occupancyId", () => {
    const out = pd([
      { turn_n: 7, actions: [], slots_snapshot: slotAt("a8e26dad6183e4a7b", BRANCH) },
      { turn_n: 6, actions: [{ ...dispatchAction, outcome: null }], slots_snapshot: {} },
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].turn_n, 6);
    assert.equal(out[0].cycleId, BRANCH);
    assert.equal(out[0].occupancyId, "id:a8e26dad6183e4a7b");
  });

  test("a turn with a null turn_n folds after numbered turns", () => {
    const out = projectDispatches([
      { turn_n: null, actions: [], slots_snapshot: slotAt("taskN", "branch-n") },
      { turn_n: 3, actions: [], slots_snapshot: slotAt("task3", "branch-3") },
    ] as any);
    assert.deepEqual(out.map((r) => r.occupancyId), ["id:task3", "id:taskN"]);
  });

  test("turns with equal turn_n fold in input order", () => {
    const out = projectDispatches([
      { turn_n: 4, actions: [], slots_snapshot: slotAt("first", "b-1") },
      { turn_n: 4, actions: [], slots_snapshot: slotAt("second", "b-2") },
    ] as any);
    assert.deepEqual(out.map((r) => r.occupancyId), ["id:first", "id:second"]);
  });

  test("a different dispatch_id does not join (#5369)", () => {
    const out = pd([
      { turn_n: 6, actions: [dispatchAction], slots_snapshot: { dev_orch: null } },
      { turn_n: 7, actions: [], slots_snapshot: slotAt("taskA", "other") },
    ]);
    assert.equal(out.length, 2);
  });

  test("projects dispatch actions and joins outcome status/PR", () => {
    const turns = [
      {
        turn_n: 1,
        actions: [
          { type: "noop" },
          {
            type: "dispatch",
            skill: "hydra-dev",
            anchorReference: "issue-1",
            outcome: { cycleId: "c1", status: "merged", prNumber: 42 },
          },
        ],
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1);
    assert.equal(out[0].cycleId, "c1");
    assert.equal(out[0].skill, "hydra-dev");
    assert.equal(out[0].anchorReference, "issue-1");
    assert.equal(out[0].status, "merged");
    assert.equal(out[0].bucket, "merged");
    assert.equal(out[0].prNumber, "42");
    assert.equal(out[0].turn_n, 1);
  });

  test("pending dispatch (outcome null) yields status null / bucket null", () => {
    const turns = [
      { turn_n: 3, actions: [{ type: "dispatch", cycleId: "c9", outcome: null }] },
    ];
    const out = pd(turns);
    assert.equal(out[0].cycleId, "c9");
    assert.equal(out[0].status, null);
    assert.equal(out[0].bucket, null);
  });

  // -------------------------------------------------------------------------
  // issue #975 — slots_snapshot reconciliation
  // -------------------------------------------------------------------------

  test("reads anchor from the action's nested prompt_args.anchor", () => {
    // The real dispatch action carries the anchor under prompt_args.anchor,
    // not the top-level anchorReference the legacy join read.
    const turns = [
      {
        turn_n: 1,
        actions: [
          {
            type: "dispatch",
            slot: "dev_orch",
            skill: "hydra-dev",
            prompt_args: { anchor: "#961", score: 0.8 },
            outcome: null,
          },
        ],
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1);
    assert.equal(out[0].anchorReference, "#961");
    assert.equal(out[0].skill, "hydra-dev");
  });

  test("crashed-run slots_snapshot reconciles anchor/skill/prNumber when actions are missing", () => {
    // A crash truncated the turn: no dispatch action was recorded, but the
    // slots_snapshot still carries the resolvable identity. Each occupied slot
    // must yield exactly one attributable RetroDispatch.
    const turns = [
      {
        turn_n: 4,
        actions: [],
        slots_snapshot: {
          qa_orch: { skill: "hydra-qa", anchor: "PR#970", task_id: "a6f929932fd15784b" },
          dev_orch: { skill: "hydra-dev", anchor: "#961", task_id: "a089f8680966d32ec" },
          research_orch: null, // empty slot — must NOT become a dispatch
        },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 2, "two occupied slots → two dispatches (null slot skipped)");

    const qa = out.find((d) => d.skill === "hydra-qa");
    assert.ok(qa, "qa_orch dispatch reconciled");
    assert.equal(qa!.anchorReference, "PR#970");
    assert.equal(qa!.prNumber, "970", "PR#NNN anchor parses to a prNumber");
    assert.equal(qa!.turn_n, 4);

    const dev = out.find((d) => d.skill === "hydra-dev");
    assert.ok(dev, "dev_orch dispatch reconciled");
    assert.equal(dev!.anchorReference, "#961");
    assert.equal(dev!.prNumber, null, "issue-shaped #NNN anchor is not a PR number");
  });

  test("action-derived dispatch wins; slots_snapshot only fills null fields (no double-count)", () => {
    // A slot present in BOTH actions[] and slots_snapshot must merge by slot
    // key, not concatenate. Action-carried values win; the snapshot only fills
    // what the action left null.
    const turns = [
      {
        turn_n: 2,
        actions: [
          {
            type: "dispatch",
            slot: "dev_orch",
            skill: "hydra-dev",
            anchorReference: "issue-918",
            outcome: { cycleId: "c1", status: "merged", prNumber: 920 },
          },
        ],
        slots_snapshot: {
          // Same slot, divergent anchor/skill — must NOT override the action.
          dev_orch: { skill: "hydra-other", anchor: "PR#999" },
        },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1, "merged by slot — exactly one dispatch, no double-count");
    assert.equal(out[0].skill, "hydra-dev", "action skill wins");
    assert.equal(out[0].anchorReference, "issue-918", "action anchor wins");
    assert.equal(out[0].prNumber, "920", "action/outcome prNumber wins over snapshot anchor");
    assert.equal(out[0].status, "merged");
  });

  test("slots_snapshot enriches an action that left skill/anchor null", () => {
    const turns = [
      {
        turn_n: 3,
        actions: [
          // Action carries the slot but no skill/anchor (an under-specified
          // plan); the snapshot fills both.
          { type: "dispatch", slot: "qa_orch", outcome: null },
        ],
        slots_snapshot: {
          qa_orch: { skill: "hydra-qa", anchor: "PR#970" },
        },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1);
    assert.equal(out[0].skill, "hydra-qa");
    assert.equal(out[0].anchorReference, "PR#970");
    assert.equal(out[0].prNumber, "970");
  });

  test("a malformed slot map never throws — yields the prior action-derived dispatch", () => {
    const turns = [
      {
        turn_n: 1,
        actions: [
          { type: "dispatch", slot: "dev_orch", skill: "hydra-dev", anchorReference: "issue-1", outcome: null },
        ],
        // garbage shapes: a string, a number, an array — none should throw.
        slots_snapshot: { dev_orch: "not-an-object", qa_orch: 42, research_orch: ["x"] },
      },
    ];
    const out = pd(turns);
    // The action dispatch survives; non-object slot members are skipped.
    assert.equal(out.length, 1);
    assert.equal(out[0].skill, "hydra-dev");
    assert.equal(out[0].anchorReference, "issue-1");
  });

  // -------------------------------------------------------------------------
  // issue #1776 — cross-turn dedup by durable dispatch identity. The
  // (turn, slot) merge alone emitted one row PER TURN for a dispatch that
  // occupied its slot for N turns (run 69442b4c: 16 rows for ~9 dispatches,
  // e.g. grill task a4ddfcd1… appeared as 3 rows across turns 5–7).
  // -------------------------------------------------------------------------

  test("multi-turn slot occupancy (same task_id) projects exactly one RetroDispatch (#1776)", () => {
    // The run-69442b4c evidence shape: a grill dispatch occupies its slot for
    // three turns; every turn's slots_snapshot carries the identical
    // task_id/started_epoch and no turn after the first has a dispatch action.
    const slotEntry = {
      skill: "hydra-grill",
      anchor: "issue-1766",
      task_id: "a4ddfcd1b57226e5a",
      started_epoch: 1781210559,
    };
    const turns = [
      { turn_n: 5, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
      { turn_n: 6, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
      { turn_n: 7, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1, "one real dispatch → exactly one RetroDispatch");
    assert.equal(out[0].cycleId, "a4ddfcd1b57226e5a");
    assert.equal(out[0].turn_n, 5, "the earliest-turn row is canonical");
    assert.equal(out[0].skill, "hydra-grill");
    assert.equal(out[0].anchorReference, "issue-1766");
  });

  test("dispatching-turn action + later-turn snapshots merge to one row; action values win (#1776)", () => {
    // Turn 5 records the dispatch action (with outcome); turns 6–7 only see
    // the still-occupied slot in slots_snapshot. The action's cycleId is the
    // same id as the slot's task_id (#1352), so the later snapshots must
    // enrich the canonical action-derived row, never duplicate it.
    const slotEntry = {
      skill: "hydra-qa",
      anchor: "PR#1760",
      task_id: "a5d70ffc73ba13072",
      started_epoch: 1781210600,
    };
    const turns = [
      {
        turn_n: 5,
        actions: [
          {
            type: "dispatch",
            slot: "qa_orch",
            skill: "hydra-qa",
            anchorReference: "PR#1760",
            outcome: { cycleId: "a5d70ffc73ba13072", status: "merged", prNumber: "1760" },
          },
        ],
        slots_snapshot: { qa_orch: slotEntry },
      },
      { turn_n: 6, actions: [], slots_snapshot: { qa_orch: slotEntry } },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1, "action + later snapshots merge by task_id — no duplicate row");
    assert.equal(out[0].turn_n, 5, "dispatching turn stays canonical");
    assert.equal(out[0].status, "merged", "action/outcome values win");
    assert.equal(out[0].prNumber, "1760");
  });

  test("a later snapshot enriches the canonical row's null fields (#1776)", () => {
    // Turn 1's snapshot lacks the anchor; turn 2's snapshot for the same
    // task_id carries a PR-shaped anchor. The canonical row gains the
    // anchor + prNumber instead of a second row appearing.
    const turns = [
      {
        turn_n: 1,
        actions: [],
        slots_snapshot: { qa_orch: { skill: "hydra-qa", task_id: "tid-enrich" } },
      },
      {
        turn_n: 2,
        actions: [],
        slots_snapshot: {
          qa_orch: { skill: "hydra-qa", anchor: "PR#1767", task_id: "tid-enrich" },
        },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1, "same task_id across turns — one row");
    assert.equal(out[0].turn_n, 1, "earliest-turn row is canonical");
    assert.equal(out[0].anchorReference, "PR#1767", "later snapshot fills the null anchor");
    assert.equal(out[0].prNumber, "1767", "later snapshot's PR-shaped anchor yields prNumber");
  });

  test("a re-dispatched slot (new task_id) still projects a new row (#1776)", () => {
    const turns = [
      {
        turn_n: 1,
        actions: [],
        slots_snapshot: {
          dev_orch: { skill: "hydra-dev", anchor: "#100", task_id: "tid-first", started_epoch: 1000 },
        },
      },
      {
        turn_n: 2,
        actions: [],
        slots_snapshot: {
          dev_orch: { skill: "hydra-dev", anchor: "#200", task_id: "tid-second", started_epoch: 2000 },
        },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 2, "different identities in the same slot are different dispatches");
    assert.deepEqual(out.map((d) => d.cycleId), ["tid-first", "tid-second"]);
    assert.deepEqual(out.map((d) => d.anchorReference), ["#100", "#200"]);
  });

  test("task_id-less snapshots dedup via the slot@started_epoch fallback (#1776)", () => {
    // No task_id, but the same slot + same started_epoch across turns is
    // definitionally the same occupancy.
    const turns = [
      {
        turn_n: 3,
        actions: [],
        slots_snapshot: { dev_orch: { skill: "hydra-dev", anchor: "#300", started_epoch: 1781210700 } },
      },
      {
        turn_n: 4,
        actions: [],
        slots_snapshot: { dev_orch: { skill: "hydra-dev", anchor: "#300", started_epoch: 1781210700 } },
      },
    ];
    const out = pd(turns);
    assert.equal(out.length, 1, "same slot@started_epoch — one row despite no task_id");
    assert.equal(out[0].turn_n, 3);
  });

  test("identity-less snapshot entries (no task_id, no started_epoch) keep the per-turn behaviour", () => {
    // Nothing durable to match on — degrading to the pre-#1776 shape is the
    // conservative choice (never silently merge two possibly-distinct
    // dispatches).
    const turns = [
      { turn_n: 1, actions: [], slots_snapshot: { dev_orch: { skill: "hydra-dev", anchor: "#400" } } },
      { turn_n: 2, actions: [], slots_snapshot: { dev_orch: { skill: "hydra-dev", anchor: "#400" } } },
    ];
    const out = pd(turns);
    assert.equal(out.length, 2, "no durable identity — no cross-turn merge");
  });
});

// ---------------------------------------------------------------------------
// dedupByCanonicalCycleId (pure) — issue #1823
// ---------------------------------------------------------------------------

describe("dedupByCanonicalCycleId", () => {
  test("collapses two rows sharing a cycleId into one; earliest turn canonical, fields unioned (#1823)", () => {
    // Mirrors the live #1823 shape: turn 3's snapshot row is first-seen, turn 2's
    // enriched action row is the duplicate. After the merge there is one row, it
    // reports the earliest turn, and a field only one row carried survives.
    const turn3 = dispatch({
      cycleId: "aab08248",
      turn_n: 3,
      status: "failed",
      bucket: "failed",
      anchorReference: "cleanup(target): wire-or-retire ingestion.ts",
      prNumber: null,
    });
    const turn2 = dispatch({
      cycleId: "aab08248",
      turn_n: 2,
      status: "failed",
      bucket: "failed",
      anchorReference: "cleanup(target): wire-or-retire ingestion.ts",
      prNumber: "1830", // only the later-merged row resolved a PR number
    });
    const out = dedupByCanonicalCycleId([turn3, turn2]);
    assert.equal(out.length, 1, "two rows, one cycleId → one row");
    assert.equal(out[0].turn_n, 2, "earliest turn_n adopted onto the canonical row");
    assert.equal(out[0].prNumber, "1830", "non-null field from the dropped row is unioned in");
    assert.equal(out[0].status, "failed");
  });

  test("ORs regressionIntroduced across the merged rows (#1823)", () => {
    const a = dispatch({ cycleId: "c", turn_n: 1, regressionIntroduced: false });
    const b = dispatch({ cycleId: "c", turn_n: 2, regressionIntroduced: true });
    const out = dedupByCanonicalCycleId([a, b]);
    assert.equal(out.length, 1);
    assert.equal(out[0].regressionIntroduced, true, "any merged row's regression makes the dispatch regressed");
  });

  test("does NOT merge distinct cycleIds", () => {
    const a = dispatch({ cycleId: "c1", turn_n: 1 });
    const b = dispatch({ cycleId: "c2", turn_n: 2 });
    const out = dedupByCanonicalCycleId([a, b]);
    assert.equal(out.length, 2, "different cycleIds stay separate");
    assert.deepEqual(out.map((d) => d.cycleId), ["c1", "c2"]);
  });

  test("empty-cycleId rows merge on slot identity; distinct slots stay separate (#3738)", () => {
    // The #3738 double-count: a slot occupied for N turns whose per-turn
    // snapshot rows all land cycleId="" (no durable identity) used to emit one
    // row per turn — `dedupByCanonicalCycleId` keyed on cycleId, which is empty
    // precisely when the duplicates arise, so it left every copy. Now empty-
    // cycleId rows dedup on the SLOT key (the snapshot's own identity): same
    // slot across turns collapses to one (earliest turn canonical), while two
    // genuinely-distinct slots stay separate.
    const slot1TurnA = dispatch({ cycleId: "", slot: "dev_target", turn_n: 1, skill: "hydra-dev", anchorReference: "#1" });
    const slot1TurnB = dispatch({ cycleId: "", slot: "dev_target", turn_n: 2, skill: "hydra-dev", anchorReference: "#1" });
    const slot2 = dispatch({ cycleId: "", slot: "qa_orch", turn_n: 3, skill: "hydra-qa", anchorReference: "PR#2" });
    const out = dedupByCanonicalCycleId([slot1TurnA, slot1TurnB, slot2]);
    assert.equal(out.length, 2, "same-slot empty-cycleId rows merge; distinct slots stay separate");
    const merged = out.find((d) => d.slot === "dev_target")!;
    assert.equal(merged.turn_n, 1, "earliest-turn row is canonical after the slot merge");
  });

  test("is order-stable: survivors keep first-seen order", () => {
    const x = dispatch({ cycleId: "x", turn_n: 1 });
    const y = dispatch({ cycleId: "y", turn_n: 1 });
    const yDup = dispatch({ cycleId: "y", turn_n: 2 });
    const out = dedupByCanonicalCycleId([x, y, yDup]);
    assert.deepEqual(out.map((d) => d.cycleId), ["x", "y"]);
  });

  test("two same-slot rows with distinct occupancyIds never merge (#3834)", () => {
    // The #3834 under-count: distinct same-slot occupancies (different task_ids
    // -> distinct occupancyIds) must survive the empty-cycleId dedup as
    // distinct rows. Before the fix, confirmDrillableCycleIds blanked both
    // cycleIds and the bare-slot fallback collapsed them into one row,
    // silently dropping a dispatch. Keying the empty-cycleId branch on
    // `${slot}::${occupancyId}` keeps them apart: N distinct dispatches ->
    // exactly N rows, never fewer (the #3834 under-count) and never more (the
    // #3738 over-count).
    const a = dispatch({
      cycleId: "",
      slot: "qa_orch",
      occupancyId: "id:taskA",
      turn_n: 2,
      anchorReference: "PR#1",
    });
    const b = dispatch({
      cycleId: "",
      slot: "qa_orch",
      occupancyId: "id:taskB",
      turn_n: 6,
      anchorReference: "PR#2",
    });
    const out = dedupByCanonicalCycleId([a, b]);
    assert.equal(out.length, 2, "two same-slot rows with distinct occupancyIds -> two rows (#3834 under-count)");
    assert.deepEqual(
      out.map((d) => d.anchorReference).sort(),
      ["PR#1", "PR#2"],
      "each occupancy keeps its own anchor (no Frankenstein merge)",
    );
  });

  test("two same-slot rows sharing an occupancyId collapse; earliest turn canonical (#3738 stays green under #3834)", () => {
    // The #3738 collapse this fix must not regress: the SAME occupancy (same
    // task_id -> same occupancyId) across N turns is one row, not N. The
    // `${slot}::${occupancyId}` key is identical across the turns, so they
    // merge; the earliest turn becomes canonical. (The identity-less case —
    // both occupancyId null — is pinned by the bare-slot #3738 test above.)
    const turn2 = dispatch({
      cycleId: "",
      slot: "dev_target",
      occupancyId: "id:sameTask",
      turn_n: 2,
    });
    const turn6 = dispatch({
      cycleId: "",
      slot: "dev_target",
      occupancyId: "id:sameTask",
      turn_n: 6,
    });
    const out = dedupByCanonicalCycleId([turn2, turn6]);
    assert.equal(out.length, 1, "same occupancyId -> one row (#3738 collapse preserved)");
    assert.equal(out[0].turn_n, 2, "earliest turn_n is canonical");
  });

  test("a keyed same-slot row is not swallowed by a key-less one (#3834)", () => {
    // An identity-bearing occupancy must not merge with an identity-less
    // same-slot row: the keyed row dedups on `${slot}::${occupancyId}`, the
    // key-less row on the bare slot, and the two keys never collide.
    const keyed = dispatch({ cycleId: "", slot: "qa_orch", occupancyId: "id:taskA", turn_n: 2 });
    const keyless = dispatch({ cycleId: "", slot: "qa_orch", occupancyId: null, turn_n: 6 });
    const out = dedupByCanonicalCycleId([keyed, keyless]);
    assert.equal(out.length, 2, "keyed vs key-less same-slot rows do not merge");
  });
});

// ---------------------------------------------------------------------------
// PROVISIONAL→CONFIRMED cycle-id confirmation protocol (issue #1352 / #2547)
//
// The two pure halves of the "what counts as a drillable transcript handle"
// rule that #2547 moved out of `assembleRetroBundle`'s local scope and into the
// projection Interface. These assert the protocol directly on
// `RetroDispatch[]`, instead of reconstructing a full turn stream and
// inspecting mutated array entries through the assembler (the structural win
// the issue calls out). The end-to-end #1352 behaviour stays pinned by the
// `assembleRetroBundle — composition` suite below.
// ---------------------------------------------------------------------------

describe("collectProvisionalCycleIds (#1352/#2547)", () => {
  test("collects only non-empty-cycleId, status===null candidates", () => {
    const snapshotCandidate = dispatch({ cycleId: "cand", status: null, bucket: null });
    const actionJoined = dispatch({ cycleId: "real", status: "merged", bucket: "merged" });
    const emptyHandle = dispatch({ cycleId: "", status: null, bucket: null });
    const set = collectProvisionalCycleIds([snapshotCandidate, actionJoined, emptyHandle]);
    assert.deepEqual([...set], ["cand"], "only the snapshot-recovered candidate is provisional");
  });

  test("an action-derived dispatch (resolved status) is never provisional", () => {
    const failed = dispatch({ cycleId: "f", status: "failed", bucket: "failed" });
    const set = collectProvisionalCycleIds([failed]);
    assert.equal(set.size, 0, "a resolved-status cycleId carries a confirmed handle");
  });

  test("does not mutate its input", () => {
    const d = dispatch({ cycleId: "cand", status: null, bucket: null });
    collectProvisionalCycleIds([d]);
    assert.equal(d.cycleId, "cand", "input cycleId is left intact (pure collect)");
  });
});

describe("confirmDrillableCycleIds (#1352/#2547)", () => {
  test("drops an unconfirmed provisional candidate's handle to ''", () => {
    const inFlight = dispatch({ cycleId: "cand", status: null, bucket: null });
    const provisional = new Set(["cand"]);
    const confirmed = new Set<string>(); // enrichment confirmed nothing
    confirmDrillableCycleIds([inFlight], provisional, confirmed);
    assert.equal(inFlight.cycleId, "", "unconfirmed in-flight candidate is reset to '' (undrillable)");
  });

  test("keeps a confirmed provisional candidate's handle", () => {
    const completed = dispatch({ cycleId: "cand", status: null, bucket: null });
    const provisional = new Set(["cand"]);
    const confirmed = new Set(["cand"]); // enrichment found a terminal cycle record
    confirmDrillableCycleIds([completed], provisional, confirmed);
    assert.equal(completed.cycleId, "cand", "a confirmed candidate keeps its drillable handle");
  });

  test("never drops a NON-provisional (action-derived) cycleId", () => {
    const actionJoined = dispatch({ cycleId: "real", status: "failed", bucket: "failed" });
    const provisional = new Set<string>(); // not provisional — resolved at projection time
    const confirmed = new Set<string>();
    confirmDrillableCycleIds([actionJoined], provisional, confirmed);
    assert.equal(actionJoined.cycleId, "real", "an action-derived handle is never confirm-or-dropped");
  });

  test("leaves an already-empty cycleId untouched and returns the same array", () => {
    const emptyHandle = dispatch({ cycleId: "", status: null, bucket: null });
    const out = confirmDrillableCycleIds([emptyHandle], new Set(), new Set());
    assert.equal(emptyHandle.cycleId, "", "empty handle stays empty");
    assert.equal(out.length, 1, "returns the same array for chaining");
  });

  test("blanks the candidate cycleId but leaves occupancyId intact (#3834)", () => {
    // THE #3834 invariant: the confirm pass blanks the unconfirmed candidate
    // cycleId (so the dispatch stays undrillable) but must NOT touch the
    // per-occupancy identity — occupancyId is what lets the post-confirm dedup
    // still tell distinct same-slot occupancies apart once their cycleIds are
    // both blank. confirmDrillableCycleIds reads/writes only cycleId.
    const inFlight = dispatch({
      cycleId: "cand",
      status: null,
      bucket: null,
      occupancyId: "id:taskA",
    });
    confirmDrillableCycleIds([inFlight], new Set(["cand"]), new Set()); // nothing confirmed
    assert.equal(inFlight.cycleId, "", "unconfirmed candidate cycleId blanked");
    assert.equal(inFlight.occupancyId, "id:taskA", "occupancyId survives the confirm blank");
  });
});

// ---------------------------------------------------------------------------
// AC1 — full bundle composition
// ---------------------------------------------------------------------------

describe("assembleRetroBundle — composition", () => {
  test("assembles every sub-source into the bundle", async () => {
    const deps = baseDeps({
      readCycleMetrics: async () => ({
        abandonReason: "",
        regressionIntroduced: "false",
        anchorReference: "issue-918",
        prNumber: "920",
      }),
      readRecommendations: async () => ({
        r1: JSON.stringify({ id: "r1", severity: "warn", text: "watch the churn" }),
      }),
      readStuckSignals: async () => [
        { type: "idle-streak", severity: "info", summary: "idle", evidence: {} },
      ],
      readFrictionPatterns: async () => [
        {
          category: "scope-check-trap",
          severity: "prevent",
          hitCount: 4,
          firstSeen: "2026-06-01",
          lastSeen: "2026-06-02",
          lastCycleId: "c1",
          action: "keep filenames plain text",
          examples: [],
          promoted: false,
        } as any,
      ],
    });

    const bundle = await assembleRetroBundle("run-1", deps);

    assert.equal(bundle.run_id, "run-1");
    assert.equal(bundle.runFound, true);
    assert.equal(bundle.generatedAt, "2026-06-02T12:00:00.000Z");
    assert.equal((bundle.run as any).status, "ended");
    assert.equal((bundle.run as any).term_reason, "budget");
    assert.equal(bundle.turns.length, 1);
    assert.deepEqual((bundle.turns[0] as any).reasons, ["dispatched dev_orch for issue-918"]);
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(bundle.dispatches[0].cycleId, "c1");
    assert.equal(bundle.dispatches[0].prNumber, "920");
    assert.equal(bundle.recommendations.length, 1);
    assert.equal((bundle.recommendations[0] as any).id, "r1");
    assert.equal(bundle.stuckSignals.length, 1);
    assert.equal(bundle.frictionPatterns.length, 1);
    assert.equal(bundle.frictionPatterns[0].category, "scope-check-trap");
    assert.deepEqual(bundle.errors, []);
  });

  test("only the FLAGGED dispatches get reflection narratives", async () => {
    let reflectionCalls = 0;
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended" },
          turns: [
            {
              turn_n: 2,
              actions: [
                {
                  type: "dispatch",
                  anchorReference: "issue-merged",
                  outcome: { cycleId: "ok", status: "merged" },
                },
                {
                  type: "dispatch",
                  anchorReference: "issue-failed",
                  outcome: { cycleId: "bad", status: "failed" },
                },
              ],
            },
          ],
        }) as any,
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionCalls += 1;
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-1", deps);
    // Only the failed dispatch's anchor should have been read.
    assert.equal(reflectionCalls, 1);
    assert.equal(bundle.reflections.length, 1);
    assert.equal(bundle.reflections[0].anchorReference, "issue-failed");
    assert.equal(bundle.reflections[0].count, 1);
  });

  test("metrics sidecar enriches abandonReason + regression for the drill flag", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended" },
          turns: [
            {
              turn_n: 1,
              actions: [
                {
                  type: "dispatch",
                  anchorReference: "issue-x",
                  // status merged on the turn join, but the sidecar marks a regression
                  outcome: { cycleId: "cx", status: "merged" },
                },
              ],
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({
        regressionIntroduced: "true",
        abandonReason: "auto-reverted",
      }),
    });

    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.dispatches[0].regressionIntroduced, true);
    assert.equal(bundle.dispatches[0].abandonReason, "auto-reverted");
    // A merged-but-regressed dispatch is drill-worthy → got a reflection read.
    assert.equal(bundle.reflections.length, 1);
    assert.equal(bundle.reflections[0].anchorReference, "issue-x");
  });

  // -------------------------------------------------------------------------
  // issue #975 — a crashed run reconciles + flags its dispatches end-to-end
  // -------------------------------------------------------------------------

  test("crashed run: slots_snapshot dispatches reconcile and get flagged for drill", async () => {
    // The run #975 scenario: term_reason=crash, no dispatch actions / no cycle
    // status, but slots_snapshot carries the identity. The bundle must surface
    // non-null anchorReference/skill/prNumber AND flag the dispatches so their
    // transcripts get drilled (reflection reads happen).
    const reflectionAnchors: string[] = [];
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-crash", status: "killed", term_reason: "crash" },
          turns: [
            {
              turn_n: 7,
              actions: [], // crash truncated the turn — no dispatch action recorded
              slots_snapshot: {
                qa_orch: { skill: "hydra-qa", anchor: "PR#970", task_id: "a6f929932fd15784b" },
                dev_orch: { skill: "hydra-dev", anchor: "#961", task_id: "a089f8680966d32ec" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}), // no cycle ⇒ no status from the sidecar
      // No terminal cycle record exists for these task_ids (the slots were
      // still in-flight when the crash truncated the run), so the #1352
      // candidate-cycleId recovery finds nothing to confirm and they stay
      // undrillable. The empty hash makes the fixture faithful to that intent
      // (baseDeps' default returns a merged hash, which would falsely confirm).
      readCycleHash: async () => ({}),
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionAnchors.push(anchor);
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-crash", deps);

    assert.equal(bundle.dispatches.length, 2, "both occupied slots projected");
    const qa = bundle.dispatches.find((d) => d.skill === "hydra-qa")!;
    assert.equal(qa.anchorReference, "PR#970");
    assert.equal(qa.prNumber, "970");
    // Crash term_reason ⇒ best-effort failure-leaning abandonReason (#1168
    // visibility preserved): the dispatch still carries the run-crash signal.
    assert.equal(qa.abandonReason, "run-crash");

    // issue #1184 — these slots-snapshot-fallback dispatches have cycleId="" (no
    // transcript handle: the metrics/transcript enrichment loop skips them). So
    // they are recorded undrillable, NOT flagged — there is nothing to drill.
    const flagged = flagDispatchesForDrill(bundle.dispatches);
    assert.equal(flagged.length, 0, "empty-cycleId dispatches are not flagged (no transcript handle)");
    assert.equal(qa.flagged, false, "served dispatch is not flagged (undrillable)");
    assert.ok(
      bundle.dispatches.every((d) => d.flagged === false),
      "no empty-cycleId crashed-run dispatch is flagged on the served bundle",
    );
    assert.ok(
      bundle.dispatches.every((d) => d.undrillable === true),
      "every empty-cycleId crashed-run dispatch is recorded undrillable (#1168 visibility, #1184 honesty)",
    );

    // No flagged dispatch ⇒ no reflection reads (the drill subset is empty).
    assert.deepEqual(reflectionAnchors.sort(), []);
    assert.equal(bundle.reflections.length, 0);
  });

  // -------------------------------------------------------------------------
  // issue #1094 — the served bundle's per-dispatch `flagged` field is the
  // signal the hydra-retro skill (which curls the endpoint and cannot call the
  // pure TS selector) reads. Pin the exact reported shape: a crashed run where
  // every dispatch carries abandonReason=run-crash must report flagged:true on
  // each served dispatch, with a non-empty flagged subset.
  // -------------------------------------------------------------------------
  test("crashed run: served dispatches[].flagged is true for every run-crash dispatch (#1094)", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1094", status: "crashed", term_reason: "crash" },
          turns: [
            {
              turn_n: 12,
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "issue-1073" },
                qa_orch: { skill: "hydra-qa", anchor: "PR#1011" },
                grill_orch: { skill: "hydra-grill", anchor: "issue-1087" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}),
      readAnchorReflections: async () => ({ content: "", count: 0 }),
    });

    const bundle = await assembleRetroBundle("run-1094", deps);

    assert.equal(bundle.dispatches.length, 3, "all three occupied slots projected");
    // issue #1094 materialised the flagged signal onto the served bundle; issue
    // #1184 refines it: these slots-snapshot-fallback dispatches all carry
    // cycleId="" (no transcript handle), so the failure signal (run-crash) is
    // recorded as undrillable rather than flagged. The served `undrillable`
    // field is what the JSON consumer reads to count them honestly.
    for (const d of bundle.dispatches) {
      assert.equal(d.abandonReason, "run-crash", `${d.skill} carries run-crash (#1168 visibility)`);
      assert.equal(d.cycleId, "", `${d.skill} has no transcript handle`);
      assert.equal(d.flagged, false, `${d.skill} served dispatch is not flagged (no transcript)`);
      assert.equal(d.undrillable, true, `${d.skill} served dispatch is recorded undrillable`);
    }
    const flaggedCount = bundle.dispatches.filter((d) => d.flagged).length;
    assert.equal(flaggedCount, 0, "the served flagged subset is empty (no drillable handle)");
    const undrillableCount = bundle.dispatches.filter((d) => d.undrillable).length;
    assert.equal(undrillableCount, 3, "all three are recorded undrillable (honest count)");
  });

  // -------------------------------------------------------------------------
  // issue #1168 — an `interrupted` run (the COMMON terminator: 36/39 ended
  // runs) was excluded from the backfill set, so every status-less dispatch
  // stayed unflagged and the retro deep-read zero transcripts on exactly the
  // runs it exists to learn from. Pin the live evidence shape from run
  // ef0a9847-…: a substantive interrupted run with occupied, status-less slots
  // must tag each with a non-claiming run-interrupted abandonReason and flag
  // every one for drill.
  // -------------------------------------------------------------------------
  test("interrupted run: status-less dispatches backfill run-interrupted and flag for drill (#1168)", async () => {
    const reflectionAnchors: string[] = [];
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-interrupted", status: "ended", term_reason: "interrupted" },
          turns: [
            {
              turn_n: 12,
              actions: [], // SIGTERM truncated the turn — no dispatch action recorded
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "#1162" },
                qa_orch: { skill: "hydra-qa", anchor: "PR#1155" },
                grill_orch: { skill: "hydra-grill", anchor: "#1149" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}), // no cycle ⇒ no status from the sidecar
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionAnchors.push(anchor);
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-interrupted", deps);

    assert.equal(bundle.dispatches.length, 3, "all three occupied slots projected");
    // #1168 backfills the non-claiming run-interrupted abandonReason for
    // visibility. #1184 refines #1168: these slots-snapshot-fallback dispatches
    // all carry cycleId="" (no transcript handle), so they are recorded
    // undrillable rather than flagged — #1168 went from "flags zero" to "flags
    // N undrillable"; #1184 records them honestly so the retro reports
    // "recorded N undrillable, flagged-for-drill 0".
    for (const d of bundle.dispatches) {
      assert.equal(
        d.abandonReason,
        "run-interrupted",
        `${d.skill} carries the non-claiming run-interrupted abandonReason (#1168 visibility)`,
      );
      // Never claim a positive outcome on a terminal status that was never written.
      assert.equal(d.status, null, `${d.skill} status stays null (no false merged)`);
      assert.equal(d.cycleId, "", `${d.skill} has no transcript handle`);
      assert.equal(d.flagged, false, `${d.skill} served dispatch is NOT flagged (no transcript to drill)`);
      assert.equal(d.undrillable, true, `${d.skill} served dispatch is recorded undrillable`);
    }
    const flagged = flagDispatchesForDrill(bundle.dispatches);
    assert.equal(flagged.length, 0, "the flagged subset is empty — no drillable handle (#1184)");
    // No flagged dispatch ⇒ no reflection reads: the retro doesn't fan out a
    // transcript read it cannot satisfy.
    assert.deepEqual(reflectionAnchors.sort(), []);
    assert.equal(bundle.reflections.length, 0);
  });

  // -------------------------------------------------------------------------
  // issue #1184 — #1168's interrupted-run backfill flagged empty-cycleId
  // slots-snapshot-fallback dispatches for drill, but they have NO transcript
  // handle (the metrics/transcript enrichment loop skips them via
  // `if (!d.cycleId) continue;`). So #1168 went from "flags zero" to "flags N
  // undrillable". The fix (option b): record them undrillable:true,
  // flagged:false — visibility preserved, drill-blindness eliminated. A flagged
  // dispatch always has a transcript handle (cycleId !== ""). On a MIXED
  // interrupted run (some dispatches carry a resolved cycleId, some don't) the
  // drillable ones still flag normally.
  // -------------------------------------------------------------------------
  test("interrupted run: a cycleId-bearing failure still flags; empty-cycleId stays undrillable (#1184)", async () => {
    const reflectionAnchors: string[] = [];
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-mixed", status: "ended", term_reason: "interrupted" },
          turns: [
            {
              turn_n: 9,
              actions: [
                // A dispatch action DID record a resolved cycle that failed —
                // it carries a transcript handle and must stay flagged.
                {
                  type: "dispatch",
                  slot: "dev_orch",
                  skill: "hydra-dev",
                  anchorReference: "issue-1180",
                  outcome: { cycleId: "cReal", status: "failed", prNumber: "1190" },
                },
              ],
              slots_snapshot: {
                // Same slot the action recorded — enrichment only, one dispatch.
                dev_orch: { skill: "hydra-dev", anchor: "issue-1180" },
                // A slots-snapshot-ONLY slot: no action, no cycleId — undrillable.
                grill_orch: { skill: "hydra-grill", anchor: "issue-1181" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}),
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionAnchors.push(anchor);
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-mixed", deps);
    assert.equal(bundle.dispatches.length, 2, "one action-derived + one snapshot-only dispatch");

    const dev = bundle.dispatches.find((d) => d.skill === "hydra-dev")!;
    assert.equal(dev.cycleId, "cReal", "action-derived dispatch carries its resolved cycleId");
    assert.equal(dev.bucket, "failed");
    assert.equal(dev.flagged, true, "a drillable failure is flagged for drill");
    assert.equal(dev.undrillable, false, "a cycleId-bearing dispatch is never undrillable");

    const grill = bundle.dispatches.find((d) => d.skill === "hydra-grill")!;
    assert.equal(grill.cycleId, "", "snapshot-only dispatch has no transcript handle");
    assert.equal(grill.abandonReason, "run-interrupted", "#1168 visibility backfill preserved");
    assert.equal(grill.flagged, false, "empty-cycleId dispatch is NOT flagged");
    assert.equal(grill.undrillable, true, "empty-cycleId failure is recorded undrillable");

    // Only the drillable failure's anchor got a reflection read.
    assert.deepEqual(reflectionAnchors, ["issue-1180"]);
    assert.equal(bundle.reflections.length, 1);

    // The bundle-level invariant: every flagged dispatch has a transcript handle.
    assert.ok(
      bundle.dispatches.every((d) => !d.flagged || d.cycleId !== ""),
      "invariant: flagged === true ⟹ cycleId !== ''",
    );
    // And the served flagged subset agrees with the pure selector.
    assert.equal(
      bundle.dispatches.filter((d) => d.flagged).length,
      flagDispatchesForDrill(bundle.dispatches).length,
      "served flagged count equals the pure selector's output",
    );
  });

  // -------------------------------------------------------------------------
  // issue #1352 — an interrupted run starves retro because a genuinely-
  // COMPLETED dispatch (a terminal cycle record durably written by reap) was
  // projected with an empty cycleId and recorded undrillable. The fix (option
  // b): recover the candidate cycleId from the slot's task_id, then KEEP it iff
  // a terminal cycle record is confirmed to exist — making the completed
  // dispatch drillable while a still-in-flight slot stays undrillable.
  // -------------------------------------------------------------------------
  test("interrupted run: a completed snapshot-only dispatch (task_id → confirmed cycle record) becomes drillable (#1352)", async () => {
    const reflectionAnchors: string[] = [];
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1352", status: "ended", term_reason: "interrupted" },
          turns: [
            {
              turn_n: 8,
              actions: [], // print-mode session exited before the dispatch action was recorded
              slots_snapshot: {
                // Genuinely completed: reap wrote a FAILED cycle record keyed on this task_id.
                dev_orch: { skill: "hydra-dev", anchor: "issue-1340", task_id: "tid-completed" },
                // Still in-flight when the session died: a task_id but NO terminal cycle record.
                qa_orch: { skill: "hydra-qa", anchor: "PR#1341", task_id: "tid-inflight" },
              },
            },
          ],
        }) as any,
      // The cycle metrics sidecar resolves only for the completed dispatch's task_id.
      readCycleMetrics: async (cycleId: string) =>
        cycleId === "tid-completed"
          ? { abandonReason: "verification-failure", anchorReference: "issue-1340" }
          : {},
      // The cycle hash carries the terminal status for the completed dispatch only.
      readCycleHash: async (cycleId: string) =>
        cycleId === "tid-completed" ? { status: "failed" } : {},
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionAnchors.push(anchor);
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-1352", deps);
    assert.equal(bundle.dispatches.length, 2, "both occupied slots projected");

    const dev = bundle.dispatches.find((d) => d.skill === "hydra-dev")!;
    assert.equal(dev.cycleId, "tid-completed", "completed dispatch keeps its recovered cycleId handle");
    assert.equal(dev.status, "failed", "terminal status backfilled from the confirmed cycle record");
    assert.equal(dev.bucket, "failed");
    assert.equal(dev.abandonReason, "verification-failure");
    assert.equal(dev.flagged, true, "a confirmed-drillable failure is flagged for drill (#1352)");
    assert.equal(dev.undrillable, false, "a confirmed cycle record is drillable, not undrillable");

    const qa = bundle.dispatches.find((d) => d.skill === "hydra-qa")!;
    assert.equal(qa.cycleId, "", "in-flight dispatch's unconfirmed candidate is dropped back to ''");
    assert.equal(qa.abandonReason, "run-interrupted", "#1168 visibility backfill still applies");
    assert.equal(qa.flagged, false, "an unconfirmed (in-flight) dispatch is NOT flagged");
    assert.equal(qa.undrillable, true, "an unconfirmed (in-flight) dispatch stays undrillable");

    // Only the confirmed-drillable failure's anchor got a reflection read — the
    // retro now deep-reads a real transcript on an interrupted run.
    assert.deepEqual(reflectionAnchors, ["issue-1340"]);
    assert.equal(bundle.reflections.length, 1);

    // Bundle-level invariant preserved: every flagged dispatch has a handle.
    assert.ok(
      bundle.dispatches.every((d) => !d.flagged || d.cycleId !== ""),
      "invariant: flagged === true ⟹ cycleId !== ''",
    );
  });

  // -------------------------------------------------------------------------
  // Issue #1903 + #3738 — a `handoff` run (the honest baton-pass) stays retro-
  // drillable for its COMPLETED dispatches (#1903): a confirmed terminal cycle
  // record drives the flag exactly like on any clean run, NOT the term_reason.
  // But an in-flight slot at handoff has NO terminal record, and #3738 proved
  // the #1903 premise ("it is carried to the successor run's ledger") FALSE —
  // no consumer re-reads a closed run, so the outcome is permanently lost to the
  // learning loop. The fix: tag the still-pending dispatch non-claiming
  // (`run-handoff`, status stays null) and count it `undrillable` so the bundle
  // can no longer masquerade a blind run as clean. The completed dispatch still
  // flags; the in-flight one is now visibly unresolved instead of silently
  // absent. (`handoff` stays OUT of CRASH_TERM_REASONS — a handoff-pending row
  // is a different thing from a crashed row, distinguishable by the tag.)
  // -------------------------------------------------------------------------
  test("handoff run: completed dispatch is drillable (#1903); in-flight slot is visibly unresolved, not silently pending (#3738)", async () => {
    const reflectionAnchors: string[] = [];
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-handoff", status: "ended", term_reason: "handoff" },
          turns: [
            {
              turn_n: 8,
              actions: [], // print-mode session ended its turn with slots in flight
              slots_snapshot: {
                // Genuinely completed before the baton-pass: reap wrote a terminal record.
                dev_orch: { skill: "hydra-dev", anchor: "issue-1340", task_id: "tid-completed" },
                // Still in-flight at handoff: no terminal record, and no successor re-read.
                qa_orch: { skill: "hydra-qa", anchor: "PR#1341", task_id: "tid-inflight" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async (cycleId: string) =>
        cycleId === "tid-completed"
          ? { abandonReason: "verification-failure", anchorReference: "issue-1340" }
          : {},
      readCycleHash: async (cycleId: string) =>
        cycleId === "tid-completed" ? { status: "failed" } : {},
      readAnchorReflections: async (_repo: string, anchor: string) => {
        reflectionAnchors.push(anchor);
        return { content: `## PRIOR ATTEMPTS for ${anchor}`, count: 1 };
      },
    });

    const bundle = await assembleRetroBundle("run-handoff", deps);
    assert.equal(bundle.dispatches.length, 2, "both occupied slots projected");

    const dev = bundle.dispatches.find((d) => d.skill === "hydra-dev")!;
    assert.equal(dev.cycleId, "tid-completed", "completed dispatch keeps its confirmed cycleId handle");
    assert.equal(dev.flagged, true, "a completed failure on a handoff run is drillable — retro stays lit");
    assert.equal(dev.undrillable, false);

    const qa = bundle.dispatches.find((d) => d.skill === "hydra-qa")!;
    assert.equal(qa.cycleId, "", "in-flight slot's unconfirmed candidate is dropped to ''");
    assert.equal(
      qa.abandonReason,
      "run-handoff",
      "#3738: a still-in-flight handoff dispatch is tagged non-claiming run-handoff for visibility",
    );
    assert.equal(qa.status, null, "non-claiming — no positive outcome fabricated on an unwritten status");
    assert.equal(qa.flagged, false, "an empty-cycleId dispatch is NOT flagged (no transcript to drill)");
    assert.equal(
      qa.undrillable,
      true,
      "#3738: no terminal record → undrillable, so the run cannot read as a false clean",
    );

    // The completed failure's transcript IS deep-read — retro is re-illuminated.
    assert.deepEqual(reflectionAnchors, ["issue-1340"]);
    assert.equal(bundle.reflections.length, 1);
    assert.equal(
      bundle.dispatches.filter((d) => d.flagged).length,
      1,
      "a handoff run flags its completed dispatches — cleanTerminationRate rises without blinding retro",
    );
  });

  test("interrupted run: a merged snapshot-only dispatch (task_id → confirmed) is drillable but not flagged (#1352)", async () => {
    // Q&A 7 of the design concept: a genuinely-completed dispatch that MERGED
    // is drillable (real cycleId) but the happy path needs no transcript drill,
    // so it must not be flagged. This pins that the recovery does not over-flag.
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1352-merged", status: "ended", term_reason: "interrupted" },
          turns: [
            {
              turn_n: 3,
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "issue-1300", task_id: "tid-merged" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}), // no failure-shape fields
      readCycleHash: async (cycleId: string) =>
        cycleId === "tid-merged" ? { status: "merged" } : {},
    });

    const bundle = await assembleRetroBundle("run-1352-merged", deps);
    const dev = bundle.dispatches[0];
    assert.equal(dev.cycleId, "tid-merged", "merged dispatch keeps its confirmed handle");
    assert.equal(dev.status, "merged");
    assert.equal(dev.bucket, "merged");
    assert.equal(dev.flagged, false, "a merged, regression-free dispatch is not flagged (happy path)");
    assert.equal(dev.undrillable, false, "a confirmed cycle record is not undrillable even when unflagged");
    assert.equal(dev.abandonReason, null, "no run-interrupted backfill once a terminal status is confirmed");
  });

  // -------------------------------------------------------------------------
  // issue #1776 — end-to-end: an interrupted run whose dispatch occupied its
  // slot for several turns must count that dispatch ONCE in the bundle (the
  // run-69442b4c evidence had the same interrupted dispatch stamped
  // run-interrupted once per turn it was in flight, inflating abandon stats
  // and the flagDispatchesForDrill input).
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // issue #1823 — the #1776 fix is INCOMPLETE for the Target-build /
  // sidecar-backfilled-cycleId path. Reproduced from run
  // 150fd8c4-…: a single failed `hydra-target-build` cycle
  // (`aab08248a62331a52`) was projected as TWO `RetroDispatch` rows — turn 3's
  // slots_snapshot (snapshot-only, seeds the cycleId from the slot task_id) and
  // turn 2's dispatch action (which carries NO cycleId at record time, so the
  // action-time `byIdentity` registers nothing; the slots_snapshot fold then
  // enriches the empty-cycleId action row to the SAME task_id — but the
  // already-registered cross-turn identity is first-wins, so the enrich is a
  // no-op merge and the second row survives). Both rows end with the identical
  // cycleId, both are `failed`, so `flagDispatchesForDrill` double-counts the
  // one real failed cycle. The fix is a post-enrichment identity-keyed dedup.
  // -------------------------------------------------------------------------
  test("Target-build cycle: one failed cycle across action+snapshot turns is ONE flagged row, not two (#1823)", async () => {
    const TASK_ID = "aab08248a62331a52";
    const ANCHOR = "cleanup(target): wire-or-retire web/src/lib/markets/ingestion.ts";
    const slotEntry = {
      skill: "hydra-target-build",
      anchor: ANCHOR,
      task_id: TASK_ID,
      started_epoch: 1781365530,
    };
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1823", status: "ended", term_reason: "budget" },
          // listTurnsDesc order: turn 3 (snapshot-only) is processed before
          // turn 2 (the empty-cycleId action), exactly as the live run did.
          turns: [
            {
              turn_n: 3,
              actions: [],
              slots_snapshot: { dev_target: slotEntry },
            },
            {
              turn_n: 2,
              // The dispatch action carries NEITHER cycleId NOR outcome — the
              // durable identity only resolves from the slot below. This is the
              // record-time gap #1776's action-time dedup cannot bridge.
              actions: [
                { type: "dispatch", slot: "dev_target", skill: "hydra-target-build" },
              ],
              slots_snapshot: { dev_target: slotEntry },
            },
          ],
        }) as any,
      // The cycle is failed; the metrics/hash carry the terminal status keyed on
      // the durable task_id (= reap's cycleId, #1352).
      readCycleMetrics: async (cycleId: string) =>
        cycleId === TASK_ID ? { anchorReference: ANCHOR } : {},
      readCycleHash: async (cycleId: string) =>
        cycleId === TASK_ID ? { status: "failed" } : {},
    });

    const bundle = await assembleRetroBundle("run-1823", deps);

    // Exactly one row for the one real cycle (was TWO before the fix).
    const targetRows = bundle.dispatches.filter((d) => d.cycleId === TASK_ID);
    assert.equal(targetRows.length, 1, "one real cycle → exactly one RetroDispatch (#1823)");
    const d = targetRows[0];
    assert.equal(d.skill, "hydra-target-build");
    assert.equal(d.anchorReference, ANCHOR, "anchor preserved through the merge");
    assert.equal(d.status, "failed");
    assert.equal(d.bucket, "failed");
    assert.equal(d.turn_n, 2, "earliest-turn row is canonical");
    assert.equal(d.flagged, true, "the one failed cycle is flagged once");

    // The drill selector now sees the cycle exactly once — no double-count.
    assert.equal(
      flagDispatchesForDrill(bundle.dispatches).filter((x) => x.cycleId === TASK_ID).length,
      1,
      "the failed cycle is flagged for drill exactly once (#1823)",
    );
  });

  test("interrupted run: a multi-turn in-flight dispatch is one undrillable row, not one per turn (#1776)", async () => {
    const slotEntry = {
      skill: "hydra-grill",
      anchor: "issue-1766",
      task_id: "a4ddfcd1b57226e5a",
      started_epoch: 1781210559,
    };
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1776", status: "ended", term_reason: "interrupted" },
          turns: [
            { turn_n: 5, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
            { turn_n: 6, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
            { turn_n: 7, actions: [], slots_snapshot: { design_concept_orch: slotEntry } },
          ],
        }) as any,
      readCycleMetrics: async () => ({}), // still in flight — no terminal record
      readCycleHash: async () => ({}),
    });

    const bundle = await assembleRetroBundle("run-1776", deps);
    assert.equal(bundle.dispatches.length, 1, "one real dispatch → one bundle row across 3 turns");
    const d = bundle.dispatches[0];
    assert.equal(d.abandonReason, "run-interrupted", "interrupted backfill applied exactly once");
    assert.equal(d.cycleId, "", "unconfirmed in-flight candidate dropped back to ''");
    assert.equal(d.undrillable, true, "recorded undrillable once — not once per turn");
    assert.equal(flagDispatchesForDrill(bundle.dispatches).length, 0, "no duplicate drill flags");
  });

  test("transcriptId is the bare 17-hex hash derived from occupancyId, else null (#5392)", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-5392", status: "ended", term_reason: "interrupted" },
          turns: [
            {
              turn_n: 1,
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "issue-1", task_id: "a0482322bbb9143db" },
                qa_orch: { skill: "hydra-qa", anchor: "issue-2", started_epoch: 1781210559 },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}),
      readCycleHash: async () => ({}),
    });
    const bundle = await assembleRetroBundle("run-5392", deps);
    const dev = bundle.dispatches.find((d) => d.slot === "dev_orch")!;
    const qa = bundle.dispatches.find((d) => d.slot === "qa_orch")!;
    assert.equal(dev.occupancyId, "id:a0482322bbb9143db");
    assert.equal(dev.transcriptId, "a0482322bbb9143db");
    assert.equal(isHarnessAgentId(dev.transcriptId!), true);
    assert.match(qa.occupancyId ?? "", /^epoch:/);
    assert.equal(qa.transcriptId, null, "epoch-only identity has no transcript handle");
  });

  test("action-joined dispatch with a worktree-branch cycleId gets transcriptId; cycleId and occupancyId unchanged (#5392)", async () => {
    const TASK_ID = "a0482322bbb9143db";
    const BRANCH = "worktree-agent-a0482322-t1-dev_orch";
    const slotEntry = { skill: "hydra-dev", anchor: "issue-5392", task_id: TASK_ID };
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-5392c", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 1,
              actions: [
                {
                  type: "dispatch",
                  slot: "dev_orch",
                  skill: "hydra-dev",
                  anchorReference: "issue-5392",
                  cycleId: BRANCH,
                },
              ],
              slots_snapshot: { dev_orch: slotEntry },
            },
          ],
        }) as any,
      readCycleMetrics: async (id: string) =>
        id === BRANCH ? { anchorReference: "issue-5392" } : {},
      readCycleHash: async (id: string) => (id === BRANCH ? { status: "merged" } : {}),
    });
    const bundle = await assembleRetroBundle("run-5392c", deps);
    assert.equal(bundle.dispatches.length, 1);
    const d = bundle.dispatches[0];
    assert.equal(d.cycleId, BRANCH, "cycleId stays the cycle-record key (INV-4)");
    assert.equal(d.occupancyId, `id:${TASK_ID}`, "occupancyId unchanged (INV-4)");
    assert.equal(d.transcriptId, TASK_ID, "transcriptId is the bare hash, not the branch");
  });

  test("dedup: transcriptId survives when only the dropped duplicate carried occupancyId (#5392)", async () => {
    const TASK_ID = "a0482322bbb9143db";
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-5392d", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 2,
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "issue-5392", task_id: TASK_ID },
              },
            },
            {
              turn_n: 1,
              actions: [
                {
                  type: "dispatch",
                  slot: "dev_orch",
                  skill: "hydra-dev",
                  anchorReference: "issue-5392",
                  cycleId: TASK_ID,
                },
              ],
            },
          ],
        }) as any,
      readCycleMetrics: async (id: string) =>
        id === TASK_ID ? { anchorReference: "issue-5392" } : {},
      readCycleHash: async (id: string) => (id === TASK_ID ? { status: "merged" } : {}),
    });
    const bundle = await assembleRetroBundle("run-5392d", deps);
    const rows = bundle.dispatches.filter((x) => x.cycleId === TASK_ID);
    assert.equal(rows.length, 1, "one real cycle, one row");
    assert.equal(rows[0].transcriptId, TASK_ID, "transcriptId derived after dedup");
    assert.equal(rows[0].occupancyId, `id:${TASK_ID}`);
  });

  test("transcriptIdOf rejects null, epoch, and non-17-hex remainders (#5392)", () => {
    assert.equal(transcriptIdOf(null), null);
    assert.equal(transcriptIdOf("epoch:dev_orch@123"), null);
    assert.equal(transcriptIdOf("id:taskA"), null);
    assert.equal(transcriptIdOf("id:"), null);
    assert.equal(transcriptIdOf("id:A0482322BBB9143DB"), null);
    assert.equal(transcriptIdOf("id:a0482322bbb9143db"), "a0482322bbb9143db");
  });

  test("clean stop does NOT fabricate a failure status for a pending dispatch", async () => {
    // A status-less dispatch on a clean (budget) stop is genuinely pending —
    // it must stay unflagged (no run-<reason> abandonReason fabricated).
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-clean", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 1,
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "#500" },
              },
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({}),
    });

    const bundle = await assembleRetroBundle("run-clean", deps);
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(bundle.dispatches[0].anchorReference, "#500", "still reconciled from snapshot");
    assert.equal(bundle.dispatches[0].abandonReason, null, "no fabricated failure on a clean stop");
    assert.equal(flagDispatchesForDrill(bundle.dispatches).length, 0, "pending dispatch stays unflagged");
    // issue #1094 — the served flag must mirror the selector: a genuinely
    // pending dispatch stays flagged=false (no false-positive drill).
    assert.equal(bundle.dispatches[0].flagged, false, "served pending dispatch is not flagged");
  });
});

// ---------------------------------------------------------------------------
// AC3 — never-throw + partial bundle
// ---------------------------------------------------------------------------

describe("assembleRetroBundle — never-throw contract", () => {
  test("a rejecting run reader yields runFound=false, not a throw", async () => {
    const deps = baseDeps({
      readRun: async () => {
        throw new Error("redis down");
      },
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.runFound, false);
    assert.equal(bundle.run, null);
    assert.deepEqual(bundle.turns, []);
    assert.ok(bundle.errors.some((e) => e.source === "run-record" && /redis down/.test(e.detail)));
  });

  test("with no explicit friction skills the bundle reads every store the scan lists, per-Target stores included", async () => {
    const read: string[] = [];
    const bundle = await assembleRetroBundle("run-1", baseDeps({
      frictionSkills: undefined,
      listFrictionStores: async () => ["hydra-dev", "hydra-target-build@alpha"],
      readFrictionPatterns: async (skill: string) => (read.push(skill), []),
    }));
    assert.deepEqual(read, ["hydra-dev", "hydra-target-build@alpha"]);
    assert.deepEqual(bundle.errors, []);
  });

  test("an explicit friction skill list is read as given and skips the store scan", async () => {
    const read: string[] = [];
    await assembleRetroBundle("run-1", baseDeps({
      frictionSkills: ["hydra-qa"],
      listFrictionStores: async () => {
        throw new Error("scan must not run");
      },
      readFrictionPatterns: async (skill: string) => (read.push(skill), []),
    }));
    assert.deepEqual(read, ["hydra-qa"]);
  });

  test("a failing store scan records a friction error and the bundle still returns", async () => {
    const bundle = await assembleRetroBundle("run-1", baseDeps({
      frictionSkills: undefined,
      listFrictionStores: async () => {
        throw new Error("scan boom");
      },
    }));
    assert.equal(bundle.frictionPatterns.length, 0);
    assert.ok(bundle.errors.some((e) => e.source === "friction"));
  });

  test("newest-first run turns (the stored order) assemble one dispatch row with outcome and occupancyId", async () => {
    const BR = "worktree-agent-ab2331d4-t6-dev_orch";
    const bundle = await assembleRetroBundle("run-1", baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended", term_reason: "budget", turns: 2, dispatches: 1 },
          turns: [
            {
              turn_n: 7,
              reasons: [],
              actions: [],
              slots_snapshot: {
                dev_orch: { skill: "hydra-dev", anchor: "issue-1", task_id: "a8e26dad6183e4a7b", dispatch_id: BR },
              },
            },
            {
              turn_n: 6,
              reasons: [],
              actions: [
                { type: "dispatch", skill: "hydra-dev", slot: "dev_orch", worktreeBranch: BR, outcome: { cycleId: BR, status: "completed" } },
              ],
              slots_snapshot: { dev_orch: null },
            },
          ],
        }) as any,
    }));
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(bundle.dispatches[0].turn_n, 6);
    assert.ok(bundle.dispatches[0].status);
    assert.equal(bundle.dispatches[0].occupancyId, "id:a8e26dad6183e4a7b");
  });

  test("a not-found run is a clean empty bundle, not an error", async () => {
    const deps = baseDeps({
      readRun: async () => ({ ok: false, code: "not-found", detail: "unknown run_id" }) as any,
    });
    const bundle = await assembleRetroBundle("nope", deps);
    assert.equal(bundle.runFound, false);
    // not-found is normal — no error entry for the run record.
    assert.equal(bundle.errors.filter((e) => e.source === "run-record").length, 0);
  });

  test("each failing sub-source records an error but the bundle still returns", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1" },
          turns: [
            {
              turn_n: 1,
              actions: [
                {
                  type: "dispatch",
                  anchorReference: "issue-failed",
                  outcome: { cycleId: "bad", status: "failed" },
                },
              ],
            },
          ],
        }) as any,
      readCycleMetrics: async () => {
        throw new Error("metrics boom");
      },
      readAnchorReflections: async () => {
        throw new Error("reflections boom");
      },
      readStuckSignals: async () => {
        throw new Error("signals boom");
      },
      readRecommendations: async () => {
        throw new Error("recs boom");
      },
      readFrictionPatterns: async () => {
        throw new Error("friction boom");
      },
    });

    const bundle = await assembleRetroBundle("run-1", deps);
    // Bundle still returns with safe fallbacks.
    assert.equal(bundle.stuckSignals.length, 0);
    assert.equal(bundle.recommendations.length, 0);
    assert.equal(bundle.frictionPatterns.length, 0);
    const sources = new Set(bundle.errors.map((e) => e.source));
    for (const s of ["cycle-metrics", "reflections", "stuck-signals", "recommendations", "friction"]) {
      assert.ok(sources.has(s), `expected an error entry for ${s}`);
    }
  });

  test("a corrupt (non-JSON) rec value is kept as a raw string, not dropped", async () => {
    const deps = baseDeps({
      readRecommendations: async () => ({ good: JSON.stringify({ id: "g" }), bad: "{not json" }),
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.recommendations.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Issue #2942 — the durable per-dispatch outcome record as a bundle sub-source
// ---------------------------------------------------------------------------

function outcomeRecord(over: Record<string, unknown> = {}) {
  return {
    cycleId: "c1",
    runIdPrefix: "run-1".slice(0, 8),
    turn: 2,
    className: "dev_orch",
    skill: "hydra-dev",
    outcome: "merged",
    tokens: 120_000,
    durationMs: 90_000,
    recordedAt: 1_750_000_000_000,
    ...over,
  } as any;
}

describe("assembleRetroBundle — durable dispatch-outcome records (#2942)", () => {
  test("exposes the run's durable records on bundle.dispatchOutcomes", async () => {
    const records = [outcomeRecord()];
    let requestedRunId = "";
    const deps = baseDeps({
      readDispatchOutcomes: async (runId: string) => {
        requestedRunId = runId;
        return { ok: true as const, records };
      },
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(requestedRunId, "run-1");
    assert.equal(bundle.dispatchOutcomes.length, 1);
    assert.equal(bundle.dispatchOutcomes[0].outcome, "merged");
    assert.equal(bundle.dispatchOutcomes[0].tokens, 120_000);
    assert.deepEqual(bundle.errors, []);
  });

  test("a status-less dispatch backfills from the durable record INSTEAD of the cycle-hash join", async () => {
    let hashReads = 0;
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 2,
              actions: [
                {
                  type: "dispatch",
                  skill: "hydra-dev",
                  anchorReference: "issue-2942",
                  // No terminal status on the action — the join must backfill.
                  outcome: { cycleId: "c1" },
                },
              ],
            },
          ],
        }) as any,
      // The sidecar must report a terminal-shaped field so the provisional
      // candidate is confirmable, mirroring the pre-existing fallback cases.
      readCycleMetrics: async () => ({ abandonReason: "" }),
      readDispatchOutcomes: async () => ({
        ok: true as const,
        records: [outcomeRecord({ outcome: "failed" })],
      }),
      readCycleHash: async () => {
        hashReads += 1;
        return { status: "failed" };
      },
    });

    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(bundle.dispatches[0].status, "failed");
    assert.equal(bundle.dispatches[0].bucket, "failed");
    // The durable record served the status — the re-derived join was not read.
    assert.equal(hashReads, 0);
  });

  test("a cycle that predates the record store still falls back to the cycle-hash join (dark tolerance)", async () => {
    let hashReads = 0;
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 2,
              actions: [
                {
                  type: "dispatch",
                  skill: "hydra-dev",
                  anchorReference: "issue-2942",
                  outcome: { cycleId: "legacy-cycle" },
                },
              ],
            },
          ],
        }) as any,
      readDispatchOutcomes: async () => ({ ok: true as const, records: [] }),
      readCycleHash: async () => {
        hashReads += 1;
        return { status: "completed" };
      },
    });

    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.dispatches[0].status, "completed");
    assert.equal(hashReads, 1);
  });

  test("never-throw: a rejecting record read lands in errors[], bundle still assembles", async () => {
    const deps = baseDeps({
      readDispatchOutcomes: async () => {
        throw new Error("outcomes boom");
      },
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.runFound, true);
    assert.deepEqual(bundle.dispatchOutcomes, []);
    assert.ok(
      bundle.errors.some((e) => e.source === "dispatch-outcomes" && /outcomes boom/.test(e.detail)),
    );
  });

  test("never-throw: a structured ok:false read lands in errors[], bundle still assembles", async () => {
    const deps = baseDeps({
      readDispatchOutcomes: async () => ({ ok: false as const, error: "redis sad" }),
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.deepEqual(bundle.dispatchOutcomes, []);
    assert.ok(
      bundle.errors.some((e) => e.source === "dispatch-outcomes" && /redis sad/.test(e.detail)),
    );
  });

  // Issue #3972 — crossRunTrend is an AMBIENT member assembled through safeSource.
  test("crossRunTrend: a rejecting reader lands in errors[], bundle still assembles with an empty trend", async () => {
    const deps = baseDeps({
      readCrossRunTrend: async () => {
        throw new Error("trend boom");
      },
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.ok(
      bundle.errors.some((e) => e.source === "cross-run-trend" && /trend boom/.test(e.detail)),
    );
    // never-throw: the trend is still present as a valid empty shape
    assert.ok(bundle.crossRunTrend);
    assert.deepEqual(bundle.crossRunTrend.byClass, []);
    assert.equal(bundle.crossRunTrend.coverage.rankingSound, false);
    // Issue #4392: the blind-spot label ships even on the empty trend, so the
    // retro consumer can never read an empty byClass as "producers are dark".
    assert.ok(
      Array.isArray(bundle.crossRunTrend.coverage.classesNotRecorded) &&
        bundle.crossRunTrend.coverage.classesNotRecorded.includes("discover_orch"),
    );
  });

  test("crossRunTrend: a structured ok:false read lands in errors[] (never doubled)", async () => {
    const deps = baseDeps({
      readCrossRunTrend: async () => ({ ok: false as const, error: "trend sad" }),
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(
      bundle.errors.filter((e) => e.source === "cross-run-trend").length,
      1,
    );
    assert.ok(/trend sad/.test(bundle.errors.find((e) => e.source === "cross-run-trend")!.detail));
  });

  test("crossRunTrend: folds the window records by class (ambient, present even when runFound is false)", async () => {
    let calledWithSinceMs: number | null = null;
    const deps = baseDeps({
      readRun: async () => ({ ok: false, code: "not-found", detail: "unknown" }) as any,
      readCrossRunTrend: async (opts: { sinceMs: number }) => {
        calledWithSinceMs = opts.sinceMs;
        return {
          ok: true as const,
          records: [
            {
              cycleId: "c1", anchorReference: null, runIdPrefix: "abc12345", turn: 1,
              className: "dev_orch", skill: "hydra-dev",
              outcome: "completed", tokens: 300, durationMs: 1000,
              escalationAttempt: null, escalatedModel: null, recordedAt: 5000,
            },
            {
              cycleId: "c2", anchorReference: null, runIdPrefix: "abc12345", turn: 2,
              className: "dev_orch", skill: "hydra-dev",
              outcome: "failed", tokens: 900, durationMs: 2000,
              escalationAttempt: null, escalatedModel: null, recordedAt: 6000,
            },
          ],
        };
      },
    });
    const bundle = await assembleRetroBundle("nope", deps);
    // AMBIENT: runFound is false but the trend still populates
    assert.equal(bundle.runFound, false);
    assert.ok(calledWithSinceMs !== null, "reader called with a sinceMs window start");
    const dev = bundle.crossRunTrend.byClass.find((r) => r.className === "dev_orch");
    assert.ok(dev);
    assert.equal(dev!.dispatches, 2);
    // Issue #4856: `completed` buckets completed on the read side, never merged.
    assert.equal(dev!.outcomes.merged, 0);
    assert.equal(dev!.outcomes.completed, 1);
    assert.equal(dev!.outcomes.failed, 1);
    // tokensPerMerged averages ONLY the literal-merged records — none here → 0;
    // tokensPerCompletion averages merged + completed (the one completed record).
    assert.equal(dev!.tokensPerMerged, 0);
    assert.equal(dev!.tokensPerCompletion, 300);
    // window bounds are [now - TTL, now]
    assert.ok(bundle.crossRunTrend.windowEndMs > bundle.crossRunTrend.windowStartMs);
  });

  test("an unknown run skips the run-scoped record read entirely", async () => {
    let reads = 0;
    const deps = baseDeps({
      readRun: async () => ({ ok: false, code: "not-found", detail: "unknown run_id" }) as any,
      readDispatchOutcomes: async () => {
        reads += 1;
        return { ok: true as const, records: [] };
      },
    });
    const bundle = await assembleRetroBundle("nope", deps);
    assert.equal(bundle.runFound, false);
    assert.equal(reads, 0);
    assert.deepEqual(bundle.dispatchOutcomes, []);
  });
});

// ---------------------------------------------------------------------------
// Issue #3738 — a `handoff`-terminated run with dispatches still in flight was
// structurally blind: every status-less in-flight dispatch fell through the
// retro bundle (cycleId blanked by the #1352 confirm-or-drop, no
// CRASH_TERM_REASONS backfill, and `undrillable` gated on a failure signal it
// never had), so hydra-retro reported flagged:0 / undrillable:0 / reflections:0
// — indistinguishable from a clean run. The fix (options 2+3 + the snapshot
// double-count): a handoff in-flight dispatch is tagged non-claiming
// `run-handoff` and counted `undrillable`, and same-slot snapshot rows collapse
// to one. These pin the bundle-level shape an operator reads off the endpoint.
// ---------------------------------------------------------------------------

describe("assembleRetroBundle — handoff-run outcome visibility (#3738)", () => {
  test("a handoff run with a still-in-flight slot is visibly unresolved, not a false clean", async () => {
    // Reproduces run 710f699d's shape: 1 recorded dispatch, still in flight when
    // the pace-gate window closed (handoff). Before #3738 this dispatched read
    // as a clean run (undrillable:0, flagged:0). After #3738 the dispatch is
    // visibly unresolved so the summary can say "0 drilled because 1 unresolved".
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-710f699d", status: "ended", term_reason: "handoff", dispatches: 1 },
          turns: [
            {
              turn_n: 2,
              actions: [], // print-mode session handed off with the slot in flight
              slots_snapshot: {
                dev_target: { skill: "hydra-target-build", anchor: "issue-3700", task_id: "tid-inflight" },
              },
            },
          ],
        }) as any,
      // No terminal cycle record for the in-flight task_id → #1352 drops it.
      readCycleMetrics: async () => ({}),
      readCycleHash: async () => ({}),
    });

    const bundle = await assembleRetroBundle("run-710f699d", deps);
    assert.equal(bundle.dispatches.length, 1, "the one in-flight dispatch is projected");
    const d = bundle.dispatches[0];
    // Visibly unresolved (option 3): no terminal record → undrillable, so the
    // run can no longer masquerade as clean.
    assert.equal(d.undrillable, true, "no terminal record → undrillable (#3738)");
    // Non-claiming visibility tag (option 2): run-handoff, status stays null.
    assert.equal(d.abandonReason, "run-handoff", "tagged non-claiming run-handoff for visibility");
    assert.equal(d.status, null, "never claims a positive outcome on an unwritten status");
    assert.equal(d.cycleId, "", "unconfirmed in-flight candidate dropped — no transcript handle");
    assert.equal(d.bucket, null, "no failure bucket fabricated");
    // Not flagged (no handle to drill) — the run-handoff tag is visibility, not
    // a drill claim.
    assert.equal(d.flagged, false, "empty-cycleId dispatch is not flagged");
    // The bundle's honest-accounting rollup: undrillable>0 distinguishes a blind
    // run from a clean one.
    assert.equal(
      bundle.dispatches.filter((x) => x.undrillable).length,
      1,
      "the summary reports 1 unresolved, not a false clean",
    );
    assert.equal(bundle.dispatches.filter((x) => x.flagged).length, 0, "nothing drilled (no handle)");
    assert.equal(bundle.reflections.length, 0, "no reflection read for an undrillable dispatch");
  });

  test("handoff double-count: a slot occupied for N turns is one unresolved row, not N (#3738)", async () => {
    // The slots-snapshot fallback emitted one row per turn the slot stayed
    // occupied, and dedupByCanonicalCycleId keyed on cycleId — empty precisely
    // when the duplicates arise — so it left every copy (run 710f699d: 1
    // dispatch, 2 bundle rows). Now empty-cycleId rows dedup on the slot.
    const slotEntry = { skill: "hydra-target-build", anchor: "issue-3700" }; // identity-less: no task_id
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-double", status: "ended", term_reason: "handoff", dispatches: 1 },
          turns: [
            { turn_n: 1, actions: [], slots_snapshot: { dev_target: slotEntry } },
            { turn_n: 2, actions: [], slots_snapshot: { dev_target: slotEntry } },
            { turn_n: 3, actions: [], slots_snapshot: { dev_target: slotEntry } },
          ],
        }) as any,
      readCycleMetrics: async () => ({}),
      readCycleHash: async () => ({}),
    });

    const bundle = await assembleRetroBundle("run-double", deps);
    // One real dispatch → one bundle row, NOT one per turn of occupancy.
    assert.equal(bundle.dispatches.length, 1, "slot dedup collapses N turns to one row (#3738)");
    assert.ok(
      bundle.dispatches.length <= 1,
      "bundle dispatches[] no longer exceeds the run's recorded dispatch count (1)",
    );
    const d = bundle.dispatches[0];
    assert.equal(d.turn_n, 1, "earliest-turn row is canonical");
    assert.equal(d.abandonReason, "run-handoff", "the single row carries the run-handoff tag once");
    assert.equal(d.undrillable, true, "and is visibly unresolved (not a false clean)");
  });

  test("a resolved dispatch on a clean (budget) run is NOT undrillable — option 3 creates no false positive", async () => {
    // Guard for the #3738 broadening of `undrillable` (now "no terminal record",
    // not "empty-cycleId + failure signal"): a dispatch that DID record a
    // terminal status has a terminal record and must stay undrillable:false.
    // A fully-resolved clean run still reads undrillable:0 — only genuinely
    // unresolved dispatches (handoff / crash / budget in-flight) count.
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-resolved", status: "ended", term_reason: "budget", dispatches: 1 },
          turns: [
            {
              turn_n: 2,
              actions: [
                {
                  type: "dispatch",
                  skill: "hydra-dev",
                  anchorReference: "issue-merged",
                  outcome: { cycleId: "c-merged", status: "merged", prNumber: "4000" },
                },
              ],
            },
          ],
        }) as any,
    });

    const bundle = await assembleRetroBundle("run-resolved", deps);
    assert.equal(bundle.dispatches.length, 1);
    const d = bundle.dispatches[0];
    assert.equal(d.status, "merged");
    assert.equal(d.cycleId, "c-merged");
    assert.equal(d.undrillable, false, "a resolved dispatch is never undrillable");
    assert.equal(d.abandonReason, null, "no run-handoff tag on a clean stop");
    assert.equal(d.flagged, false, "the happy path is not drilled");
    assert.equal(
      bundle.dispatches.filter((x) => x.undrillable).length,
      0,
      "a fully-resolved clean run still reads undrillable:0 (no false positive)",
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #3785 — the dispatch↔outcome join key is read from the slot snapshot
// (`task_id`, an unparseable harness hash) on both the write (reap.py) and
// read (`fetchTurnsWithJoins`) side, while the dispatch ACTION right next to
// it already carries `worktreeBranch` — a deterministic, run-scoped,
// `parseDispatchCycleId`-clean identifier. `fetchTurnsWithJoins` now prefers
// `action.worktreeBranch` over the synthetic `<runId>:<turn>:<idx>` fallback
// when the action carries one (mirroring reap.py's write-side recovery, see
// `scripts/autopilot/reap.py` `_recover_worktree_branch` and its sibling test
// `test/autopilot-worktree-branch-recover-reap-completion.test.mts`).
//
// These tests drive the REAL `fetchTurnsWithJoins` (imported from
// `run-projections.ts`, not a hand-rolled `.outcome` fixture) through a
// `readRun` stub, so the regression is pinned at the exact join-key seam —
// not merely at `projectDispatches`'s pre-existing `outcome.cycleId`
// priority, which was already correct once an `outcome` exists.
// ---------------------------------------------------------------------------

/**
 * Wire `readRun` through the REAL `fetchTurnsWithJoins`, with an injected
 * `ProjectionDeps` standing in for Redis: `turnsJson` is what
 * `listTurnsDesc` would have returned (pre-JSON.stringify, one object per
 * turn), and `cycleHashes` is the `hydra:cycle:<cycleId>` hash table
 * `getCycleHashesBatch` would have served.
 */
function readRunViaRealJoin(
  turnsJson: Array<Record<string, unknown>>,
  cycleHashes: Record<string, Record<string, string>>,
) {
  return async (runId: string) => {
    const deps: ProjectionDeps = {
      listTurnsDesc: async () => turnsJson.map((t) => JSON.stringify(t)),
      getCycleHashesBatch: async (cycleIds: string[]) => {
        const out: Record<string, Record<string, string>> = {};
        for (const id of cycleIds) {
          if (cycleHashes[id]) out[id] = cycleHashes[id];
        }
        return out;
      },
    };
    const turns = await fetchTurnsWithJoins(runId, 100, deps);
    return {
      ok: true as const,
      run: { run_id: runId, status: "ended", term_reason: "budget" },
      turns: turns.map((t) => t.raw),
    };
  };
}

describe("assembleRetroBundle — worktreeBranch join key (#3785)", () => {
  test("a dispatch action carrying only worktreeBranch (no cycleId/autopilotTurnId) joins onto its cycle-record — non-empty cycleId, and a matching durable outcome record surfaces", async () => {
    const branch = "worktree-agent-c5296ce3-t1-dev_orch";
    const deps = baseDeps({
      readRun: readRunViaRealJoin(
        [
          {
            turn_n: 1,
            reasons: ["dispatched dev_orch for issue-3785"],
            actions: [
              {
                type: "dispatch",
                skill: "hydra-dev",
                anchorReference: "issue-3785",
                worktreeBranch: branch,
                // No cycleId, no autopilotTurnId — the live dispatch-action
                // shape #3785 documents (both null/absent in production).
              },
            ],
          },
        ],
        { [branch]: { status: "merged", prNumber: "742" } },
      ),
      readDispatchOutcomes: async () => ({
        ok: true as const,
        records: [outcomeRecord({ cycleId: branch, runIdPrefix: "c5296ce3" })],
      }),
    });

    const bundle = await assembleRetroBundle("c5296ce3-2522-4428-8ecb-85e234b144cf", deps);
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(
      bundle.dispatches[0].cycleId,
      branch,
      "the dispatch row's cycleId must be the worktreeBranch, not empty",
    );
    assert.notEqual(bundle.dispatches[0].cycleId, "", "cycleId must be non-empty");
    assert.equal(bundle.dispatches[0].status, "merged");
    assert.equal(
      bundle.dispatchOutcomes.length,
      1,
      "the durable outcome record keyed on the SAME branch must surface on the bundle",
    );
    assert.equal(bundle.dispatchOutcomes[0].cycleId, branch);
  });

  test("without a worktreeBranch/cycleId/autopilotTurnId the join falls through to the synthetic id and reports honestly unresolved (the pre-fix symptom)", async () => {
    const deps = baseDeps({
      readRun: readRunViaRealJoin(
        [
          {
            turn_n: 1,
            actions: [
              {
                type: "dispatch",
                skill: "hydra-dev",
                anchorReference: "issue-3785",
                // No identifiers at all — a hash keyed on a real cycle-record
                // can never match the synthesised `<runId>:<turn>:<idx>` id.
              },
            ],
          },
        ],
        { "worktree-agent-should-not-match": { status: "merged" } },
      ),
    });

    const bundle = await assembleRetroBundle("c5296ce3-2522-4428-8ecb-85e234b144cf", deps);
    assert.equal(bundle.dispatches.length, 1);
    assert.equal(bundle.dispatches[0].cycleId, "", "no action-carried id — the synthetic fallback never joins");
    assert.equal(bundle.dispatches[0].status, null, "no cycle-hash can match a synthetic fallback id");
  });
});

// ---------------------------------------------------------------------------
// issue #4584 — run-level drill flag (runFlagged / runFlagReason)
// ---------------------------------------------------------------------------

/** The #4584 bundle shape: a crash run whose 3 dispatches are all run-crash / cycleId="". */
function crashRunDeps(run: Record<string, unknown>): RetroBundleDeps {
  return baseDeps({
    readRun: async () =>
      ({
        ok: true,
        run,
        turns: [
          {
            turn_n: 4,
            actions: [],
            slots_snapshot: {
              dev_orch: { skill: "hydra-dev", anchor: "issue-4501" },
              qa_orch: { skill: "hydra-qa", anchor: "PR#4502" },
              grill_orch: { skill: "hydra-grill", anchor: "issue-4503" },
            },
          },
        ],
      }) as any,
    readCycleHash: async () => ({}),
    readCycleMetrics: async () => ({}),
  });
}

describe("flagRunForDrill (#4584)", () => {
  test("RUN_DRILL_TERM_REASONS is exactly {crash, failure_backstop}", () => {
    assert.deepEqual([...RUN_DRILL_TERM_REASONS].sort(), ["crash", "failure_backstop"]);
  });

  test("crash term_reason flags the run with reason crash", () => {
    assert.deepEqual(flagRunForDrill({ term_reason: "crash" }), {
      runFlagged: true,
      runFlagReason: "crash",
    });
  });

  test("failure_backstop term_reason flags the run with reason failure_backstop", () => {
    assert.deepEqual(flagRunForDrill({ term_reason: "failure_backstop" }), {
      runFlagged: true,
      runFlagReason: "failure_backstop",
    });
  });

  test("a crash_detail object alone flags the run with reason crash_detail", () => {
    assert.deepEqual(
      flagRunForDrill({ term_reason: "interrupted", crash_detail: { exit_code: 1, signal: null, log_tail: "x" } }),
      { runFlagged: true, runFlagReason: "crash_detail" },
    );
  });

  for (const reason of ["budget", "wall_clock", "idle", "handoff", "quota", "context_compaction", "interrupted"]) {
    test(`clean/interrupted term_reason ${reason} without crash_detail is not flagged`, () => {
      assert.deepEqual(flagRunForDrill({ term_reason: reason }), {
        runFlagged: false,
        runFlagReason: null,
      });
    });
  }

  test("null run is not flagged", () => {
    assert.deepEqual(flagRunForDrill(null), { runFlagged: false, runFlagReason: null });
  });

  test("malformed shapes never throw and read as not-matched", () => {
    const shapes: unknown[] = [
      undefined,
      42,
      "crash",
      [],
      ["crash"],
      { term_reason: 7 },
      { term_reason: null },
      { term_reason: ["crash"] },
      { crash_detail: "exit 1" },
      { crash_detail: ["exit 1"] },
      { crash_detail: null },
      { crash_detail: 1 },
    ];
    for (const shape of shapes) {
      assert.doesNotThrow(() => flagRunForDrill(shape as any));
      assert.deepEqual(
        flagRunForDrill(shape as any),
        { runFlagged: false, runFlagReason: null },
        `shape ${JSON.stringify(shape)} reads as not-matched`,
      );
    }
  });
});

describe("assembleRetroBundle — run-level drill flag (#4584)", () => {
  test("crash run with all run-crash undrillable dispatches is runFlagged=true / crash, dispatches stay unflagged", async () => {
    const bundle = await assembleRetroBundle(
      "run-4584",
      crashRunDeps({ run_id: "run-4584", status: "crashed", term_reason: "crash" }),
    );
    assert.equal(bundle.runFound, true);
    assert.equal(bundle.dispatches.length, 3);
    for (const d of bundle.dispatches) {
      assert.equal(d.abandonReason, "run-crash");
      assert.equal(d.cycleId, "");
      // INV-4: the run-level flag is additive — never a back-door dispatch flag.
      assert.notEqual(d.flagged, true, `${d.skill} stays unflagged (#1184)`);
      assert.equal(d.undrillable, true, `${d.skill} stays undrillable`);
    }
    assert.equal(bundle.reflections.length, 0);
    assert.equal(bundle.runFlagged, true);
    assert.equal(bundle.runFlagReason, "crash");
  });

  test("failure_backstop run is runFlagged=true / failure_backstop", async () => {
    const bundle = await assembleRetroBundle(
      "run-fb",
      crashRunDeps({ run_id: "run-fb", status: "ended", term_reason: "failure_backstop" }),
    );
    assert.equal(bundle.runFlagged, true);
    assert.equal(bundle.runFlagReason, "failure_backstop");
  });

  test("clean budget run is not runFlagged", async () => {
    const bundle = await assembleRetroBundle("run-1", baseDeps());
    assert.equal(bundle.runFlagged, false);
    assert.equal(bundle.runFlagReason, null);
  });

  test("unreadable run (runFound=false) is not runFlagged — no fabricated crash", async () => {
    const bundle = await assembleRetroBundle(
      "run-missing",
      baseDeps({ readRun: async () => ({ ok: false, code: "not-found" }) as any }),
    );
    assert.equal(bundle.runFound, false);
    assert.equal(bundle.run, null);
    assert.equal(bundle.runFlagged, false);
    assert.equal(bundle.runFlagReason, null);
  });
});

// ---------------------------------------------------------------------------
// Issue #4856 — bucketDispatchOutcome: the read-side four-way predicate
// ---------------------------------------------------------------------------

describe("bucketDispatchOutcome (#4856)", () => {
  test("returns merged ONLY for the literal merged status; completed and succeeded bucket completed", () => {
    assert.equal(bucketDispatchOutcome("merged"), "merged");
    // The conflation the issue names: autopilot reaps record `completed`
    // regardless of what the dispatch produced — these must NOT read merged.
    assert.equal(bucketDispatchOutcome("completed"), "completed");
    assert.equal(bucketDispatchOutcome("succeeded"), "completed");
    // Case-tolerant like bucketCycleStatus.
    assert.equal(bucketDispatchOutcome("Merged"), "merged");
    assert.equal(bucketDispatchOutcome("Completed"), "completed");
  });

  test("returns failed for FAILED_STATUSES members and null for null/unknown/in-flight", () => {
    for (const s of ["failed", "abandoned", "aborted", "timeout", "timed-out"]) {
      assert.equal(bucketDispatchOutcome(s), "failed", `${s} buckets failed`);
    }
    assert.equal(bucketDispatchOutcome(null), null);
    assert.equal(bucketDispatchOutcome(""), null);
    assert.equal(bucketDispatchOutcome("in-flight"), null);
    assert.equal(bucketDispatchOutcome("whatever-new-status"), null);
  });
});

// ---------------------------------------------------------------------------
// Issue #4856 — the two new drill clauses (forward-fix / short-circuit)
// ---------------------------------------------------------------------------

describe("drill clauses — forward-fix + short-circuit (#4856)", () => {
  test("drillReason names the first matching clause in INV-5 order; flagged === true iff drillReason !== null", () => {
    // All five clauses match at once → "failed" (clause 1) wins.
    assert.equal(
      drillReasonOf(dispatch({
        cycleId: "all", status: "failed", bucket: "failed",
        regressionIntroduced: true, abandonReason: "boom", resume: true, durationMs: 1_000,
      })),
      "failed",
    );
    assert.equal(
      drillReasonOf(dispatch({
        cycleId: "r", status: "merged", bucket: "merged",
        regressionIntroduced: true, abandonReason: "boom", resume: true,
      })),
      "regression",
    );
    assert.equal(
      drillReasonOf(dispatch({
        cycleId: "a", status: "merged", bucket: "merged",
        abandonReason: "verification-failure", resume: true,
      })),
      "abandon-reason",
    );
    // forward-fix beats short-circuit for a fast resumed completion.
    assert.equal(
      drillReasonOf(dispatch({ cycleId: "ff", status: "completed", bucket: "completed", resume: true, durationMs: 28_000 })),
      "forward-fix",
    );
    assert.equal(
      drillReasonOf(dispatch({ cycleId: "sc", status: "completed", bucket: "completed", durationMs: 28_000 })),
      "short-circuit",
    );
    // The happy path: a literal-merged, regression-free, non-resume dispatch
    // names no clause.
    assert.equal(
      drillReasonOf(dispatch({ cycleId: "clean", status: "merged", bucket: "merged" })),
      null,
    );
    // iff, over a mixed list INCLUDING empty-cycleId rows: the flag is
    // `cycleId !== "" && drillReasonOf(d) !== null` — the reason names the raw
    // clause even when the handle gate suppresses the flag.
    const rows = [
      dispatch({ cycleId: "f1", status: "failed", bucket: "failed" }),
      dispatch({ cycleId: "", status: "failed", bucket: "failed" }),
      dispatch({ cycleId: "ok", status: "merged", bucket: "merged" }),
      dispatch({ cycleId: "", status: null, bucket: null }),
    ];
    const flagged = new Set(flagDispatchesForDrill(rows));
    for (const d of rows) {
      assert.equal(
        d.cycleId !== "" && drillReasonOf(d) !== null,
        flagged.has(d),
        `flagged === (cycleId !== "" && drillReason !== null) for ${d.cycleId || "<empty>"}`,
      );
    }
  });

  test("a resume or short-circuit dispatch with an empty cycleId is undrillable, not flagged (#4856)", async () => {
    // Pure-selector arm: no transcript handle → no flag, even with a clause match.
    const resumeNoHandle = dispatch({ cycleId: "", status: null, bucket: null, resume: true });
    const shortNoHandle = dispatch({
      cycleId: "", status: "completed", bucket: "completed", skill: "hydra-dev", durationMs: 28_000,
    });
    assert.deepEqual(flagDispatchesForDrill([resumeNoHandle, shortNoHandle]), []);
    // Assembled arm: the served bundle records both undrillable, drillReason null.
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-4856", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 1,
              actions: [
                {
                  type: "dispatch",
                  skill: "hydra-dev",
                  slot: "dev_orch",
                  prompt_args: { anchor: "issue-4856", resume: true },
                  // No outcome: the dispatch never recorded a terminal handle.
                },
              ],
            },
          ],
        }) as any,
    });
    const bundle = await assembleRetroBundle("run-4856", deps);
    assert.equal(bundle.dispatches.length, 1);
    const d = bundle.dispatches[0];
    assert.equal(d.resume, true, "the prompt_args.resume pin survives the join");
    assert.equal(d.flagged, false, "INV-6: no handle → not flagged");
    assert.equal(d.drillReason, null, "INV-7: served drillReason stays null on an unflagged row");
    assert.equal(d.undrillable, true, "INV-6: recorded undrillable instead");
  });

  test("action status completed + durable record merged + under 5 min is upgraded to merged and unflagged (INV-5, #4856 QA round 1)", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "run-1", status: "ended", term_reason: "budget" },
          turns: [
            {
              turn_n: 2,
              actions: [
                {
                  type: "dispatch",
                  skill: "hydra-dev",
                  slot: "dev_orch",
                  anchorReference: "issue-4856",
                  outcome: { cycleId: "c1", status: "completed" },
                },
              ],
            },
          ],
        }) as any,
      readCycleMetrics: async () => ({ abandonReason: "" }),
      readDispatchOutcomes: async () => ({
        ok: true as const,
        records: [{
          cycleId: "c1", runIdPrefix: "run-1", turn: 2, className: "dev_orch",
          skill: "hydra-dev", outcome: "merged", tokens: 1, durationMs: 28_000,
          recordedAt: 1_750_000_000_000,
        } as any],
      }),
    });
    const bundle = await assembleRetroBundle("run-1", deps);
    assert.equal(bundle.dispatches.length, 1);
    const d = bundle.dispatches[0];
    assert.equal(d.status, "merged");
    assert.equal(d.bucket, "merged");
    assert.equal(d.durationMs, 28_000);
    assert.equal(d.flagged, false);
    assert.equal(d.drillReason, null);
  });

  test("short-circuit flags only PR-producing classes that completed under 5 min; merged or non-PR fast finishes stay unflagged (#4856)", () => {
    const devShort = dispatch({
      cycleId: "sc1", skill: "hydra-dev", slot: "dev_orch",
      status: "completed", bucket: "completed", durationMs: 28_000,
    });
    const devSlotOnly = dispatch({
      // skill null → resolved from the slot via the taxonomy (INV-8).
      cycleId: "sc2", skill: null, slot: "dev_orch",
      status: "completed", bucket: "completed", durationMs: 100_000,
    });
    const devMergedFast = dispatch({
      cycleId: "sc3", skill: "hydra-dev", slot: "dev_orch",
      status: "merged", bucket: "merged", durationMs: 28_000,
    });
    const qaFast = dispatch({
      cycleId: "sc4", skill: "hydra-qa", slot: "qa_orch",
      status: "completed", bucket: "completed", durationMs: 28_000,
    });
    const qaSlotOnly = dispatch({
      cycleId: "sc5", skill: null, slot: "qa_orch",
      status: "completed", bucket: "completed", durationMs: 5_000,
    });
    const devSlow = dispatch({
      cycleId: "sc6", skill: "hydra-dev", slot: "dev_orch",
      status: "completed", bucket: "completed", durationMs: 400_000,
    });
    const devAtThreshold = dispatch({
      // < is strict: exactly 5 minutes is NOT a short-circuit.
      cycleId: "sc7", skill: "hydra-dev", slot: "dev_orch",
      status: "completed", bucket: "completed", durationMs: DEV_SHORT_CIRCUIT_MAX_MS,
    });
    const devNoDuration = dispatch({
      cycleId: "sc8", skill: "hydra-dev", slot: "dev_orch",
      status: "completed", bucket: "completed", durationMs: null,
    });
    const flagged = flagDispatchesForDrill([
      devShort, devSlotOnly, devMergedFast, qaFast, qaSlotOnly,
      devSlow, devAtThreshold, devNoDuration,
    ]);
    assert.deepEqual(flagged.map((d) => d.cycleId), ["sc1", "sc2"]);
    assert.equal(drillReasonOf(devShort), "short-circuit");
    assert.equal(drillReasonOf(devSlotOnly), "short-circuit");
    // Everything else names no clause.
    for (const d of [devMergedFast, qaFast, qaSlotOnly, devSlow, devAtThreshold, devNoDuration]) {
      assert.equal(drillReasonOf(d), null, `${d.cycleId} stays unflagged`);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #4856 — the PR-producing taxonomy set (INV-8)
// ---------------------------------------------------------------------------

describe("PR_PRODUCING_SKILLS / CLASSES_PRODUCING_PRS (#4856)", () => {
  test("PR_PRODUCING_SKILLS is a strict subset of the cycleRecord-column skills; CLASSES_PRODUCING_PRS derives from the taxonomy (#4856)", () => {
    // Strict subset: adding a PR-producing skill without a cycle record is
    // impossible without this test reddening (the short-circuit clause reads
    // the dispatch-outcome ledger's durationMs, which only cycleRecord
    // completions write).
    for (const skill of PR_PRODUCING_SKILLS) {
      assert.ok(
        DISPATCH_CLASSES.some((r) => r.skill === skill && r.cycleRecord),
        `${skill} must stay inside the cycleRecord column's skills`,
      );
    }
    // Derived, never hand-listed: the emitted list IS the taxonomy join.
    const derived = DISPATCH_CLASSES
      .filter((r) => PR_PRODUCING_SKILLS.has(r.skill))
      .map((r) => r.name);
    assert.deepEqual([...CLASSES_PRODUCING_PRS], derived);
    // Today's membership (dev_orch / dev_target) — the concrete anchor.
    assert.ok(CLASSES_PRODUCING_PRS.includes("dev_orch"));
    assert.ok(CLASSES_PRODUCING_PRS.includes("dev_target"));
  });
});

// ---------------------------------------------------------------------------
// Issue #4856 — the run 9cd3a485 fixture shape (INV-11): forward-fix
// forward-fix dev rows get drilled; non-PR completions read completed, not merged
// ---------------------------------------------------------------------------

describe("run 9cd3a485 — forward-fix drills + completed buckets (#4856)", () => {
  test("run 9cd3a485 shape: three resume forward-fix dev dispatches flag with drillReason forward-fix; qa/grill rows bucket completed unflagged; byClass merged === 0 (#4856)", async () => {
    const deps = baseDeps({
      readRun: async () =>
        ({
          ok: true,
          run: { run_id: "9cd3a485", status: "ended", term_reason: "budget", turns: 7, dispatches: 7 },
          turns: [
            {
              turn_n: 1,
              reasons: ["dispatched dev_orch x3 (resume), qa_orch x3, design_concept_orch x1"],
              actions: [
                ...[1, 2, 3].map((i) => ({
                  type: "dispatch",
                  skill: "hydra-dev",
                  slot: "dev_orch",
                  prompt_args: { anchor: `issue-4856-dev-${i}`, resume: true },
                  outcome: { cycleId: `d${i}`, status: "completed" },
                })),
                ...[1, 2, 3].map((i) => ({
                  type: "dispatch",
                  skill: "hydra-qa",
                  slot: "qa_orch",
                  prompt_args: { anchor: `PR#4856-qa-${i}` },
                  outcome: { cycleId: `q${i}`, status: "completed" },
                })),
                {
                  type: "dispatch",
                  skill: "hydra-grill",
                  slot: "design_concept_orch",
                  prompt_args: { anchor: "issue-4856-grill" },
                  outcome: { cycleId: "g1", status: "completed" },
                },
              ],
            },
          ],
        }) as any,
      readCrossRunTrend: async () => ({
        ok: true as const,
        records: [
          ...[1, 2, 3].map((i) => ({
            cycleId: `q${i}`, anchorReference: null, runIdPrefix: "9cd3a485", turn: 1,
            className: "qa_orch", skill: "hydra-qa",
            outcome: "completed", tokens: 40_000 * i, durationMs: 60_000,
            escalationAttempt: null, escalatedModel: null, recordedAt: 5000 + i,
          })),
          {
            cycleId: "g1", anchorReference: null, runIdPrefix: "9cd3a485", turn: 1,
            className: "design_concept_orch", skill: "hydra-grill",
            outcome: "completed", tokens: 90_000, durationMs: 120_000,
            escalationAttempt: null, escalatedModel: null, recordedAt: 9000,
          },
          {
            cycleId: "d1", anchorReference: null, runIdPrefix: "9cd3a485", turn: 1,
            className: "dev_orch", skill: "hydra-dev",
            outcome: "merged", tokens: 150_000, durationMs: 900_000,
            escalationAttempt: null, escalatedModel: null, recordedAt: 9500,
          },
        ],
      }),
    });
    const bundle = await assembleRetroBundle("9cd3a485", deps);
    assert.equal(bundle.dispatches.length, 7);

    const devRows = bundle.dispatches.filter((d) => d.skill === "hydra-dev");
    assert.equal(devRows.length, 3);
    for (const d of devRows) {
      assert.equal(d.resume, true, "the prompt_args.resume pin survives the join");
      assert.equal(d.flagged, true, "a forward-fix dispatch is always drill-worthy");
      assert.equal(d.drillReason, "forward-fix");
    }
    assert.equal(bundle.dispatches.filter((d) => d.flagged).length, 3);

    for (const d of bundle.dispatches.filter((d) => d.skill !== "hydra-dev")) {
      assert.equal(d.bucket, "completed", "non-PR completions bucket completed, never merged");
      assert.equal(d.status, "completed");
      assert.equal(d.flagged, false, "completion alone is NOT a drill signal");
      assert.equal(d.drillReason, null);
      assert.equal(d.undrillable, false);
    }

    // The same split on the cross-run fold: non-PR classes report merged === 0.
    const qa = bundle.crossRunTrend.byClass.find((r) => r.className === "qa_orch");
    const grill = bundle.crossRunTrend.byClass.find((r) => r.className === "design_concept_orch");
    assert.ok(qa, "qa_orch byClass row present");
    assert.ok(grill, "design_concept_orch byClass row present");
    assert.equal(qa!.outcomes.merged, 0);
    assert.equal(qa!.outcomes.completed, 3);
    assert.equal(qa!.tokensPerMerged, 0, "a non-PR class has no literal-merged records");
    assert.ok(qa!.tokensPerCompletion > 0, "its cost per finished session is answerable");
    assert.equal(grill!.outcomes.merged, 0);
    assert.equal(grill!.outcomes.completed, 1);
    // The literal `merged` upgrade still counts where it exists (dev_orch).
    const dev = bundle.crossRunTrend.byClass.find((r) => r.className === "dev_orch");
    assert.ok(dev);
    assert.equal(dev!.outcomes.merged, 1);
    assert.equal(dev!.tokensPerMerged, 150_000);
  });
});

// ---------------------------------------------------------------------------
// issue #5029 — stuck-signal novelty vs the prior retro artifact
// ---------------------------------------------------------------------------

describe("stuck-signal novelty (issue #5029)", () => {
  const loop = (summary: string, severity: "warn" | "critical" = "warn") =>
    ({ type: "unproductive-loop", severity, summary, evidence: {} }) as any;

  test("stuckSignalKey is type:severity and ignores summary/evidence", () => {
    assert.equal(stuckSignalKey(loop("30 dispatches")), "unproductive-loop:warn");
    assert.equal(stuckSignalKey(loop("31 dispatches")), stuckSignalKey(loop("30 dispatches")));
    assert.notEqual(stuckSignalKey(loop("x", "critical")), stuckSignalKey(loop("x")));
  });

  test("novelStuckSignals: null prior or absent field -> all novel; seen key -> dropped; severity flip -> novel", () => {
    const sigs = [loop("a")];
    assert.deepEqual(novelStuckSignals(sigs, null), sigs);
    assert.deepEqual(novelStuckSignals(sigs, {}), sigs);
    assert.deepEqual(novelStuckSignals(sigs, { drilledStuckSignals: ["unproductive-loop:warn"] }), []);
    assert.equal(novelStuckSignals([loop("a", "critical")], { drilledStuckSignals: ["unproductive-loop:warn"] }).length, 1);
  });

  test("bundle: prior artifact that drilled the signal -> novelStuckSignals empty, stuckSignals untouched", async () => {
    const bundle = await assembleRetroBundle(
      "run-1",
      baseDeps({
        readStuckSignals: async () => [loop("30 dispatches")],
        readRecentRetroArtifacts: async () =>
          [{ run_id: "run-0", generatedAt: "2026-06-01T00:00:00.000Z", drilledStuckSignals: ["unproductive-loop:warn"] }] as any,
      }),
    );
    assert.equal(bundle.stuckSignals.length, 1);
    assert.deepEqual(bundle.novelStuckSignals, []);
    assert.equal(bundle.priorRetro?.run_id, "run-0");
  });

  test("bundle: newest artifact lacking the field is skipped; older artifact carrying it sets novelty", async () => {
    const bundle = await assembleRetroBundle(
      "run-1",
      baseDeps({
        readStuckSignals: async () => [loop("30 dispatches")],
        readRecentRetroArtifacts: async () =>
          [
            { run_id: "run-audit", generatedAt: "2026-06-02T00:00:00.000Z" },
            { run_id: "run-0", generatedAt: "2026-06-01T00:00:00.000Z", drilledStuckSignals: ["unproductive-loop:warn"] },
          ] as any,
      }),
    );
    assert.equal(bundle.priorRetro?.run_id, "run-0");
    assert.deepEqual(bundle.novelStuckSignals, []);
  });

  test("bundle: no artifact carries the field -> priorRetro null, all novel", async () => {
    const bundle = await assembleRetroBundle(
      "run-1",
      baseDeps({
        readStuckSignals: async () => [loop("a")],
        readRecentRetroArtifacts: async () => [{ run_id: "r", generatedAt: "2026-06-01T00:00:00.000Z" }] as any,
      }),
    );
    assert.equal(bundle.priorRetro, null);
    assert.equal(bundle.novelStuckSignals.length, 1);
  });

  test("bundle: stuckSignalKeys lists every signal key (not only novel ones)", async () => {
    const bundle = await assembleRetroBundle(
      "run-1",
      baseDeps({
        readStuckSignals: async () => [loop("a"), loop("b", "critical")],
        readRecentRetroArtifacts: async () =>
          [{ run_id: "run-0", generatedAt: "2026-06-01T00:00:00.000Z", drilledStuckSignals: ["unproductive-loop:warn"] }] as any,
      }),
    );
    assert.deepEqual(bundle.stuckSignalKeys, ["unproductive-loop:warn", "unproductive-loop:critical"]);
    assert.equal(bundle.novelStuckSignals.length, 1);
  });

  test("bundle: no prior artifact -> priorRetro null and every signal novel", async () => {
    const bundle = await assembleRetroBundle("run-1", baseDeps({ readStuckSignals: async () => [loop("a")] }));
    assert.equal(bundle.priorRetro, null);
    assert.equal(bundle.novelStuckSignals.length, 1);
  });

  test("bundle: a throwing prior-retro read fails open and is recorded in errors[]", async () => {
    const bundle = await assembleRetroBundle(
      "run-1",
      baseDeps({
        readStuckSignals: async () => [loop("a")],
        readRecentRetroArtifacts: async () => {
          throw new Error("redis down");
        },
      }),
    );
    assert.equal(bundle.priorRetro, null);
    assert.equal(bundle.novelStuckSignals.length, 1);
    assert.ok(bundle.errors.some((e) => e.source === "prior-retro"));
  });
});
