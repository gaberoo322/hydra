/**
 * Target-pause Redis ops (issue #6067, ADR-0048 Decision 1): the operator-only,
 * durable pause for ONE Target, at `hydra:autopilot:target-pause:<targetId>`.
 *
 *   present => `{ paused: true, reason, since: <epochMs> }`
 *   absent  => not paused
 *
 * The record shape is the class pause's (`ClassPauseRecordSchema`): no TTL, no
 * auto-resume. The SOLE write path is `GET/POST /autopilot/target-pause/:targetId`
 * in `src/api/autopilot-control.ts`; the Turn Snapshot reads it through that
 * route. Independent of the Autopilot pause, the emergency brake and the class
 * pause: no flag reads or mutates another, and the autopilot has no code path
 * that sets or clears this one.
 *
 * **An unreadable record reads as PAUSED**, the same reasoning as the class
 * pause: a wrongly-held Target costs one operator re-POST, a wrongly-running one
 * spends budget (and may merge) on a repo the operator was trying to freeze.
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";
import { readPauseKey } from "./autopilot-class-pause.ts";
import type { ClassPauseRecord, ClassPauseState } from "../autopilot/control-schemas.ts";

/** Read one Target's pause. A Redis error propagates; a corrupt blob reads as paused. */
export async function getTargetPause(targetId: string): Promise<ClassPauseState> {
  return readPauseKey(redisKeys.autopilotTargetPause(targetId), `target:${targetId}`);
}

/** Pause one Target. Re-pausing replaces the reason and refreshes `since`. */
export async function setTargetPause(targetId: string, reason: string): Promise<ClassPauseRecord> {
  const record: ClassPauseRecord = { paused: true, reason, since: Date.now() };
  await getRedisConnection().set(redisKeys.autopilotTargetPause(targetId), JSON.stringify(record));
  return record;
}

/** Clear one Target's pause — remove the key. Idempotent. */
export async function clearTargetPause(targetId: string): Promise<void> {
  await getRedisConnection().del(redisKeys.autopilotTargetPause(targetId));
}
