/**
 * Class-pause Redis ops (issue #5936): the operator-only, durable pause for ONE
 * dispatch class, at `hydra:autopilot:class-pause:<class>`.
 *
 *   present => `{ paused: true, reason, since: <epochMs> }`
 *   absent  => not paused
 *
 * No TTL and no auto-resume. The SOLE write path is the API route in
 * `src/api/autopilot-control.ts`; the Turn Snapshot only reads it through that
 * route. Independent of the Autopilot pause and the emergency brake: no flag
 * reads or mutates another.
 *
 * **An unreadable record reads as PAUSED** — the deliberate opposite of
 * `getAutopilotPaused`'s fail-to-running. For a class that can be paused, a
 * wrongly-off slot costs one operator re-POST, while a wrongly-on slot spends
 * Target loop budget that cannot be refunded.
 */

import { redisKeys } from "./keys.ts";
import { getRedisConnection } from "./connection.ts";
import { logger } from "../logger.ts";
import {
  ClassPauseRecordSchema,
  type ClassPauseRecord,
  type ClassPauseState,
  type PausableClass,
} from "../autopilot/control-schemas.ts";

const UNREADABLE_REASON = "the stored pause record is unreadable; POST the pause again or clear it";

/** Read one class's pause. A Redis error propagates; a corrupt blob reads as paused. */
export async function getClassPause(cls: PausableClass): Promise<ClassPauseState> {
  const raw = await getRedisConnection().get(redisKeys.autopilotClassPause(cls));
  if (raw === null) return { paused: false };
  try {
    return ClassPauseRecordSchema.parse(JSON.parse(raw));
  } catch (err) {
    logger.error({ err, cls }, "[autopilot-class-pause] unreadable pause record, treating as paused");
    return { paused: true, reason: UNREADABLE_REASON, since: 0 };
  }
}

/** Pause one class. Re-pausing replaces the reason and refreshes `since`. */
export async function setClassPause(cls: PausableClass, reason: string): Promise<ClassPauseRecord> {
  const record: ClassPauseRecord = { paused: true, reason, since: Date.now() };
  await getRedisConnection().set(redisKeys.autopilotClassPause(cls), JSON.stringify(record));
  return record;
}

/** Clear one class's pause — remove the key. Idempotent. */
export async function clearClassPause(cls: PausableClass): Promise<void> {
  await getRedisConnection().del(redisKeys.autopilotClassPause(cls));
}
