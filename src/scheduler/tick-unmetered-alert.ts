/**
 * Tick-side unmetered-allocation alert (issue #6069, ADR-0048 Decision 6).
 *
 * A sibling of `tick-stagnation-alert.ts`: each heartbeat tick reads the one
 * allocation object. The first unmetered tick opens an episode in Redis, a tick
 * that finds it open for more than an hour publishes one
 * `allocation:unmetered` event, and a metered tick closes it.
 *
 * The clock is the episode's recorded start, never `lastUsageMs`: that field is
 * null when the ledger is empty, and under a broken allocation file or registry
 * it names recent usage, not the moment metering stopped. An outage older than
 * this record is therefore dated from the first tick that saw it.
 *
 * A stalled ledger (dispatches recorded after the newest usage event, with no usage since;
 * `LEDGER_STALL_AFTER_MS` in `src/allocation/deficit.ts`) is one more unmetered reason, so it
 * opens and alerts through this same episode instead of waiting for the window to empty.
 *
 * Advisory only: it pauses and dispatches nothing. Never throws.
 */
import { readAllocation } from "../allocation/snapshot.ts";
import type { PublishableBus } from "../event-bus-seams.ts";
import { STREAMS } from "../event-bus-stream-keys.ts";
import { NOTIFICATION_EVENT_TYPES as E } from "../event-bus-vocabulary.ts";
import { logger } from "../logger.ts";
import {
  closeUnmeteredEpisode,
  getUnmeteredEpisode,
  markUnmeteredAlerted,
  openUnmeteredEpisode,
  type UnmeteredEpisode,
} from "../redis/allocation.ts";
import type { AllocationSnapshot } from "../schemas/allocation-query.ts";

/** The alert fires only once an episode is older than this. */
export const UNMETERED_ALERT_AFTER_MS = 60 * 60 * 1000;

export interface TickUnmeteredAlertDeps {
  now?: () => number;
  readAllocation?: () => Promise<Pick<AllocationSnapshot, "metered" | "unmeteredReason">>;
  episode?: {
    get: () => Promise<UnmeteredEpisode | null>;
    open: (sinceMs: number) => Promise<void>;
    markAlerted: (nowMs: number) => Promise<void>;
    close: () => Promise<void>;
  };
}

const redisEpisode = {
  get: getUnmeteredEpisode,
  open: openUnmeteredEpisode,
  markAlerted: markUnmeteredAlerted,
  close: closeUnmeteredEpisode,
};

/** Advance the unmetered episode by one tick. A bus without `publish` is a no-op (the tick may run before it is wired). */
export async function emitTickUnmeteredAlert(eventBus: unknown, deps: TickUnmeteredAlertDeps = {}): Promise<void> {
  const bus = eventBus as Partial<PublishableBus> | null | undefined;
  if (!bus || typeof bus.publish !== "function") return;
  const episode = deps.episode ?? redisEpisode;
  try {
    const { metered, unmeteredReason } = await (deps.readAllocation ?? readAllocation)();
    const nowMs = (deps.now ?? Date.now)();
    const open = await episode.get();
    if (metered) {
      if (open) await episode.close();
      return;
    }
    if (!open) {
      await episode.open(nowMs);
      return;
    }
    const durationMs = nowMs - open.sinceMs;
    if (open.alerted || durationMs <= UNMETERED_ALERT_AFTER_MS) return;
    await bus.publish(STREAMS.NOTIFICATIONS, {
      type: E.ALLOCATION_UNMETERED,
      source: "scheduler",
      correlationId: `allocation-unmetered-${open.sinceMs}`,
      payload: { reason: unmeteredReason ?? undefined, since: open.sinceMs, durationMs, thresholdMs: UNMETERED_ALERT_AFTER_MS },
    });
    // Marked after the publish, so a failed publish is retried on the next tick.
    await episode.markAlerted(nowMs);
  } catch (err) {
    logger.error({ err }, "[allocation] unmetered-alert tick failed");
  }
}
