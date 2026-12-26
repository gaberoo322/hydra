/**
 * turn-snapshot/pr-gate.ts — the in-flight PR + PR-gate reachability
 * collector (ADR-0043 slice 1, issue #4929), moved whole — fetch included —
 * out of `collect-state.sh`'s `collect_orch_inflight_prs` and
 * `collect_pr_gate_reachability`.
 *
 * Shape (the ADR-0040 Decision 2 precedent): pure classifiers over typed
 * inputs ({@link applyMergeStateRepoll}, {@link inflightRefs},
 * {@link classifyPrGate}) plus ONE orchestrating collector
 * ({@link collectPrGate}) over injected deps. Reads (all through the
 * `TurnSnapshotGithub` port):
 *
 *   - ONE `gh pr list` payload feeds every consumer (the in-flight reference
 *     sets AND the PR-gate buckets); the #4812 UNKNOWN re-poll is the single
 *     sanctioned second PR read, issued only when the first holds an UNKNOWN.
 *   - two `actions/runs` reads (newest push / pull_request run) feed the
 *     repo-wide `orch_ci_trigger_stale` discriminator — fail-OPEN (INV-E).
 *   - the required-contexts + needs-dev-resume reads feed the unified
 *     dev-resume pick — fail-CLOSED (INV-5).
 *
 * What it computes (semantics unchanged from the bash; the long-form history
 * of each rule lives in the issues named inline):
 *
 *   in-flight sets   issues an open PR references — union / branch-only /
 *                    body-only (#3851, #3964, #4334) — the exclusion input
 *                    the grill + dev picks and the Candidate Exclusion
 *                    telemetry consume (exported back to the bash).
 *   orch_prs_dirty   DIRTY, not draft, not ready-for-human (#4240).
 *   orch_prs_behind  BEHIND, not draft, no `no-rebase`, quiet > 5400s.
 *   orch_prs_unchecked  empty rollup, state not DIRTY/UNKNOWN/BEHIND, not
 *                    draft/surfaced, older than the grace window.
 *   orch_prs_no_closing_issue  open, non-draft, not ready-for-human / parked /
 *                    DIRTY, older than the unchecked grace window, and its body
 *                    carries no Closes/Fixes/Resolves #N - no lane can ever
 *                    reach it (#5400).
 *   orch_ci_trigger_stale  an unchecked PR is newer than the newest push AND
 *                    pull_request run (only when both timestamps parse).
 *   dev-resume pick  ANY provenance (#5058), not draft / ready-for-human /
 *                    DIRTY / UNKNOWN, quiescent, exactly one closing issue, no
 *                    required check pending, and the issue labelled
 *                    needs-dev-resume (#4518) OR a required check red (the
 *                    retired GLM-only #4460 arm, now provenance-agnostic).
 *   red-resume       the pick candidates that qualified ONLY through the
 *                    red-CI arm — decide.py's per-PR forward-fix cap scope.
 *   dirty fix-forward  pin / surface / wait split of the dirty bucket (#4807).
 *
 * Module family (issue #5750), a strict import DAG:
 * `json-values.ts` <- `pr-gate-inputs.ts` (row helpers, re-poll reducer, parsers,
 * window grammar, pr-refs vocabulary) <- `pr-gate-classify.ts` (the pure,
 * exported {@link classifyPrGate}) <- `pr-gate-recheck.ts` (the host-port QA
 * fan-outs) <- this file (the collector + snapshot composition).
 *
 * Reference detection reuses src/github/pr-refs.ts (the TS port of
 * pr-refs.py) — no third regex copy. Never throws: every read failure is a
 * `DegradedMarker` plus a stderr note naming the same reason code.
 */
import { DEGRADE, type Classified, type CollectorOutcome, type DegradeReason, type DegradedMarker } from "./collector.ts";
import { rowNumberSet } from "./json-values.ts";
import { DEFAULT_NOPR_RESUME_QUIESCENCE_SECONDS, type PrPick } from "./dev-resume.ts";
import { type GhJsonRead, type TurnSnapshotGithub } from "./github-port.ts";
import type { QaVerdictRunner } from "./host-port.ts";
import {
  classifyPrGate,
  DEFAULT_GLM_RED_QUIESCENCE_SECONDS,
  DEFAULT_UNCHECKED_GRACE_SECONDS,
  EMPTY_INFLIGHT,
  inflightRefs,
  parkedPrNumbers,
  type DirtySurfaceEntry,
  type InflightRefs,
} from "./pr-gate-classify.ts";
import {
  applyMergeStateRepoll,
  DEFAULT_PR_REF_PREDICATES,
  hasUnknownMergeState,
  isValidDelay,
  parseDevResumeIssues,
  parseNoPrResumeRows,
  readRequiredContexts,
  windowSeconds,
  type PrRefsAvailability,
} from "./pr-gate-inputs.ts";
import { collectDirtyFixFailPr, collectQaRecheck, type QaRecheckEntry } from "./pr-gate-recheck.ts";

export const PR_GATE_COLLECTOR = "pr-gate";

export interface PrGateSnapshot {
  readonly inflight: InflightRefs;
  /**
   * #6170: P, every open Orchestrator PR number (ascending, distinct) — the set the
   * dev_orch zero-yield back-off compares by value. `null` when the PR-list read
   * failed: an unreadable set must never read as `[]`.
   */
  readonly openPrNumbers: readonly number[] | null;
  readonly dirty: readonly number[];
  readonly unchecked: readonly number[];
  readonly behind: readonly number[];
  /**
   * #5400: open PRs with no closing issue (`Refs #N` / `Part of #N` only) - every
   * PR lane keys on a closing issue, so these strand unreviewed. Fail-open:
   * degraded (pr-refs unavailable) -> `[]` (noted once at the collector).
   */
  readonly noClosingIssue: readonly number[];
  /** Fail-open: degraded → rendered `false`. */
  readonly ciTriggerStale: Classified<boolean>;
  /**
   * The resume-pick candidates that qualified ONLY through the red-CI arm
   * (a required check red at the head, closing issue NOT labelled
   * `needs-dev-resume`), sorted ascending. decide.py caps forward-fix
   * dispatches per PR on exactly this set (#5058, ex-#4460 INV-8).
   * Fail-closed: degraded → empty.
   */
  readonly redResume: Classified<readonly number[]>;
  /**
   * The ONE provenance-agnostic durable resume pick (#4518 + the retired
   * GLM-only #4460 arm, unified by #5058). Fail-closed: degraded → `none`.
   */
  readonly devResumePick: Classified<PrPick | null>;
  /**
   * The no-PR durable resume pick (#4808): the lowest-numbered
   * `needs-dev-resume` issue NO open PR references, or `null`. Fail-closed on
   * any unusable input — degraded renders `null`, never a guess.
   */
  readonly devResumeNoprPick: Classified<number | null>;
  /** Fail-closed: degraded → `none` + empty surface. */
  readonly dirtyFix: Classified<{ readonly pick: PrPick | null; readonly surface: readonly DirtySurfaceEntry[] }>;
  /**
   * #5052: PRs to re-evaluate for merge this turn. Fail-closed: degraded ->
   * `[]`; no path synthesises a PASS.
   */
  readonly qaVerdictRecheck: Classified<readonly QaRecheckEntry[]>;
  /**
   * #5253: the dirty pick's PR number iff qa-merge-guard reports a FAIL-family
   * verdict AT the PR's current (pre-merge) head, else `null`. Fail-closed to
   * `null` (the conflict-only arm) on every unreadable / unknown shape.
   */
  readonly dirtyFixFailPr: number | null;
  /**
   * #5319 (ADR-0047 Decision 6): the open issues carrying the `parked` human-hold
   * label. A PR whose CLOSING issue is in this set is excluded from every arm
   * below. Degraded -> the dispatch-shaped outputs fail closed.
   */
  readonly parkedIssues: Classified<ReadonlySet<number>>;
  /** #5319 QA r1: open PRs whose closing issue is parked - the PR-keyed hold for the qa-verdict event. */
  readonly parkedPrs: ReadonlySet<number>;
}

/** Raw env-window strings (the bash read them from HYDRA_ORCH_*; unset/empty = default). */
export interface PrGateEnv {
  readonly uncheckedGraceSeconds?: string;
  readonly glmRedQuiescenceSeconds?: string;
  readonly unknownRepollDelaySeconds?: string;
  /** #4808: the no-PR resume pick's quiescence window (unset/empty = 5400s). */
  readonly devResumeNoprQuiescenceSeconds?: string;
}

/** The port reads this collector issues (a narrow view, so a fake needs only these). */
type PrGateGithub = Pick<
  TurnSnapshotGithub,
  "listOpenPrs" | "listOpenPrMergeStates" | "latestWorkflowRunCreatedAt" | "requiredStatusContexts" | "listOpenIssueRowsByLabel"
>;

export interface PrGateDeps {
  readonly github: PrGateGithub;
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly sleep: (seconds: number) => Promise<void>;
  /** `gh … --limit` page size (collect-state.sh's GH_ISSUE_LIST_LIMIT). */
  readonly ghListLimit: number;
  readonly env?: PrGateEnv;
  /** Defaults to the src/github/pr-refs.ts predicates. */
  readonly prRefs?: PrRefsAvailability;
  /**
   * #5052 INV-2: runs `qa-verdict-event.sh` for each recheck candidate. Absent
   * -> the recheck fails closed (`[]` + a degraded marker) when a candidate exists.
   */
  readonly host?: QaVerdictRunner;
}

const DEFAULT_REPOLL_DELAY = "5";

/** Gather and classify the in-flight PR sets + PR-gate signals. Never throws on a read failure. */
export async function collectPrGate(deps: PrGateDeps): Promise<CollectorOutcome<PrGateSnapshot>> {
  const notes: string[] = [];
  const degraded: DegradedMarker[] = [];
  const env = deps.env ?? {};
  const prRefs: PrRefsAvailability = deps.prRefs ?? { ok: true, predicates: DEFAULT_PR_REF_PREDICATES };
  const limit = deps.ghListLimit;

  // 1. The ONE open-PR read, then the #4812 conditional re-poll.
  const first = await deps.github.listOpenPrs(limit);
  let payload: GhJsonRead = first;
  if (first.kind === "unparseable") {
    notes.push("orch pr-gate UNKNOWN probe could not parse first payload (unparseable) — skipping re-poll (issue #4812)");
  } else if (first.kind === "ok" && Array.isArray(first.data) && hasUnknownMergeState(first.data)) {
    const rawDelay = env.unknownRepollDelaySeconds || DEFAULT_REPOLL_DELAY;
    let delay = rawDelay;
    if (!isValidDelay(rawDelay)) {
      notes.push(
        `orch UNKNOWN re-poll: non-numeric HYDRA_ORCH_UNKNOWN_REPOLL_DELAY_SECONDS='${rawDelay}' — using 5 (issue #4812)`,
      );
      delay = DEFAULT_REPOLL_DELAY;
    }
    await deps.sleep(Number(delay));
    const repoll = await deps.github.listOpenPrMergeStates(limit);
    const merged = applyMergeStateRepoll(first.data, repoll.read);
    if (merged.kind === "failed") {
      const why = repoll.stderrHead ? `${merged.reason}; gh stderr: ${repoll.stderrHead}` : merged.reason;
      notes.push(
        `orch pr-gate UNKNOWN re-poll FAILED (${why}) — keeping first payload; UNKNOWN PR(s) stay skipped: ${merged.unknown.join(" ")} (issue #4812)`,
      );
      degraded.push({ field: "repoll", reason: merged.reason });
    } else if (merged.kind === "reducer-failed") {
      notes.push(
        "orch UNKNOWN re-poll reducer failed or produced no output — keeping first payload; UNKNOWN PR(s) stay skipped (issue #4812)",
      );
      degraded.push({ field: "repoll", reason: DEGRADE.REDUCER_FAILED });
    } else {
      if (merged.resolved.length > 0) {
        notes.push(`orch pr-gate re-poll resolved mergeStateStatus for PR(s): ${merged.resolved.join(" ")} (issue #4812)`);
      }
      if (merged.still.length > 0) {
        notes.push(`orch pr-gate mergeStateStatus UNKNOWN after re-poll — skipping PR(s): ${merged.still.join(" ")} (issue #4812)`);
      }
    }
    payload = { kind: "ok", data: merged.rows };
  }

  const prs: readonly unknown[] = payload.kind === "ok" && Array.isArray(payload.data) ? payload.data : [];
  const inflight = inflightRefs(prs, prRefs);

  // 2. The repo-wide trigger-staleness reads — fail OPEN (INV-E).
  let runsPush = await deps.github.latestWorkflowRunCreatedAt("push");
  let runsPr = await deps.github.latestWorkflowRunCreatedAt("pull_request");
  if (runsPush === null || runsPr === null) {
    runsPush = null;
    runsPr = null;
    notes.push("orch ci-trigger runs read FAILED (empty payload) — orch_ci_trigger_stale fails open to false (issue #4240, INV-E)");
    degraded.push({ field: "ciTriggerStale", reason: DEGRADE.RUNS_READ_FAILED });
  }
  if (payload.kind === "empty") {
    notes.push("orch pr-gate PR-list read FAILED (empty payload) — emitting empty PR-gate buckets (issue #4240)");
  }

  // 3. The dev-resume inputs — fail CLOSED (INV-5).
  const requiredRead = await deps.github.requiredStatusContexts();
  if (requiredRead.kind === "empty") {
    notes.push(
      "orch dev-resume required-contexts read FAILED (empty payload) — orch_prs_red_resume/orch_dev_resume_pick fail closed to none (issue #4460, INV-5)",
    );
  }
  const resumeRead = await deps.github.listOpenIssueRowsByLabel("needs-dev-resume", limit);
  if (resumeRead.kind === "empty") {
    notes.push(
      "orch dev-resume needs-dev-resume issue read FAILED (empty payload) — orch_prs_red_resume/orch_dev_resume_pick fail closed to none (issue #4460, INV-5)",
    );
  }

  // 3b. #5319 (ADR-0047 Decision 6): the ONE parked-issues read - dispatch outputs fail CLOSED on it.
  const parkedRead = await deps.github.listOpenIssueRowsByLabel("parked", limit);
  const parkedIssues = parseDevResumeIssues(parkedRead);
  if ("reason" in parkedIssues) degraded.push({ field: "parkedIssues", reason: parkedIssues.reason });

  // 4. Classification inputs (the old heredoc's own preamble notes).
  if (payload.kind !== "ok") {
    const reason = payload.kind === "empty" ? DEGRADE.EMPTY_PAYLOAD : DEGRADE.UNPARSEABLE;
    notes.push(`orch pr-gate PR-list JSON parse FAILED (${reason}) — falling back to empty PR list (issue #4240)`);
    degraded.push({ field: "prList", reason });
  }
  const grace = windowSeconds(env.uncheckedGraceSeconds, DEFAULT_UNCHECKED_GRACE_SECONDS);
  if (grace.error !== null) {
    notes.push(
      `orch pr-gate ORCH_PR_UNCHECKED_GRACE_SECONDS unparsable (${grace.error}) — falling back to 600s default (issue #4240)`,
    );
  }
  if ("error" in prRefs) {
    notes.push(`orch dev-resume pr-refs.py import FAILED (${prRefs.error}) — fail closed (issue #4460)`);
    degraded.push({ field: "prRefs", reason: DEGRADE.PREDICATE_UNAVAILABLE });
  }
  const quiet = windowSeconds(env.glmRedQuiescenceSeconds, DEFAULT_GLM_RED_QUIESCENCE_SECONDS);
  if (quiet.error !== null) {
    notes.push(
      `orch pr-gate ORCH_GLM_RED_QUIESCENCE_SECONDS unparsable (${quiet.error}) — falling back to 1800s default (issue #4460)`,
    );
  }
  const noprQuiet = windowSeconds(env.devResumeNoprQuiescenceSeconds, DEFAULT_NOPR_RESUME_QUIESCENCE_SECONDS);
  if (noprQuiet.error !== null) {
    notes.push(
      `orch dev-resume no-PR pick HYDRA_ORCH_DEV_RESUME_NOPR_QUIESCENCE_SECONDS unparsable (${noprQuiet.error}) — falling back to 5400s default (issue #4808)`,
    );
  }

  const requiredContexts = readRequiredContexts(requiredRead);
  const devResumeIssues = parseDevResumeIssues(resumeRead);
  const devResumeRows = parseNoPrResumeRows(resumeRead);
  if ("reason" in requiredContexts) degraded.push({ field: "requiredContexts", reason: requiredContexts.reason });
  if ("reason" in devResumeIssues) degraded.push({ field: "devResumeIssues", reason: devResumeIssues.reason });

  const parkedPrs = parkedPrNumbers(prs, prRefs, parkedIssues, notes);
  const classified = classifyPrGate({
    prs,
    parkedIssues,
    parkedPrs,
    nowSeconds: deps.now() / 1000,
    uncheckedGraceSeconds: grace.value,
    glmRedQuiescenceSeconds: quiet.value,
    runsPushCreatedAt: runsPush,
    runsPullRequestCreatedAt: runsPr,
    requiredContexts,
    devResumeIssues,
    prRefs,
    prListReadOk: payload.kind === "ok",
    devResumeRows,
    noprQuiescenceSeconds: noprQuiet.value,
    ghListLimit: limit,
  });
  notes.push(...classified.notes);
  // INV-4: the no-PR pick's degradation is its OWN marker — never
  // orch_board_signals_degraded (that is the board read's flag, not pr-gate's).
  const noprOutcome = classified.value.devResumeNoprPick;
  if ("reason" in noprOutcome) {
    degraded.push({ field: "devResumeNoprPick", reason: noprOutcome.reason });
  }

  // 5. #5052: the durable QA-verdict recheck - fail CLOSED, never a synthesised PASS.
  const qaVerdictRecheck = await collectQaRecheck(prs, payload.kind === "ok", requiredContexts, deps.host, notes, deps.now(), parkedIssues, parkedPrs);
  if ("reason" in qaVerdictRecheck) degraded.push({ field: "qaVerdictRecheck", reason: qaVerdictRecheck.reason });

  // 6. #5253: the two-phase dirty arm's predicate - AT MOST one guard run, for the single dirty pick.
  const dirtyFixFailPr = await collectDirtyFixFailPr(classified.value.dirtyFix, deps.host, notes);

  // #6170 INV-8: a page that fills the limit may be truncated, so P is null, never a partial set.
  const openPrNumbers = payload.kind === "ok" && Array.isArray(payload.data) && payload.data.length < limit ? rowNumberSet(payload.data) : null;

  return {
    collector: PR_GATE_COLLECTOR,
    value: { inflight, openPrNumbers, ...classified.value, qaVerdictRecheck, dirtyFixFailPr },
    degraded,
    notes,
  };
}

/** The snapshot the CLI renders when the collector itself could not run (every field degraded). */
export function prGateFallbackSnapshot(reason: DegradeReason): PrGateSnapshot {
  return {
    inflight: EMPTY_INFLIGHT,
    openPrNumbers: null,
    dirty: [],
    unchecked: [],
    behind: [],
    noClosingIssue: [],
    ciTriggerStale: { ok: false, reason },
    redResume: { ok: false, reason },
    devResumePick: { ok: false, reason },
    devResumeNoprPick: { ok: false, reason },
    dirtyFix: { ok: false, reason },
    qaVerdictRecheck: { ok: false, reason },
    dirtyFixFailPr: null,
    parkedIssues: { ok: false, reason },
    parkedPrs: new Set(),
  };
}
