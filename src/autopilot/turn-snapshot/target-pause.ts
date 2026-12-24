/**
 * turn-snapshot/target-pause.ts — the per-Target operator pause (issue #6067,
 * ADR-0048 Decision 1): one read of `GET /api/autopilot/target-pause/<id>` per
 * fleet member, folded into `targets[<id>].paused`.
 *
 * decide.py stays pure (ADR-0007): it never reads the pause key, only this
 * flag. **Fail closed** — a read that cannot be trusted (route down, an
 * unparseable or malformed body) is `paused: true` PLUS a `degraded` marker, so
 * an unreadable pause can never start a Target the operator meant to freeze.
 */

import { ClassPauseStateSchema } from "../control-schemas.ts";
import { DEGRADE, degradeDetail, type CollectorOutcome, type DegradedMarker, type DegradeReason } from "./collector.ts";
import type { HydraRead } from "./hydra-http.ts";

export const TARGET_PAUSE_COLLECTOR = "target-pause";

/** The data-plane path (under `/api`) one Target's pause is read from. */
export function targetPausePath(targetId: string): string {
  return `/autopilot/target-pause/${encodeURIComponent(targetId)}`;
}

export interface TargetPauseSnapshot {
  /** True when the Target is paused OR the pause could not be read. */
  readonly paused: boolean;
}

export interface TargetPauseDeps {
  /** The Target's registry id. Absent when the caller names no Target: there is no pause to read, so the answer is not paused. */
  readonly targetId?: string;
  /** The pause read for {@link targetPausePath}. */
  readonly read: (path: string) => Promise<HydraRead>;
}

/** The fail-closed value: paused. */
export function targetPauseFallbackSnapshot(): TargetPauseSnapshot {
  return { paused: true };
}

/** Read one Target's pause. Never throws. */
export async function collectTargetPause(deps: TargetPauseDeps): Promise<CollectorOutcome<TargetPauseSnapshot>> {
  const closed = (reason: DegradeReason): CollectorOutcome<TargetPauseSnapshot> => {
    const degraded: DegradedMarker[] = [{ field: "paused", reason }];
    return { collector: TARGET_PAUSE_COLLECTOR, value: targetPauseFallbackSnapshot(), degraded, notes: [] };
  };
  if (deps.targetId === undefined) return { collector: TARGET_PAUSE_COLLECTOR, value: { paused: false }, degraded: [], notes: [] };
  let read: HydraRead;
  try {
    read = await deps.read(targetPausePath(deps.targetId));
  } catch (err) {
    /* intentional: fail closed — a thrown read renders as paused plus the degraded marker */
    return closed(degradeDetail(err instanceof Error ? err.message : String(err)));
  }
  if (read.kind === "failed") return closed(read.reason);
  let data: unknown;
  try {
    data = JSON.parse(read.body);
  } catch {
    /* intentional: an unparseable body IS the `unparseable` degradation, rendered as paused */
    return closed(DEGRADE.UNPARSEABLE);
  }
  const parsed = ClassPauseStateSchema.safeParse(data);
  if (!parsed.success) return closed(DEGRADE.MALFORMED_PAYLOAD);
  return { collector: TARGET_PAUSE_COLLECTOR, value: { paused: parsed.data.paused }, degraded: [], notes: [] };
}
