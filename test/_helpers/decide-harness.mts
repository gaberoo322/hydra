/**
 * Decide test harness: a valid Run Ledger in, the parsed decide() Plan out.
 *
 * The state a decide test starts from is produced by the real
 * `run_ledger.py seed` (the same path bootstrap.sh takes), so a field the
 * ledger gains or drops reaches every adopting test without a hand edit.
 * `decideState(overrides)` clones that seeded document and applies the test's
 * overrides; an override naming something the ledger does not declare throws,
 * so a typo or a retired field fails the test instead of silently doing
 * nothing. The seed runs once per test file (module cache), never per case.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withTurnSnapshot } from "./turn-snapshot-state.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AUTOPILOT = join(REPO_ROOT, "scripts", "autopilot");
const LEDGER = join(AUTOPILOT, "run_ledger.py");
const DECIDE = join(AUTOPILOT, "decide.py");
const GOLDEN = join(REPO_ROOT, "test", "fixtures", "run-ledger", "heredoc-default.json");

// Limits every decide case starts from. Dispatch-selection cases pin small
// hand-picked `turn` values, so the periodic context_compaction restart is
// off by default (0); the dedicated context-compaction suite opts back in with
// the `context_compaction_turns` override.
const TEST_LIMITS: Record<string, unknown> = {
  token_budget: 2_000_000,
  wall_clock_max_sec: 28_800,
  idle_drain_turns: 5,
  context_compaction_turns: 0,
  scope: "all",
  subagent_max_tokens: 400_000,
  subagent_hard_max_tokens: 800_000,
};

// Rows the ledger declares but does not seed (another script owns them at run
// time). `target_risk_surface` is the Turn-Snapshot-owned resolved Target
// Manifest surface; an absent/unresolved one trips wire_or_retire_target's
// fail-closed withhold gate, so every case starts from a RESOLVED fixture and
// the dedicated suite overrides it per case.
const UNSEEDED_DEFAULTS: Record<string, unknown> = {
  target_risk_surface: {
    ok: true,
    appSubdir: "web",
    surface: ["src/lib/execution/", "src/bin/"],
    surfaceRepoRelative: ["web/src/lib/execution/", "web/src/bin/"],
  },
};

export interface DecideOverrides {
  [key: string]: unknown;
  /** Shorthand for the Turn Snapshot signals (`withTurnSnapshot` lifts it). */
  signals?: Record<string, unknown>;
}

export interface Tmp { dir: string; state: string; cands: string; events: string }

interface Seeded {
  doc: Record<string, any>;
  fields: Set<string>;
  limitFields: Set<string>;
}

let seeded: Seeded | undefined;

function declaredNames(): { fields: string[]; limits: string[] } {
  const r = spawnSync(
    "python3",
    [
      "-c",
      "import sys, json; sys.path.insert(0, sys.argv[1]); import run_ledger as r; " +
        "print(json.dumps({'fields': [f['name'] for f in r.FIELDS], 'limits': [f['name'] for f in r.LIMITS]}))",
      AUTOPILOT,
    ],
    { encoding: "utf-8", env: { PATH: process.env.PATH ?? "" } },
  );
  if (r.status !== 0) throw new Error(`decide-harness: reading run_ledger FIELDS exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function loadSeed(): Seeded {
  if (seeded) return seeded;
  const golden = JSON.parse(readFileSync(GOLDEN, "utf-8"));
  const limits = { ...golden.limits, ...TEST_LIMITS };
  const now = Math.floor(Date.now() / 1000);
  const dir = mkdtempSync(join(tmpdir(), "decide-harness-"));
  try {
    const path = join(dir, "state.json");
    const args = [`now=${now}`, `pid=${golden.pid}`, `run_id=${JSON.stringify(golden.run_id)}`];
    for (const [k, v] of Object.entries(limits)) {
      if (k !== "schema_version") args.push(`${k}=${JSON.stringify(v)}`);
    }
    const r = spawnSync("python3", [LEDGER, "seed", path, ...args], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "" },
    });
    if (r.status !== 0) throw new Error(`decide-harness: run_ledger seed exited ${r.status}: ${r.stderr}`);
    const declared = declaredNames();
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

/** A fresh seeded ledger with `overrides` applied. Unknown keys throw. */
export function decideState(overrides: DecideOverrides = {}): any {
  const s = loadSeed();
  const state: Record<string, any> = { ...structuredClone(UNSEEDED_DEFAULTS), ...structuredClone(s.doc) };
  // Per-call clock so the wall-clock arm measures from "now", as production does.
  state.started_epoch = Math.floor(Date.now() / 1000);
  for (const [key, value] of Object.entries(overrides)) {
    // `key: undefined` removes a declared field (e.g. a legacy run with no run_id).
    if (value === undefined && s.fields.has(key)) delete state[key];
    else if (value === undefined) continue;
    else if (key === "signals" || s.fields.has(key)) state[key] = value;
    else if (s.limitFields.has(key)) state.limits[key] = value;
    else {
      throw new Error(
        `decide-harness: override "${key}" is not a Run Ledger field or limit ` +
          "(run_ledger.py FIELDS/LIMITS); set a retired key on the returned state directly",
      );
    }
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

/**
 * Run the decide CLI against already-written files WITHOUT rewriting them, so
 * a test can observe the state-file write-back accumulate across turns.
 */
export function runDecideOnFiles(t: Tmp): any {
  const r = spawnSync("python3", [DECIDE, "decide", t.state, t.cands, t.events], {
    encoding: "utf-8",
    // Keep the CLI's run-end POST off so a fixture that carries a run_id and
    // terminates can never POST to a live orchestrator from the test suite.
    env: { ...process.env, HYDRA_AUTOPILOT_RUN_END_POST: "off" },
  });
  if (r.status !== 0) {
    throw new Error(`decide.py decide exited ${r.status}: ${r.stderr}`);
  }
  return JSON.parse(r.stdout);
}

/** Write state/candidates/events, run decide, return the parsed Plan. */
export function runDecide(state: any, candidates: any = null, events: any[] = [], tmp?: Tmp): any {
  const t = tmp ?? makeTmp();
  writeFileSync(t.state, JSON.stringify(withTurnSnapshot(state)));
  writeFileSync(t.cands, JSON.stringify(candidates));
  writeFileSync(t.events, JSON.stringify(events));
  const parsed = runDecideOnFiles(t);
  if (!tmp) rmSync(t.dir, { recursive: true, force: true });
  return parsed;
}
