/**
 * Merge-completion watcher chore (issue #2623).
 *
 * One of the Housekeeping chore family (`src/scheduler/chores/`), registered in
 * `src/scheduler/housekeeping.ts`. It consumes the **pending-enroll registry**
 * (`hydra:holdback:pending-enroll`, seeded by `POST /api/holdback/pending`,
 * issue #2622) — the durable list of PRs the autopilot ARMED for auto-merge but
 * that have not yet landed — and, for each entry whose merge has landed, fires
 * the four merge-coupled follow-ups IN-PROCESS that the autopilot previously
 * did out-of-band:
 *
 *   1. `enrollHoldback({ commitSha, prNumber, tier })` — the server-side
 *      Outcome-Holdback carry-up exemption already lives in `src/holdback.ts`,
 *      so a landed T1/unknown-tier PR is dropped WITHOUT enrolling (enroll
 *      returns `enrolled:false` for it), while T2/T3/T4 snapshot a baseline.
 *   2. The cycle-record **merged-status enrichment** — a follow-up
 *      `recordCycle({ cycleId, prNumber, filesChanged })` post. `recordCycle`
 *      is idempotent on `cycleId`: because reap already filed the record at
 *      `completed`, this duplicate post ENRICHES the existing metrics hash with
 *      `filesChanged` + `prNumber` (issue #2063) WITHOUT re-firing any lifetime
 *      counter.
 *   3. The capacity-floor **orchestrator-side stamp** (issue #4299) —
 *      `recordOrchestratorSideMerge("pr-<n>", { commitSha })` plus a share-
 *      metric republish, so the capacity ledger and
 *      `metrics/orchestrator-share.txt` track landed orchestrator merges (the
 *      `dispatch.sh capacity-writeback` out-of-band writer lost its playbook
 *      caller and nothing recorded these for weeks).
 *   4. The **dispatch→PR link** stamp (issue #4405) — `recordDispatchPr`
 *      (`src/autopilot/dispatch-pr-link.ts`), carrying the PR's GitHub
 *      `createdAt` as `openedAt`. The Builder-Health Scorecard derives Autonomy
 *      Rate + time-to-merge from these links; the writer previously had NO
 *      in-process caller (only the manual `POST /api/builder-health/dispatch-pr`
 *      route, which nothing invoked), so `autonomyRate` read 0/0 for weeks.
 *
 * Then it removes the pending entry.
 *
 * **Idempotent (AC3).** Keyed on `commitSha` (`enrollHoldback` is itself
 * idempotent on the SHA) PLUS a per-PR enrolled marker
 * (`hydra:holdback:enrolled-marker`): before firing the follow-up writes the
 * chore checks {@link wasEnrolledMarked}; after they succeed it {@link
 * markEnrolled}s the PR and only THEN removes the pending entry. So even if a
 * prior tick's
 * `pendingEnrollRemove` failed and the entry is re-observed, the marker short-
 * circuits the re-fire.
 *
 * **A still-open pending PR is left untouched (AC2).** No `mergeCommit` yet →
 * the entry stays in the registry for a later tick — UNLESS the PR is closed
 * without merging (issue #4119): that is terminal (it can never land), so the
 * entry is dropped without firing either follow-up and counted under
 * `droppedClosed`, not `stillOpen`. Reopen-safe: a closed-evicted PR that is
 * later reopened and merged is re-armed by the `cycle-merge-reconcile` self-arm
 * backstop (#2860/#3078) and lands on a subsequent tick.
 *
 * **Never throws (AC5).** Per CLAUDE.md the whole chore is best-effort: a
 * `gh`/API failure for one PR is logged and that entry is left in the registry
 * to retry next tick; a failure never aborts the remaining entries. It returns
 * a summary object rather than throwing.
 *
 * An `enroll` `ok:false` is retried only until `HOLDBACK_ENROL_MAX_ATTEMPTS`
 * (`src/holdback-policy.ts`): the entry then leaves the registry with a `failed`
 * enrol-state record, its other follow-ups still fire, and it counts as
 * `enrolFailed`.
 *
 * **Observable (AC6).** After every run it persists a `{ ranAt, pendingDepth,
 * landed, droppedExempt, stillOpen, droppedClosed, enrolFailed }` health snapshot to Redis
 * via {@link setMergeWatchHealth} so a stalled watcher is diagnosable.
 */

import {
  pendingEnrollList,
  pendingEnrollRemove,
  wasEnrolledMarked,
  markEnrolled,
  setMergeWatchHealth,
  type PendingEnrollEntry,
  type MergeWatchHealthRecord,
} from "../../redis/holdback-merge-watch.ts";
import {
  enrollHoldback,
  recordEnrolOutcome,
  recordEnrolAttemptFailure,
  type EnrollResult,
} from "../../holdback.ts";
import { classifyEnrolNoEnrollState } from "../../holdback-policy.ts";
// `recordCycle` + its `CycleRecordResult` type moved to the sibling
// `cycle-close.ts` in issue #2768 — the call site is unchanged (it passes no
// deps arg and relies on the module default deps); only the import path moves.
import { recordCycle, type CycleRecordResult } from "../../autopilot/cycle-close.ts";
import { isEnrolledTier } from "../../holdback-policy.ts";
import { viewPr } from "../../github/issues.ts";
import { decodePrStateAndHeadRef } from "../../github/view-pr.ts";
import { logger } from "../../logger.ts";
import { recordOrchestratorSideMerge } from "../../capacity-floor.ts";
import { publishOrchestratorShareMetric } from "../../metrics/publish.ts";
import { recordDispatchPr } from "../../autopilot/dispatch-pr-link.ts";
import { resolveGithubRepo } from "../../github/repo-handle.ts";

/**
 * Normalized merge-landing status for one PR. `state` is the `gh pr view` state
 * (`MERGED`/`OPEN`/`CLOSED`); `mergeCommitSha` is the squash-merge commit SHA
 * (present iff the PR landed); `changedFiles` is the integer file-change count
 * (or `null` when the view didn't report one).
 */
export interface MergeStatus {
  state: string | null;
  mergeCommitSha: string | null;
  changedFiles: number | null;
  /**
   * The merged PR's head-branch ref (issue #3579). Carried so the cycle-record
   * FIRST-write (the qa_orch relay / dropped-arm case where reap never wrote a
   * record for this cycleId) can decode the dispatch class from a fenced branch
   * (`worktree-agent-<tok>-t{N}-<slot>`) when the bare cycleId itself carries no
   * class token. `null` when the view didn't report one.
   */
  headRefName: string | null;
  /**
   * The PR's GitHub `createdAt` timestamp (issue #4405). Carried so the
   * dispatch→PR link write can stamp the PR's TRUE open time as `openedAt` —
   * time-to-merge is `mergedAt - openedAtMs`, so stamping the merge-watch tick
   * instead would read ~0 minutes for every PR. `null` when the view didn't
   * report one (the link is still written; `recordDispatchPr` then defaults
   * `openedAt` to now). Optional on the interface so pre-#4405 literal
   * constructors keep compiling.
   */
  createdAt?: string | null;
}

/** Raw `gh pr view --json state,mergeCommit,changedFiles,headRefName,createdAt` shape. */
interface RawPrView {
  state?: string | null;
  mergeCommit?: { oid?: string | null } | null;
  changedFiles?: number | null;
  headRefName?: string | null;
  createdAt?: string | null;
}

/**
 * Default merge-status fetch: `gh pr view <n> --json state,mergeCommit,changedFiles,headRefName,createdAt`.
 *
 * Uses the GraphQL transport because `mergeCommit` / `changedFiles` are NOT on
 * the REST `/pulls/<n>` inline-field map (`view-pr.ts`), so the REST normalizer
 * would silently drop them. This runs only over the (small) pending-registry set
 * at the housekeeping cadence, so the GraphQL-pool cost is negligible. `viewPr`
 * returns `null` on any failure and never throws.
 *
 * The `state`/`headRefName` decode itself is shared with
 * `cycle-merge-reconcile.ts`'s `fetchPrStateViaGh` via
 * {@link decodePrStateAndHeadRef} (issue #4328) — this site layers its own
 * additional `mergeCommit.oid`/`changedFiles` decode on top of the SAME
 * (wider-field) `viewPr` call rather than re-deriving the shared pair.
 *
 * Exported (test-only) so a wired test can drive it through a fake `gh` binary
 * and count invocations — proving it still makes exactly one `viewPr` call
 * (issue #4328: the shared helper must not turn one call into two).
 */
export async function fetchMergeStatusViaGh(prNumber: number): Promise<MergeStatus | null> {
  const view = await viewPr<RawPrView>(
    prNumber,
    // Issue #3579: `headRefName` rides along on the SAME view — it is a plain
    // scalar field carried inline on both transports, so it adds no extra call.
    // Issue #4405: `createdAt` rides along too, for the same reason — a plain
    // scalar, so the dispatch→PR link stamps the PR's true open time without a
    // second gh call.
    "state,mergeCommit,changedFiles,headRefName,createdAt",
    {
      transport: "graphql",
    },
  );
  if (view == null) return null;
  const oid = view.mergeCommit?.oid;
  return {
    ...decodePrStateAndHeadRef(view),
    mergeCommitSha: typeof oid === "string" && oid.length > 0 ? oid : null,
    changedFiles: typeof view.changedFiles === "number" ? view.changedFiles : null,
    createdAt:
      typeof view.createdAt === "string" && view.createdAt.length > 0
        ? view.createdAt
        : null,
  };
}

/** External touchpoints of the merge-completion watcher chore (all injectable
 * for tests so the decision logic runs without gh / a live Redis). */
export interface HoldbackMergeWatchDeps {
  /** List the armed-but-not-landed pending entries. Defaults to `pendingEnrollList`. */
  listPending?: typeof pendingEnrollList;
  /** Remove a pending entry once its PR has landed. Defaults to `pendingEnrollRemove`. */
  removePending?: typeof pendingEnrollRemove;
  /** Has this PR's landing already been processed? Defaults to `wasEnrolledMarked`. */
  wasEnrolled?: typeof wasEnrolledMarked;
  /** Mark this PR's landing processed. Defaults to `markEnrolled`. */
  mark?: typeof markEnrolled;
  /** Fetch a PR's merge-landing status. Defaults to a `gh pr view` call. */
  fetchMergeStatus?: (prNumber: number) => Promise<MergeStatus | null>;
  /** Snapshot the pre-merge baseline. Defaults to `enrollHoldback`. */
  enroll?: typeof enrollHoldback;
  /** Fire the cycle-record merged-status enrichment. Defaults to `recordCycle`. */
  recordCycleRecord?: (body: {
    cycleId: string;
    prNumber: number;
    filesChanged?: number;
    // Issue #2800: the explicit dispatch-class anchorType, forwarded from the
    // pending-enroll entry. Ensures a first-write enrichment (reap never wrote a
    // record for this cycleId) classifies explicitly instead of bucketing to
    // `unclassified`. Absent for pre-#2800 entries → prior inference behaviour.
    anchorType?: string;
    // Issue #3579: the merged PR's head-branch ref, forwarded as a SECOND
    // anchorType decode source for the FIRST-write case. classifyAnchorType
    // consults it (via the same fence parser) only when the entry carried no
    // explicit anchorType AND the bare cycleId is itself undecodable — so a
    // fenced branch (`worktree-agent-<tok>-t{N}-<slot>`) recovers the class the
    // cycleId lacks, never a guess (#2822). Absent → prior behaviour.
    worktreeBranch?: string;
    // Issue #2854: a landed PR merged. For the qa_orch relay case (reap never
    // wrote a prior cycle-record) this enrichment is the FIRST write, so it must
    // carry the merged status + counters or recordCycle defaults them to 0 and
    // buckets the cycle `unaccounted`/empty. On the dedup path recordCycle reads
    // `existing.status` and ignores these, so already-recorded cycles are safe.
    status?: string;
    tasksMerged?: number;
    tasksAttempted?: number;
  }) => Promise<CycleRecordResult>;
  /** Persist the last-run health snapshot. Defaults to `setMergeWatchHealth`. */
  setHealth?: (record: MergeWatchHealthRecord) => Promise<void>;
  /**
   * Stamp a landed merge into the capacity-floor history (issue #4299).
   * Defaults to `recordOrchestratorSideMerge` — every PR this watcher
   * observes lives on the orchestrator repo (the pending-enroll registry is
   * fed exclusively by the orchestrator autopilot arming its own PRs), so a
   * landing is orchestrator-side by definition. Tier-independent: the T1/
   * unknown carry-up exemption governs outcome enrollment, not capacity
   * accounting — a merged T1 PR is still a merged cycle the 25% floor counts.
   */
  recordCapacitySide?: typeof recordOrchestratorSideMerge;
  /**
   * Republish the orchestrator-share metric file after a capacity stamp
   * (issue #4299) so `metrics/orchestrator-share.txt` — the declared
   * `orchestrator-self-improvement-share` outcome — tracks the window instead
   * of going stale between `cycle:completed` events (which no orchestrator
   * flow publishes). Defaults to `publishOrchestratorShareMetric`.
   */
  publishShareMetric?: typeof publishOrchestratorShareMetric;
  /**
   * Stamp the dispatch→PR link for a landed PR (issue #4405). The Builder
   * Health Scorecard derives Autonomy Rate + time-to-merge from these links,
   * and this chore is that link's only in-process writer (pre-#4405 the
   * writer sat behind the manual `POST /api/builder-health/dispatch-pr` route
   * and nothing called it, so the metric read 0/0). Defaults to
   * `recordDispatchPr`. Tier-independent — a droppedExempt (T1/unknown)
   * landing is still a dispatched PR that landed, so the link fires for it
   * too — and best-effort: a non-ok result logs and never blocks the
   * mark/remove below.
   */
  recordPrLink?: typeof recordDispatchPr;
  /**
   * Enrol-state row writers (issue #4632 INV-7). For every landed entry whose
   * `tier` is KNOWN (non-null — a #3078 self-arm tier-null entry writes no
   * record at all, so the merge-event-enrol chore is the one that eventually
   * classifies + enrols it), this chore now ALSO records the outcome:
   * `enrolled` → `'enrolled'`, T1 → `'exempt'`, no outcome data → `'no-signal'`,
   * an `enroll` `ok:false` → the shared attempt-failure ladder, whose
   * `'failed'` verdict ends this chore's retries of that entry.
   * Defaults to the real `src/holdback.ts` writers. Best-effort — a write
   * failure logs and never blocks the mark/remove below.
   */
  recordEnrolState?: {
    outcome?: typeof recordEnrolOutcome;
    attemptFailure?: typeof recordEnrolAttemptFailure;
  };
}

/** Per-run summary the chore returns (never throws). */
export interface HoldbackMergeWatchResult {
  /** Pending-registry depth at run start. */
  pendingDepth: number;
  /** PRs whose landing was enrolled+enriched this run (T2/T3/T4). */
  landed: number;
  /** Landed T1/unknown-tier PRs dropped from the registry without enrolling. */
  droppedExempt: number;
  /** Entries left untouched (PR still open / no merge commit). */
  stillOpen: number;
  /**
   * Entries dropped because their PR was closed WITHOUT merging (issue #4119) —
   * terminal, can never land. Distinct from `stillOpen` so the counter stays
   * "PRs we are genuinely waiting on" and from `droppedExempt` (a landed PR).
   */
  droppedClosed: number;
  /** Landed entries dropped with NO holdback watch: enroll attempts exhausted. */
  enrolFailed: number;
  /** Entries left in place because a step failed (retried next tick). */
  retried: number;
}

/**
 * Run one merge-completion watch pass over the pending-enroll registry.
 *
 * For each pending entry:
 *   - fetch its merge-landing status; a fetch failure logs and leaves the entry
 *     (retried next tick);
 *   - if not landed (no merge commit): leave it (AC2) — unless the PR is closed
 *     without merging, which is terminal and drops the entry (#4119);
 *   - if already processed (per-PR marker set), just drop the stale entry;
 *   - otherwise fire `enrollHoldback` (which drops T1/unknown WITHOUT enrolling,
 *     AC4) + the cycle-record enrichment, the #4299 capacity stamp, and the
 *     #4405 dispatch→PR link, then mark + remove (AC1/AC3).
 *
 * Returns a summary; never throws (AC5). Persists a health snapshot (AC6).
 */
export async function runHoldbackMergeWatch(
  deps: HoldbackMergeWatchDeps = {},
): Promise<HoldbackMergeWatchResult> {
  const listPending = deps.listPending ?? pendingEnrollList;
  const removePending = deps.removePending ?? pendingEnrollRemove;
  const wasEnrolled = deps.wasEnrolled ?? wasEnrolledMarked;
  const mark = deps.mark ?? markEnrolled;
  const fetchMergeStatus = deps.fetchMergeStatus ?? fetchMergeStatusViaGh;
  const enroll = deps.enroll ?? enrollHoldback;
  const recordCycleRecord =
    deps.recordCycleRecord ?? ((body) => recordCycle(body));
  const setHealth = deps.setHealth ?? setMergeWatchHealth;
  const recordCapacitySide = deps.recordCapacitySide ?? recordOrchestratorSideMerge;
  const publishShareMetric = deps.publishShareMetric ?? publishOrchestratorShareMetric;
  const recordPrLink = deps.recordPrLink ?? recordDispatchPr;
  const recordEnrolOutcomeFn = deps.recordEnrolState?.outcome ?? recordEnrolOutcome;
  const recordEnrolAttemptFailureFn = deps.recordEnrolState?.attemptFailure ?? recordEnrolAttemptFailure;

  const result: HoldbackMergeWatchResult = {
    pendingDepth: 0,
    landed: 0,
    droppedExempt: 0,
    stillOpen: 0,
    droppedClosed: 0,
    enrolFailed: 0,
    retried: 0,
  };

  const listed = await listPending();
  if (listed.ok === false) {
    // Can't read the registry this tick — log, persist an empty health snapshot,
    // and bail. Never throws.
    logger.error({ err: { message: listed.error } }, "merge-watch: pendingEnrollList failed");
    await persistHealth(setHealth, result);
    return result;
  }

  const entries = listed.entries;
  result.pendingDepth = entries.length;

  for (const entry of entries) {
    await processOne(entry, {
      removePending,
      wasEnrolled,
      mark,
      fetchMergeStatus,
      enroll,
      recordCycleRecord,
      recordCapacitySide,
      publishShareMetric,
      recordPrLink,
      recordEnrolOutcome: recordEnrolOutcomeFn,
      recordEnrolAttemptFailure: recordEnrolAttemptFailureFn,
      result,
    });
  }

  await persistHealth(setHealth, result);

  if (result.landed > 0 || result.droppedExempt > 0 || result.droppedClosed > 0 || result.enrolFailed > 0) {
    logger.info(
      {
        pending: result.pendingDepth,
        landed: result.landed,
        droppedExempt: result.droppedExempt,
        stillOpen: result.stillOpen,
        droppedClosed: result.droppedClosed,
        enrolFailed: result.enrolFailed,
        retried: result.retried,
      },
      "merge-watch: pass complete",
    );
  }

  return result;
}

/** Process a single pending entry — the per-PR body of {@link runHoldbackMergeWatch}. */
async function processOne(
  entry: PendingEnrollEntry,
  ctx: {
    removePending: typeof pendingEnrollRemove;
    wasEnrolled: typeof wasEnrolledMarked;
    mark: typeof markEnrolled;
    fetchMergeStatus: (prNumber: number) => Promise<MergeStatus | null>;
    enroll: typeof enrollHoldback;
    recordCycleRecord: (body: {
      cycleId: string;
      prNumber: number;
      filesChanged?: number;
      anchorType?: string;
      status?: string;
      tasksMerged?: number;
      tasksAttempted?: number;
    }) => Promise<CycleRecordResult>;
    recordCapacitySide: typeof recordOrchestratorSideMerge;
    publishShareMetric: typeof publishOrchestratorShareMetric;
    recordPrLink: typeof recordDispatchPr;
    recordEnrolOutcome: typeof recordEnrolOutcome;
    recordEnrolAttemptFailure: typeof recordEnrolAttemptFailure;
    result: HoldbackMergeWatchResult;
  },
): Promise<void> {
  const { prNumber } = entry;
  try {
    const status = await ctx.fetchMergeStatus(prNumber);
    if (status == null) {
      // gh/API failure — leave the entry for the next tick (AC5).
      logger.error({ prNumber }, "merge-watch: mergeStatus fetch failed; retrying next tick");
      ctx.result.retried += 1;
      return;
    }

    // Not landed yet — no merge commit. Leave the entry untouched (AC2)…
    if (!status.mergeCommitSha) {
      // …unless the PR is terminally closed WITHOUT merging (issue #4119): such
      // a PR can never land, so retaining it burns one `gh pr view` call per
      // housekeeping tick forever and inflates stillOpen with dead entries.
      // Guard ordered AFTER the merge check above (a merged PR also reports a
      // non-open state — the SHA is the landing proof, the state is not) and
      // compared case-insensitively (gh reports `OPEN`/`CLOSED`/`MERGED`).
      if ((status.state ?? "").toUpperCase() === "CLOSED") {
        // Evict WITHOUT firing either merge-coupled follow-up — no landing ever
        // happened — and WITHOUT setting the enrolled marker: the marker means
        // "landing processed", and setting it here would make the
        // cycle-merge-reconcile self-arm backstop (#2860/#3078) skip re-arming
        // this PR if it were later reopened and merged (the reopen-safety
        // contract: the cycle record stays `completed`, so a confirmed-merged
        // reopened PR is re-armed and recovered on a later tick). A failed HDEL
        // is self-healing — the entry is re-observed and re-evicted next tick.
        logger.info(
          { prNumber, state: status.state },
          "merge-watch: PR closed without merging; dropping pending entry (#4119)",
        );
        await ctx.removePending(prNumber);
        ctx.result.droppedClosed += 1;
        return;
      }
      ctx.result.stillOpen += 1;
      return;
    }

    const commitSha = status.mergeCommitSha;

    // Already processed on a prior tick (marker set) — the two writes already
    // fired; just drop the stale pending entry (AC3).
    if (await ctx.wasEnrolled(prNumber)) {
      await ctx.removePending(prNumber);
      return;
    }

    // Fire the enroll. The server-side carry-up exemption drops T1/unknown-tier
    // WITHOUT enrolling (enrolled:false), so a landed exempt PR is dropped from
    // the registry without a baseline (AC4). A hard error (ok:false) leaves the
    // entry to retry until its attempts are exhausted.
    const enrollRes: EnrollResult = await ctx.enroll({
      commitSha,
      prNumber,
      tier: entry.tier,
    });
    let enrolFailed = false;
    if (enrollRes.ok === false) {
      // The shared attempt-failure ladder decides when to stop (issue #4632
      // INV-7). Skipped for a tier-null entry: the merge-event-enrol chore
      // classifies + enrols it, and `enrollHoldback` answers a null tier before
      // any I/O, so that entry cannot fail permanently here.
      let attemptState: "retrying" | "failed" = "retrying";
      if (entry.tier != null) {
        try {
          attemptState = await ctx.recordEnrolAttemptFailure({
            commitSha,
            prNumber,
            tier: entry.tier,
            source: "registry",
            reason: enrollRes.error,
          });
        } catch (err: any) {
          logger.error({ prNumber, err }, "merge-watch: enrol-state attempt-failure write failed (non-fatal)");
        }
      }
      if (attemptState === "retrying") {
        logger.error({ prNumber, err: { message: enrollRes.error } }, "merge-watch: enroll failed; retrying next tick");
        ctx.result.retried += 1;
        return;
      }
      // Attempts exhausted: give up on the watch, not on the landing. The
      // `failed` enrol-state row carries the operator's enrol action; the
      // follow-ups below still fire so the merge stays accounted for.
      logger.error(
        { prNumber, commitSha, tier: entry.tier, err: { message: enrollRes.error } },
        "merge-watch: enroll attempts exhausted; PR has NO holdback watch",
      );
      enrolFailed = true;
    }

    // Cycle-record merged-status enrichment: an idempotent duplicate post that
    // enriches the existing record with filesChanged + prNumber (issue #2063)
    // without re-firing any counter. Best-effort — a non-ok result is logged but
    // does NOT block dropping the entry: the enrollment (the correctness-bearing
    // write) already succeeded, and cycle-record enrichment is observability.
    const cycleBody: {
      cycleId: string;
      prNumber: number;
      filesChanged?: number;
      anchorType?: string;
      worktreeBranch?: string;
      status?: string;
      tasksMerged?: number;
      tasksAttempted?: number;
    } = {
      cycleId: entry.cycleId,
      prNumber,
      // Issue #2854: a merge-watch enrichment fires exactly when a PR has LANDED,
      // so the terminal status is `merged` with one task attempted+merged. For
      // the qa_orch relay case (reap never wrote a cycle-record for this cycleId)
      // this is the FIRST write — without these fields recordCycle defaults the
      // counters to 0 and buckets the cycle `unaccounted`/empty, inflating the
      // empty-cycle rate. On the dedup path recordCycle short-circuits on
      // `existing.status` and never reads these, so already-recorded cycles are
      // unaffected (no double-count).
      status: "merged",
      tasksMerged: 1,
      tasksAttempted: 1,
    };
    if (status.changedFiles != null) cycleBody.filesChanged = status.changedFiles;
    // Issue #2800: forward the explicit anchorType the arming caller recorded on
    // the pending entry. When reap never wrote a cycle-record for this cycleId
    // (the qa_orch relay case), this enrichment is the FIRST write — so without
    // an explicit anchorType the bare-UUID cycleId falls through the slot-suffix
    // inference to the `unclassified` sentinel (the 32%-unclassified gap). A
    // pre-#2800 entry (no anchorType) omits the field and degrades to the prior
    // inference behaviour. classifyAnchorType (cycle-close.ts) trims the value.
    if (entry.anchorType) cycleBody.anchorType = entry.anchorType;
    // Issue #3579: when the entry carries NO explicit anchorType (the dropped-arm
    // / qa_orch relay first-write case), forward the merged PR's head-branch ref
    // so classifyAnchorType can decode the class from a fenced branch that the
    // bare cycleId lacks. Suppressed when an explicit anchorType exists (it is
    // authoritative — classifyAnchorType returns it before ever consulting the
    // branch, so the extra field would be dead weight). Absent head branch →
    // omitted (truthful "unknown"), degrading to the prior cycleId-only inference.
    if (!entry.anchorType && status.headRefName) {
      cycleBody.worktreeBranch = status.headRefName;
    }
    const cycleRes = await ctx.recordCycleRecord(cycleBody);
    if (cycleRes.ok === false) {
      logger.error(
        { prNumber, cycleId: entry.cycleId, err: { message: cycleRes.detail || cycleRes.code, code: cycleRes.code } },
        "merge-watch: cycle-record enrichment failed",
      );
    }

    // Issue #4299: capacity-ledger stamp. A landed orchestrator-repo PR is
    // orchestrator-side by definition, so record it directly (no
    // classification needed) and republish the share metric so the declared
    // `orchestrator-self-improvement-share` outcome tracks the window. Fired
    // BEFORE the enrolled marker for the same reason the enrichment is: a
    // mark-write failure then retries (possibly double-stamping one entry in
    // the 200-capped observability list) rather than silently losing the
    // stamp — a visible duplicate beats an invisible gap in a soft signal.
    // Best-effort: a failure logs and does not block the mark/remove below
    // (the enrollment remains the correctness-bearing write). The cycleId
    // matches the `dispatch.sh capacity-writeback` shape (`pr-<n>`) so manual
    // and in-process writes join on one key.
    try {
      await ctx.recordCapacitySide(`pr-${prNumber}`, {
        commitSha,
        source: "merge-watch",
      });
      await ctx.publishShareMetric();
    } catch (err: any) {
      logger.error(
        { prNumber, err },
        "merge-watch: capacity stamp failed (non-fatal)",
      );
    }

    // Issue #4405: dispatch→PR link stamp. The Builder-Health Scorecard derives
    // Autonomy Rate + time-to-merge from these links, and this landed path is
    // the one place that observes every landed orchestrator PR with the PR
    // number in hand — pre-#4405 nothing ever wrote the link, so `autonomyRate`
    // read 0/0. `openedAt` is the PR's GitHub `createdAt` (from the SAME single
    // `gh pr view` call above), never this tick's time — time-to-merge is
    // `mergedAt - openedAtMs`, so a tick stamp would read ~0 for every PR. Tier-
    // independent: a droppedExempt (T1/unknown) landing is still a dispatched PR
    // that landed autonomously, and gating on enrolled tier would leave the
    // metric near-empty (live snapshot: landed:0, droppedExempt:6). Fired BEFORE
    // the enrolled marker for the same reason the enrichment + capacity stamp
    // are: a mark-write failure then retries the whole landed block rather than
    // losing the link. Best-effort — `recordDispatchPr` returns a result object
    // and never throws; a non-ok result logs and does NOT block the mark/remove
    // below (the enrollment remains the only correctness-bearing write). The
    // underlying `putAutopilotPrLink` is idempotent on `prNumber` and keeps the
    // first `openedAtMs`, so a retried tick can neither double-count a PR in
    // the index ZSET nor move its open time.
    const linkBody: { prNumber: number; openedAt?: string; dispatchId: string } = {
      prNumber,
      // dispatchId = the cycle's worktree branch, which already encodes the
      // dispatch class — the provenance the autonomy breakdown reads.
      dispatchId: entry.cycleId,
    };
    if (status.createdAt) linkBody.openedAt = status.createdAt;
    // The merge-watch only sees orchestrator-repo PRs (see the pending-enroll registry note above).
    const linkRes = await ctx.recordPrLink(resolveGithubRepo(), linkBody);
    if (linkRes.ok === false) {
      logger.error(
        { prNumber, cycleId: entry.cycleId, err: { message: linkRes.detail, code: linkRes.code } },
        "merge-watch: dispatch->PR link write failed (non-fatal)",
      );
    }

    // Mark processed BEFORE removing so a marker-write failure leaves the entry
    // to retry (rather than dropping it un-marked and risking a re-fire). Only
    // remove once the mark landed.
    const marked = await ctx.mark(prNumber, commitSha);
    if (marked.ok === false) {
      logger.error({ prNumber }, "merge-watch: markEnrolled failed; leaving pending entry to retry");
      ctx.result.retried += 1;
      return;
    }
    await ctx.removePending(prNumber);

    if (enrolFailed) {
      ctx.result.enrolFailed += 1;
    } else if (isEnrolledTier(entry.tier) && enrollRes.ok && "enrolled" in enrollRes && enrollRes.enrolled) {
      ctx.result.landed += 1;
    } else {
      // Landed but not enrolled — T1/unknown, or an enrolled-tier PR whose
      // outcome adapter returned no data (still a legitimate drop).
      ctx.result.droppedExempt += 1;
    }

    // Issue #4632 INV-7: record the enrol-state outcome row for every landed
    // entry whose tier is KNOWN. A tier-null entry (the #3078 self-arm path)
    // writes NO record — the merge-event-enrol chore is the one that
    // eventually classifies + enrols it. Best-effort, never blocks the
    // mark/remove above (already committed by this point).
    // An exhausted enroll already has its `failed` row.
    if (entry.tier != null && enrollRes.ok) {
      const outcomeState = enrollRes.enrolled === true ? "enrolled" : classifyEnrolNoEnrollState(enrollRes.reason);
      try {
        await ctx.recordEnrolOutcome({
          commitSha,
          prNumber,
          tier: entry.tier,
          source: "registry",
          state: outcomeState,
          reason: enrollRes.enrolled === true ? undefined : enrollRes.reason,
        });
      } catch (err: any) {
        logger.error({ prNumber, err }, "merge-watch: enrol-state outcome write failed (non-fatal)");
      }
    }
  } catch (err: any) {
    // Defensive: no dep should throw (all are best-effort result-returning), but
    // if one does, log and leave the entry to retry — never abort the pass.
    logger.error({ prNumber, err }, "merge-watch: unexpected error");
    ctx.result.retried += 1;
  }
}

/** Persist the last-run health snapshot (best-effort). */
async function persistHealth(
  setHealth: (record: MergeWatchHealthRecord) => Promise<void>,
  result: HoldbackMergeWatchResult,
): Promise<void> {
  try {
    await setHealth({
      ranAt: new Date().toISOString(),
      pendingDepth: result.pendingDepth,
      landed: result.landed,
      droppedExempt: result.droppedExempt,
      stillOpen: result.stillOpen,
      droppedClosed: result.droppedClosed,
      enrolFailed: result.enrolFailed,
    });
  } catch (err: any) {
    logger.error({ err }, "merge-watch: health persist failed");
  }
}
