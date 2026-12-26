/**
 * Target outcomes publish chore (issue #4477).
 *
 * Thin housekeeping delegate over `publishTargetOutcomeMetrics`
 * (`src/metrics/publish.ts`), which samples the Target's `GET /api/outcomes`
 * and writes each declared `file` outcome's value to its `metrics/...` path so
 * the Outcomes loader and Tier-2 Outcome Holdback can read it.
 *
 * This file owns only the LOGGING policy:
 *   - a whole-sample failure (Target unreachable, non-2xx, malformed body,
 *     outcomes.yaml unloadable) is logged ONCE per failure streak — on the
 *     transition into failure; consecutive failures are silent; the next
 *     successful sample resets the streak and logs one recovery line;
 *   - a declared outcome missing from the response logs one aggregated warn
 *     per run.
 *
 * Streak state is process-local (a restart legitimately re-logs once) and held
 * in an injectable state object so tests can reset it. No Redis time-guard —
 * the housekeeping timer is already hourly and republishing the current value
 * is idempotent. Never throws.
 */

import { logger } from "../../logger.ts";
import {
  publishAllTargetOutcomeMetrics,
  type TargetOutcomesFleetResult,
  type TargetOutcomesPublishResult,
} from "../../metrics/publish.ts";

/** Streak key for a failure that is not any one Target's (the registry did not load). */
const REGISTRY_STREAK_KEY = "<registry>";

/** Process-local failure-streak state, one streak per Target id. */
export interface TargetOutcomesPublishState {
  /** Target ids whose most recent sample failed. */
  failing: Set<string>;
}

/** Create a fresh (non-failing) streak state. */
export function createTargetOutcomesPublishState(): TargetOutcomesPublishState {
  return { failing: new Set() };
}

const defaultState: TargetOutcomesPublishState = createTargetOutcomesPublishState();

export interface TargetOutcomesPublishChoreDeps {
  /** The fleet publisher. Defaults to the real `publishAllTargetOutcomeMetrics`. */
  publish?: () => Promise<TargetOutcomesFleetResult>;
  /** Streak state. Defaults to a module-level singleton. */
  state?: TargetOutcomesPublishState;
}

/** Apply the log-once-per-streak policy to one streak key's result. */
function logStreak(state: TargetOutcomesPublishState, key: string, result: TargetOutcomesPublishResult): void {
  if (result.ok === false) {
    const failure = result as Extract<TargetOutcomesPublishResult, { ok: false }>;
    if (!state.failing.has(key)) {
      logger.error(
        { targetId: key, reason: failure.reason, url: failure.url, detail: failure.detail },
        "[target-outcomes-publish] target outcomes sample failed — nothing written (further consecutive failures are silent)",
      );
    }
    state.failing.add(key);
    return;
  }

  if (state.failing.has(key)) {
    logger.info(
      { targetId: key, written: result.written.length, nulls: result.nulls.length },
      "[target-outcomes-publish] target outcomes sample recovered",
    );
  }
  state.failing.delete(key);

  if (result.missing.length > 0) {
    logger.warn(
      { targetId: key, missing: result.missing },
      "[target-outcomes-publish] declared outcomes absent from the target response — not written",
    );
  }
}

/**
 * Run one outcomes sample of every active Target. Returns the fleet result (or a
 * synthetic registry failure if the publisher itself threw). Each Target keeps its
 * own failure streak, so one failing Target never silences or resets another's.
 * Never throws.
 */
export async function runTargetOutcomesPublish(
  deps: TargetOutcomesPublishChoreDeps = {},
): Promise<TargetOutcomesFleetResult> {
  const publish = deps.publish ?? (() => publishAllTargetOutcomeMetrics());
  const state = deps.state ?? defaultState;

  let fleet: TargetOutcomesFleetResult;
  try {
    fleet = await publish();
  } catch (err: any) {
    /* intentional: folded into a registry-unloadable result; logStreak below logs it once per streak */
    fleet = { ok: false, reason: "registry-unloadable", detail: err?.message || String(err) };
  }

  if (fleet.ok === false) {
    logStreak(state, REGISTRY_STREAK_KEY, { ok: false, reason: "outcomes-load-failed", detail: fleet.detail, url: "" });
    return fleet;
  }
  state.failing.delete(REGISTRY_STREAK_KEY);
  for (const { targetId, result } of fleet.targets) logStreak(state, targetId, result);
  return fleet;
}
