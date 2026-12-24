/**
 * The multi-Target Turn Snapshot (ADR-0048 D1, #6066): each `active` registry
 * Target runs its own collectors, lands under its own id in `targets`, and the
 * legacy flat projection stays byte-identical for one Target and fails closed
 * for several. The CLI cases run `main` against a per-case temp registry
 * (`HYDRA_TARGET_REGISTRY_PATH`) with fake ports keyed by Target id.
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, productionTargetDeps } from "../scripts/autopilot/turn-snapshot.ts";
import { DEGRADE } from "../src/autopilot/turn-snapshot/collector.ts";
import { createTurnSnapshotHydra, type HydraRead } from "../src/autopilot/turn-snapshot/hydra-http.ts";
import { resolveFleet, type FleetTarget, type TargetCliDeps } from "../src/autopilot/turn-snapshot/target-cli.ts";
import { collectTargetPause, targetPausePath } from "../src/autopilot/turn-snapshot/target-pause.ts";
import { serializeTurnSnapshot, type BuiltTurnSnapshot } from "../src/autopilot/turn-snapshot/json-snapshot.ts";
import { ALL_DEGRADED_SIGNALS, TARGET_SIGNAL_KEYS, TurnSnapshotSchema, type TurnSnapshotDoc } from "../src/schemas/turn-snapshot.ts";
import { __resetTargetRegistryForTests, TARGET_REGISTRY_PATH_ENV, type ResolvedTarget } from "../src/target-registry.ts";
import { RETIRED_TARGET_ENV } from "./_helpers/target-registry.mts";

const NOW_MS = Date.UTC(2026, 9, 7, 12, 0, 0);
const AUTOPILOT_DIR = resolve(import.meta.dirname, "..", "scripts", "autopilot");

let dir: string;
let prevRegistry: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hydra-multi-target-"));
  prevRegistry = process.env[TARGET_REGISTRY_PATH_ENV];
  __resetTargetRegistryForTests();
});

afterEach(() => {
  if (prevRegistry === undefined) delete process.env[TARGET_REGISTRY_PATH_ENV];
  else process.env[TARGET_REGISTRY_PATH_ENV] = prevRegistry;
  __resetTargetRegistryForTests();
  rmSync(dir, { recursive: true, force: true });
});

/** Write a registry holding the given `[id, lifecycle]` rows (distinct repo, workspace and port each) and point the reader at it. */
function useRegistry(rows: readonly (readonly [string, string])[]): string {
  const body = rows
    .map(
      ([id, lifecycle], i) =>
        `  - id: ${id}\n    repo: acme/${id}\n    workspace: ${dir}/${id}\n    baseBranch: main\n    webUrl: http://localhost:${4100 + i}\n    ciRunner: runner-${id}\n    lifecycle: ${lifecycle}\n`,
    )
    .join("");
  const path = join(dir, `registry-${rows.map((r) => r[0]).join("-")}.yaml`);
  writeFileSync(path, `targets:\n${body}`);
  process.env[TARGET_REGISTRY_PATH_ENV] = path;
  return path;
}

/** Set env vars; returns the undo. */
function setEnv(vars: Readonly<Record<string, string>>): () => void {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Every adapter down: each method throws, so the orch-side collectors take their crash arms. */
const down = () =>
  new Proxy(
    {},
    {
      get: (_t, prop) => (prop === "then" ? undefined : prop === "close" ? () => {} : async () => {
        throw new Error("adapter down");
      }),
    },
  ) as never;

/** A GitHub port whose every read is a healthy empty list. */
const emptyGithub = () => new Proxy({}, { get: (_t, prop) => (prop === "then" ? undefined : async () => ({ kind: "ok", data: [] })) }) as never;

interface FakeTarget {
  /** The board-state body this Target's route answers with. */
  readonly board: Record<string, unknown>;
  /** The Target Manifest's repo-relative risk surface. */
  readonly surface: readonly string[];
  /** When set, the Target is wired with its id and its target-pause route answers this read. */
  readonly pause?: HydraRead;
}

/** Per-Target deps from fixtures: its OWN board body and manifest; `reads` records every board-state read. */
function fakeDeps(fake: FakeTarget, reads: string[], id: string): TargetCliDeps {
  const board: HydraRead = { kind: "ok", body: JSON.stringify(fake.board) };
  return {
    github: emptyGithub(),
    ...(fake.pause === undefined ? {} : { targetId: id }),
    hydra: {
      get: async (path): Promise<HydraRead> =>
        fake.pause !== undefined && path === targetPausePath(id) ? fake.pause : { kind: "failed", reason: DEGRADE.READ_FAILED },
      targetBoardState: async () => {
        reads.push(id);
        return board;
      },
    },
    workspace: () => `/nonexistent/${id}`,
    facts: () => ({ manifest: { ok: true, surfaceRepoRelative: [...fake.surface] } }),
    adrPresent: () => false,
    now: () => NOW_MS,
  };
}

const READY = { ready_for_agent: 3, needs_qa: 0, needs_triage: 0, needs_research: 0 };
const IDLE = { ready_for_agent: 0, needs_qa: 0, needs_triage: 0, needs_research: 0 };

/** Run `--format json` over the registry's fleet with per-Target fakes; returns the document and which Targets were built. */
async function runFleetSnapshot(fakes: Record<string, FakeTarget>) {
  const out: string[] = [];
  const err: string[] = [];
  const built: string[] = [];
  const reads: string[] = [];
  const code = await main(
    ["--format", "json"],
    {
      github: down(),
      hydra: down(),
      now: () => NOW_MS,
      sleep: async () => {},
      env: {},
      passthrough: { host: down(), env: {}, taxonomyPath: "/nonexistent/classes.json" },
      remaining: { redis: down() },
      fleet: () => resolveFleet(),
      target: (t?: FleetTarget) => {
        const id = (t as FleetTarget).id;
        built.push(id);
        return fakeDeps(fakes[id] as FakeTarget, reads, id);
      },
    },
    { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
  );
  assert.equal(code, 0, err.join(""));
  const doc = JSON.parse(out.join("")) as TurnSnapshotDoc & { targets: NonNullable<TurnSnapshotDoc["targets"]> };
  return { doc, built, reads, stderr: err.join("") };
}

describe("turn snapshot: per-Target maps (#6066)", () => {
  test("two active Targets each appear under their own id with their own board and risk surface, and neither leaks into the other", async () => {
    useRegistry([
      ["alpha", "active"],
      ["beta", "active"],
    ]);
    const { doc } = await runFleetSnapshot({
      alpha: { board: READY, surface: ["alpha-only/guarded.ts"] },
      beta: { board: IDLE, surface: ["beta-only/guarded.ts"] },
    });
    assert.deepEqual(Object.keys(doc.targets), ["alpha", "beta"], "registry-file order");
    assert.equal(doc.targets.alpha?.signals.target_board_work_available, true);
    assert.equal(doc.targets.beta?.signals.target_board_work_available, false);
    const alphaText = JSON.stringify(doc.targets.alpha);
    const betaText = JSON.stringify(doc.targets.beta);
    assert.ok(alphaText.includes("alpha-only/guarded.ts") && !alphaText.includes("beta-only"), "alpha's entry carries only alpha's surface");
    assert.ok(betaText.includes("beta-only/guarded.ts") && !betaText.includes("alpha-only"), "beta's entry carries only beta's surface");
    assert.ok(TurnSnapshotSchema.safeParse(doc).success, "the document stays schema-valid");
  });

  test("an onboarding and a retired entry contribute no targets key, no deps and no board read", async () => {
    useRegistry([
      ["alpha", "active"],
      ["early", "onboarding"],
      ["gone", "retired"],
    ]);
    const { doc, built, reads } = await runFleetSnapshot({ alpha: { board: READY, surface: ["a/x.ts"] } });
    assert.deepEqual(Object.keys(doc.targets), ["alpha"]);
    assert.deepEqual(built, ["alpha"], "deps are built for the active Target only");
    assert.deepEqual(new Set(reads), new Set(["alpha"]));
    assert.ok(!doc.degraded.some((d) => /early|gone/.test(JSON.stringify(d))), "no marker names an inactive Target");
  });

  test("with several active Targets every legacy flat Target signal is all-degraded, the risk blob is closed, and one marker names the ambiguity", async () => {
    useRegistry([
      ["alpha", "active"],
      ["beta", "active"],
    ]);
    const { doc } = await runFleetSnapshot({
      alpha: { board: READY, surface: ["a/x.ts"] },
      beta: { board: READY, surface: ["b/x.ts"] },
    });
    for (const key of TARGET_SIGNAL_KEYS) assert.deepEqual(doc.signals[key], ALL_DEGRADED_SIGNALS[key], key);
    const risk = doc.blobs.target_risk_surface as { ok: boolean; errors: string[] };
    assert.equal(risk.ok, false);
    assert.ok(risk.errors.some((e) => e.includes(DEGRADE.AMBIGUOUS_ACTIVE_TARGET)));
    assert.equal(doc.degraded.filter((d) => d.reason === DEGRADE.AMBIGUOUS_ACTIVE_TARGET).length, 1);
    assert.equal(doc.targets.alpha?.signals.target_board_work_available, true, "the per-Target entry still carries the real read");
  });

  test("with one active Target the legacy flat signals equal that Target's own signals and no ambiguity marker is raised", async () => {
    useRegistry([["alpha", "active"]]);
    const { doc, stderr } = await runFleetSnapshot({ alpha: { board: READY, surface: ["a/x.ts"] } });
    for (const key of TARGET_SIGNAL_KEYS) assert.deepEqual(doc.signals[key], doc.targets.alpha?.signals[key], key);
    assert.ok(!doc.degraded.some((d) => d.reason === DEGRADE.AMBIGUOUS_ACTIVE_TARGET));
    assert.deepEqual((doc.blobs.target_risk_surface as { surfaceRepoRelative: string[] }).surfaceRepoRelative, ["a/x.ts"]);
    assert.ok(!/^target alpha:/m.test(stderr), "a single Target's stderr notes stay unprefixed");
  });

  test("a registry with no active entry yields a named empty fleet, whatever the retired env vars hold", async () => {
    useRegistry([["early", "onboarding"]]);
    const restore = setEnv(RETIRED_TARGET_ENV);
    try {
      const { doc, built } = await runFleetSnapshot({});
      assert.deepEqual(doc.targets, {}, "present and empty: decide() gives no _target class a lane");
      assert.deepEqual(built, [], "no Target realm is built");
      for (const key of TARGET_SIGNAL_KEYS) assert.deepEqual(doc.signals[key], ALL_DEGRADED_SIGNALS[key], key);
      assert.ok(!doc.degraded.some((d) => d.field === "targets"), "an empty fleet is not a failed read");
    } finally {
      restore();
    }
  });

  test("an unreadable registry is a degraded empty fleet: noted on stderr, never an env Target, the document still emitted", async () => {
    process.env[TARGET_REGISTRY_PATH_ENV] = join(dir, "missing.yaml");
    const restore = setEnv(RETIRED_TARGET_ENV);
    try {
      const { doc, built, stderr } = await runFleetSnapshot({});
      assert.deepEqual(doc.targets, {});
      assert.deepEqual(built, []);
      assert.ok(doc.degraded.some((d) => d.field === "targets" && d.reason === DEGRADE.READ_FAILED));
      assert.match(stderr, /no Target dispatched this turn.*registry-unreadable/);
    } finally {
      restore();
    }
  });

  test("the healthy board-state read names the Target it is for", async () => {
    const urls: string[] = [];
    const hydra = createTurnSnapshotHydra({
      baseUrl: "http://hydra.invalid",
      transport: async (url) => {
        urls.push(url);
        return { status: 200, body: "{}" };
      },
    });
    await hydra.targetBoardState("alpha");
    await hydra.targetBoardState();
    assert.deepEqual(urls, ["http://hydra.invalid/api/autopilot/board-state?scope=target&target=alpha", "http://hydra.invalid/api/autopilot/board-state?scope=target"]);
  });
});

describe("turn snapshot: per-Target pause (#6067)", () => {
  const record = (paused: boolean): HydraRead => ({ kind: "ok", body: JSON.stringify(paused ? { paused: true, reason: "r", since: 1 } : { paused: false }) });

  test("each Target's paused flag is its own route answer, and a failed read is paused with a marker in that Target's list only", async () => {
    useRegistry([
      ["alpha", "active"],
      ["beta", "active"],
      ["gamma", "active"],
    ]);
    const { doc } = await runFleetSnapshot({
      alpha: { board: IDLE, surface: ["a.ts"], pause: record(true) },
      beta: { board: IDLE, surface: ["b.ts"], pause: record(false) },
      gamma: { board: IDLE, surface: ["g.ts"], pause: { kind: "failed", reason: DEGRADE.READ_FAILED } },
    });
    assert.equal(doc.targets.alpha?.paused, true);
    assert.equal(doc.targets.beta?.paused, false);
    assert.equal(doc.targets.gamma?.paused, true);
    assert.ok(doc.targets.gamma?.degraded.some((d) => d.collector === "target-pause" && d.field === "paused"));
    assert.ok(!doc.targets.beta?.degraded.some((d) => d.collector === "target-pause"));
  });

  test("an unparseable or malformed pause body reads as paused, never as running", async () => {
    for (const body of ["{not json", JSON.stringify({ paused: "no" }), JSON.stringify({ paused: true })]) {
      const out = await collectTargetPause({ targetId: "alpha", read: async () => ({ kind: "ok", body }) });
      assert.equal(out.value.paused, true, body);
      assert.equal(out.degraded.length, 1, body);
    }
  });

  test("a throwing pause read reads as paused with a marker", async () => {
    const out = await collectTargetPause({
      targetId: "alpha",
      read: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(out.value.paused, true);
    assert.equal(out.degraded.length, 1);
  });

  test("the Target without a registry id makes no read and is not paused", async () => {
    let reads = 0;
    const out = await collectTargetPause({
      read: async () => {
        reads += 1;
        return record(true);
      },
    });
    assert.equal(reads, 0);
    assert.deepEqual(out.value, { paused: false });
  });
});

describe("turn snapshot: per-field repair stays local to one Target (#6066)", () => {
  const entry = (sig: unknown) => ({ signals: { ...Object.fromEntries(TARGET_SIGNAL_KEYS.map((k) => [k, structuredClone(ALL_DEGRADED_SIGNALS[k])])), target_board_work_available: sig }, risk_surface: null, paused: false, degraded: [] });
  const doc = (targets: Record<string, unknown>): BuiltTurnSnapshot => ({
    doc: {
      schema_version: 1,
      generated_at: new Date(NOW_MS).toISOString(),
      signals: { ...ALL_DEGRADED_SIGNALS },
      blobs: {},
      degraded: [],
      validation: { ok: true },
      targets: targets as TurnSnapshotDoc["targets"],
    },
    rawBlobs: {},
  });

  test("an invalid per-Target signal takes its all-degraded value with a marker in that Target's own list only", () => {
    const out = JSON.parse(serializeTurnSnapshot(doc({ alpha: entry("not-a-boolean"), beta: entry(true) })).text) as TurnSnapshotDoc;
    assert.equal(out.targets?.alpha?.signals.target_board_work_available, ALL_DEGRADED_SIGNALS.target_board_work_available);
    assert.ok(out.targets?.alpha?.degraded.some((d) => d.field === "signals.target_board_work_available"));
    assert.equal(out.targets?.beta?.signals.target_board_work_available, true, "the other Target is untouched");
    assert.deepEqual(out.targets?.beta?.degraded, []);
    assert.equal(out.degraded.length, 0, "a per-field repair raises no top-level marker");
  });

  test("an invalid or missing per-Target paused flag reads as paused with a marker in that Target's own list only", () => {
    const bad = { ...entry(true), paused: "no" };
    const { paused: _omitted, ...missing } = entry(true);
    const out = JSON.parse(serializeTurnSnapshot(doc({ alpha: bad, beta: entry(true), gamma: missing })).text) as TurnSnapshotDoc;
    assert.equal(out.targets?.alpha?.paused, true);
    assert.ok(out.targets?.alpha?.degraded.some((d) => d.field === "paused"));
    assert.equal(out.targets?.gamma?.paused, true);
    assert.equal(out.targets?.beta?.paused, false, "the other Target is untouched");
    assert.deepEqual(out.targets?.beta?.degraded, []);
  });

  test("a Target id that fails the registry slug grammar is dropped alone, with one top-level marker", () => {
    const out = JSON.parse(serializeTurnSnapshot(doc({ "Bad Id": entry(true), beta: entry(true) })).text) as TurnSnapshotDoc;
    assert.deepEqual(Object.keys(out.targets ?? {}), ["beta"]);
    assert.equal(out.degraded.filter((d) => d.field === "targets.Bad Id").length, 1);
    assert.equal(out.signals.orch_work_available, ALL_DEGRADED_SIGNALS.orch_work_available, "the legacy projection survives");
  });
});

describe("decide-side readers: per-Target facts fail closed (#6066)", () => {
  const py = (code: string, env: Record<string, string> = {}) => {
    const r = spawnSync("python3", ["-c", code], { cwd: AUTOPILOT_DIR, encoding: "utf-8", env: { ...process.env, ...env } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  test("the fleet normalizer closes each Target's risk surface on absent, malformed and ok:false input and keeps a good one", () => {
    const out = py(`
import json, decide_base
raw = {
  "good": {"signals": {"x": 1}, "risk_surface": {"ok": True, "surfaceRepoRelative": ["a.ts"]}},
  "failed": {"signals": {}, "risk_surface": {"ok": False, "errors": ["e"]}},
  "empty": {"signals": {}, "risk_surface": {"ok": True, "surfaceRepoRelative": []}},
  "missing": {"signals": {}},
  "junk": "nope",
}
print(json.dumps(decide_base._normalize_target_fleet(raw)))
`);
    assert.deepEqual(out.good.risk_surface, { ok: true, surface: ["a.ts"] });
    for (const id of ["failed", "empty", "missing", "junk"]) assert.deepEqual(out[id].risk_surface, { ok: false, surface: null }, id);
  });

  test("the fleet normalizer reads a Target as paused unless its paused flag is the boolean false", () => {
    const out = py(`
import json, decide_base
raw = {
  "running": {"paused": False},
  "paused": {"paused": True},
  "absent": {},
  "stringly": {"paused": "false"},
  "zero": {"paused": 0},
  "junk": "nope",
}
print(json.dumps({k: v["paused"] for k, v in decide_base._normalize_target_fleet(raw).items()}))
`);
    assert.deepEqual(out, { running: false, paused: true, absent: true, stringly: true, zero: true, junk: true });
  });

  test("a missing or non-object targets value normalizes to {} and the reader never raises, replay mode included", () => {
    const out = py(
      `
import json, decide_base, turn_snapshot as ts
states = [{}, {"turn_snapshot": {"schema_version": 1}}, {"turn_snapshot": {"targets": None}}, {"turn_snapshot": {"targets": []}}]
print(json.dumps([decide_base._normalize_target_fleet(ts.targets(s)) for s in states] + [ts.targets(ts.marker_document("x"))]))
`,
      { HYDRA_AUTOPILOT_SNAPSHOT_REPLAY: "1" },
    );
    assert.deepEqual(out, [{}, {}, {}, {}, null]);
  });
});

describe("productionTargetDeps wires each registry Target's own realm (#6066 INV-5)", () => {
  /** Two active Targets: `alpha` has a webUrl, `beta` has none. */
  function twoTargets(): FleetTarget[] {
    const path = join(dir, "registry-realm.yaml");
    const row = (id: string, web: string) =>
      `  - id: ${id}\n    repo: acme/${id}\n    workspace: ${dir}/${id}\n    baseBranch: main\n${web}    ciRunner: runner-${id}\n    lifecycle: active\n`;
    writeFileSync(path, `targets:\n${row("alpha", "    webUrl: http://localhost:4100\n")}${row("beta", "")}`);
    process.env[TARGET_REGISTRY_PATH_ENV] = path;
    return resolveFleet();
  }

  test("each Target's github reads name its own repo, its workspace and board-state call carry its own id, and no webUrl means no experiment status reader", async () => {
    const [alpha, beta] = twoTargets() as [FleetTarget, FleetTarget];
    const boardReads: string[] = [];
    const hydra = {
      get: async (): Promise<HydraRead> => ({ kind: "failed", reason: DEGRADE.READ_FAILED }),
      targetBoardState: async (id?: string): Promise<HydraRead> => {
        boardReads.push(String(id));
        return { kind: "failed", reason: DEGRADE.READ_FAILED };
      },
    };
    const argv: string[][] = [];
    const transport = async (args: string[]) => {
      argv.push(args);
      return { ok: true as const, stdout: "[]", stderr: "" };
    };
    const a = productionTargetDeps({ hydra: hydra as never, transport, target: alpha.entry as ResolvedTarget });
    const b = productionTargetDeps({ hydra: hydra as never, transport, target: beta.entry as ResolvedTarget });

    await a.github.listOpenPrs(1);
    await b.github.listOpenPrs(1);
    assert.deepEqual(argv.map((args) => args[args.indexOf("--repo") + 1]), ["acme/alpha", "acme/beta"]);
    assert.equal(a.workspace(), `${dir}/alpha`);
    assert.equal(b.workspace(), `${dir}/beta`);
    await a.hydra?.targetBoardState?.();
    await b.hydra?.targetBoardState?.();
    assert.deepEqual(boardReads, ["alpha", "beta"]);
    assert.equal(typeof a.experimentStatus, "function", "alpha has a webUrl");
    assert.equal(b.experimentStatus, undefined, "beta has no webUrl");
  });
});
