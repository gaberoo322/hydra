/**
 * Decide test harness: a valid Run Ledger in, the parsed decide() Plan out.
 *
 * The state a decide test starts from is the Run Ledger's own seed
 * (`run_ledger.py seed`, the path bootstrap.sh takes), so a field the ledger
 * gains or drops reaches every adopting test without a hand edit. The set of
 * names an override may use is read from `run_ledger.py fields`, never spelled
 * here. `ledgerState(overrides)` clones the seeded document and applies the
 * overrides; a name the ledger does not declare throws before any spawn.
 * The seed and the field list are memoised per process (once per test file).
 *
 * Override semantics: a top-level override REPLACES the whole field (a partial
 * `slots` map means the other slots are absent); `limits.*` names may be passed
 * flattened and merge into `limits`; `undefined` deletes the key so a test can
 * pin absence; `signals` is the one non-ledger alias, lifted into the Turn
 * Snapshot by `withTurnSnapshot`.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withTurnSnapshot } from "./turn-snapshot-state.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AUTOPILOT = join(REPO_ROOT, "scripts", "autopilot");
const LEDGER = join(AUTOPILOT, "run_ledger.py");
export const DECIDE = join(AUTOPILOT, "decide.py");
const GOLDEN = join(REPO_ROOT, "test", "fixtures", "run-ledger", "heredoc-default.json");

// Seed limits. Dispatch-selection cases pin small hand-picked `turn` values, so
// the periodic context_compaction restart is off (0); the dedicated suite opts
// back in with the `context_compaction_turns` override. `quota_week_max_pts`
// MUST be 0: a non-zero value opts decide into the weekly quota cap.
const SEED_LIMITS: Record<string, unknown> = {
  token_budget: 2_000_000,
  wall_clock_max_sec: 28_800,
  idle_drain_turns: 5,
  context_compaction_turns: 0,
  quota_week_max_pts: 0,
  scope: "all",
  subagent_max_tokens: 400_000,
  subagent_hard_max_tokens: 800_000,
  unattended: true,
  daily_spend_cap_usd: 0,
};

// A declared but UNSEEDED ledger field (the seed cannot supply it): the resolved
// Target Manifest risk surface. Unresolved trips wire_or_retire_target's
// fail-closed withhold gate, so every case starts from a RESOLVED fixture.
const RESOLVED_TARGET_RISK_SURFACE = {
  ok: true,
  appSubdir: "web",
  surface: ["src/lib/execution/", "src/bin/"],
  surfaceRepoRelative: ["web/src/lib/execution/", "web/src/bin/"],
};

export type LedgerOverrides = Record<string, any>;

export interface Tmp { dir: string; state: string; cands: string; events: string }

interface Seeded {
  doc: Record<string, any>;
  fields: Set<string>;
  limitFields: Set<string>;
}

let seeded: Seeded | undefined;

function ledgerCli(args: string[]): string {
  const r = spawnSync("python3", [LEDGER, ...args], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "" } });
  if (r.status !== 0) throw new Error(`decide-harness: run_ledger.py ${args[0]} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

function loadSeed(): Seeded {
  if (seeded) return seeded;
  const golden = JSON.parse(readFileSync(GOLDEN, "utf-8"));
  const dir = mkdtempSync(join(tmpdir(), "decide-harness-"));
  try {
    const path = join(dir, "state.json");
    const args = [`now=${Math.floor(Date.now() / 1000)}`, `pid=${golden.pid}`, `run_id=${JSON.stringify(golden.run_id)}`];
    for (const [k, v] of Object.entries(SEED_LIMITS)) args.push(`${k}=${JSON.stringify(v)}`);
    ledgerCli(["seed", path, ...args]);
    const declared = JSON.parse(ledgerCli(["fields"]));
    seeded = {
      doc: JSON.parse(readFileSync(path, "utf-8")),
      fields: new Set<string>(declared.fields),
      limitFields: new Set<string>(declared.limits),
    };
    return seeded;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A fresh seeded ledger with `overrides` applied. An undeclared name throws. */
export function ledgerState(overrides: LedgerOverrides = {}): any {
  const s = loadSeed();
  const state: Record<string, any> = {
    target_risk_surface: structuredClone(RESOLVED_TARGET_RISK_SURFACE),
    ...structuredClone(s.doc),
  };
  // Re-stamped per call so wall-clock arms measure from "now".
  state.started_epoch = Math.floor(Date.now() / 1000);
  for (const [key, value] of Object.entries(overrides)) {
    const declaredTop = key === "signals" || s.fields.has(key);
    if (!declaredTop && !s.limitFields.has(key)) {
      throw new Error(
        `decide-harness: override "${key}" is not a Run Ledger field or limit; declared: ` +
          `${[...s.fields, ...s.limitFields, "signals"].join(", ")}`,
      );
    }
    if (declaredTop) {
      if (value === undefined) delete state[key];
      else state[key] = value;
    } else if (value !== undefined) state.limits[key] = value;
  }
  return state;
}

export function makeTmp(): Tmp {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-decide-test-"));
  return {
    dir,
    state: join(dir, "state.json"),
    cands: join(dir, "candidates.json"),
    events: join(dir, "events.json"),
  };
}

/** Write the three JSON inputs `decide` reads. */
export function writeDecideInputs(t: Tmp, state: any, candidates: any = null, events: any[] = []): void {
  writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
  writeFileSync(t.cands, JSON.stringify(candidates));
  writeFileSync(t.events, JSON.stringify(events));
}

export interface DecideRunOptions {
  /** Extra env; the run-end POST stays off unless a test sets it. */
  env?: Record<string, string>;
  /** Passed as `--now=<epoch>`. */
  now?: number;
  /** `null` omits the events positional; a string substitutes that path. */
  eventsPath?: string | null;
}

/** Spawn args + env shared by the sync and async decide spawns. */
export function decideSpawn(t: Tmp, opts: DecideRunOptions = {}): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: [
      DECIDE,
      "decide",
      t.state,
      t.cands,
      ...(opts.eventsPath === null ? [] : [opts.eventsPath ?? t.events]),
      ...(opts.now === undefined ? [] : [`--now=${opts.now}`]),
    ],
    env: { ...process.env, HYDRA_AUTOPILOT_RUN_END_POST: "off", ...opts.env },
  };
}

/** Spawn decide against already-written files; the raw result, no throw. */
export function spawnDecideOnFiles(t: Tmp, opts: DecideRunOptions = {}): SpawnSyncReturns<string> {
  const { args, env } = decideSpawn(t, opts);
  return spawnSync("python3", args, { encoding: "utf-8", env });
}

/**
 * Run decide against already-written files WITHOUT rewriting them, so a test
 * can observe the state-file write-back accumulate across turns.
 */
export function runDecideOnFiles(t: Tmp, opts: DecideRunOptions = {}): any {
  const r = spawnDecideOnFiles(t, opts);
  if (r.status !== 0) throw new Error(`decide.py decide exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Write state/candidates/events, run decide, return the parsed Plan. */
export function runDecide(
  state: any,
  candidates: any = null,
  events: any[] = [],
  tmp?: Tmp,
  opts: DecideRunOptions = {},
): any {
  const t = tmp ?? makeTmp();
  writeDecideInputs(t, state, candidates, events);
  const parsed = runDecideOnFiles(t, opts);
  if (!tmp) rmSync(t.dir, { recursive: true, force: true });
  return parsed;
}

/** Run decide and also return the state file decide wrote back; owns the tmp dir. */
export function runDecideReadBack(
  state: any,
  candidates: any = null,
  events: any[] = [],
  opts: DecideRunOptions = {},
): { plan: any; stateAfter: any } {
  const t = makeTmp();
  try {
    writeDecideInputs(t, state, candidates, events);
    const plan = runDecideOnFiles(t, opts);
    return { plan, stateAfter: JSON.parse(readFileSync(t.state, "utf-8")) };
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
}
