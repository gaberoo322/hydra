/**
 * turn-snapshot/pr-gate-classify.ts - the pure PR Gate classifier (issue
 * #5750): {@link classifyPrGate} over a plain-data {@link PrGateInputs}
 * record (no port, no host, no clock callback), the in-flight reference sets,
 * the required-check verdict and the parked / no-closing-issue predicates.
 * The rule history lives in the issues named inline and in `pr-gate.ts`'s
 * header. Imports `pr-gate-inputs.ts` and `dev-resume.ts` only.
 */

import { foldRollup, isRed, isSettled } from "../../github/check-rollup.ts";
import { parseRollupEntries } from "../../github/prs.ts";
import { DEGRADE, degradeDetail, type Classified, type DegradeReason } from "./collector.ts";
import {
  isResumableHead,
  pickDevResume,
  pickNoPrResume,
  type NoPrResumeRow,
  type PrPick,
} from "./dev-resume.ts";
import { ghTimestampSeconds } from "./github-port.ts";
import { isSet, rowsOf, type Row } from "./json-values.ts";
import { ascending, labelsOf, orEmpty, refRow, type PrRefsAvailability } from "./pr-gate-inputs.ts";

/** One dirty PR to surface to the operator this turn (`<pr>:<closingIssue|none>`). */
export interface DirtySurfaceEntry {
  readonly pr: number;
  readonly closingIssue: number | null;
}

/** The three in-flight reference sets (sorted ascending). */
export interface InflightRefs {
  readonly union: readonly number[];
  readonly branch: readonly number[];
  readonly body: readonly number[];
}

/**
 * What {@link classifyPrGate} computes: the PR Gate snapshot fields that need
 * only the open-PR payload and the classification inputs. `collectPrGate`
 * composes the full `PrGateSnapshot` from this plus the in-flight sets and the
 * host-port reads (`qaVerdictRecheck`, `dirtyFixFailPr`).
 */
export interface PrGateClassification {
  readonly dirty: readonly number[];
  readonly unchecked: readonly number[];
  readonly behind: readonly number[];
  /** #5400: see `PrGateSnapshot.noClosingIssue`. */
  readonly noClosingIssue: readonly number[];
  /** Fail-open: degraded -> rendered `false`. */
  readonly ciTriggerStale: Classified<boolean>;
  /** Fail-closed: degraded -> empty. See `PrGateSnapshot.redResume`. */
  readonly redResume: Classified<readonly number[]>;
  /** Fail-closed: degraded -> `none`. See `PrGateSnapshot.devResumePick`. */
  readonly devResumePick: Classified<PrPick | null>;
  /** Fail-closed on any unusable input. See `PrGateSnapshot.devResumeNoprPick`. */
  readonly devResumeNoprPick: Classified<number | null>;
  /** Fail-closed: degraded -> `none` + empty surface. */
  readonly dirtyFix: Classified<{ readonly pick: PrPick | null; readonly surface: readonly DirtySurfaceEntry[] }>;
  readonly parkedIssues: Classified<ReadonlySet<number>>;
  readonly parkedPrs: ReadonlySet<number>;
}

export const EMPTY_INFLIGHT: InflightRefs = { union: [], branch: [], body: [] };

/** The three in-flight sets over the (re-polled) open-PR payload; unavailable predicates → empty. */
export function inflightRefs(prs: readonly unknown[], prRefs: PrRefsAvailability): InflightRefs {
  if (!prRefs.ok) return EMPTY_INFLIGHT;
  const rows = rowsOf(prs).map(refRow);
  const sorted = (s: ReadonlySet<number>) => [...s].sort(ascending);
  return {
    union: sorted(prRefs.predicates.referenced(rows)),
    branch: sorted(prRefs.predicates.branch(rows)),
    body: sorted(prRefs.predicates.body(rows)),
  };
}

// ---------------------------------------------------------------------------
// PR-gate classification (pure)
// ---------------------------------------------------------------------------

/** Behind-bucket + dirty-surface quiescence window (seconds). */
const BEHIND_QUIESCENCE_SECONDS = 5400;
/** Attempted-and-quiescent dirty surface window (seconds, #4807). */
const DIRTY_ATTEMPTED_SURFACE_SECONDS = 5400;
export const DEFAULT_UNCHECKED_GRACE_SECONDS = 600;
/**
 * The resume / dirty-fix quiescence window (seconds). The env knob keeps its
 * historical `HYDRA_ORCH_GLM_RED_QUIESCENCE_SECONDS` name (operator-facing);
 * the window itself is provenance-agnostic.
 */
export const DEFAULT_GLM_RED_QUIESCENCE_SECONDS = 1800;

export interface PrGateInputs {
  /** The (re-polled) open-PR rows; non-object rows are skipped. */
  readonly prs: readonly unknown[];
  readonly nowSeconds: number;
  readonly uncheckedGraceSeconds: number;
  readonly glmRedQuiescenceSeconds: number;
  /** Newest push / pull_request run `created_at`; `null` when the read degraded. */
  readonly runsPushCreatedAt: string | null;
  readonly runsPullRequestCreatedAt: string | null;
  readonly requiredContexts: Classified<ReadonlySet<string>>;
  readonly devResumeIssues: Classified<ReadonlySet<number>>;
  readonly prRefs: PrRefsAvailability;
  /** #5319: open issues labelled `parked`; `{ok:false}` on an unreadable read. */
  readonly parkedIssues: Classified<ReadonlySet<number>>;
  /** #5319: open PRs whose closing issue is parked ({@link parkedPrNumbers}). */
  readonly parkedPrs: ReadonlySet<number>;
  /**
   * #4808 (INV-4): `false` when the open-PR read was empty/unparseable — an
   * empty in-flight set from a failed read would make EVERY resume issue look
   * PR-less, so the no-PR pick fails closed on it.
   */
  readonly prListReadOk: boolean;
  /** The widened needs-dev-resume rows (#4808, INV-3); `{ok:false}` on an empty/unparseable read. */
  readonly devResumeRows: Classified<readonly NoPrResumeRow[]>;
  /** The no-PR pick's quiescence window in seconds (#4808). */
  readonly noprQuiescenceSeconds: number;
  /**
   * The open-PR read's `--limit`: a payload at/over the limit is a saturated
   * page that may hide the referencing PR, so the no-PR pick fails closed
   * (#4808 INV-4). `undefined` = unbounded (no saturation check).
   */
  readonly ghListLimit?: number;
}

/** One orch-pre-qualified resume candidate (its required-check verdict read once). */
export interface ResumeCandidate {
  readonly pr: number;
  readonly headRefName: string | null;
  readonly row: Row;
  /** A required check is red at the head (the red-CI arm). */
  readonly red: boolean;
  /** Every required check is present and none is pending. */
  readonly settled: boolean;
}

/**
 * Required-check verdict for one PR over the shared fold (src/github/check-rollup.ts).
 * `started-only` order is the brain's rule since #4460, pinned unconditionally
 * (#5089 INV-2). `settled` = no required context pending (absent counts as
 * pending); `red` is only meaningful when settled (a red+pending PR is not red).
 */
export function checkVerdictFor(rollup: unknown, required: ReadonlySet<string>): { settled: boolean; red: boolean } {
  // A missing / non-array rollup is unsettled for EVERY required set, including [] (INV-3 "exactly").
  if (!Array.isArray(rollup)) return { settled: false, red: false };
  const fold = foldRollup(parseRollupEntries(rollup), { required: [...required], order: "started-only" });
  const settled = isSettled(fold);
  return { settled, red: settled && isRed(fold) };
}

/**
 * #5319 INV-2: the open PRs whose CLOSING issue (`refs.predicates.closing`,
 * body `Closes/Fixes/Resolves #N` only) is parked. Empty when either input is
 * unavailable (the dispatch outputs fail closed on that separately). A PR whose
 * closing parse throws is never parked-skipped (it keeps today's handling).
 */
export function parkedPrNumbers(
  prs: readonly unknown[],
  prRefs: PrRefsAvailability,
  parkedIssues: Classified<ReadonlySet<number>>,
  notes: string[],
): ReadonlySet<number> {
  const out = new Set<number>();
  if (!prRefs.ok || !parkedIssues.ok || parkedIssues.value.size === 0) return out;
  for (const pr of rowsOf(prs)) {
    const number = pr.number;
    if (typeof number !== "number") continue;
    try {
      for (const n of prRefs.predicates.closing([refRow(pr)])) {
        if (parkedIssues.value.has(n)) out.add(number);
      }
    } catch (err) {
      /* intentional: surfaced as a stderr note; a PR with an unparseable body keeps today's handling */
      const msg = err instanceof Error ? err.message : String(err);
      notes.push(`orch parked-skip closing_issues() failed for PR ${number} (${msg}) - not parked-skipped (issue #5319)`);
    }
  }
  return out;
}

/**
 * #5400 INV-4/5: the open PRs no PR lane can reach because their body carries no
 * closing reference. Flagged iff open (the payload), non-draft, not
 * `ready-for-human` (the surfacing idempotency key), not parked, not DIRTY (the
 * dirty arm already surfaces those), older than the unchecked grace window, and
 * `closing(refRow(pr))` is empty. CI state is irrelevant. Pure over the ONE
 * open-PR read (zero extra gh reads); never throws - an unparseable body is a
 * note, never a flag; pr-refs unavailable -> empty.
 */
export function noClosingIssuePrs(
  prs: readonly unknown[],
  prRefs: PrRefsAvailability,
  parkedPrs: ReadonlySet<number>,
  nowSeconds: number,
  graceSeconds: number,
  notes: string[],
): number[] {
  const out: number[] = [];
  // pr-refs unavailable is noted ONCE at the collector (dev-resume "import FAILED" note); no per-arm duplicate.
  if (!prRefs.ok) return out;
  for (const pr of rowsOf(prs)) {
    const number = pr.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) continue;
    if (parkedPrs.has(number)) continue;
    if (isSet(pr.isDraft) || labelsOf(pr).has("ready-for-human")) continue;
    if (orEmpty(pr.mergeStateStatus) === "DIRTY") continue;
    const created = ghTimestampSeconds(pr.createdAt);
    if (created === null || nowSeconds - created <= graceSeconds) continue;
    try {
      if (prRefs.predicates.closing([refRow(pr)]).size === 0) out.push(number);
    } catch (err) {
      /* intentional: surfaced as a stderr note; an unparseable body is never flagged */
      const msg = err instanceof Error ? err.message : String(err);
      notes.push(`orch no-closing-issue closing_issues() failed for PR ${number} (${msg}) - not flagged (issue #5400)`);
    }
  }
  return out.sort(ascending);
}

/** Classify every open PR. Returns the snapshot fields (minus in-flight) plus the classifier's stderr notes. */
export function classifyPrGate(inputs: PrGateInputs): { value: PrGateClassification; notes: string[] } {
  const notes: string[] = [];
  const now = inputs.nowSeconds;
  const quiet = inputs.glmRedQuiescenceSeconds;
  const prs = rowsOf(inputs.prs);

  const dirty: number[] = [];
  const unchecked: number[] = [];
  const behind: number[] = [];
  for (const pr of prs) {
    const number = pr.number;
    if (typeof number !== "number") continue;
    if (inputs.parkedPrs.has(number)) continue; // #5319: parked work is never surfaced, rebased or CI-nudged
    const state = orEmpty(pr.mergeStateStatus);
    const names = labelsOf(pr);
    const created = ghTimestampSeconds(pr.createdAt);
    const updated = ghTimestampSeconds(pr.updatedAt);
    const draft = isSet(pr.isDraft);
    // ready-for-human is the surfacing idempotency key (classifyPR parity).
    const surfaced = names.has("ready-for-human");
    if (state === "DIRTY" && !surfaced && !draft) {
      dirty.push(number);
      continue;
    }
    if (state === "BEHIND" && !draft && !names.has("no-rebase") && updated !== null && now - updated > BEHIND_QUIESCENCE_SECONDS) {
      behind.push(number);
      continue;
    }
    const rollup = pr.statusCheckRollup;
    if (
      !surfaced &&
      !draft &&
      Array.isArray(rollup) &&
      rollup.length === 0 &&
      state !== "DIRTY" &&
      state !== "UNKNOWN" &&
      state !== "BEHIND" &&
      created !== null &&
      now - created > inputs.uncheckedGraceSeconds
    ) {
      unchecked.push(number);
    }
  }

  // ci_trigger_stale: only when BOTH run timestamps were read (INV-E fail-open).
  let ciTriggerStale: Classified<boolean>;
  if (inputs.runsPushCreatedAt === null || inputs.runsPullRequestCreatedAt === null) {
    ciTriggerStale = { ok: false, reason: DEGRADE.RUNS_READ_FAILED };
  } else {
    let stale = false;
    const push = ghTimestampSeconds(inputs.runsPushCreatedAt);
    const prRun = ghTimestampSeconds(inputs.runsPullRequestCreatedAt);
    if (push !== null && prRun !== null && unchecked.length > 0) {
      const newest = Math.max(push, prRun);
      for (const n of unchecked) {
        const pr = prs.find((p) => p.number === n);
        const created = ghTimestampSeconds(pr?.createdAt);
        if (created !== null && created > newest) {
          stale = true;
          break;
        }
      }
    }
    ciTriggerStale = { ok: true, value: stale };
  }

  // The unified durable dev-resume pick (#4518 + #4460, unified by #5058) —
  // fail closed on any unavailable input (INV-5).
  const req = inputs.requiredContexts;
  const resume = inputs.devResumeIssues;
  const refs = inputs.prRefs;
  let redResume: PrGateClassification["redResume"];
  let devResumePick: PrGateClassification["devResumePick"];
  const parked = inputs.parkedIssues;
  if ("reason" in parked) {
    notes.push(`orch parked-issues read unusable (${parked.reason}) - dispatch outputs fail closed (issue #5319, INV-4)`);
  }
  if (!req.ok || !resume.ok || !refs.ok || !parked.ok) {
    const reason = parked.ok ? DEGRADE.DEV_RESUME_INPUT_UNAVAILABLE : DEGRADE.PARKED_UNREADABLE;
    notes.push(`orch dev-resume classifier fail-closed (${reason}) — issue #4460 INV-5`);
    redResume = { ok: false, reason };
    devResumePick = { ok: false, reason };
  } else {
    // Provenance-agnostic (#5058): a GLM, Claude or any future worker lane's
    // PR qualifies alike. Only the orch pre-qualification gates live here; the
    // selection is the ONE pick both realms share (dev-resume.ts, #4932).
    // `ready-for-human` stays a hard exclusion: it is the operator's cue
    // (QA round-cap #4735, conflict / cap-exhausted surface) and the
    // surface-pr idempotency key — /hydra-review clears it when the operator
    // hands the PR back to an autonomous lane.
    const candidates: ResumeCandidate[] = [];
    for (const pr of prs) {
      const number = pr.number;
      if (typeof number !== "number") continue;
      const names = labelsOf(pr);
      const head = orEmpty(pr.headRefName);
      if (isSet(pr.isDraft) || names.has("ready-for-human")) continue;
      if (inputs.parkedPrs.has(number)) continue; // #5319 INV-3
      const state = orEmpty(pr.mergeStateStatus);
      if (state === "DIRTY" || state === "UNKNOWN") continue;
      const updated = ghTimestampSeconds(pr.updatedAt);
      if (updated === null || now - updated < quiet) continue;
      const verdict = checkVerdictFor(pr.statusCheckRollup, req.value);
      candidates.push({
        pr: number,
        headRefName: isSet(head) ? String(head) : null,
        row: pr,
        red: verdict.red,
        settled: verdict.settled,
      });
    }
    // Memoised so the pick and the red-resume bucket read each PR's closing
    // set (and emit its failure note) exactly once.
    const closingMemo = new Map<number, ReadonlySet<number> | null>();
    const closing = (c: ResumeCandidate): ReadonlySet<number> | null => {
      const memo = closingMemo.get(c.pr);
      if (memo !== undefined) return memo;
      let closed: ReadonlySet<number> | null;
      try {
        closed = refs.predicates.closing([refRow(c.row)]);
      } catch (err) {
        /* intentional: surfaced as a stderr note on the outcome; the PR is skipped, never the turn */
        const msg = err instanceof Error ? err.message : String(err);
        notes.push(`orch dev-resume closing_issues() failed for PR ${c.pr} (${msg}) — skipping PR (issue #4518)`);
        closed = null;
      }
      closingMemo.set(c.pr, closed);
      return closed;
    };
    devResumePick = {
      ok: true,
      value: pickDevResume({
        candidates,
        resumeIssues: resume.value,
        closing,
        settled: (c) => c.settled,
        alsoQualifies: (c) => c.red,
        policy: "lowest-pr",
      }),
    };
    const bucket: number[] = [];
    for (const c of candidates) {
      if (!c.red || !c.settled || !isResumableHead(c.headRefName)) continue;
      const closed = closing(c);
      if (closed === null || closed.size !== 1) continue;
      if (resume.value.has([...closed][0])) continue;
      bucket.push(c.pr);
    }
    redResume = { ok: true, value: bucket.sort(ascending) };
  }

  // Dirty-PR conflict fix-forward (#4807): pin / surface / wait. The dirty
  // bucket itself stays whole (the auto-merge sweep's hold reads it).
  let dirtyFix: PrGateClassification["dirtyFix"];
  if (!refs.ok) {
    if (dirty.length > 0) {
      notes.push(
        "orch dirty-fix classifier fail-closed (pr-refs.py unavailable) — orch_dirty_forward_fix=none, empty surface (issue #4807, INV-4)",
      );
    }
    dirtyFix = { ok: false, reason: DEGRADE.PR_REFS_UNAVAILABLE };
  } else {
    const byNumber = new Map<unknown, Row>();
    for (const p of prs) byNumber.set(p.number, p);
    let pick: PrPick | null = null;
    const surface: DirtySurfaceEntry[] = [];
    for (const number of [...dirty].sort(ascending)) {
      const pr = byNumber.get(number);
      if (pr === undefined) continue;
      const names = labelsOf(pr);
      const updated = ghTimestampSeconds(pr.updatedAt);
      let closed: number[];
      try {
        closed = [...refs.predicates.closing([refRow(pr)])];
      } catch (err) {
        /* intentional: surfaced as a stderr note on the outcome — an unparseable body can never be pinned, so surface it (a terminal wait strands the PR) */
        const msg = err instanceof Error ? err.message : String(err);
        notes.push(`orch dirty-fix closing_issues() failed for PR ${number} (${msg}) — surfacing (issue #4807)`);
        closed = [];
      }
      const single = closed.length === 1 ? closed[0] : null;
      const age = updated !== null ? now - updated : null;
      if (!names.has("conflict-fix-attempted")) {
        const head = orEmpty(pr.headRefName);
        if (single === null || !isSet(head) || String(head).includes(":")) {
          surface.push({ pr: number, closingIssue: single });
          continue;
        }
        if (age === null || age < quiet) continue;
        if (!parked.ok) continue; // #5319 INV-4: the pin is dispatch-shaped - fail closed (surface stays open)
        if (pick === null) pick = { issue: single, pr: number, headRefName: String(head) };
      } else if (age === null || age >= DIRTY_ATTEMPTED_SURFACE_SECONDS) {
        surface.push({ pr: number, closingIssue: single });
      }
    }
    dirtyFix = { ok: true, value: { pick, surface } };
  }

  // No-PR durable dev resume (#4808): a `needs-dev-resume` issue NO open PR
  // references — exactly the anchor none of the PR-keyed pins above can name.
  // Fail closed on any unusable input (INV-4): an empty in-flight set from a
  // failed open-PR read would make every resume issue look PR-less, unavailable
  // pr-refs predicates silently empty the same set, and a saturated page may
  // hide the referencing PR. Independent of the required-contexts read by
  // design (the pick needs no CI verdict — there is no PR to judge).
  let devResumeNoprPick: PrGateClassification["devResumeNoprPick"];
  const noprFail = (reason: DegradeReason): PrGateClassification["devResumeNoprPick"] => {
    notes.push(`orch dev-resume no-PR pick fail-closed (${reason}) — issue #4808 INV-4`);
    return { ok: false, reason };
  };
  const noprRows = inputs.devResumeRows;
  if (!inputs.prListReadOk) {
    devResumeNoprPick = noprFail(DEGRADE.PR_LIST_READ_FAILED);
  } else if (!refs.ok) {
    devResumeNoprPick = noprFail(DEGRADE.PR_REFS_UNAVAILABLE);
  } else if ("reason" in noprRows) {
    devResumeNoprPick = noprFail(degradeDetail(`needs-dev-resume read ${noprRows.reason}`));
  } else if (!parked.ok) {
    devResumeNoprPick = noprFail(DEGRADE.PARKED_UNREADABLE);
  } else if (inputs.ghListLimit !== undefined && inputs.prs.length >= inputs.ghListLimit) {
    devResumeNoprPick = noprFail(DEGRADE.PR_PAGE_SATURATED);
  } else {
    devResumeNoprPick = {
      ok: true,
      value: pickNoPrResume({
        rows: noprRows.value.filter((r) => !parked.value.has(r.number)), // #5319: the issue itself is parked
        inflightUnion: new Set(inflightRefs(inputs.prs, inputs.prRefs).union),
        nowSeconds: now,
        quiescenceSeconds: inputs.noprQuiescenceSeconds,
      }),
    };
  }

  return {
    value: {
      dirty: dirty.sort(ascending),
      unchecked: unchecked.sort(ascending),
      behind: behind.sort(ascending),
      noClosingIssue: noClosingIssuePrs(inputs.prs, inputs.prRefs, inputs.parkedPrs, now, inputs.uncheckedGraceSeconds, notes),
      ciTriggerStale,
      redResume,
      devResumePick,
      devResumeNoprPick,
      dirtyFix,
      parkedIssues: inputs.parkedIssues,
      parkedPrs: inputs.parkedPrs,
    },
    notes,
  };
}
