/**
 * Autonomy classifier (issue #1868; redefined by #6189).
 *
 * The pure classification logic behind the **Autonomy Rate** and the
 * **Operator Rescue** count — Builder Health metrics (CONTEXT.md). A merged PR
 * is autonomous iff neither it nor any issue its body closes carries a recorded
 * rescue. Who merged, reviewed or committed is not read: agents and the
 * operator share one GitHub login, so identity cannot tell them apart.
 *
 * A **rescue** is an unplanned operator act, read from recorded evidence only:
 *   - `qa-override` — a well-formed `QA-Override:` line naming the PR;
 *   - `release-from-parked` / `release-from-ready-for-human` — a written
 *     lifecycle-journal move out of a cap-resetting hold that does not close
 *     the issue (the release rule lives in `src/lifecycle/caps.ts`);
 *   - `cap-reset` — a valid `Hydra-Cap-Reset:` marker no release accounts for.
 * One act that leaves two kinds of evidence (a release that also posts a cap
 * reset) counts once, as the release.
 *
 * This module is pure: no Redis, no GitHub I/O. The parsers it folds
 * (`parseQaOverrides`, `parseCapResetTs`, `parseQaVerdictTrailers`) each have
 * one home elsewhere; the fan-out in autonomy-rate.ts owns the reads.
 */

import { leavesCapHold, parseCapResetTs, resetsCapsOnExit } from "../lifecycle/caps.ts";
import type { LifecycleJournalEntry } from "../redis/lifecycle-journal.ts";
import { logger } from "../logger.ts";
import { parseQaOverrides } from "../qa/override-trailer.ts";
import { parseQaVerdictTrailers } from "../qa/verdict-trailer.ts";

/** Minimal shape of the PR fields the fan-out reads (`number,mergedAt,body`). */
export interface GhPrView {
  number?: number;
  mergedAt?: string | null;
  body?: string | null;
}

/** Per-dispatch autonomy verdict, surfaced in the scorecard breakdown. */
export interface AutonomyDecision {
  prNumber: number;
  autonomous: boolean;
  reason: string;
}

/** The closed list of rescue kinds (the only values a rescue act can carry). */
export const RESCUE_KINDS = [
  "qa-override",
  "cap-reset",
  "release-from-parked",
  "release-from-ready-for-human",
] as const;
export type RescueKind = (typeof RESCUE_KINDS)[number];

/** One recorded rescue act. `tsMs` is `null` for an override line, which carries no time. */
export interface RescueAct {
  kind: RescueKind;
  tsMs: number | null;
}

/** What the fan-out read about one closing issue. */
export interface IssueRescueEvidence {
  commentBodies: readonly string[];
  journal: readonly LifecycleJournalEntry[];
}

/** Everything the rescue reader folds for one merged PR. */
export interface PrRescueEvidence {
  prNumber: number;
  mergedAtMs: number;
  /** The PR's own comment + review bodies. */
  prBodies: readonly string[];
  issues: readonly IssueRescueEvidence[];
}

/** The rescue kind naming a release out of `state`, or `null` when the list has no such kind. */
function releaseKindFor(state: string): RescueKind | null {
  return RESCUE_KINDS.find((k) => k === `release-from-${state}`) ?? null;
}

interface Release {
  tsMs: number;
  kind: RescueKind;
}

/** Written journal moves out of a cap-resetting hold that do not close the issue, oldest first. */
function releasesOf(journal: readonly LifecycleJournalEntry[], mergedAtMs: number): Release[] {
  const out: Release[] = [];
  for (const e of journal) {
    if (e.written !== true || (e.kind !== "transition" && e.kind !== "external")) continue;
    if (typeof e.from !== "string" || typeof e.ts !== "number" || e.ts > mergedAtMs) continue;
    const to = typeof e.to === "string" ? e.to : "";
    const removed = e.from.split(",").filter((s) => s !== to);
    if (!leavesCapHold(removed, to)) continue;
    const held = removed.find(resetsCapsOnExit);
    const kind = held === undefined ? null : releaseKindFor(held);
    if (kind === null) {
      logger.warn({ held, ts: e.ts }, "[autonomy-classifier] cap-reset state has no rescue kind; release not counted");
      continue;
    }
    out.push({ tsMs: e.ts, kind });
  }
  return out.sort((a, b) => a.tsMs - b.tsMs);
}

/**
 * Every recorded rescue act for one merged PR, earliest first (an override line,
 * which has no time, sorts after the timed acts). Only acts at or before the PR's
 * merge count.
 */
export function collectRescueActs(ev: PrRescueEvidence): RescueAct[] {
  const acts: RescueAct[] = [];

  const shas = new Set<string>();
  for (const body of ev.prBodies) {
    for (const o of parseQaOverrides(body)) {
      if (o.pr === ev.prNumber) shas.add(o.sha);
    }
  }
  for (let i = 0; i < shas.size; i++) acts.push({ kind: "qa-override", tsMs: null });

  for (const issue of ev.issues) {
    const releases = releasesOf(issue.journal, ev.mergedAtMs);
    const markers = issue.commentBodies
      .map(parseCapResetTs)
      .filter((t): t is number => t !== null && t <= ev.mergedAtMs)
      .sort((a, b) => a - b);
    const absorbed = new Set<number>();
    let prevTs = -Infinity;
    for (const r of releases) {
      // The latest unabsorbed marker in (previous release, this release] is this release's own trace.
      let pick = -1;
      for (let i = 0; i < markers.length; i++) {
        if (!absorbed.has(i) && markers[i] > prevTs && markers[i] <= r.tsMs) pick = i;
      }
      if (pick >= 0) absorbed.add(pick);
      acts.push({ kind: r.kind, tsMs: r.tsMs });
      prevTs = r.tsMs;
    }
    markers.forEach((t, i) => {
      if (!absorbed.has(i)) acts.push({ kind: "cap-reset", tsMs: t });
    });
  }

  // A marker hand-posted on the PR itself has no release to absorb it.
  for (const body of ev.prBodies) {
    const t = parseCapResetTs(body);
    if (t !== null && t <= ev.mergedAtMs) acts.push({ kind: "cap-reset", tsMs: t });
  }

  const rank = (a: RescueAct): number => (a.tsMs === null ? Infinity : a.tsMs);
  return acts.sort((a, b) => rank(a) - rank(b));
}

/**
 * Review rounds of one merged PR: the highest `round` among well-formed
 * `QA-Verdict:` trailers naming it, across every body read. `null` = unreviewed.
 */
export function reviewRoundsOf(prNumber: number, bodies: readonly string[]): number | null {
  let max: number | null = null;
  for (const body of bodies) {
    for (const t of parseQaVerdictTrailers(body)) {
      if (t.pr === prNumber && (max === null || t.round > max)) max = t.round;
    }
  }
  return max;
}

/**
 * Pure helper — exported for tests. A merged PR is autonomous iff it has no
 * recorded rescue act; otherwise the reason is `rescue:<kind>` of the earliest.
 */
export function classifyAutonomy(acts: readonly RescueAct[]): { autonomous: boolean; reason: string } {
  const first = acts[0];
  if (first === undefined) return { autonomous: true, reason: "autonomous" };
  return { autonomous: false, reason: `rescue:${first.kind}` };
}
