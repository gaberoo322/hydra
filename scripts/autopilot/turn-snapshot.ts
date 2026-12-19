#!/usr/bin/env -S node --no-warnings --experimental-strip-types
/**
 * turn-snapshot.ts — the one-shot Turn Snapshot CLI (ADR-0043 Decisions 2 + 5).
 *
 * A thin shell over `src/autopilot/turn-snapshot/`: parse argv, build the
 * production deps (the `TurnSnapshotGithub` port over the GitHub CLI Adapter,
 * the wall clock, the HYDRA_ORCH_* windows), run the collectors, print the
 * result on stdout and their notes on stderr. It runs per turn under
 * `node --experimental-strip-types` (no build step, no service dependency —
 * the autopilot keeps deciding while the data plane is down).
 *
 *   node --no-warnings --experimental-strip-types scripts/autopilot/turn-snapshot.ts \
 *     [--format json] [--gh-list-limit N]
 *
 *   --format json          (the default) EVERY collector in one run, printed as
 *                          ONE JSON Turn Snapshot validated on emit — repaired
 *                          per field — against src/schemas/turn-snapshot.ts;
 *                          turn.sh stores it with turn_snapshot.py apply and
 *                          decide.py reads it through turn_snapshot.py
 *   --format values --collectors LIST
 *                          the named collectors' TYPED values as one JSON
 *                          object keyed by collector name (the golden-fixture
 *                          harnesses, and an operator inspecting one read):
 *     pr-gate              the in-flight PR + PR-gate collector
 *     orch-board           orch board counts + needs-triage items
 *     untriaged-orphans    the orphan backstop count
 *     needs-qa             the ordered needs-qa numbers
 *     picks                the grill / dev-ready picks, Candidate Exclusions,
 *                          merged-PR refusal and active_dev_orch; needs pr-gate
 *                          in the SAME run (it takes the in-flight sets in-process)
 *     <passthrough>        health, direction-drift, realm-share,
 *                          usage-eligibility, emergency-brake, class-stats,
 *                          allocation, scheduler, recommendations, slot-events;
 *                          a consecutive run of them reads concurrently
 *     <5B>                 scout, arch-cleanup-boards, hitl-grill,
 *                          retro, wayfinder-frontier, tickets; a consecutive
 *                          run of them reads concurrently
 *     target-board | target-scan-boards | target-risk-surface | target-experiment
 *                          the Target board family, against the Target
 *                          repo/workspace/manifest from src/target-config.ts
 *   --target-lane-degraded 0|1   target-scan-boards run alone: the lane accumulator
 *   --orch-board-degraded V  arch-cleanup-boards run alone: `1` = an earlier orch
 *                          board read failed; default 0
 *   --board-state-file PATH  picks run alone: the HEALTHY orch board-state body
 *                          (the glm_withheld source); omit it when that read degraded
 *   --gh-list-limit N      `gh … --limit` page size; default 100
 *   --all-degraded --reason TEXT
 *                          no collector runs: print the all-degraded Turn
 *                          Snapshot (json-snapshot.ts allDegradedTurnSnapshot,
 *                          validated on emit) with one `*` marker carrying
 *                          TEXT — turn.sh's fallback when the `--format json`
 *                          run failed, so even that turn plans on a
 *                          TS-produced document (issue #5083)
 *
 * In `--format json` the cross-collector accumulators (the orch-board degraded
 * flag, the healthy board-state body, the Target lane flag) are handed over in-process.
 *
 * FAIL-OPEN: the CLI never crashes the turn. A collector that throws is
 * reported as a stderr note and stands in as its fully-degraded fallback
 * value; exit 0. Only a usage error exits non-zero (2) — turn.sh then runs
 * `--all-degraded` instead.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectPrGate,
  prGateFallbackSnapshot,
  PR_GATE_COLLECTOR,
  type PrGateDeps,
  type PrGateSnapshot,
} from "../../src/autopilot/turn-snapshot/pr-gate.ts";
import { createTurnSnapshotGithub, REPO_DEFAULT_BRANCH, type GhTransport, type TurnSnapshotGithub } from "../../src/autopilot/turn-snapshot/github-port.ts";
import { collectPicks, picksFallbackSnapshot, PICKS_COLLECTOR, type PicksSnapshot } from "../../src/autopilot/turn-snapshot/picks.ts";
import { createTurnSnapshotHydra, type TurnSnapshotHydra } from "../../src/autopilot/turn-snapshot/hydra-http.ts";
import {
  collectNeedsQaNumbers,
  collectOrchBoard,
  collectUntriagedOrphans,
  NEEDS_QA_COLLECTOR,
  ORCH_BOARD_COLLECTOR,
  orchBoardFallbackSnapshot,
  UNTRIAGED_ORPHANS_COLLECTOR,
} from "../../src/autopilot/turn-snapshot/orch-board.ts";
import {
  isPassthroughCollector,
  PASSTHROUGH_COLLECTORS,
  runPassthroughCollectors,
  type PassthroughDeps,
} from "../../src/autopilot/turn-snapshot/passthrough.ts";
import { createQaVerdictRunner, createTurnSnapshotHost } from "../../src/autopilot/turn-snapshot/host-port.ts";
import { getTargetGithubRepo, getTargetName, getTargetWebUrl, getTargetWorkspace } from "../../src/target-config.ts";
import {
  isTargetCollector,
  resolveFleet,
  runTargetCollectors,
  runTargetFleet,
  TARGET_COLLECTORS,
  type FleetTarget,
  type TargetCliDeps,
  type TargetCliOutput,
} from "../../src/autopilot/turn-snapshot/target-cli.ts";
import { lookupTarget } from "../../src/target-registry.ts";
import { collectTargetFacts } from "../target/print-target-facts.ts";
import { parseTargetFlags, resolveCliTarget } from "../target/target-risk-surface.ts";
import { isRemainingCollector, REMAINING_COLLECTORS, runRemainingCollectors } from "../../src/autopilot/turn-snapshot/remaining.ts";
import { createTurnSnapshotRedis, type TurnSnapshotRedis } from "../../src/autopilot/turn-snapshot/redis-port.ts";
import { DEGRADE, type Classified, type DegradedMarker } from "../../src/autopilot/turn-snapshot/collector.ts";
import type { OrchBoardSnapshot } from "../../src/autopilot/turn-snapshot/orch-board.ts";
import {
  allDegradedTurnSnapshot,
  buildTurnSnapshot,
  type FleetTargetValues,
  serializeTurnSnapshot,
  type SnapshotDegraded,
  type TurnSnapshotValues,
} from "../../src/autopilot/turn-snapshot/json-snapshot.ts";
import { TARGET_BOARD_COLLECTOR } from "../../src/autopilot/turn-snapshot/target-board.ts";
import { fetchExperimentStatus, TARGET_EXPERIMENT_COLLECTOR } from "../../src/autopilot/turn-snapshot/target-experiment.ts";
import { TARGET_PAUSE_COLLECTOR } from "../../src/autopilot/turn-snapshot/target-pause.ts";
import { TARGET_RISK_SURFACE_COLLECTOR } from "../../src/autopilot/turn-snapshot/target-risk-surface.ts";
import { TARGET_SCAN_BOARDS_COLLECTOR } from "../../src/autopilot/turn-snapshot/target-scan-boards.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

export interface CliArgs {
  collectors: string[];
  format: string;
  ghListLimit: number;
  boardStateFile: string | null;
  /** arch-cleanup-boards run alone: the orch-board degraded flag going in (`1` = degraded). */
  orchBoardDegraded: string;
  /** target-scan-boards run alone: the lane-degraded accumulator from target-board. */
  targetLaneDegraded?: boolean;
  /** `--format json` only: the healthy board-state body handed from orch-board to picks in-process (null = degraded). */
  boardStateText?: string | null;
  /** `--all-degraded`: print the all-degraded document instead of running any collector (#5083). */
  allDegraded?: boolean;
  /** `--format values` only: the Target a Target collector reads (`--target <id>`); absent = the registry's single active Target. */
  target?: string;
  /** `--all-degraded`'s `--reason`: why the collector run failed (the `*` marker's reason). */
  reason?: string;
}

const KNOWN_COLLECTORS = new Set([
  PR_GATE_COLLECTOR,
  PICKS_COLLECTOR,
  ORCH_BOARD_COLLECTOR,
  UNTRIAGED_ORPHANS_COLLECTOR,
  NEEDS_QA_COLLECTOR,
  ...Object.keys(PASSTHROUGH_COLLECTORS),
  ...Object.keys(REMAINING_COLLECTORS),
  ...TARGET_COLLECTORS,
]);
const DEFAULT_GH_LIST_LIMIT = 100;

/** Parse argv; returns an error string on a usage error. */
export function parseArgs(argv: readonly string[]): CliArgs | { error: string } {
  const args: CliArgs = { collectors: [], format: "json", ghListLimit: DEFAULT_GH_LIST_LIMIT, boardStateFile: null, orchBoardDegraded: "0" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--all-degraded") {
      args.allDegraded = true;
      continue;
    }
    if (flag === "--target" && argv[i + 1] !== undefined) {
      // A Target id is a registry slug (parseTargetFlags's grammar); the seam validates it against the registry.
      args.target = argv[i + 1];
      i++;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) return { error: `missing value for ${flag}` };
    i++;
    if (flag === "--collectors") args.collectors = value.split(",").filter(Boolean);
    else if (flag === "--format") args.format = value;
    else if (flag === "--gh-list-limit") {
      if (!/^[1-9]\d*$/.test(value)) return { error: `--gh-list-limit must be a positive integer, got '${value}'` };
      args.ghListLimit = Number(value);
    } else if (flag === "--board-state-file") args.boardStateFile = value;
    else if (flag === "--orch-board-degraded") args.orchBoardDegraded = value;
    else if (flag === "--target-lane-degraded") {
      if (value !== "0" && value !== "1") return { error: `--target-lane-degraded must be 0 or 1, got '${value}'` };
      args.targetLaneDegraded = value === "1";
    } else if (flag === "--reason") args.reason = value;
    else return { error: `unknown flag ${flag}` };
  }
  if (args.allDegraded === true || args.reason !== undefined) {
    // --all-degraded runs no collector: --reason is its only (required) flag.
    if (args.allDegraded !== true) return { error: "--reason belongs to --all-degraded" };
    if (args.reason === undefined || args.reason.trim() === "") return { error: "--all-degraded needs --reason <text> (why the collector run failed)" };
    if (argv.length !== 3) return { error: "--all-degraded takes only --reason" };
    return args;
  }
  if (args.format === "json") {
    // The JSON Turn Snapshot (ADR-0043 Decision 5) is EVERY collector, in one run.
    if (args.collectors.length > 0) return { error: "--format json runs every collector; drop --collectors (or use --format values)" };
    if (args.boardStateFile !== null) return { error: "--format json hands accumulators over in-process; drop --board-state-file" };
    if (args.target !== undefined) return { error: "--format json reads every active Target; drop --target (or use --format values)" };
    return args;
  }
  if (args.format !== "values") return { error: `unsupported --format ${args.format} (json | values); the kv wire was retired (issue #4934)` };
  if (args.collectors.length === 0) return { error: "--format values needs --collectors" };
  if (args.target !== undefined && !args.collectors.some(isTargetCollector)) return { error: "--target names the Target a Target collector reads; none was requested" };
  const unknown = args.collectors.filter((c) => !KNOWN_COLLECTORS.has(c));
  if (unknown.length > 0) return { error: `unknown collector(s): ${unknown.join(",")}` };
  if (args.collectors.includes(PICKS_COLLECTOR) && !args.collectors.includes(PR_GATE_COLLECTOR)) {
    return { error: `${PICKS_COLLECTOR} needs ${PR_GATE_COLLECTOR} in the same run (it takes the in-flight sets in-process)` };
  }
  return args;
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Read a text file (`--board-state-file`); absent → the file reads as unavailable. */
  readFile?(path: string): string;
}

/** Everything the CLI needs besides argv — production values come from {@link productionDeps}. */
export type CliDeps = Omit<PrGateDeps, "ghListLimit" | "github"> & {
  /** The FULL orch port: pr-gate reads only its `PrGateGithub` subset (pr-gate.ts), the other slices the rest. */
  readonly github: TurnSnapshotGithub;
  /** The hydra HTTP client (orch-board's board-state read, picks' design-concept probe). Defaults to the production client. */
  readonly hydra?: TurnSnapshotHydra;
  /** The passthrough collectors' non-HTTP deps (slice 5); absent → those collectors are a usage error. */
  readonly passthrough?: Omit<PassthroughDeps, "hydra">;
  /** The slice-5B collectors' non-gh/HTTP deps (#4933); absent → those collectors are a usage error. */
  readonly remaining?: {
    readonly redis: TurnSnapshotRedis;
  };
  /**
   * The Target-board family's deps (slice 4), built lazily — only a Target collector resolves the Target realm.
   * Given the Target to read; `undefined` = the ambient env-chain Target (a deps-less caller).
   */
  readonly target?: (target?: FleetTarget) => TargetCliDeps;
  /**
   * `--format json`: the active Targets to iterate (ADR-0048 D1, #6066). Absent = one ambient Target and the
   * document carries no `targets` field (a deps-less caller).
   */
  readonly fleet?: () => readonly FleetTarget[];
  /** `--format values`: resolve the one Target a manual run reads (the seam's manual-run rule); absent = ambient. */
  readonly manualTarget?: (id: string | undefined) => { ok: true; target: FleetTarget } | { ok: false; errors: readonly string[] };
};

/** The slice-1/3 block: pr-gate, then picks fed pr-gate's in-flight sets in-process. */
async function runPrGateAndPicks(
  args: CliArgs,
  deps: CliDeps,
  io: CliIo,
): Promise<{ prGate: PrGateSnapshot; picks: PicksSnapshot | null; degraded: SnapshotDegraded[] }> {
  const wantPrGate = args.collectors.includes(PR_GATE_COLLECTOR);
  const wantPicks = args.collectors.includes(PICKS_COLLECTOR);

  const degraded: SnapshotDegraded[] = [];
  let prGate: PrGateSnapshot = prGateFallbackSnapshot(DEGRADE.NOT_REQUESTED);
  if (wantPrGate) {
    try {
      const outcome = await collectPrGate({ ...deps, ghListLimit: args.ghListLimit });
      for (const note of outcome.notes) io.stderr(`${note}\n`);
      degraded.push(...outcome.degraded.map((d) => ({ collector: PR_GATE_COLLECTOR, ...d })));
      prGate = outcome.value;
    } catch (err) {
      /* intentional: fail-open — the crash is reported as a stderr note via io.stderr and the fallback stands in */
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`orch turn-snapshot pr-gate collector crashed (${msg}) — emitting the fail-open PR-gate fallback (issue #4929)\n`);
      prGate = prGateFallbackSnapshot("collector-crashed");
      degraded.push({ collector: PR_GATE_COLLECTOR, field: PR_GATE_COLLECTOR, reason: "collector-crashed" });
    }
  }

  let picks: PicksSnapshot | null = null;
  if (wantPicks) {
    try {
      const outcome = await collectPicks({
        github: deps.github,
        hydra: deps.hydra ?? createTurnSnapshotHydra(),
        now: deps.now,
        ghListLimit: args.ghListLimit,
        inflight: prGate.inflight,
        boardState: args.boardStateText !== undefined ? args.boardStateText : readBoardState(args.boardStateFile, io),
      });
      for (const note of outcome.notes) io.stderr(`${note}\n`);
      degraded.push(...outcome.degraded.map((d) => ({ collector: PICKS_COLLECTOR, ...d })));
      picks = outcome.value;
    } catch (err) {
      /* intentional: fail-open — the crash is reported as a stderr note via io.stderr and the fallback stands in */
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`orch turn-snapshot picks collector crashed (${msg}) — emitting the fail-open picks fallback; orch lane flagged degraded (issue #4931)\n`);
      picks = picksFallbackSnapshot();
      degraded.push({ collector: PICKS_COLLECTOR, field: PICKS_COLLECTOR, reason: "collector-crashed" });
    }
  }

  return { prGate, picks, degraded };
}

/** A slice-2 collector's typed value. */
type Slice2Value = OrchBoardSnapshot | Classified<number> | Classified<readonly number[]>;

/** One slice-2 collector; a throw becomes a stderr note plus that collector's fully-degraded fallback. */
async function runSlice2Collector(
  name: string,
  deps: CliDeps,
  ghListLimit: number,
  io: CliIo,
): Promise<{ value: Slice2Value; degraded: SnapshotDegraded[] }> {
  const crashed = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`orch turn-snapshot ${name} collector crashed (${msg}) — emitting the fail-open ${name} fallback (issue #4930)\n`);
  };
  const emitNotes = (notes: readonly string[]) => {
    for (const note of notes) io.stderr(`${note}\n`);
  };
  const tag = (ds: readonly DegradedMarker[]): SnapshotDegraded[] => ds.map((d) => ({ collector: name, ...d }));
  const crashMarker: SnapshotDegraded[] = [{ collector: name, field: name, reason: "collector-crashed" }];
  if (name === ORCH_BOARD_COLLECTOR) {
    let snapshot = orchBoardFallbackSnapshot("collector-crashed");
    let degraded = crashMarker;
    try {
      const outcome = await collectOrchBoard({ github: deps.github, hydra: deps.hydra ?? createTurnSnapshotHydra(), now: deps.now, ghListLimit });
      emitNotes(outcome.notes);
      snapshot = outcome.value;
      degraded = tag(outcome.degraded);
    } catch (err) {
      /* intentional: fail-open — crashed() reports it as a stderr note via io.stderr and the fallback stands in */
      crashed(err);
    }
    return { value: snapshot, degraded };
  }
  if (name === UNTRIAGED_ORPHANS_COLLECTOR) {
    try {
      const outcome = await collectUntriagedOrphans({ github: deps.github, ghListLimit });
      emitNotes(outcome.notes);
      return { value: outcome.value, degraded: tag(outcome.degraded) };
    } catch (err) {
      /* intentional: fail-open — crashed() reports it as a stderr note via io.stderr and the fallback stands in */
      crashed(err);
      const value: Classified<number> = { ok: false, reason: "collector-crashed" };
      return { value, degraded: crashMarker };
    }
  }
  try {
    const outcome = await collectNeedsQaNumbers({ github: deps.github, ghListLimit });
    emitNotes(outcome.notes);
    return { value: outcome.value, degraded: tag(outcome.degraded) };
  } catch (err) {
    /* intentional: fail-open — crashed() reports it as a stderr note via io.stderr and the fallback stands in */
    crashed(err);
    const value: Classified<readonly number[]> = { ok: false, reason: "collector-crashed" };
    return { value, degraded: crashMarker };
  }
}

/** Run the CLI. Returns the exit code; never throws. */
export async function main(argv: readonly string[], deps: CliDeps, io: CliIo): Promise<number> {
  const args = parseArgs(argv);
  if ("error" in args) {
    io.stderr(`turn-snapshot: ${args.error}\n`);
    return 2;
  }
  if (args.allDegraded === true) {
    // turn.sh's fallback (#5083): the all-degraded document, validated on emit like every snapshot.
    const out = serializeTurnSnapshot({ doc: allDegradedTurnSnapshot(new Date(deps.now()).toISOString(), args.reason as string), rawBlobs: {} });
    if (out.note !== null) io.stderr(`${out.note}\n`);
    io.stdout(out.text);
    return 0;
  }
  const passthroughNames = args.collectors.filter(isPassthroughCollector);
  if (passthroughNames.length > 0 && deps.passthrough === undefined) {
    io.stderr("turn-snapshot: passthrough collectors need passthrough deps\n");
    return 2;
  }
  if (args.format === "json") return runJsonSnapshot(args, deps, io);
  if (args.collectors.some(isRemainingCollector) && deps.remaining === undefined) {
    io.stderr("turn-snapshot: slice-5B collectors need remaining deps\n");
    return 2;
  }
  const values: Record<string, unknown> = {};
  let prGateBlockDone = false;
  // The Target realm resolves at most once per run, and only if a Target collector asked for it.
  let manual: FleetTarget | undefined;
  if (args.collectors.some(isTargetCollector) && deps.manualTarget !== undefined) {
    const picked = deps.manualTarget(args.target);
    if (picked.ok === false) {
      io.stderr(`turn-snapshot: ${picked.errors.join("; ")}\n`);
      return 2;
    }
    manual = picked.target;
  }
  let targetCache: TargetCliDeps | null = null;
  const targetFactory = deps.target;
  const targetDeps = targetFactory === undefined ? undefined : () => (targetCache ??= targetFactory(manual));
  for (let i = 0; i < args.collectors.length; i++) {
    const name = args.collectors[i] as string;
    if (isPassthroughCollector(name)) {
      // A consecutive run of passthrough collectors reads concurrently (slice 5).
      const run: string[] = [name];
      while (i + 1 < args.collectors.length && isPassthroughCollector(args.collectors[i + 1] as string)) run.push(args.collectors[++i] as string);
      const out = await runPassthroughCollectors(run, { ...(deps.passthrough as Omit<PassthroughDeps, "hydra">), hydra: deps.hydra ?? createTurnSnapshotHydra() });
      for (const note of out.notes) io.stderr(`${note}\n`);
      Object.assign(values, out.values);
    } else if (isRemainingCollector(name)) {
      // A consecutive run of slice-5B collectors reads concurrently; the Redis connection is closed after it.
      const run: string[] = [name];
      while (i + 1 < args.collectors.length && isRemainingCollector(args.collectors[i + 1] as string)) run.push(args.collectors[++i] as string);
      const remaining = deps.remaining as NonNullable<CliDeps["remaining"]>;
      const out = await runRemainingCollectors(run, {
        github: deps.github,
        hydra: deps.hydra ?? createTurnSnapshotHydra(),
        redis: remaining.redis,
          now: deps.now,
        ghListLimit: args.ghListLimit,
        orchBoardDegraded: args.orchBoardDegraded,
      });
      for (const note of out.notes) io.stderr(`${note}\n`);
      Object.assign(values, out.values);
    } else if (isTargetCollector(name)) {
      // A consecutive run of Target collectors (slice 4) runs in the order given, against the Target realm.
      const run: string[] = [name];
      while (i + 1 < args.collectors.length && isTargetCollector(args.collectors[i + 1] as string)) run.push(args.collectors[++i] as string);
      const t = await runTargetCollectors(run, args, targetDeps, io);
      if (t.values.targetBoard !== undefined) values[TARGET_BOARD_COLLECTOR] = t.values.targetBoard;
      if (t.values.targetScan !== undefined) values[TARGET_SCAN_BOARDS_COLLECTOR] = t.values.targetScan;
      if (t.values.targetRiskSurface !== undefined) values[TARGET_RISK_SURFACE_COLLECTOR] = t.values.targetRiskSurface;
      if (t.values.targetExperiment !== undefined) values[TARGET_EXPERIMENT_COLLECTOR] = t.values.targetExperiment;
      if (t.values.targetPause !== undefined) values[TARGET_PAUSE_COLLECTOR] = t.values.targetPause;
    } else if (name === PR_GATE_COLLECTOR || name === PICKS_COLLECTOR) {
      if (prGateBlockDone) continue;
      prGateBlockDone = true;
      const g = await runPrGateAndPicks(args, deps, io);
      if (args.collectors.includes(PR_GATE_COLLECTOR)) values[PR_GATE_COLLECTOR] = g.prGate;
      if (g.picks !== null) values[PICKS_COLLECTOR] = g.picks;
    } else {
      values[name] = (await runSlice2Collector(name, deps, args.ghListLimit, io)).value;
    }
  }
  io.stdout(`${JSON.stringify(values)}\n`);
  return 0;
}

/**
 * `--format json` (ADR-0043 Decision 5, #4934): run EVERY collector, handing
 * the cross-collector accumulators over in-process (the orch-board degraded
 * flag, the healthy board-state body, the Target lane flag), build the JSON Turn Snapshot from the typed values, validate it on
 * emit and print it. Never throws; an invalid field is repaired with a marker
 * plus a stderr note, exit 0.
 */
async function runJsonSnapshot(args: CliArgs, deps: CliDeps, io: CliIo): Promise<number> {
  if (deps.passthrough === undefined || deps.remaining === undefined) {
    io.stderr("turn-snapshot: --format json needs the passthrough and remaining deps\n");
    return 2;
  }
  const hydra = deps.hydra ?? createTurnSnapshotHydra();
  const passthroughDeps = { ...deps.passthrough, hydra };
  const degraded: SnapshotDegraded[] = [];
  const note = (notes: readonly string[]) => {
    for (const n of notes) io.stderr(`${n}\n`);
  };
  // The fleet (ADR-0048 D1, #6066): each active Target runs its own collectors against its own deps. Without a
  // fleet dep there is one ambient Target and the document carries no `targets` field.
  const members: readonly FleetTarget[] = deps.fleet === undefined ? [{ id: "", entry: null }] : deps.fleet();
  const targetFactory = deps.target;
  const depsCache = new Map<FleetTarget, TargetCliDeps>();
  const targetDeps = (m: FleetTarget) =>
    targetFactory === undefined
      ? undefined
      : () => {
          let d = depsCache.get(m);
          if (d === undefined) {
            d = targetFactory(deps.fleet === undefined ? undefined : m);
            depsCache.set(m, d);
          }
          return d;
        };
  // A Target's markers go to its own list; the top-level list carries them only when it is the single Target (the legacy projection).
  const memberDegraded: SnapshotDegraded[][] = members.map(() => []);
  const route = (outs: readonly { readonly degraded: readonly SnapshotDegraded[] }[]) => {
    outs.forEach((o, i) => memberDegraded[i]?.push(...o.degraded));
    if (members.length === 1) degraded.push(...(outs[0]?.degraded ?? []));
  };

  // 1. health + direction drift
  const head = await runPassthroughCollectors(["health", "direction-drift"], passthroughDeps);
  note(head.notes);
  degraded.push(...head.degraded);
  // 2. orch board — seeds the #4130 accumulator and the healthy board-state body
  const orch = await runSlice2Collector(ORCH_BOARD_COLLECTOR, deps, args.ghListLimit, io);
  degraded.push(...orch.degraded);
  const orchBoard = orch.value as OrchBoardSnapshot;
  let orchBoardDegraded = orchBoard.orchBoardDegraded;
  // 3. Target board — the Target lane accumulator
  const tbs = await runTargetFleet(members, [TARGET_BOARD_COLLECTOR], () => args, targetDeps, io);
  route(tbs);
  // 4. untriaged orphans + needs-qa numbers
  const orphans = await runSlice2Collector(UNTRIAGED_ORPHANS_COLLECTOR, deps, args.ghListLimit, io);
  const needsQa = await runSlice2Collector(NEEDS_QA_COLLECTOR, deps, args.ghListLimit, io);
  degraded.push(...orphans.degraded, ...needsQa.degraded);
  // 5. PR gate + picks, fed the healthy board-state body (null = degraded: no glm_withheld refusal)
  const gate = await runPrGateAndPicks(
    { ...args, collectors: [PR_GATE_COLLECTOR, PICKS_COLLECTOR], boardStateText: orchBoard.boardState === null ? null : JSON.stringify(orchBoard.boardState) },
    deps,
    io,
  );
  degraded.push(...gate.degraded);
  const picks = gate.picks ?? picksFallbackSnapshot();
  if (picks.boardDegraded) orchBoardDegraded = true;
  // 6. Redis queues, scout, arch/cleanup/skill-prune boards, hitl-grill, retro, wayfinder, tickets
  const remaining = deps.remaining;
  const rest = await runRemainingCollectors(
    ["scout", "arch-cleanup-boards", "hitl-grill", "retro", "wayfinder-frontier", "tickets"],
    {
      github: deps.github,
      hydra,
      redis: remaining.redis,
      now: deps.now,
      ghListLimit: args.ghListLimit,
      orchBoardDegraded: orchBoardDegraded ? "1" : "0",
    },
  );
  note(rest.notes);
  degraded.push(...rest.degraded);
  const rv = rest.values as Required<typeof rest.values>;
  // 7. Target scan boards + risk surface, fed the lane accumulator
  const boardOf = (i: number) => (tbs[i] as (typeof tbs)[number]).values.targetBoard as NonNullable<TargetCliOutput["values"]["targetBoard"]>;
  const tss = await runTargetFleet(
    members,
    [TARGET_SCAN_BOARDS_COLLECTOR, TARGET_RISK_SURFACE_COLLECTOR, TARGET_EXPERIMENT_COLLECTOR, TARGET_PAUSE_COLLECTOR],
    (i) => ({ ...args, targetLaneDegraded: boardOf(i).laneDegraded }),
    targetDeps,
    io,
  );
  route(tss);
  // The legacy flat projection reads the first member (the only one when the fleet has one Target).
  const targetBoard = boardOf(0);
  const ts = tss[0] as (typeof tss)[number];
  const fleetValues: FleetTargetValues[] = members.map((m, i) => ({
    id: m.id,
    targetBoard: boardOf(i),
    targetScan: (tss[i] as (typeof tss)[number]).values.targetScan as NonNullable<TargetCliOutput["values"]["targetScan"]>,
    targetRiskSurface: (tss[i] as (typeof tss)[number]).values.targetRiskSurface as NonNullable<TargetCliOutput["values"]["targetRiskSurface"]>,
    targetExperiment: (tss[i] as (typeof tss)[number]).values.targetExperiment,
    // #6067: an absent pause value (collector never ran) reads as paused, the fail-closed side.
    paused: (tss[i] as (typeof tss)[number]).values.targetPause?.paused ?? true,
    degraded: memberDegraded[i] as SnapshotDegraded[],
  }));
  // 8. the data-plane passthroughs
  const tail = await runPassthroughCollectors(
    ["realm-share", "usage-eligibility", "emergency-brake", "class-stats", "allocation", "scheduler", "recommendations", "slot-events"],
    passthroughDeps,
  );
  note(tail.notes);
  degraded.push(...tail.degraded);
  const pv = { ...head.values, ...tail.values } as Required<typeof head.values>;

  const values: TurnSnapshotValues = {
    health: pv.health,
    directionDrift: pv["direction-drift"],
    orchBoard,
    targetBoard,
    untriagedOrphans: orphans.value as Classified<number>,
    needsQaNumbers: needsQa.value as Classified<readonly number[]>,
    prGate: gate.prGate,
    picks,
    scout: rv.scout,
    archBoards: rv["arch-cleanup-boards"],
    hitlGrill: rv["hitl-grill"],
    targetScan: ts.values.targetScan as NonNullable<typeof ts.values.targetScan>,
    targetRiskSurface: ts.values.targetRiskSurface as NonNullable<typeof ts.values.targetRiskSurface>,
    targetExperiment: ts.values.targetExperiment,
    retro: rv.retro,
    wayfinder: rv["wayfinder-frontier"],
    tickets: rv.tickets,
    realmShare: pv["realm-share"],
    usageEligibility: pv["usage-eligibility"],
    emergencyBrake: pv["emergency-brake"],
    classStats: pv["class-stats"],
    allocation: pv.allocation,
    scheduler: pv.scheduler,
    recommendations: pv.recommendations,
    slotEvents: pv["slot-events"],
  };
  const out = serializeTurnSnapshot(buildTurnSnapshot(values, { nowMs: deps.now(), degraded, ...(deps.fleet === undefined ? {} : { fleet: fleetValues }) }));
  if (out.note !== null) io.stderr(`${out.note}\n`);
  io.stdout(out.text);
  return 0;
}

/** The `--board-state-file` body, or `null` (degraded: no glm_withheld pin refusal) when absent/unreadable. */
function readBoardState(path: string | null, io: CliIo): string | null {
  if (path === null) return null;
  try {
    if (io.readFile === undefined) throw new Error("no file reader");
    return io.readFile(path).replace(/\n+$/, "");
  } catch (err) {
    /* intentional: reported as a stderr note via io.stderr; a missing board-state is the degraded (fail-open) read */
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`orch turn-snapshot could not read the board-state file (${msg}) — GLM-withheld set empty this pass (issue #4931)\n`);
    return null;
  }
}

/** The production deps: the real gh port, wall clock, real sleep, HYDRA_ORCH_* windows. */
export function productionDeps(): CliDeps {
  const hydra = createTurnSnapshotHydra();
  return {
    github: createTurnSnapshotGithub(),
    host: createQaVerdictRunner(),
    hydra,
    now: () => Date.now(),
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0)),
    env: {
      uncheckedGraceSeconds: process.env.HYDRA_ORCH_PR_UNCHECKED_GRACE_SECONDS,
      glmRedQuiescenceSeconds: process.env.HYDRA_ORCH_GLM_RED_QUIESCENCE_SECONDS,
      unknownRepollDelaySeconds: process.env.HYDRA_ORCH_UNKNOWN_REPOLL_DELAY_SECONDS,
      devResumeNoprQuiescenceSeconds: process.env.HYDRA_ORCH_DEV_RESUME_NOPR_QUIESCENCE_SECONDS,
    },
    passthrough: {
      host: createTurnSnapshotHost(),
      env: {
        HOME: process.env.HOME,
        HYDRA_CONFIG_PATH: process.env.HYDRA_CONFIG_PATH,
        HYDRA_TARGET_REPO: process.env.HYDRA_TARGET_REPO,
        HYDRA_AUTOPILOT_SLOT_EVENTS_LAST_ID: process.env.HYDRA_AUTOPILOT_SLOT_EVENTS_LAST_ID,
        HYDRA_AUTOPILOT_SLOT_EVENTS_COUNT: process.env.HYDRA_AUTOPILOT_SLOT_EVENTS_COUNT,
      },
      taxonomyPath: join(dirname(fileURLToPath(import.meta.url)), "classes.json"),
      targetWorkspace: quietTargetWorkspace,
    },
    remaining: {
      redis: createTurnSnapshotRedis(),
    },
    target: (target) => productionTargetDeps({ hydra, target }),
    fleet: () => resolveFleet(quietTargetName),
    manualTarget: productionManualTarget,
  };
}

/**
 * Run a Target realm read with its console diagnostics muted (target-config's
 * one-time "env var unset" warnings, loadManifest's manifest errors): the strangled bash resolved these facts through
 * `print-target-facts.ts 2>/dev/null`, so the turn's stderr never carried
 * them (ADR-0043 D4 — same stderr-note set).
 */
function quietTargetConfig<T>(read: () => T): T {
  const warn = console.warn;
  const error = console.error;
  console.warn = () => {};
  // loadManifest (src/target/manifest.ts) reports a missing/malformed manifest
  // via console.error; the outcome itself still renders as ok:false.
  console.error = () => {};
  try {
    return read();
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

/**
 * The Target realm (ADR-0002 / ADR-0026): the repo + workspace resolve
 * through src/target-config.ts (HYDRA_TARGET_REPO still overrides the
 * workspace), the manifest through
 * print-target-facts.ts's `collectTargetFacts` — imported, never shelled to.
 * The board-state read goes through the ONE unified hydra client.
 */
export function productionTargetDeps(opts: { transport?: GhTransport; hydra?: TurnSnapshotHydra; target?: FleetTarget } = {}): TargetCliDeps {
  const entry = opts.target?.entry ?? null;
  const baseHydra = opts.hydra ?? createTurnSnapshotHydra();
  if (entry !== null) {
    // A registry Target (ADR-0048 D1): every read comes from ITS entry, never the ambient env chain.
    return {
      github: createTurnSnapshotGithub({ repo: entry.repo, protectedBranch: REPO_DEFAULT_BRANCH, transport: opts.transport }),
      // The healthy board-state read names the Target, so two active Targets never share one board.
      hydra: { get: (path, o) => baseHydra.get(path, o), targetBoardState: () => baseHydra.targetBoardState(entry.id) },
      targetId: entry.id,
      workspace: () => entry.workspace,
      facts: () => quietTargetConfig(() => collectTargetFacts({ targetId: entry.id })),
      // No webUrl = no status read to make: the collector fails closed on the absent reader.
      ...(entry.webUrl === undefined ? {} : { experimentStatus: () => fetchExperimentStatus(entry.webUrl as string) }),
      now: () => Date.now(),
    };
  }
  // The one transitional env-chain Target (#6074 retires it); HYDRA_TARGET_REPO overrides its workspace only.
  return {
    github: createTurnSnapshotGithub({
      repo: quietTargetConfig(getTargetGithubRepo),
      protectedBranch: REPO_DEFAULT_BRANCH,
      transport: opts.transport,
    }),
    hydra: baseHydra,
    workspace: () => process.env.HYDRA_TARGET_REPO || quietTargetConfig(getTargetWorkspace),
    facts: () => quietTargetConfig(() => collectTargetFacts({ envFallback: true })),
    experimentStatus: () => fetchExperimentStatus(quietTargetConfig(getTargetWebUrl)),
    now: () => Date.now(),
  };
}

/** The env-chain Target's name with target-config's one-time unset warning muted (same stderr set as the other Target reads). */
function quietTargetName(): string {
  return quietTargetConfig(getTargetName);
}

/**
 * `--format values`'s Target (the seam's manual-run rule, ADR-0048 D7): `--target <id>` is validated against the
 * registry; with none, the single active Target; several active abort listing every id.
 */
function productionManualTarget(id: string | undefined): { ok: true; target: FleetTarget } | { ok: false; errors: readonly string[] } {
  const flags = parseTargetFlags(id === undefined ? [] : ["--target", id]);
  const picked = resolveCliTarget({ targetId: flags.targetId ?? undefined });
  if (picked.ok === false) return { ok: false, errors: picked.errors };
  if (picked.selector.targetId !== undefined) {
    const found = lookupTarget(picked.selector.targetId);
    if (found.ok === true) return { ok: true, target: { id: found.target.id, entry: found.target } };
    return { ok: false, errors: found.errors };
  }
  return { ok: true, target: { id: quietTargetName(), entry: null } };
}

/**
 * The Target workspace from src/target-config.ts with its one-time
 * "HYDRA_PROJECT_WORKSPACE is unset" warning dropped — the bash read it via
 * print-target-facts.ts with `2>/dev/null`, so the stderr-note set stays the same.
 */
function quietTargetWorkspace(): string {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return getTargetWorkspace();
  } finally {
    console.warn = warn;
  }
}

if (isEntrypoint(import.meta.url)) {
  const out: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => process.stderr.write(t),
    readFile: (p) => readFileSync(p, "utf-8"),
  };
  const code = await main(process.argv.slice(2), productionDeps(), io);
  // Flush stdout, then exit hard: the gh seam's rate-limit gate may hold a
  // lazily-opened Redis handle that would otherwise keep the process alive.
  process.stdout.write(out.join(""), () => process.exit(code));
}
