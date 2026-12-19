/**
 * Run-tree retro-bundle — a never-throw, read-only assembler that, given an
 * autopilot `run_id`, joins the run's lifecycle data into one structured
 * "retro bundle" for the per-run retrospective system (issue #918, epic #917).
 *
 * The bundle composes, all read-only, from existing seams:
 *   - the **run record** (status, term_reason, turns, dispatches) and the
 *     per-turn **dispatch decisions + reasons** — `autopilot/runs.getRun`
 *   - per-**cycle records** (status / merged-failed counts / abandon_reason /
 *     regression) — `redis/cycle-tracking.getCycleHash` joined with the
 *     `redis/cycle-metrics.getCycleMetrics` sidecar (abandonReason,
 *     regressionIntroduced, anchorReference, prNumber live there)
 *   - **QA verdicts / failure narratives** — the per-anchor reflection blocks
 *     (`reflections/per-anchor.loadAnchorReflections`), the live record of
 *     "what was attempted, why it failed" a retry consumes (there is no
 *     separate QA-verdict store; QA posts verdicts as PR comments and the
 *     fixable signal is the reflection narrative)
 *   - the **#890 stuck-signals** — `aggregators/autopilot-health.getAutopilotHealth`
 *   - the **recommendation-engine recs** emitted during the run —
 *     `redis/recommendations.getAllRecommendations`
 *   - the **friction-pattern store** — `pattern-memory/agent-memory.listFrictionPatterns`
 *
 * Contracts (CLAUDE.md):
 *   - **Never throws.** Every sub-source is wrapped; a missing or failing
 *     source yields a partial bundle, a logged `console.error`, and a typed
 *     entry in `bundle.errors[]` — never a throw. Mirrors the
 *     merge/grounding/verification result-object convention.
 *   - **Read-only.** No Redis write, no run-state mutation.
 *
 * The pure {@link flagDispatchesForDrill} selector names the subset of
 * dispatches whose full transcript a downstream consumer should drill into
 * (failed QA, stalled, churned, or errored) so transcripts are read only for
 * the dispatches that went wrong — the signals-first / drill-on-flag input
 * strategy that bounds the retrospective's token cost (epic #917).
 *
 * The pure projection surface ({@link projectDispatches},
 * {@link dedupByCanonicalCycleId}, {@link flagDispatchesForDrill}, the
 * {@link RetroDispatch} type, and the supporting pure helpers) lives in the
 * sibling `retro-projections.ts` (issue #1952), mirroring the
 * `runs.ts` / `run-projections.ts` split (issue #1183) — import those symbols
 * from there. This file's only public surface is the side-effectful assembler
 * {@link assembleRetroBundle} (the only thing that touches Redis); issue #2341
 * retired the back-compat re-export that once relayed the projections through
 * here once the migration window closed.
 *
 * The per-cycle dispatch enrichment join — the three-source terminal-record
 * chain (durable outcome record → cycle-metrics sidecar → cycle-hash), the
 * provisional-cycleId confirm-or-drop, the post-enrichment canonical-cycleId
 * dedup, and the crash-term-reason backfill — lives in the sibling
 * `retro-enrichment.ts` leaf (issue #3055). `assembleRetroBundle` supplies the
 * pre-fetched outcome map + the two live readers + the never-throw
 * `safeSource` wrapper and calls `enrichDispatchesWithCycleData` once, so the
 * assembler stays a thin fan-out coordinator: project turns → fan out
 * sub-sources → enrich → flag → drill reflections → build bundle.
 */

import {
  getRun,
} from "./run-reads.ts";
import { getCycleHash } from "../redis/cycle-tracking.ts";
import { getCycleMetrics } from "../redis/cycle-metrics.ts";
// Issue #2942: the durable per-dispatch outcome record recordCycle writes at
// reap time — the bundle reads it instead of re-deriving outcome/tokens
// through the per-dispatch getCycleHash join wherever a record exists.
import {
  getDispatchOutcomesForRun,
  listDispatchOutcomes,
  DISPATCH_OUTCOME_TTL_SECONDS,
  type DispatchOutcomeRecord,
  type DispatchOutcomeListResult,
} from "../redis/dispatch-outcomes.ts";
import { getAllRecommendations } from "../redis/recommendations.ts";
import { loadAnchorReflections } from "../reflections/per-anchor.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";
import { listFrictionPatterns, listFrictionStoreNames } from "../pattern-memory/index.ts";
import { getAutopilotHealth } from "../aggregators/autopilot-health.ts";
// Issue #3972: the pure cross-run trend fold — the "which class burns tokens
// without shipping" leaf. Pure (no Redis runtime import); the rolling-window
// read stays in the `dispatch-outcomes.ts` seam, exactly the split the issue
// names (mirroring cascade-routing.ts / cascade-telemetry.ts).
import {
  rollupCrossRunTrend,
  emptyCrossRunTrend,
  type CrossRunTrend,
  type CrossRunWindow,
} from "../aggregators/cross-run-trend.ts";
import type { StuckSignal } from "./run-health.ts";
import type { MemoryPattern } from "../pattern-memory/index.ts";
// Issue #3628: the never-throw-with-error-provenance sub-source wrapper +
// its `{source, detail}` error type are the shared, caller-agnostic variant
// of the settled-fold never-throw family — promoted out of this file so
// `retro-enrichment.ts` can call the real implementation instead of
// re-mirroring the signature. `errors[]` stays structurally identical, so the
// served /api/reports/retro JSON is byte-identical.
import {
  safeSource,
  type SafeSourceError,
} from "../settled-fold.ts";
// Pure projection surface — moved to `retro-projections.ts` (issue #1952). The
// assembler below uses these directly from their canonical home; callers that
// want the projections import them from `retro-projections.ts` too (issue
// #2341 retired the back-compat re-export that once relayed them through here).
import {
  projectDispatches,
  flagDispatchesForDrill,
  drillReasonOf,
  transcriptIdOf,
  flagRunForDrill,
  novelStuckSignals as foldNovelStuckSignals,
  stuckSignalKey as foldStuckSignalKey,
} from "./retro-projections.ts";
import { listRecentRetroArtifacts } from "../redis/retro-artifacts.ts";
import type { RetroDispatch } from "./retro-projections.ts";
import { joinedTurnFromWire } from "./turn-row.ts";
// Issue #3055: the per-cycle dispatch enrichment join — the three-source
// terminal-record chain (durable outcome record → cycle-metrics sidecar →
// cycle-hash), the provisional-cycleId confirm-or-drop, the post-enrichment
// canonical-cycleId dedup, and the crash-term-reason backfill — is a focused
// leaf so the assembler stays a thin fan-out coordinator + composition.
import { enrichDispatchesWithCycleData } from "./retro-enrichment.ts";

/** How many recent retro artifacts to scan for the newest one carrying `drilledStuckSignals` (#5029). */
const PRIOR_RETRO_LOOKBACK = 20; // #5029: scan window, not a limit-1 read

// ---------------------------------------------------------------------------
// Bundle shape
// ---------------------------------------------------------------------------

/** A per-anchor reflection narrative attached to a flagged dispatch. */
interface RetroReflection {
  anchorReference: string;
  /** Prompt-ready markdown narrative; `""` when no prior reflections exist. */
  formatted: string;
  /** Number of prior-failure reflections composed into `formatted`. */
  count: number;
}

/** The assembled retro bundle. Always returned — never thrown. */
export interface RetroBundle {
  run_id: string;
  /** ISO timestamp the bundle was assembled. */
  generatedAt: string;
  /**
   * `true` when the run record itself loaded; `false` means the run is
   * unknown / unreadable and every downstream join was skipped.
   */
  runFound: boolean;
  /** The projected run record (status, term_reason, turns, dispatches, ...). */
  run: Record<string, unknown> | null;
  /**
   * Run-level drill flag (issue #4584), computed by the pure
   * `flagRunForDrill` selector: `true` when the run terminated with
   * `term_reason` in {crash, failure_backstop} or carries a `crash_detail`
   * object. A crash run's dispatches are all undrillable (`run-crash`,
   * `cycleId: ""`), so without this flag it would read as clean. Additive —
   * never flips any `dispatches[].flagged`. `false` when `run` is null.
   * The Turn Snapshot's `retro_run_drillable` pre-check reads this field
   * rather than re-deriving it, so skill and pre-check cannot drift.
   */
  runFlagged: boolean;
  /** Why {@link RetroBundle.runFlagged} fired: the term_reason, `"crash_detail"`, or `null`. */
  runFlagReason: string | null;
  /** Per-turn dispatch decisions + reasons (the run's turn timeline). */
  turns: Array<Record<string, unknown>>;
  /** Per-dispatch outcomes, projected + joined from the turn timeline. */
  dispatches: RetroDispatch[];
  /**
   * The durable per-dispatch outcome records for this run (issue #2942) —
   * the reap-time `{run, turn, class, skill, outcome, tokens, durationMs}`
   * join recordCycle persists, read via `getDispatchOutcomesForRun` instead
   * of being re-derived per retro. Empty when the run predates the record
   * store (dark-tolerant: the getCycleHash fallback join above still fills
   * `dispatches[]`).
   */
  dispatchOutcomes: DispatchOutcomeRecord[];
  /**
   * Per-anchor reflection narratives for the FLAGGED dispatches only — the
   * "QA verdict / why it failed" signal a retrospective acts on. Bounded to
   * the drill subset so we don't fan out a reflection read per dispatch.
   */
  reflections: RetroReflection[];
  /** The #890 stuck-signals (ranked) at bundle-assembly time. */
  stuckSignals: StuckSignal[];
  /**
   * Issue #5029: the newest persisted retro artifact's identity + the stuck
   * signals it drilled (`null` when none exists or the read failed).
   */
  priorRetro: { run_id: string; generatedAt: string; drilledStuckSignals: string[] } | null;
  /**
   * Issue #5029: `stuckSignalKey` of EVERY entry in `stuckSignals`, for the
   * retro playbook to copy verbatim into the artifact's `drilledStuckSignals`.
   */
  stuckSignalKeys: string[];
  /**
   * Issue #5029: the subset of {@link RetroBundle.stuckSignals} the prior retro
   * had not already drilled (keyed by `stuckSignalKey`). Equals `stuckSignals`
   * when `priorRetro` is null. The Turn Snapshot's `retro_run_drillable`
   * reads this instead of `stuckSignals`.
   */
  novelStuckSignals: StuckSignal[];
  /** Recommendation-engine recs emitted during the run (raw hash values). */
  recommendations: unknown[];
  /** Friction-pattern store snapshot across the known dispatch skills. */
  frictionPatterns: MemoryPattern[];
  /**
   * The cross-run trend (issue #3972) — an AMBIENT member, assembled regardless
   * of `runFound` exactly like `stuckSignals`/`frictionPatterns`. Folds the
   * rolling window of dispatch-outcome records by class to answer "which class
   * burns tokens without shipping". A failed read yields a valid empty trend
   * (never-throw) plus an entry in `errors[]`; an empty window is the normal
   * zero-record trend. `hydra-retro` keeps sole ownership of the emit path,
   * caps, and recurrence gate — this is an INPUT the bundle carries, never an
   * actor that dispatches or writes.
   */
  crossRunTrend: CrossRunTrend;
  /** Sub-sources that failed to load. Empty on a fully-clean assembly. */
  errors: SafeSourceError[];
}

/**
 * Injectable readers — defaults wire the live Redis/aggregator seams. Tests
 * override individual readers to pin behavior (and to assert the never-throw
 * contract by making a reader reject). Mirrors `AutopilotHealthDeps`.
 */
export interface RetroBundleDeps {
  now?: Date;
  readRun?: typeof getRun;
  readCycleHash?: typeof getCycleHash;
  readCycleMetrics?: typeof getCycleMetrics;
  /** Issue #2942: the durable per-dispatch outcome-record read. */
  readDispatchOutcomes?: typeof getDispatchOutcomesForRun;
  readRecommendations?: typeof getAllRecommendations;
  readAnchorReflections?: typeof loadAnchorReflections;
  readFrictionPatterns?: typeof listFrictionPatterns;
  readStuckSignals?: typeof getAutopilotHealth;
  /** Issue #5029: newest persisted retro artifact(s), for the novelty compare. */
  readRecentRetroArtifacts?: typeof listRecentRetroArtifacts;
  /**
   * Issue #3972: the cross-run rolling-window reader that feeds the
   * `crossRunTrend` fold. Defaults to `listDispatchOutcomes` (the cross-run
   * seam in `redis/dispatch-outcomes.ts`, already consumed by
   * `redis/cascade-telemetry.ts`). Override to inject fixture records in tests.
   * The assembler calls it with `sinceMs = now - DISPATCH_OUTCOME_TTL_SECONDS`
   * so the fold never asks for TTL-reaped records.
   */
  readCrossRunTrend?: typeof listDispatchOutcomes;
  /**
   * Friction store names folded into the bundle. Defaults to every store the
   * friction namespace holds (bare skills and per-Target stores).
   */
  frictionSkills?: string[];
  /** Test override for the default store scan. */
  listFrictionStores?: typeof listFrictionStoreNames;
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

/**
 * Assemble the retro bundle for `runId`. Never throws — a missing or failing
 * sub-source yields a partial bundle plus a logged + recorded error. When the
 * run record itself is unreadable, `runFound` is `false` and the run-scoped
 * joins are skipped (but the run-agnostic sources — stuck-signals, friction —
 * are still attempted, since they remain useful context).
 */
export async function assembleRetroBundle(
  runId: string,
  deps: RetroBundleDeps = {},
): Promise<RetroBundle> {
  const readRun = deps.readRun ?? getRun;
  const readCycleHash = deps.readCycleHash ?? getCycleHash;
  const readCycleMetrics = deps.readCycleMetrics ?? getCycleMetrics;
  const readDispatchOutcomes = deps.readDispatchOutcomes ?? getDispatchOutcomesForRun;
  const readRecommendations = deps.readRecommendations ?? getAllRecommendations;
  const readAnchorReflections = deps.readAnchorReflections ?? loadAnchorReflections;
  const readFrictionPatterns = deps.readFrictionPatterns ?? listFrictionPatterns;
  const readStuckSignals = deps.readStuckSignals ?? getAutopilotHealth;
  const readRecentRetroArtifacts = deps.readRecentRetroArtifacts ?? listRecentRetroArtifacts;
  const generatedAt = (deps.now ?? new Date()).toISOString();

  const errors: SafeSourceError[] = [];

  // 1. Run record + turn timeline (the spine of the bundle).
  const runResult = await safeSource(
    "run-record",
    errors,
    null as Awaited<ReturnType<typeof getRun>> | null,
    () => readRun(runId),
  );

  let runView: Record<string, unknown> | null = null;
  let turns: Array<Record<string, unknown>> = [];
  let runFound = false;
  if (runResult && runResult.ok) {
    runFound = true;
    runView = runResult.run;
    turns = Array.isArray(runResult.turns) ? runResult.turns : [];
  } else if (runResult && !runResult.ok && runResult.code !== "not-found") {
    // A genuine read error (not a clean 404) — record it so the bundle's
    // partial-ness is legible. A `not-found` is a normal empty bundle.
    errors.push({ source: "run-record", detail: runResult.detail || runResult.code });
  }

  // 1a. The durable per-dispatch outcome records for this run (issue #2942).
  //     Run-scoped like the cycle joins, so skipped when the run is unknown.
  //     Never-throw: the accessor returns a result object, and an ok:false
  //     lands in bundle.errors[] like any other failed sub-source. Records are
  //     BOTH exposed on the bundle (the retro's per-dispatch outcome + tokens
  //     source, replacing the re-derived join) AND used below as the primary
  //     status-backfill source (the getCycleHash read stays as the
  //     dark-tolerant fallback for cycles that predate the record store).
  let dispatchOutcomes: DispatchOutcomeRecord[] = [];
  if (runFound) {
    const outcomesResult = await safeSource<DispatchOutcomeListResult>(
      "dispatch-outcomes",
      errors,
      { ok: true, records: [] },
      () => readDispatchOutcomes(runId),
    );
    if (outcomesResult.ok === true) {
      dispatchOutcomes = outcomesResult.records;
    } else {
      // The accessor is itself never-throw and surfaced a structured failure —
      // record it like any other failed sub-source (partial bundle, no throw).
      errors.push({ source: "dispatch-outcomes", detail: outcomesResult.error });
    }
  }
  const outcomeByCycleId = new Map<string, DispatchOutcomeRecord>(
    dispatchOutcomes.map((rec) => [rec.cycleId, rec]),
  );

  // 2. Per-dispatch projection from the turn timeline, then the per-cycle
  //    enrichment join (issue #3055 extracted the join into `retro-enrichment`).
  //    The enricher owns the three-source terminal-record chain (durable
  //    outcome record → cycle-metrics sidecar → cycle-hash), the #1352
  //    provisional-cycleId confirm-or-drop, the #1823 post-enrichment
  //    canonical-cycleId dedup, and the #975/#1168 crash-term-reason backfill,
  //    returning the enriched + deduplicated dispatch array. It reads Redis
  //    only through the never-throw `safeSource` (bound to `errors[]` here), so
  //    a failing cycle read still yields a partial bundle, never a throw.
  const projected = projectDispatches(
    turns.flatMap((t) => joinedTurnFromWire(t) ?? []),
  );
  const termReason =
    runView && typeof (runView as any).term_reason === "string"
      ? ((runView as any).term_reason as string)
      : "";
  const dispatches = await enrichDispatchesWithCycleData(projected, {
    readCycleMetrics,
    readCycleHash,
    outcomeByCycleId,
    termReason,
    safeSource: (source, fallback, fn) => safeSource(source, errors, fallback, fn),
  });

  // 4. Reflections — only for the FLAGGED (drill-worthy) dispatches that carry
  //    an anchor. This is the "QA verdict / why it failed" narrative and the
  //    drill-on-flag bound keeps the read fan-out to the dispatches that went
  //    wrong.
  const flagged = flagDispatchesForDrill(dispatches);
  // Materialise the drill-flag AND its clause name onto the served dispatches
  // (issue #4856 INV-7). The bundle's JSON consumers (the hydra-retro skill
  // curls the endpoint and cannot call the pure TS selector) read
  // `dispatches[].flagged` / `dispatches[].drillReason` directly, and the
  // SKILL.md contract is that `dispatches[]` already carries the flagged
  // signal. Without this write-back every served dispatch reported
  // `flagged: undefined` and the rollup was `flagged: 0` even on a crashed run
  // where every dispatch carried `abandonReason: run-crash` (issue #1094).
  // flagDispatchesForDrill returns members of `dispatches` (filter, not map),
  // so mutating them here is mutating the served objects in place. The reason
  // is written in the SAME loop from the same pure selector
  // (`flagged === true` ⟺ `drillReason !== null`, first matching clause of
  // INV-5's order), so the served flag and the served reason can never
  // disagree.
  const flaggedSet = new Set(flagged);
  for (const d of dispatches) {
    d.transcriptId = transcriptIdOf(d.occupancyId);
    d.flagged = flaggedSet.has(d);
    d.drillReason = d.flagged ? drillReasonOf(d) : null;
  }
  // Materialise the undrillable signal onto the served dispatches (issues
  // #1184 / #3738). A dispatch with NO terminal record attributable to the run
  // — neither a resolved `status` NOR a non-empty `cycleId` transcript handle —
  // has nothing to drill and its outcome was never recorded on the run. After
  // the #1352 confirm-or-drop pass a non-empty cycleId IS a confirmed terminal
  // record, so "no terminal record" reduces to `status === null && cycleId === ""`.
  // This is the population a handoff / crashed / budget-exhausted run's in-flight
  // dispatch falls into: the run ended before its terminal cycle status was
  // written, and no consumer re-reads a closed run, so its outcome is lost to
  // the learning loop. #1184 introduced the flag for the empty-cycleId FAILURE
  // case (counted only when a failure/abort signal was present); #3738
  // broadened it to count ANY unresolved row — a still-in-flight handoff
  // dispatch has no failure signal either, yet its outcome is just as lost, and
  // excluding it let the bundle report a false clean (`undrillable: 0`) on
  // exactly the runs it exists to learn from. These rows are EXCLUDED from the
  // flagged subset (the selector's `cycleId !== ""` clause already does this —
  // they stay flagged:false) and recorded undrillable:true so the JSON consumer
  // can honestly say "0 drilled because N unresolved" instead of reading a
  // blind run as clean. Same in-place mutation of the served objects as the
  // flagged write-back above. Invariant: a flagged dispatch always has
  // cycleId !== "" (a transcript handle), and an undrillable dispatch is never
  // flagged.
  const hasTerminalRecord = (d: RetroDispatch): boolean =>
    d.status !== null || d.cycleId !== "";
  for (const d of dispatches) {
    d.undrillable = !hasTerminalRecord(d);
  }
  const reflections: RetroReflection[] = [];
  const seenAnchors = new Set<string>();
  for (const d of flagged) {
    const anchor = d.anchorReference;
    if (!anchor || seenAnchors.has(anchor)) continue;
    seenAnchors.add(anchor);
    const block = await safeSource(
      "reflections",
      errors,
      { content: "", count: 0 },
      () => readAnchorReflections(resolveGithubRepo(), anchor),
    );
    reflections.push({
      anchorReference: anchor,
      formatted: block.content,
      count: block.count,
    });
  }

  // 5. Stuck-signals (#890) — run-agnostic; always attempted.
  const stuckSignals = await safeSource<StuckSignal[]>(
    "stuck-signals",
    errors,
    [],
    () => readStuckSignals(),
  );

  // 5b. Prior retro (issue #5029) — which stuck signals the newest persisted
  //     retro already drilled. Fail-open: a failed read leaves priorRetro null
  //     (every signal novel) and lands in errors[] via safeSource.
  const priorArtifacts = await safeSource(
    "prior-retro",
    errors,
    [] as Awaited<ReturnType<typeof listRecentRetroArtifacts>>,
    () => readRecentRetroArtifacts(PRIOR_RETRO_LOOKBACK),
  );
  // Newest artifact that CARRIES the field: an audit/weekly/older artifact
  // written without it must not reset novelty to all-novel.
  const newest = Array.isArray(priorArtifacts)
    ? priorArtifacts.find((a) => Array.isArray(a?.drilledStuckSignals))
    : undefined;
  const priorRetro = newest
    ? {
        run_id: newest.run_id,
        generatedAt: newest.generatedAt,
        drilledStuckSignals: newest.drilledStuckSignals as string[],
      }
    : null;
  const novelStuckSignals = foldNovelStuckSignals(stuckSignals, priorRetro);

  // 6. Recommendation-engine recs emitted during the run.
  const recsHash = await safeSource(
    "recommendations",
    errors,
    {} as Record<string, string>,
    () => readRecommendations(runId),
  );
  const recommendations: unknown[] = [];
  for (const raw of Object.values(recsHash || {})) {
    try {
      recommendations.push(JSON.parse(raw));
    } catch {
      /* intentional: a non-JSON rec value is a corrupt write; keep the raw
         string so the bundle is still legible rather than silently dropping it */
      recommendations.push(raw);
    }
  }

  // 7. Friction-pattern store across the known dispatch skills.
  const frictionPatterns: MemoryPattern[] = [];
  const frictionSkills =
    deps.frictionSkills ??
    (await safeSource<string[]>(
      "friction",
      errors,
      [],
      () => (deps.listFrictionStores ?? listFrictionStoreNames)(),
    ));
  for (const skill of frictionSkills) {
    const patterns = await safeSource<MemoryPattern[]>(
      "friction",
      errors,
      [],
      () => readFrictionPatterns(skill),
    );
    for (const p of patterns) frictionPatterns.push(p);
  }

  // 8. Cross-run trend (issue #3972) — AMBIENT, assembled regardless of runFound
  //    exactly like stuckSignals (5) and frictionPatterns (7): a cross-run trend
  //    has no dependency on any single run's existence, so it still populates
  //    when runFound is false. The window is `[now - TTL, now]` so the fold
  //    never asks listDispatchOutcomes for TTL-reaped records. The read stays in
  //    the seam; the numeric fold is the pure `rollupCrossRunTrend` leaf. A
  //    thrown read is caught by safeSource (→ errors[] + empty trend); a
  //    structured ok:false is handled here (→ errors[] + empty trend). Either
  //    way never-throw and an empty window is the normal zero-record trend.
  const nowMs = (deps.now ?? new Date()).getTime();
  const crossRunWindow: CrossRunWindow = {
    windowEndMs: nowMs,
    windowStartMs: nowMs - DISPATCH_OUTCOME_TTL_SECONDS * 1000,
  };
  const readCrossRunTrend = deps.readCrossRunTrend ?? listDispatchOutcomes;
  const trendResult = await safeSource<DispatchOutcomeListResult>(
    "cross-run-trend",
    errors,
    { ok: true as const, records: [] },
    () => readCrossRunTrend({ sinceMs: crossRunWindow.windowStartMs }),
  );
  let crossRunRecords: DispatchOutcomeRecord[] = [];
  if (trendResult.ok === true) {
    crossRunRecords = trendResult.records;
  } else {
    // A structured ok:false (the seam surfaced a Redis failure) — record it
    // like any other failed sub-source; the empty-window trend still ships.
    errors.push({ source: "cross-run-trend", detail: trendResult.error });
  }
  const crossRunTrend =
    crossRunRecords.length > 0
      ? rollupCrossRunTrend(crossRunRecords, crossRunWindow)
      : emptyCrossRunTrend(crossRunWindow);

  // 9. Run-level drill flag (issue #4584) — pure, over the projected run view.
  const { runFlagged, runFlagReason } = flagRunForDrill(runView);

  return {
    run_id: runId,
    generatedAt,
    runFound,
    run: runView,
    runFlagged,
    runFlagReason,
    turns,
    dispatches,
    dispatchOutcomes,
    reflections,
    stuckSignals,
    priorRetro,
    stuckSignalKeys: stuckSignals.map(foldStuckSignalKey),
    novelStuckSignals,
    recommendations,
    frictionPatterns,
    crossRunTrend,
    errors,
  };
}
