/**
 * turn-snapshot/target-cli.ts — the Target-board family's slot in the
 * one-shot Turn Snapshot CLI (ADR-0043 slice 4, issue #4932).
 *
 * `scripts/autopilot/turn-snapshot.ts` stays a thin argv shell; this module
 * runs a consecutive run of Target collectors IN THE ORDER GIVEN, returns
 * their typed values, reports their notes, and owns their fail-open crash
 * arm. The Target deps are a lazily-built factory so a pr-gate-only
 * invocation never resolves the Target realm (src/target-config.ts) at all.
 *
 *   target-board          counts / in-flight exclusion / WIP / needs-qa PR /
 *                         dev-resume pick; its `laneDegraded` feeds the
 *                         scan-board call
 *   target-scan-boards    takes the lane-degraded accumulator
 *                         (`--target-lane-degraded 0|1` when run alone)
 *   target-risk-surface   the Target Manifest risk surface
 *   target-experiment     the experiment_target dispatch signals (#5829)
 *   target-pause          the per-Target operator pause flag (#6067)
 */

import { InvariantViolationError, TargetUnresolvedError } from "../../errors.ts";
import { listActiveTargets, type ResolvedTarget } from "../../target-registry.ts";
import { DEGRADE, type CollectorOutcome, type DegradedMarker } from "./collector.ts";
import type { TurnSnapshotGithub } from "./github-port.ts";
import type { TurnSnapshotHydra } from "./hydra-http.ts";
import type { PrRefsAvailability } from "./pr-gate-inputs.ts";
import {
  collectTargetExperiment,
  EXPERIMENT_PAUSE_PATH,
  targetExperimentFallbackSnapshot,
  TARGET_EXPERIMENT_COLLECTOR,
  type StatusResponse,
  type TargetExperimentSnapshot,
} from "./target-experiment.ts";
import { collectTargetPause, targetPauseFallbackSnapshot, TARGET_PAUSE_COLLECTOR, type TargetPauseSnapshot } from "./target-pause.ts";
import { collectTargetBoard, targetBoardFallbackSnapshot, TARGET_BOARD_COLLECTOR, type TargetBoardSnapshot } from "./target-board.ts";
import {
  collectTargetRiskSurface,
  TARGET_RISK_SURFACE_COLLECTOR,
  type TargetRiskSurfaceSnapshot,
} from "./target-risk-surface.ts";
import {
  collectTargetScanBoards,
  targetScanFallbackSnapshot,
  TARGET_SCAN_BOARDS_COLLECTOR,
  type TargetScanSnapshot,
} from "./target-scan-boards.ts";

export const TARGET_COLLECTORS: readonly string[] = [TARGET_BOARD_COLLECTOR, TARGET_SCAN_BOARDS_COLLECTOR, TARGET_RISK_SURFACE_COLLECTOR, TARGET_EXPERIMENT_COLLECTOR, TARGET_PAUSE_COLLECTOR];

/** What the Target collectors need — production values come from the CLI's factory. */
export interface TargetCliDeps {
  /** The `TurnSnapshotGithub` port built against the TARGET repo. */
  readonly github: TurnSnapshotGithub;
  readonly hydra: Pick<TurnSnapshotHydra, "get" | "targetBoardState">;
  /** The registry Target's id (#6067): scopes the pause reads to it. Absent only for a deps-less caller (tests). */
  readonly targetId?: string;
  /** The Target's registry workspace. */
  readonly workspace: () => string;
  /** The Target facts (print-target-facts.ts's `collectTargetFacts`). */
  readonly facts: () => unknown;
  /** The Target loop-status route read (#5829); may reject. Absent = the host is not wired (fail closed). */
  readonly experimentStatus?: () => Promise<StatusResponse>;
  /** Epoch milliseconds — the board collector's degraded-arm `deriveBoardState` clock. */
  readonly now: () => number;
  readonly prRefs?: PrRefsAvailability;
  readonly adrPresent?: (workspace: string) => boolean;
}

export interface TargetCliArgs {
  readonly ghListLimit: number;
  readonly targetLaneDegraded?: boolean;
}

export interface TargetCliIo {
  stderr(text: string): void;
}

/** Each Target collector's typed value (the JSON Turn Snapshot is built from these, ADR-0043 slice 6). */
interface TargetValues {
  targetBoard?: TargetBoardSnapshot;
  targetScan?: TargetScanSnapshot;
  targetRiskSurface?: TargetRiskSurfaceSnapshot;
  targetExperiment?: TargetExperimentSnapshot;
  targetPause?: TargetPauseSnapshot;
}

/** A run's output: the typed values and their degraded markers. */
export interface TargetCliOutput {
  readonly values: TargetValues;
  /** Every degraded field the run's collectors reported (a crash is one `collector-crashed` marker), attributed by collector. */
  readonly degraded: readonly (DegradedMarker & { readonly collector: string })[];
}

/** True for a Target-board family collector name. */
export function isTargetCollector(name: string): boolean {
  return TARGET_COLLECTORS.includes(name);
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Run one collector; a throw becomes a stderr note and the fallback snapshot. Its degraded markers go to `sink`. */
async function guarded<T>(
  name: string,
  io: TargetCliIo,
  run: () => Promise<CollectorOutcome<T>>,
  fallback: () => T,
  sink: (DegradedMarker & { readonly collector: string })[],
): Promise<T> {
  try {
    const outcome = await run();
    for (const note of outcome.notes) io.stderr(`${note}\n`);
    sink.push(...outcome.degraded.map((d) => ({ collector: name, ...d })));
    return outcome.value;
  } catch (err) {
    /* intentional: fail-open — the crash is reported as a stderr note via io.stderr, a collector-crashed marker, and the fallback renders */
    io.stderr(`target turn-snapshot ${name} collector crashed (${errMsg(err)}) — emitting its fail-closed fallback (issue #4932)\n`);
    sink.push({ collector: name, field: name, reason: DEGRADE.COLLECTOR_CRASHED });
    return fallback();
  }
}

/**
 * Run the given Target collectors in order. Never throws: an unwired deps
 * factory surfaces inside each collector's crash arm.
 */
export async function runTargetCollectors(
  names: readonly string[],
  args: TargetCliArgs,
  depsFactory: (() => TargetCliDeps) | undefined,
  io: TargetCliIo,
): Promise<TargetCliOutput> {
  let deps: TargetCliDeps | null = null;
  const getDeps = (): TargetCliDeps => {
    if (deps !== null) return deps;
    if (depsFactory === undefined) throw new InvariantViolationError("no Target deps wired into the turn-snapshot CLI");
    deps = depsFactory();
    return deps;
  };

  const values: TargetValues = {};
  const degraded: (DegradedMarker & { readonly collector: string })[] = [];
  for (const collector of names) {
    if (collector === TARGET_BOARD_COLLECTOR) {
      const s: TargetBoardSnapshot = await guarded(
        collector,
        io,
        () => {
          const d = getDeps();
          return collectTargetBoard({ github: d.github, hydra: d.hydra, now: d.now, ghListLimit: args.ghListLimit, prRefs: d.prRefs });
        },
        () => targetBoardFallbackSnapshot(DEGRADE.COLLECTOR_CRASHED),
        degraded,
      );
      values.targetBoard = s;
    } else if (collector === TARGET_SCAN_BOARDS_COLLECTOR) {
      const s: TargetScanSnapshot = await guarded(
        collector,
        io,
        () => {
          const d = getDeps();
          return collectTargetScanBoards({
            github: d.github,
            ghListLimit: args.ghListLimit,
            laneDegraded: args.targetLaneDegraded ?? false,
            workspace: d.workspace(),
            adrPresent: d.adrPresent,
          });
        },
        () => targetScanFallbackSnapshot(DEGRADE.COLLECTOR_CRASHED),
        degraded,
      );
      values.targetScan = s;
    } else if (collector === TARGET_RISK_SURFACE_COLLECTOR) {
      const s: TargetRiskSurfaceSnapshot = await guarded(
        collector,
        io,
        () => collectTargetRiskSurface({ facts: () => getDeps().facts() }),
        () => ({ manifest: { ok: false, reason: DEGRADE.COLLECTOR_CRASHED } }),
        degraded,
      );
      values.targetRiskSurface = s;
    } else if (collector === TARGET_EXPERIMENT_COLLECTOR) {
      const s: TargetExperimentSnapshot = await guarded(
        collector,
        io,
        () => {
          const d = getDeps();
          const readPause = () => d.hydra.get(d.targetId === undefined ? EXPERIMENT_PAUSE_PATH : `${EXPERIMENT_PAUSE_PATH}?target=${encodeURIComponent(d.targetId)}`);
          return collectTargetExperiment({ github: d.github, readPause, fetchStatus: d.experimentStatus, ghListLimit: args.ghListLimit });
        },
        () => targetExperimentFallbackSnapshot(),
        degraded,
      );
      values.targetExperiment = s;
    } else if (collector === TARGET_PAUSE_COLLECTOR) {
      const s: TargetPauseSnapshot = await guarded(
        collector,
        io,
        () => {
          const d = getDeps();
          return collectTargetPause({ ...(d.targetId === undefined ? {} : { targetId: d.targetId }), read: (path) => d.hydra.get(path) });
        },
        () => targetPauseFallbackSnapshot(),
        degraded,
      );
      values.targetPause = s;
    }
  }
  return { values, degraded };
}

// ---------------------------------------------------------------------------
// The fleet (ADR-0048 D1, #6066): every active Target, each its own collector run
// ---------------------------------------------------------------------------

/**
 * One Target the snapshot reads. `entry` is its registry row; `null` appears only
 * when the caller injects no fleet, for the one ambient Target its own deps read.
 */
export interface FleetTarget {
  readonly id: string;
  readonly entry: ResolvedTarget | null;
}

/**
 * The snapshot's fleet: exactly the registry entries whose lifecycle is `active`,
 * in registry-file order; empty when none is active, so no `_target` class has a
 * lane. Throws {@link TargetUnresolvedError} when the registry does not load: the
 * JSON run reports that as a degraded, empty fleet.
 */
export function resolveFleet(registryPath?: string): FleetTarget[] {
  const listed = listActiveTargets(registryPath);
  if (listed.ok === false) {
    throw new TargetUnresolvedError(`the Target Registry did not load (${listed.code}): ${listed.errors.join("; ")}`, listed.code);
  }
  return listed.targets.map((entry) => ({ id: entry.id, entry }));
}

/** Tag every stderr line with its Target, so a several-Target run's notes stay attributable. */
function prefixedIo(io: TargetCliIo, id: string): TargetCliIo {
  return { stderr: (text) => io.stderr(`target ${id}: ${text}`) };
}

/**
 * Run the given Target collectors once per fleet member, SEQUENTIALLY in fleet
 * order (deterministic notes and markers, no REST burst). Each member gets deps
 * built from its own entry only, so one Target's reads never reach another's.
 * With one member the run is the plain {@link runTargetCollectors} call (no
 * stderr prefix), which keeps the single-Target output byte-identical.
 */
export async function runTargetFleet(
  members: readonly FleetTarget[],
  names: readonly string[],
  argsFor: (index: number) => TargetCliArgs,
  depsFor: (member: FleetTarget) => (() => TargetCliDeps) | undefined,
  io: TargetCliIo,
): Promise<TargetCliOutput[]> {
  const outputs: TargetCliOutput[] = [];
  for (const [i, member] of members.entries()) {
    outputs.push(await runTargetCollectors(names, argsFor(i), depsFor(member), members.length > 1 ? prefixedIo(io, member.id) : io));
  }
  return outputs;
}
