/**
 * watchdog/wedge.ts — the AUTOPILOT WEDGE check (issue #5095, epic #5094;
 * ADR-0040 Decision 2 shape: one pure decide + one run over injected ports).
 *
 * Ported from scripts/hydra-watchdog.sh `run_autopilot_wedge`. When the
 * autopilot `claude -p` parent freezes mid-run, neither systemd nor
 * Restart=on-failure recovers it; this check observes the OS heartbeat from
 * outside and SIGTERMs (grace, then SIGKILLs) the wedged PID.
 *
 * Heartbeat age is measured from the heartbeat FILE'S MTIME (bash `stat -c %Y`),
 * not the in-file epoch token, because it gates the irreversible SIGKILL.
 *
 * `decideWedge` is pure (no I/O, no clock, no kill). `runWedge` is the only
 * impure function, over the {@link WedgeDeps} ports. The CLI wraps `runWedge`
 * in a fail-open catch.
 */

import { WATCHDOG_SUBAGENT_SHIELD_CEILING_S } from "../autopilot/stale-thresholds.ts";
import { readFileSync, statSync } from "node:fs";
import { isAgentIdShaped } from "../transcript-store.ts";
import { isLivePid, signalPid } from "../process-probe.ts";
import { readServiceStatus } from "../host-probe/probe.ts";
import { readRecentSlotEvents } from "../redis/slot-events.ts";

export interface WedgeConfig {
  /** systemd --user unit that owns the autopilot (a stopped unit means a human owns it). */
  unit: string;
  statePath: string;
  heartbeatPath: string;
  /** Heartbeat age (seconds) at or beyond which a live PID is wedged. */
  thresholdS: number;
  /** Seconds between SIGTERM and SIGKILL. */
  graceS: number;
}

export interface WedgeInput {
  /** `null` = the service-state probe failed (unknown). */
  serviceActive: boolean | null;
  state: WedgeState;
  pidAlive: boolean;
  /** `null` = heartbeat file missing/unreadable. */
  heartbeatAgeS: number | null;
  thresholdS: number;
  /** Freshest shielding subagent activity (see {@link newestSlotActivity}); absent/null = none or unknown. */
  slotActivity?: SlotActivity | null;
  /** Heartbeat age at which the shield stops applying. Defaults to WATCHDOG_SUBAGENT_SHIELD_CEILING_S. */
  shieldCeilingS?: number;
}

/** The newest `subagent_tool_call` of an occupied slot, aged against now. */
export interface SlotActivity {
  class: string;
  taskId: string;
  ageS: number;
}

type WedgeVerdictKind =
  | "service-inactive"
  | "no-state"
  | "no-pid"
  | "pid-dead"
  | "heartbeat-missing"
  | "clock-skew"
  | "healthy"
  | "waiting-on-subagents"
  | "wedged";

export interface WedgeVerdict {
  kind: WedgeVerdictKind;
  /** The journal line (without the `hydra-autopilot-watchdog:` prefix). */
  log: string;
}

export const WEDGE_LOG_PREFIX = "hydra-autopilot-watchdog:";

/**
 * Pure activity policy (issue #5349): of the raw slot-events entries, only
 * `event=subagent_tool_call` entries whose task_id equals an occupied slot's
 * task_id count. Timestamp = `ts_epoch` field, falling back to the stream id's
 * millisecond part. Returns the freshest such activity, or null.
 */
export function newestSlotActivity(
  slots: readonly WedgeSlotRef[],
  entries: readonly SlotEventRaw[],
  nowEpochS: number,
): SlotActivity | null {
  const byTask = new Map(slots.map((s) => [s.taskId, s.class]));
  let best: { cls: string; taskId: string; ts: number } | null = null;
  for (const e of entries) {
    if (e.fields.event !== "subagent_tool_call") continue;
    const taskId = e.fields.task_id ?? "";
    const cls = byTask.get(taskId);
    if (cls === undefined) continue;
    let ts = Number(e.fields.ts_epoch);
    if (!Number.isFinite(ts) || ts <= 0) {
      const ms = Number(e.id.split("-")[0]);
      if (!Number.isFinite(ms) || ms <= 0) continue;
      ts = Math.floor(ms / 1000);
    }
    if (best === null || ts > best.ts) best = { cls, taskId, ts };
  }
  return best === null ? null : { class: best.cls, taskId: best.taskId, ageS: nowEpochS - best.ts };
}

/**
 * Pure verdict. Guards are evaluated in the same order as the bash block:
 * service state FIRST (a hand-launched / deliberately-stopped autopilot is
 * never killed, even with a stale heartbeat and a live PID), then state file,
 * pid, liveness, heartbeat, skew, healthy, wedged.
 */
export function decideWedge(input: WedgeInput): WedgeVerdict {
  const { serviceActive, state, pidAlive, heartbeatAgeS, thresholdS, slotActivity } = input;
  const ceilingS = input.shieldCeilingS ?? WATCHDOG_SUBAGENT_SHIELD_CEILING_S;

  if (serviceActive === null) {
    return {
      kind: "service-inactive",
      log: "WARN service state unknown (probe failed); service not active as far as we can tell — leaving alone (fail-open, never fail-kill)",
    };
  }
  if (!serviceActive) {
    return {
      kind: "service-inactive",
      log: "service not active; nothing to do (hand-launched or deliberately stopped)",
    };
  }
  if (state === "missing") {
    return { kind: "no-state", log: "no state file (fresh boot or pre-bootstrap); leaving alone" };
  }
  if (state === "no-pid") {
    return { kind: "no-pid", log: "state file has no pid (fresh bootstrap in flight); leaving alone" };
  }
  if (!pidAlive) {
    return {
      kind: "pid-dead",
      log: `state PID ${state.pid} is dead (run_id=${state.runId}); bootstrap will recover on next launch — leaving alone`,
    };
  }
  if (heartbeatAgeS === null) {
    // Missing heartbeat alone is not a kill trigger — bootstrap might be
    // mid-write or heartbeat.py transiently failing.
    return {
      kind: "heartbeat-missing",
      log: `WARN heartbeat file missing (PID ${state.pid} alive); not escalating to kill`,
    };
  }
  if (heartbeatAgeS < 0) {
    return { kind: "clock-skew", log: `negative heartbeat age (${heartbeatAgeS}s); clock skew — leaving alone` };
  }
  if (heartbeatAgeS < thresholdS) {
    return {
      kind: "healthy",
      log: `healthy (heartbeat ${heartbeatAgeS}s ago, PID ${state.pid}, run_id=${state.runId}, threshold=${thresholdS}s)`,
    };
  }
  if (slotActivity && slotActivity.ageS < thresholdS && heartbeatAgeS < ceilingS) {
    return {
      kind: "waiting-on-subagents",
      log: `waiting on live subagents — heartbeat ${heartbeatAgeS}s ago (>= ${thresholdS}s) but slot ${slotActivity.class} (task_id ${slotActivity.taskId}) active ${slotActivity.ageS}s ago, PID ${state.pid} (run_id=${state.runId}); leaving alone (shield ceiling ${ceilingS}s)`,
    };
  }
  return {
    kind: "wedged",
    log: `STALE — heartbeat ${heartbeatAgeS}s ago (> ${thresholdS}s), PID ${state.pid} alive (run_id=${state.runId}) — sending SIGTERM`,
  };
}

/** Gather inputs through the ports, decide, and on `wedged` SIGTERM → grace → SIGKILL-if-alive. */
export async function runWedge(deps: WedgeDeps, config: WedgeConfig): Promise<WedgeVerdict> {
  const { host, files, clock, log } = deps;
  const say = (line: string): void => log(`${WEDGE_LOG_PREFIX} ${line}`);

  const serviceActive = await host.serviceActive(config.unit);
  const state = files.readStatePid(config.statePath);
  const pid = typeof state === "object" ? state.pid : null;
  const pidAlive = pid !== null ? host.pidAlive(pid) : false;
  const epoch = files.heartbeatEpochS(config.heartbeatPath);
  const heartbeatAgeS = epoch === null ? null : clock.nowEpochS() - epoch;

  // Slot activity is read only when it could change the verdict: the common
  // (healthy / slot-less) path never touches Redis. Unknown -> null -> no shield.
  let slotActivity: SlotActivity | null = null;
  if (
    serviceActive === true &&
    pid !== null &&
    pidAlive &&
    heartbeatAgeS !== null &&
    heartbeatAgeS >= config.thresholdS
  ) {
    const slots = files.readSlotRefs(config.statePath);
    if (slots.length > 0) {
      const entries = await deps.slotEvents.readRecent();
      if (entries !== null) slotActivity = newestSlotActivity(slots, entries, clock.nowEpochS());
    }
  }

  const verdict = decideWedge({
    serviceActive,
    state,
    pidAlive,
    heartbeatAgeS,
    thresholdS: config.thresholdS,
    slotActivity,
  });
  say(verdict.log);
  if (verdict.kind !== "wedged" || pid === null) return verdict;

  if (!host.signal(pid, "SIGTERM")) {
    say(`kill -TERM ${pid} failed (process may have already exited)`);
  }
  await host.sleep(config.graceS * 1000);
  if (host.pidAlive(pid)) {
    say(`grace expired (${config.graceS}s) — PID ${pid} still alive — sending SIGKILL`);
    if (!host.signal(pid, "SIGKILL")) {
      say(`kill -KILL ${pid} failed (process exited during grace)`);
    }
  } else {
    say(`PID ${pid} exited cleanly after SIGTERM`);
  }
  return verdict;
}

/** Parsed autopilot state.json: absent, present-without-pid, or the live-candidate pid + run id. */
export type WedgeState = "missing" | "no-pid" | { pid: number; runId: string };

interface WedgeHost {
  /** `true`/`false` for the unit's active state; `null` when the probe itself failed. */
  serviceActive(unit: string): Promise<boolean | null>;
  pidAlive(pid: number): boolean;
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): boolean;
  sleep(ms: number): Promise<void>;
}

interface WedgeFiles {
  readStatePid(path: string): WedgeState;
  /** OS-heartbeat epoch seconds (file mtime, as the bash block read it), or `null` when missing/unreadable. */
  heartbeatEpochS(path: string): number | null;
  /** Occupied slots (non-null, bare-hex task_id) of state.json; `[]` when missing/unparseable. */
  readSlotRefs(path: string): WedgeSlotRef[];
}

/** One occupied autopilot slot: the dispatch class and its bare-hex harness task id. */
export interface WedgeSlotRef {
  class: string;
  taskId: string;
}

/** One raw slot-events stream entry (stream id + decoded field map). */
export interface SlotEventRaw {
  id: string;
  fields: Record<string, string>;
}

interface WedgeSlotEvents {
  /**
   * Newest slot-events entries, or `null` when the read failed / timed out /
   * Redis is down (unknown activity never shields, issue #5349).
   */
  readRecent(): Promise<SlotEventRaw[] | null>;
}

interface WedgeClock {
  nowEpochS(): number;
}

export interface WedgeDeps {
  host: WedgeHost;
  files: WedgeFiles;
  slotEvents: WedgeSlotEvents;
  clock: WedgeClock;
  log: (line: string) => void;
}

/** Bound on the slot-events read: the wedge tick must never hang on Redis. */
const SLOT_EVENTS_READ_TIMEOUT_MS = 5000;

/**
 * Occupied slots from state.json text. Pure. Only non-null slot objects whose
 * `task_id` is a bare lowercase-hex harness agent id count (an unstamped slot
 * cannot be joined to the event stream, so it can never shield).
 */
export function parseStateSlots(raw: string): WedgeSlotRef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* intentional: unparseable state.json == no occupied slots == nothing can shield */
    return [];
  }
  const slots = (parsed as { slots?: unknown } | null)?.slots;
  if (slots === null || typeof slots !== "object" || Array.isArray(slots)) return [];
  const out: WedgeSlotRef[] = [];
  for (const [cls, slot] of Object.entries(slots as Record<string, unknown>)) {
    if (slot === null || typeof slot !== "object") continue;
    const taskId = (slot as { task_id?: unknown }).task_id;
    if (typeof taskId === "string" && isAgentIdShaped(taskId)) out.push({ class: cls, taskId });
  }
  return out;
}

/** Parse state.json text into a {@link WedgeState}. Pure; unparseable JSON or a non-positive pid is `no-pid`. */
export function parseStatePid(raw: string): WedgeState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* intentional: unparseable state.json == no usable pid (bash: jq failure -> "0") */
    return "no-pid";
  }
  const obj = (parsed ?? {}) as { pid?: unknown; run_id?: unknown };
  const pid = Number(obj.pid);
  if (!Number.isInteger(pid) || pid <= 0) return "no-pid";
  const runId = typeof obj.run_id === "string" && obj.run_id ? obj.run_id : "unknown";
  return { pid, runId };
}

/**
 * Heartbeat epoch (seconds) from the file's mtime ONLY — the faithful port of
 * the bash block's `stat -c %Y`. Deliberately NOT readOsHeartbeatEpoch (which
 * prefers an in-file epoch token): this value gates the irreversible SIGKILL,
 * so the age source stays exactly what the bash watchdog used. `null` when the
 * file is missing/unreadable.
 */
export function readHeartbeatMtimeEpoch(path: string): number | null {
  try {
    const mtimeS = Math.floor(statSync(path).mtimeMs / 1000);
    return Number.isFinite(mtimeS) && mtimeS > 0 ? mtimeS : null;
  } catch {
    /* intentional: missing heartbeat file -> age unknown -> decideWedge logs WARN, never kills */
    return null;
  }
}

/**
 * Bounded slot-events read (INV-4): resolves null (shield off) on timeout or
 * reader failure, logging a WARN either way so a Redis hang is distinguishable
 * from an empty stream. Reader and timeout are injectable for tests.
 */
export function createSlotEventsReader<T>(
  read: () => Promise<T>,
  timeoutMs: number,
  log: (line: string) => void,
): () => Promise<T | null> {
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
      });
      const r = await Promise.race([read(), timeout]);
      if (timedOut) log(`hydra-autopilot-watchdog: WARN slot-events read timed out after ${timeoutMs}ms; activity unknown, shield off`);
      return r;
    } catch (err) {
      log(`hydra-autopilot-watchdog: WARN slot-events read failed (${err instanceof Error ? err.message : String(err)}); activity unknown, shield off`);
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

export function createProductionWedgeDeps(log: (line: string) => void): WedgeDeps {
  return {
    host: {
      async serviceActive(unit) {
        const r = await readServiceStatus(unit);
        return r.ok ? r.data === "active" : null;
      },
      pidAlive: (pid) => isLivePid(pid),
      signal: (pid, sig) => signalPid(pid, sig),
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    },
    files: {
      readStatePid(path) {
        let raw: string;
        try {
          raw = readFileSync(path, "utf8");
        } catch {
          /* intentional: no state file is the expected fresh-boot case */
          return "missing";
        }
        return parseStatePid(raw);
      },
      heartbeatEpochS: (path) => readHeartbeatMtimeEpoch(path),
      readSlotRefs(path) {
        try {
          return parseStateSlots(readFileSync(path, "utf8"));
        } catch {
          /* intentional: unreadable state.json == no occupied slots == nothing can shield */
          return [];
        }
      },
    },
    slotEvents: { readRecent: createSlotEventsReader(readRecentSlotEvents, SLOT_EVENTS_READ_TIMEOUT_MS, log) },
    clock: { nowEpochS: () => Math.floor(Date.now() / 1000) },
    log,
  };
}
