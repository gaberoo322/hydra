/**
 * Turn Snapshot — the last seven collect-state.sh collectors (ADR-0043 slice
 * 5B, #4933): scout, arch-cleanup-boards, hitl-grill, retro,
 * wayfinder-frontier, tickets.
 *
 * All at the TS interface: no `gh`, `docker`, `hydra`, `python3`, Redis or
 * network.
 *
 * 1. GOLDEN (ADR-0043 Decision 4): every file under
 *    test/fixtures/turn-snapshot/remaining/ was captured by running the OLD
 *    bash collectors at the slice's base SHA (capture/ holds the harness and
 *    scenarios; README.md the recipe) with fake `gh`/`docker`/`date` binaries
 *    and the real `hydra` CLI against a local HTTP server — failure paths
 *    (gh error, unparseable/mis-shaped payloads, Redis down, HTTP 500/404,
 *    transport error) included. Each is replayed through the real CLI `main`,
 *    the production gh port and hydra HTTP client over fake transports, and a
 *    fake Redis port (`--format values`): the TYPED values (`expected.values`,
 *    captured while the retired kv wire still matched the bash byte for
 *    byte, #4934), the stderr-note set, the gh argv set (the bash's argv
 *    minus `--jq <expr>`), the data-plane paths and the Redis writes.
 *
 * 2. PORTED behavioural cases, 1:1 at the collector interface, from
 *    test/autopilot-hitl-grill-saturation-signal.test.mts (#4391, deleted —
 *    every case moved here), test/autopilot-arch-fallback-signals.test.mts
 *    (#789, #4657, #4130's ARCH-read cases), the retro_run_drillable cases of
 *    test/autopilot-collect-state-signals.test.mts (#4584), the wayfinder
 *    sentinel + tickets producer cases of test/autopilot-scripts.test.mts
 *    (#3400, #4014), the skill-prune three-arm case of
 *    test/decide-signal-classes.test.mts (#4607), the wayfinder map-gate /
 *    saturation and retro reducer cases of test/autopilot-decide.test.mts
 *    (#3353, #3354, #3871) and the orch_backfill_idle cases of
 *    test/autopilot-idle.test.mts (#959).
 *
 * 3. Interface cases for the new seams (Redis port bounding, jq/awk parity,
 *    fail-open runner, CLI wiring).
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { DEGRADE, degradeDetail } from "../src/autopilot/turn-snapshot/collector.ts";
import { main, parseArgs, type CliDeps } from "../scripts/autopilot/turn-snapshot.ts";
import { createTurnSnapshotGithub, type GhJsonRead, type GhTransport, type TurnSnapshotGithub, wayfinderFrontierQuery } from "../src/autopilot/turn-snapshot/github-port.ts";
import { createTurnSnapshotHydra, type HydraTransport } from "../src/autopilot/turn-snapshot/hydra-http.ts";
import { createTurnSnapshotRedis, type TurnSnapshotRedis, type TurnSnapshotRedisOps } from "../src/autopilot/turn-snapshot/redis-port.ts";
import { REMAINING_COLLECTORS, runRemainingCollectors } from "../src/autopilot/turn-snapshot/remaining.ts";
import {
  ARCH_BOARD_ENHANCEMENT_CAP,
  ARCH_BOARD_SATURATION_CAP,
  ARCH_SCAN_LABEL,
  BOARD_SIGNALS_SUPPRESSED,
  collectScout,
  HITL_GRILL_INBOX_CAP,
  HITL_GRILL_LABEL,
  readHitlGrillOpenCount,
} from "../src/autopilot/turn-snapshot/board-saturation.ts";
import {
  collectWayfinderFrontier,
  foldRetroBundle,
  foldRetroBundleReason,
  foldRetroBundleDecision,
  collectRetro,
  foldRetroRuns,
  foldWayfinderFrontier,
  foldWayfinderMapLine,
  foldWayfinderMaps,
  mapWithConcurrency,
  NEEDS_TICKETS_LABEL,
  WAYFINDER_GRAPHQL_CONCURRENCY,
} from "../src/autopilot/turn-snapshot/afk-frontier.ts";
import { LIVE_RUN_SIGNAL_TYPES } from "../src/autopilot/health-signals/common.ts";
import { stuckSignalKey } from "../src/autopilot/retro-projections.ts";
import { DEFAULT_GITHUB_REPO } from "../src/github/issues.ts";

const GOLDEN_DIR = resolve(import.meta.dirname, "fixtures", "turn-snapshot", "remaining");
const BASE = "http://golden.invalid";
const NOT_FOUND_HTML = "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot GET</pre>\n</body>\n</html>\n";

interface GhScript {
  json?: unknown;
  raw?: string;
  exitCode?: number;
}

interface RedisWorld {
  down?: boolean;
  strings?: Record<string, string>;
  hashes?: Record<string, Record<string, string>>;
}

interface World {
  collectors: string[];
  date?: string;
  orchBoardDegraded?: string;
  gh?: Record<string, GhScript>;
  redis?: RedisWorld;
  http?: Record<string, { status?: number; body?: string; network?: boolean }>;
}

interface Golden extends Required<World> {
  name: string;
  expected: {
    /** `--format values` output: `{ <collector>: <typed value> }`. */
    values: Record<string, unknown>;
    stderrNotes: string[];
    ghCalls: string[][];
    httpCalls: string[];
    redisWrites: string[][];
  };
}

/** The fixture key the capture harness's fake `gh` used for an argv. */
function ghKey(args: readonly string[]): string {
  const after = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  if (args[0] === "api" && args[1] === "graphql") return `graphql:${String(after("-F")).replace(/^n=/, "")}`;
  return `issue-list:${after("--label") ?? "-"}:${after("--json")}`;
}

/** A fake Redis port over the scenario keyspace (the keys the bash's redis-cli calls named). */
function fakeRedis(world: RedisWorld, writes: string[][]): TurnSnapshotRedis {
  const read = async <T,>(v: T) => (world.down ? { ok: false as const, reason: degradeDetail("redis-unreachable: down") } : { ok: true as const, value: v });
  return {
    scoutLastCalendarWalk: () => read(world.strings?.["hydra:scout:last-calendar-walk"] ?? null),
    architectureLastRun: () => read(world.strings?.["hydra:architecture:last-run"] ?? null),
    scoutTokens: (d) => read(world.hashes?.[`hydra:metrics:tokens:by-skill:daily:${d}`]?.["hydra-tool-scout"] ?? null),
    mirrorScoutSpend: async (d, v, ttl) => {
      if (world.down) assert.fail("the spend mirror must be skipped once the token read found Redis unreachable");
      writes.push(["SET", `hydra:scout:spend:${d}`, v, "EX", String(ttl)]);
      return { ok: true, value: true };
    },
    close: () => {},
  };
}

interface Run {
  code: number;
  /** The collectors' typed values (`--format values`). */
  values: Record<string, any>;
  /** {@link signalView} of {@link values}. */
  view: Record<string, string>;
  stderrNotes: string[];
  ghCalls: string[][];
  httpCalls: string[];
  redisWrites: string[][];
}

/** Run the CLI over a scenario world exactly as the golden replay does. */
async function runWorld(w: World): Promise<Run> {
  const ghCalls: string[][] = [];
  const httpCalls: string[] = [];
  const redisWrites: string[][] = [];
  const transport: GhTransport = async (args) => {
    ghCalls.push([...args]);
    const r = w.gh?.[ghKey(args)];
    if (r === undefined || r.exitCode) return { ok: false, stderr: "gh: scripted failure" };
    return { ok: true, stdout: typeof r.raw === "string" ? r.raw : JSON.stringify(r.json), stderr: "" };
  };
  const http: HydraTransport = async (url) => {
    const path = url.slice(`${BASE}/api`.length);
    httpCalls.push(path);
    const r = w.http?.[path];
    if (r === undefined) return { status: 404, body: NOT_FOUND_HTML };
    if (r.network) throw new Error("socket hang up");
    return { status: r.status ?? 200, body: r.body ?? "" };
  };
  const deps: CliDeps = {
    github: createTurnSnapshotGithub({ transport, repo: DEFAULT_GITHUB_REPO }),
    now: () => Date.parse(`${w.date ?? "2026-10-07"}T12:00:00Z`),
    sleep: async () => {},
    env: {},
    hydra: createTurnSnapshotHydra({ baseUrl: BASE, transport: http }),
    remaining: {
      redis: fakeRedis(w.redis ?? {}, redisWrites),
    },
  };
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["--collectors", w.collectors.join(","), "--format", "values", "--gh-list-limit", "100", "--orch-board-degraded", w.orchBoardDegraded ?? "0"],
    deps,
    { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
  );
  const values = code === 0 ? JSON.parse(stdout) : {};
  return { code, values, view: signalView(values), stderrNotes: stderr.split("\n").filter((l) => l !== ""), ghCalls, httpCalls, redisWrites };
}

const bool = (b: boolean) => (b ? "true" : "false");
/** A Redis string read: the raw value with quotes stripped, `""` when absent or failed. */
const redisString = (c: { ok: boolean; value?: string | null }) => (c.ok ? (c.value ?? "").replaceAll('"', "") : "");

/**
 * The collectors' typed values projected onto the signal names the ported
 * behavioural cases were written against (`orch_backfill_idle`,
 * `hitl_grill_open`, …), each value spelled the way those cases assert it
 * (`"true"`, `"3"`, `issue-N` / `none`). A degraded field reads as the
 * collector's suppressing default — the value the JSON Turn Snapshot builder
 * (json-snapshot.ts) takes for it.
 */
function signalView(values: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  const sc = values.scout;
  if (sc !== undefined) {
    Object.assign(out, {
      scout_last_walk_iso: redisString(sc.lastWalkIso),
      scout_board_open_enhancements: sc.openEnhancements.ok ? sc.openEnhancements.value : "0",
      scout_tokens_today: sc.tokensToday,
    });
  }
  const a = values["arch-cleanup-boards"];
  if (a !== undefined) {
    const bd = a.board.ok ? a.board.value : BOARD_SIGNALS_SUPPRESSED;
    Object.assign(out, {
      arch_last_run_iso: redisString(a.lastRunIso),
      orch_backfill_idle: bool(bd.backfillIdle),
      arch_board_open_scan: String(bd.archOpenScan),
      arch_board_open_enhancements: String(bd.archOpenEnhancements),
      arch_board_saturated: bool(bd.archSaturated),
      cleanup_board_open_scan: String(bd.cleanupOpenScan),
      cleanup_board_saturated: bool(bd.cleanupSaturated),
      skill_prune_board_open: String(bd.skillPruneOpen),
      skill_prune_board_saturated: bool(bd.skillPruneSaturated),
      orch_board_signals_degraded: bool(a.orchBoardDegraded === "1"),
    });
  }
  const h = values["hitl-grill"];
  if (h !== undefined) {
    const x = h.ok ? h.value : { open: 0, saturated: true };
    Object.assign(out, { hitl_grill_open: String(x.open), hitl_grill_saturated: bool(x.saturated) });
  }
  const r = values.retro;
  if (r !== undefined) {
    Object.assign(out, { retro_run_available: bool(r.runs.ok && r.runs.value.available), retro_run_drillable: r.drillable === null ? "false" : bool(r.drillable) });
  }
  const w = values["wayfinder-frontier"];
  if (w !== undefined) {
    Object.assign(out, {
      wayfinder_orch_frontier: w.frontier === null ? "none" : `issue-${w.frontier}`,
      wayfinder_orch_ticket_type: w.ticketType,
      wayfinder_orch_inflight_global: String(w.inflightGlobal),
    });
  }
  const t = values.tickets;
  if (t !== undefined) {
    const pick = t.ok ? t.value : null;
    Object.assign(out, { tickets_available: bool(pick !== null), tickets_orch_pending_spec: pick === null ? "none" : `issue-${pick}` });
  }
  return out;
}

/** {@link signalView} of one registry entry's fallback value. */
const fallbackView = (name: keyof typeof REMAINING_COLLECTORS) => signalView({ [name]: REMAINING_COLLECTORS[name].fallback });

const goldenFiles = readdirSync(GOLDEN_DIR).filter((f) => f.endsWith(".json")).sort();
const loadGolden = (f: string) => JSON.parse(readFileSync(join(GOLDEN_DIR, f), "utf-8")) as Golden;
const sortedJson = (xs: readonly unknown[]) => xs.map((x) => JSON.stringify(x)).sort();

// ---------------------------------------------------------------------------
// 1. Golden files
// ---------------------------------------------------------------------------

describe("Turn Snapshot slice 5B — golden files from the bash collectors (ADR-0043 D4)", () => {
  test("the golden corpus is present and covers every collector (guards a vacuous pass)", () => {
    assert.ok(goldenFiles.length >= 90, `expected the captured corpus, found ${goldenFiles.length} files`);
    const covered = new Set(goldenFiles.flatMap((f) => loadGolden(f).collectors));
    assert.deepEqual([...covered].sort(), Object.keys(REMAINING_COLLECTORS).sort());
  });

  for (const file of goldenFiles) {
    const g = loadGolden(file);
    test(`golden: ${g.name}`, async () => {
      const r = await runWorld(g);
      assert.equal(r.code, 0);
      assert.deepEqual(r.values, g.expected.values, "the typed values must match the golden");
      assert.deepEqual(r.stderrNotes, g.expected.stderrNotes);
      // The TS collectors read concurrently, so the order differs; the set may not.
      assert.deepEqual(sortedJson(r.ghCalls), sortedJson(g.expected.ghCalls), "gh argv (minus --jq) must match the bash's calls");
      assert.deepEqual([...r.httpCalls].sort(), [...g.expected.httpCalls].sort());
      assert.deepEqual(r.redisWrites, g.expected.redisWrites);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Ported behavioural cases
// ---------------------------------------------------------------------------

const BOARD = "issue-list:-:number,labels";
const HITL = `issue-list:${HITL_GRILL_LABEL}:number`;
const issue = (n: number, ...labels: string[]) => ({ number: n, labels: labels.map((name) => ({ name })) });
function boardOf(counts: Record<string, number>): ReturnType<typeof issue>[] {
  const label: Record<string, string[]> = {
    ready_for_agent: ["ready-for-agent"],
    needs_research: ["needs-research"],
    needs_triage: ["needs-triage"],
    arch_sourced: [ARCH_SCAN_LABEL],
    cleanup_sourced: ["cleanup-scan"],
    skill_prune_sourced: ["skill-prune"],
    enhancement_sourced: ["enhancement"],
  };
  const out: ReturnType<typeof issue>[] = [];
  for (const [k, n] of Object.entries(counts)) for (let i = 0; i < n; i++) out.push(issue(out.length + 1, ...(label[k] as string[])));
  return out;
}
async function arch(counts: Record<string, number>, extra: Partial<World> = {}): Promise<Record<string, string>> {
  return (await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { json: boardOf(counts) } }, redis: {}, ...extra })).view;
}
async function hitl(script: GhScript | undefined): Promise<Record<string, string>> {
  return (await runWorld({ collectors: ["hitl-grill"], gh: script === undefined ? {} : { [HITL]: script } })).view;
}
const nums = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1 }));

describe("hitl-grill inbox saturation signals (issue #4391; ported from autopilot-hitl-grill-saturation-signal)", () => {
  test("documents the inbox cap as a constant (10 — the arch-scan 'park NOTHING' number)", () => {
    assert.equal(HITL_GRILL_INBOX_CAP, 10, "hydra-architecture-scan.md step 4c: 'At 10 or more open hitl-grill issues, park NOTHING'");
  });

  test("reads the inbox depth via a dedicated --label hitl-grill read (the arch-scan step-4c query)", async () => {
    const r = await runWorld({ collectors: ["hitl-grill"], gh: { [HITL]: { json: nums(3) } } });
    assert.deepEqual(r.ghCalls, [["issue", "list", "--repo", DEFAULT_GITHUB_REPO, "--state", "open", "--label", "hitl-grill", "--limit", "100", "--json", "number"]]);
  });

  test("saturated uses an INCLUSIVE >= cap comparison (unlike the siblings' strict >)", async () => {
    assert.deepEqual(await hitl({ json: nums(9) }), { hitl_grill_open: "9", hitl_grill_saturated: "false" });
    assert.deepEqual(await hitl({ json: nums(10) }), { hitl_grill_open: "10", hitl_grill_saturated: "true" });
    assert.deepEqual(await hitl({ json: nums(11) }), { hitl_grill_open: "11", hitl_grill_saturated: "true" });
  });

  test("a failed gh read degrades to open=0 AND saturated=true — never a fake 'inbox empty'", async () => {
    assert.deepEqual(await hitl({ exitCode: 1 }), { hitl_grill_open: "0", hitl_grill_saturated: "true" });
  });

  test("garbage (non-JSON) output degrades the same way", async () => {
    assert.deepEqual(await hitl({ raw: "gh: error (rate limit)" }), { hitl_grill_open: "0", hitl_grill_saturated: "true" });
  });

  test("a healthy read over an EMPTY inbox prints 0 and is NOT saturated", async () => {
    assert.deepEqual(await hitl({ json: [] }), { hitl_grill_open: "0", hitl_grill_saturated: "false" });
  });

  describe("readHitlGrillOpenCount (the shared count read)", () => {
    const portReturning = (read: GhJsonRead, seen: Array<[string, number]> = []) =>
      ({ openIssuesWithLabel: async (label: string, limit: number) => { seen.push([label, limit]); return read; } }) as unknown as TurnSnapshotGithub;

    test("returns the open count from the same label read the collector issues", async () => {
      const seen: Array<[string, number]> = [];
      assert.equal(await readHitlGrillOpenCount(portReturning({ kind: "ok", data: nums(7) }, seen), 55), 7);
      assert.deepEqual(seen, [["hitl-grill", 55]]);
    });

    test("returns null (not 0) when the read is empty or unparseable", async () => {
      assert.equal(await readHitlGrillOpenCount(portReturning({ kind: "empty" }), 100), null);
      assert.equal(await readHitlGrillOpenCount(portReturning({ kind: "unparseable" }), 100), null);
    });
  });

  test("the crash fallback carries the same suppressing defaults", () => {
    assert.deepEqual(fallbackView("hitl-grill"), { hitl_grill_open: "0", hitl_grill_saturated: "true" });
  });

  test("a failed hitl-grill read does NOT flip the orch-board degraded flag (the #4130 three-read enumeration is unchanged)", async () => {
    const r = await runWorld({ collectors: ["arch-cleanup-boards", "hitl-grill"], gh: { [BOARD]: { json: [] } }, redis: {} });
    assert.equal(r.view.orch_board_signals_degraded, "false");
    assert.equal(r.view.hitl_grill_saturated, "true");
    assert.equal(r.values["arch-cleanup-boards"].orchBoardDegraded, "0");
  });

  test("the inbox depth is its own read, NOT folded into the shared ARCH board read", async () => {
    // The board read is capped at the page size over the WHOLE board, so a
    // fold would under-count past it; hitl-grill counts only its labelled read.
    const r = await runWorld({ collectors: ["hitl-grill"], gh: { [BOARD]: { json: boardOf({ needs_triage: 50 }) }, [HITL]: { json: nums(2) } } });
    assert.equal(r.view.hitl_grill_open, "2");
    assert.ok(!r.ghCalls.some((a) => ghKey(a) === BOARD), "hitl-grill must not read the shared board");
  });
});

describe("architecture fallback signals (issue #789; ported from autopilot-arch-fallback-signals)", () => {
  test("defines the stable architecture-sourced label", () => {
    assert.equal(ARCH_SCAN_LABEL, "architecture-scan");
  });

  test("documents the saturation cap as a constant (6, within 5-10)", () => {
    assert.ok(ARCH_BOARD_SATURATION_CAP >= 5 && ARCH_BOARD_SATURATION_CAP <= 10);
  });

  test("emits the unified orch_backfill_idle signal + arch_* keys, counting the architecture-scan label", async () => {
    const out = await arch({ arch_sourced: 2 });
    assert.equal(out.orch_backfill_idle, "true");
    assert.equal(out.arch_board_open_scan, "2");
    assert.ok("arch_board_saturated" in out);
    assert.ok(!("arch_fallback_due" in out), "the old arch_fallback_due emit must be gone (unified)");
  });

  test("orch_backfill_idle=true ONLY when the board is fully idle", async () => {
    const out = await arch({});
    assert.equal(out.orch_backfill_idle, "true");
    assert.equal(out.arch_board_saturated, "false");
  });

  test("orch_backfill_idle=false when any actionable label count is non-zero", async () => {
    for (const label of ["ready_for_agent", "needs_research", "needs_triage"]) {
      assert.equal((await arch({ [label]: 2 })).orch_backfill_idle, "false", `non-zero ${label} must suppress backfill-idle`);
    }
  });

  test("arch_board_saturated uses a strict > cap comparison", async () => {
    const atCap = await arch({ arch_sourced: 6 });
    assert.equal(atCap.arch_board_saturated, "false", "== cap is not saturated");
    assert.equal(atCap.arch_board_open_scan, "6");
    const overCap = await arch({ arch_sourced: 7 });
    assert.equal(overCap.arch_board_saturated, "true", "> cap is saturated");
    assert.equal(overCap.arch_board_open_scan, "7");
  });

  test("malformed board JSON degrades to safe zeros", async () => {
    // The bash's `--jq` failed on a malformed payload, so gh printed nothing —
    // the #4130 suppressing arm (never idle, never saturated).
    const out = (await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { raw: "not json" } }, redis: {} })).view;
    assert.equal(out.arch_board_open_scan, "0");
    assert.equal(out.arch_board_saturated, "false");
    assert.equal(out.orch_backfill_idle, "false");
  });
});

describe("arch_board_saturated enhancement>20 fold (issue #4657; ported from autopilot-arch-fallback-signals)", () => {
  test("documents the enhancement saturation cap as a constant (20)", () => {
    assert.equal(ARCH_BOARD_ENHANCEMENT_CAP, 20);
  });

  test("the enhancement count comes from the SAME single board read (no second gh call)", async () => {
    const r = await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { json: boardOf({ enhancement_sourced: 3 }) } }, redis: {} });
    assert.equal(r.view.arch_board_open_enhancements, "3");
    assert.deepEqual(r.ghCalls.map(ghKey), [BOARD]);
  });

  test("enhancement_sourced at the cap (20) does NOT saturate; over the cap (21) does", async () => {
    const atCap = await arch({ enhancement_sourced: 20 });
    assert.equal(atCap.arch_board_saturated, "false");
    assert.equal(atCap.arch_board_open_enhancements, "20");
    const overCap = await arch({ enhancement_sourced: 21 });
    assert.equal(overCap.arch_board_saturated, "true", "> cap saturates even with arch_sourced=0");
    assert.equal(overCap.arch_board_open_enhancements, "21");
  });

  test("the architecture-scan arm still saturates alone when enhancement_sourced=0", async () => {
    const out = await arch({ arch_sourced: 7 });
    assert.equal(out.arch_board_saturated, "true");
    assert.equal(out.arch_board_open_enhancements, "0");
  });

  test("a board without enhancement issues reads an enhancement count of 0", async () => {
    const out = await arch({ arch_sourced: 1 });
    assert.equal(out.arch_board_open_enhancements, "0");
    assert.equal(out.arch_board_saturated, "false");
  });

  test("both degraded arms (failed read, crash fallback) read arch_board_open_enhancements=0", async () => {
    assert.equal((await runWorld({ collectors: ["arch-cleanup-boards"], gh: {}, redis: {} })).view.arch_board_open_enhancements, "0");
    assert.equal(fallbackView("arch-cleanup-boards").arch_board_open_enhancements, "0");
  });
});

describe("orch board degraded flag — the ARCH read (issue #4130; ported from autopilot-arch-fallback-signals)", () => {
  test("a failed ARCH read never substitutes fake zeros into the idle computation", async () => {
    const out = (await runWorld({ collectors: ["arch-cleanup-boards"], gh: {}, redis: {} })).view;
    assert.equal(out.orch_backfill_idle, "false", "an all-zero board computed from a read that never happened is the inverse-fire bug");
  });

  test("a failed ARCH read takes the suppressing arm and flags the lane degraded", async () => {
    const r = await runWorld({ collectors: ["arch-cleanup-boards"], gh: {}, redis: {} });
    assert.deepEqual(r.view, {
      arch_last_run_iso: "",
      orch_backfill_idle: "false",
      arch_board_open_scan: "0",
      arch_board_open_enhancements: "0",
      arch_board_saturated: "false",
      cleanup_board_open_scan: "0",
      cleanup_board_saturated: "false",
      skill_prune_board_open: "0",
      skill_prune_board_saturated: "false",
      orch_board_signals_degraded: "true",
    });
    assert.equal(r.values["arch-cleanup-boards"].orchBoardDegraded, "1");
  });

  test("orch_board_signals_degraded is set on both branches and folds in an earlier orch read failure", async () => {
    const healthy = await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { json: [] } }, redis: {} });
    assert.equal(healthy.view.orch_board_signals_degraded, "false");
    const upstream = await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { json: [] } }, redis: {}, orchBoardDegraded: "1" });
    assert.equal(upstream.view.orch_board_signals_degraded, "true");
    assert.equal(upstream.values["arch-cleanup-boards"].orchBoardDegraded, "1");
  });
});

describe("skill-prune cap pair on every arm (issue #4607; ported from decide-signal-classes)", () => {
  test("the healthy arm, the failed-read arm and the crash fallback each carry both keys", async () => {
    const pair = (v: Record<string, string>) => ({ open: v.skill_prune_board_open, saturated: v.skill_prune_board_saturated });
    const healthy = (await runWorld({ collectors: ["arch-cleanup-boards"], gh: { [BOARD]: { json: boardOf({ skill_prune_sourced: 4 }) } }, redis: {} })).view;
    const failed = (await runWorld({ collectors: ["arch-cleanup-boards"], gh: {}, redis: {} })).view;
    const crash = fallbackView("arch-cleanup-boards");
    assert.deepEqual(pair(healthy), { open: "4", saturated: "true" });
    for (const v of [failed, crash]) assert.deepEqual(pair(v), { open: "0", saturated: "false" });
  });
});

const RUNS = "/autopilot/runs?limit=14";
/** A run-found crash bundle with every legacy drill trigger empty. */
function emptyBundle(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runFound: true,
    run: { run_id: "run-4584", term_reason: "crash", crash_detail: { exit_code: 1 } },
    dispatches: [{ cycleId: "", flagged: false, undrillable: true, abandonReason: "run-crash" }],
    reflections: [],
    stuckSignals: [],
    recommendations: [],
    ...over,
  };
}
async function drillable(bundle: unknown): Promise<string> {
  const r = await runWorld({
    collectors: ["retro"],
    http: {
      [RUNS]: { body: JSON.stringify({ runs: [{ run_id: "run-4584", status: "ended" }] }) },
      "/autopilot/runs/run-4584/retro": { body: JSON.stringify(bundle) },
    },
  });
  return r.view.retro_run_drillable as string;
}

describe("retro_run_drillable reads runFlagged (#4584; ported from autopilot-collect-state-signals)", () => {
  test("runFlagged=true with everything else empty -> true", async () => {
    assert.equal(await drillable(emptyBundle({ runFlagged: true, runFlagReason: "crash" })), "true");
  });

  test("runFlagged absent with everything else empty -> false (older server; no shell re-derivation)", async () => {
    assert.equal(await drillable(emptyBundle()), "false");
  });

  test("runFlagged=false with everything else empty -> false", async () => {
    assert.equal(await drillable(emptyBundle({ runFlagged: false, runFlagReason: null })), "false");
  });

  test("runFlagged truthy-but-not-true (string) -> false", async () => {
    assert.equal(await drillable(emptyBundle({ runFlagged: "true" })), "false");
  });

  test("runFound=false still degrades to true (#4244 regression)", async () => {
    assert.equal(await drillable(emptyBundle({ runFound: false, runFlagged: false })), "true");
  });

  test("the predicate never reads term_reason or crash_detail directly", () => {
    // Behavioural form of the old source pin: a run view that SAYS crash, with
    // no runFlagged, still reads not-drillable — only the TS-computed runFlagged counts.
    assert.equal(foldRetroBundle(JSON.stringify(emptyBundle({ run: { term_reason: "crash", crash_detail: { exit_code: 9 } } }))), false);
  });
});

const MAPS = "issue-list:wayfinder:map:number,labels";
describe("wayfinder frontier no-pick sentinel (#3400; ported from autopilot-scripts)", () => {
  test("a map whose only line is the in-flight count (no space) yields NO pick — never issue-0", async () => {
    // The `cut -s` semantics: the no-pick sentinel `0` has no delimiter, so
    // neither the pick number nor the ticket type is extracted.
    assert.deepEqual(foldWayfinderFrontier(["0"]), { frontier: null, ticketType: "", inflightGlobal: 0 });
    const r = await runWorld({
      collectors: ["wayfinder-frontier"],
      gh: { [MAPS]: { json: [issue(10, "wayfinder:map")] }, "graphql:10": { json: { data: { repository: { issue: { subIssues: { nodes: [] } } } } } } },
    });
    assert.equal(r.view.wayfinder_orch_frontier, "none");
    assert.equal(r.view.wayfinder_orch_ticket_type, "");
  });
});

const TICKETS = `issue-list:${NEEDS_TICKETS_LABEL}:number,assignees`;
const tickets = async (script: GhScript | undefined) =>
  runWorld({ collectors: ["tickets"], gh: script === undefined ? {} : { [TICKETS]: script } });
describe("tickets_orch producer (#4014; ported from autopilot-scripts)", () => {
  test("tickets_available is a direct true/false boolean (not a count)", async () => {
    const yes = (await tickets({ json: [{ number: 5, assignees: [] }, { number: 6, assignees: [] }] })).view;
    const no = (await tickets({ json: [] })).view;
    assert.equal(yes.tickets_available, "true");
    assert.equal(no.tickets_available, "false");
  });

  test("board condition is the EXISTING needs-tickets label (no new label)", async () => {
    const r = await tickets({ json: [] });
    assert.deepEqual(r.ghCalls, [["issue", "list", "--repo", DEFAULT_GITHUB_REPO, "--state", "open", "--label", "needs-tickets", "--limit", "100", "--json", "number,assignees"]]);
  });

  test("excludes currently-assigned needs-tickets issues (in-flight dedup)", async () => {
    const out = (await tickets({ json: [{ number: 3, assignees: [{ login: "a" }] }, { number: 9, assignees: [] }] })).view;
    assert.equal(out.tickets_orch_pending_spec, "issue-9");
  });

  test("emits the companion tickets_orch_pending_spec ref (verbatim-string seam)", async () => {
    assert.equal((await tickets({ json: [{ number: 42, assignees: [] }] })).view.tickets_orch_pending_spec, "issue-42");
    assert.equal((await tickets({ json: [] })).view.tickets_orch_pending_spec, "none");
  });

  test("promotes only a bare positive integer (fail-closed on gh-down / empty lane)", async () => {
    for (const script of [{ exitCode: 1 }, { json: [] }, { json: [{ number: null, assignees: [] }] }, { json: [{ number: 7.5, assignees: [] }] }]) {
      assert.deepEqual((await tickets(script)).view, { tickets_available: "false", tickets_orch_pending_spec: "none" });
    }
  });
});

describe("unified orch_backfill_idle signal (issue #959; ported from autopilot-idle)", () => {
  test("emits orch_backfill_idle as the single canonical board-idle line", async () => {
    const out = await arch({});
    assert.ok("orch_backfill_idle" in out);
    assert.ok(!("arch_fallback_due" in out), "the pre-#959 name must be gone from the emit (no dual emission)");
  });

  test("orch_backfill_idle=true iff all four actionable counts are zero", async () => {
    assert.equal((await arch({})).orch_backfill_idle, "true", "fully-idle board → true");
  });

  test("orch_backfill_idle is board-only: the retired anchor work-queue has no term in the verdict", async () => {
    assert.equal((await arch({})).orch_backfill_idle, "true", "an empty board is idle with no queue read at all");
    assert.equal(REMAINING_COLLECTORS["redis-queues" as keyof typeof REMAINING_COLLECTORS], undefined, "the redis-queues collector is gone");
  });

  test("orch_backfill_idle=false when any actionable label count is non-zero", async () => {
    for (const label of ["ready_for_agent", "needs_research", "needs_triage"]) {
      assert.equal((await arch({ [label]: 1 })).orch_backfill_idle, "false", `non-zero ${label} must suppress orch_backfill_idle`);
    }
  });
});

const mapRow = (num: number, extraLabels: string[] = []) => ({ number: num, labels: [{ name: "wayfinder:map" }, ...extraLabels.map((name) => ({ name }))] });
const approvedMaps = (maps: unknown[]): number[] => {
  const r = foldWayfinderMaps({ kind: "ok", data: maps });
  assert.ok(r.ok);
  return r.value.map(Number);
};

describe("wayfinder destination-gate approved-map guard (issue #3353; ported from autopilot-decide)", () => {
  test("AC #1: a destination-pending map is EXCLUDED from the frontier walk (its AFK ticket is not dispatched)", () => {
    const admitted = approvedMaps([mapRow(900, ["wayfinder:destination-pending"]), mapRow(901)]);
    assert.ok(!admitted.includes(900), "a wayfinder:destination-pending map must NOT enter the map list the frontier walk runs over");
    assert.ok(admitted.includes(901), "an approved map (no gate label) must remain dispatchable alongside the excluded pending one");
  });

  test("AC #2: removing wayfinder:destination-pending makes the map dispatchable on the next tick", () => {
    assert.deepEqual(approvedMaps([mapRow(900, ["wayfinder:destination-pending"]), mapRow(901)]), [901]);
    assert.deepEqual(approvedMaps([mapRow(900), mapRow(901)]), [900, 901]);
  });

  test("guard is label-specific — an unrelated wayfinder label does NOT gate a map", () => {
    assert.deepEqual(approvedMaps([mapRow(902, ["wayfinder:charting"])]), [902]);
  });

  test("output is deterministically sorted (stable frontier pick across ticks)", () => {
    assert.deepEqual(approvedMaps([mapRow(905), mapRow(901), mapRow(903)]), [901, 903, 905]);
  });
});

function wfNode(num: number, type: string, opts: { assigned?: boolean; blockedByOpen?: number } = {}) {
  return {
    number: num,
    state: "OPEN",
    labels: { nodes: [{ name: type }] },
    assignees: { totalCount: opts.assigned ? 1 : 0 },
    blockedBy: { nodes: opts.blockedByOpen != null ? [{ number: opts.blockedByOpen, state: "OPEN" }] : [] },
  };
}
const perMap = (nodes: unknown[]): string => {
  const r = foldWayfinderMapLine({ kind: "ok", data: { data: { repository: { issue: { subIssues: { nodes } } } } } });
  assert.ok(r.ok);
  return r.value;
};

describe("wayfinder saturation guards: in-flight count + per-map single-flight (issue #3354; ported from autopilot-decide)", () => {
  test("AC #1: HITL-typed tickets (grilling/prototype) are NEVER counted or picked", () => {
    assert.equal(perMap([wfNode(30, "wayfinder:grilling", { assigned: true }), wfNode(31, "wayfinder:prototype")]), "0");
  });

  test("picks an unblocked, unassigned AFK ticket when the map has zero in-flight", () => {
    assert.equal(perMap([wfNode(40, "wayfinder:research")]), "0 40 research");
  });

  test("per-map single-flight (AC #2): an in-flight worker WITHHOLDS a second pick on the same map", () => {
    assert.equal(perMap([wfNode(41, "wayfinder:task", { assigned: true }), wfNode(42, "wayfinder:research")]), "1");
  });

  test("in-flight count reflects assigned AFK tickets (feeds the global cap)", () => {
    assert.equal(perMap([wfNode(50, "wayfinder:task", { assigned: true }), wfNode(51, "wayfinder:research", { assigned: true })]), "2");
  });

  test("a blocked AFK ticket is not picked (in-flight 0, no pick)", () => {
    assert.equal(perMap([wfNode(60, "wayfinder:research", { blockedByOpen: 999 })]), "0");
  });

  test("an empty frontier yields in-flight 0 and no pick", () => {
    assert.equal(perMap([]), "0");
  });
});

describe("retro_run_drillable bundle reducer (issue #3871; ported from autopilot-decide)", () => {
  test("sanity: the reducer actually reads dispatches[].flagged (guard is not vacuous)", () => {
    const base = { runFound: true, dispatches: [{ flagged: false }], reflections: [], stuckSignals: [], recommendations: [] };
    assert.equal(foldRetroBundle(JSON.stringify(base)), false);
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, dispatches: [{ flagged: true }] })), true);
  });

  test("correction (c), case 1/3: bundle fetch fails (transport error) degrades to drillable=true", async () => {
    const r = await runWorld({
      collectors: ["retro"],
      http: { [RUNS]: { body: JSON.stringify({ runs: [{ run_id: "r1", status: "ended" }] }) }, "/autopilot/runs/r1/retro": { network: true } },
    });
    assert.equal(r.view.retro_run_drillable, "true", "a failed fetch must fail OPEN (dispatch anyway), never silently suppress");
  });

  test("correction (c), case 2/3: bundle response body is empty degrades to drillable=true", () => {
    assert.equal(foldRetroBundle(""), true, "an empty response body must fail OPEN (dispatch anyway)");
  });

  test("correction (c), case 3/3: unparseable (malformed, non-JSON) bundle response degrades to drillable=true", () => {
    assert.equal(foldRetroBundle("<html>502 Bad Gateway</html>"), true);
  });

  test("a non-dict JSON payload (e.g. bare `null` or an array) degrades to drillable=true", () => {
    assert.equal(foldRetroBundle("null"), true);
  });

  test("issue #4244: a parsed bundle whose runFound is not strictly true degrades to drillable=true", () => {
    const empty = { dispatches: [], reflections: [], stuckSignals: [], recommendations: [] };
    assert.equal(foldRetroBundle(JSON.stringify({ ...empty, runFound: false })), true);
    assert.equal(foldRetroBundle(JSON.stringify({ ...empty, runFound: "true" })), true, "only strictly-boolean true attests a found run");
  });

  test("emits false ONLY on a successfully-parsed, run-found bundle with every drill input empty", () => {
    assert.equal(foldRetroBundle(JSON.stringify({ runFound: true, dispatches: [], reflections: [], stuckSignals: [], recommendations: [] })), false);
  });

  test("a minimal `{}` bundle degrades to drillable=true (missing runFound = unreadable run record, issue #4244)", () => {
    assert.equal(foldRetroBundle("{}"), true);
  });

  test("emits true when any dispatch is flagged for drill, even with empty reflections/stuckSignals/recommendations", () => {
    assert.equal(foldRetroBundle(JSON.stringify({ dispatches: [{ flagged: false }, { flagged: true }], reflections: [], stuckSignals: [], recommendations: [] })), true);
  });

  test("emits true when reflections/stuckSignals/recommendations carry entries even with no flagged dispatch", () => {
    for (const field of ["reflections", "stuckSignals", "recommendations"]) {
      const bundle = { dispatches: [{ flagged: false }], reflections: [], stuckSignals: [], recommendations: [], [field]: [{ any: "entry" }] };
      assert.equal(foldRetroBundle(JSON.stringify(bundle)), true, `a non-empty "${field}" alone must make the bundle drillable`);
    }
  });

  test("candidate-run-id reducer: picks the most-recent (first) non-running run's run_id", () => {
    const runs = foldRetroRuns(
      JSON.stringify({
        runs: [
          { run_id: "run-newest-still-running", status: "running" },
          { run_id: "run-most-recent-completed", status: "ended" },
          { run_id: "run-older-completed", status: "completed" },
        ],
      }),
    );
    assert.deepEqual(runs, { ok: true, value: { available: true, candidate: "run-most-recent-completed" } });
  });

  test("candidate-run-id reducer: no candidate when every run is still running", () => {
    const runs = foldRetroRuns(JSON.stringify({ runs: [{ run_id: "run-a", status: "running" }, { run_id: "run-b", status: "" }] }));
    assert.deepEqual(runs, { ok: true, value: { available: false, candidate: null } });
  });
});

// ---------------------------------------------------------------------------
// 3. Interface cases
// ---------------------------------------------------------------------------

describe("retro_run_drillable reads novelStuckSignals (#5029)", () => {
  const sig = [{ type: "unproductive-loop", severity: "warn" }];
  const base = { runFound: true, dispatches: [], reflections: [], recommendations: [] };

  test("present-and-empty novelStuckSignals suppresses a non-empty stuckSignals", () => {
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, stuckSignals: sig, novelStuckSignals: [] })), false);
  });

  test("absent novelStuckSignals keeps today's stuckSignals clause", () => {
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, stuckSignals: sig })), true);
  });

  test("non-empty novelStuckSignals is drillable; other triggers still fire when novelty is empty", () => {
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, stuckSignals: sig, novelStuckSignals: sig })), true);
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, stuckSignals: sig, novelStuckSignals: [], runFlagged: true })), true);
    assert.equal(foldRetroBundle(JSON.stringify({ ...base, stuckSignals: sig, novelStuckSignals: [], recommendations: [{}] })), true);
  });
});

describe("retro pre-check ignores live-run stuck signals (#6234)", () => {
  const [liveType] = [...LIVE_RUN_SIGNAL_TYPES];
  const live = { type: liveType, severity: "warn", summary: "s", evidence: {} };
  const other = { type: "unproductive-loop", severity: "critical", summary: "s", evidence: {} };
  const base = { runFound: true, dispatches: [], reflections: [], recommendations: [] };
  const decide = (over: Record<string, unknown>) => foldRetroBundleDecision(JSON.stringify({ ...base, ...over }));

  test("a live-run signal alone in novelStuckSignals folds none", () => {
    assert.deepEqual(decide({ stuckSignals: [live], novelStuckSignals: [live] }), { reason: "none", signalKey: null });
  });

  test("a live-run signal alone in the stuckSignals fallback folds none", () => {
    assert.deepEqual(decide({ stuckSignals: [live] }), { reason: "none", signalKey: null });
  });

  test("a live-run signal beside another type is drillable and keyed on the other", () => {
    assert.deepEqual(decide({ novelStuckSignals: [live, other] }), { reason: "novel-stuck-signal", signalKey: stuckSignalKey(other as never) });
  });

  test("a live-run signal does not suppress a later recommendations clause", () => {
    assert.equal(decide({ novelStuckSignals: [live], recommendations: [{}] }).reason, "recommendations");
  });

  test("a live-run signal does not suppress a later run-flagged clause", () => {
    assert.equal(decide({ novelStuckSignals: [live], runFlagged: true }).reason, "run-flagged");
  });

  test("a non-object element still counts with a null key", () => {
    assert.deepEqual(decide({ novelStuckSignals: ["x"] }), { reason: "novel-stuck-signal", signalKey: null });
  });

  test("an object without a string type still counts with a null key", () => {
    assert.deepEqual(decide({ novelStuckSignals: [{ severity: "warn" }] }), { reason: "novel-stuck-signal", signalKey: null });
  });

  test("the collector passes the deciding signal key through", async () => {
    const o = await collectRetro({
      github: {} as any,
      hydra: createTurnSnapshotHydra({
        baseUrl: BASE,
        transport: async (url) => {
          const path = url.slice(`${BASE}/api`.length);
          if (path.startsWith("/autopilot/runs?")) return { status: 200, body: JSON.stringify({ runs: [{ run_id: "r1", status: "ended" }] }) };
          if (path === "/qa/review-retro") return { status: 200, body: JSON.stringify({ due: false }) };
          return { status: 200, body: JSON.stringify({ ...base, novelStuckSignals: [other] }) };
        },
      }),
    } as any);
    assert.equal(o.value.drillableSignalKey, stuckSignalKey(other as never));
  });
});

describe("Turn Snapshot Redis port — bounded, fail-open, closes", () => {
  function ops(over: Partial<TurnSnapshotRedisOps>, log: string[]): TurnSnapshotRedisOps {
    return {
      scoutLastCalendarWalk: async () => "iso",
      architectureLastRun: async () => null,
      scoutTokens: async () => "12",
      mirrorScoutSpend: async (d, v, t) => void log.push(`set ${d} ${v} ${t}`),
      open: () => void log.push("open"),
      close: () => void log.push("close"),
      ...over,
    };
  }

  test("a healthy op resolves ok; open happens once, close only after an op", async () => {
    const log: string[] = [];
    const r = createTurnSnapshotRedis({ ops: ops({}, log) });
    r.close();
    assert.deepEqual(log, [], "close before any call must not touch the connection");
    assert.deepEqual(await r.architectureLastRun(), { ok: true, value: null });
    assert.deepEqual(await r.mirrorScoutSpend("2026-10-07", "12", 604800), { ok: true, value: true });
    r.close();
    assert.deepEqual(log, ["open", "set 2026-10-07 12 604800", "close"]);
  });

  test("a throwing op is ok:false, never a throw", async () => {
    const r = createTurnSnapshotRedis({ ops: ops({ scoutTokens: async () => Promise.reject(new Error("ECONNREFUSED")) }, []) });
    assert.deepEqual(await r.scoutTokens("d"), { ok: false, reason: "redis-unreachable: ECONNREFUSED" });
  });

  test("an error REPLY is classed redis-reply (reachable), not unreachable", async () => {
    const replyErr = Object.assign(new Error("WRONGTYPE Operation against a key holding the wrong kind of value"), { name: "ReplyError" });
    const r = createTurnSnapshotRedis({ ops: ops({ scoutTokens: async () => Promise.reject(replyErr) }, []) });
    assert.deepEqual(await r.scoutTokens("d"), { ok: false, reason: `redis-reply: ${replyErr.message}` });
  });

  test("scout skips the spend-mirror SET when the token read found Redis unreachable, but not on an error reply", async () => {
    const log: string[] = [];
    const base = { github: createTurnSnapshotGithub({ transport: async () => ({ ok: false, stderr: "" }), repo: DEFAULT_GITHUB_REPO }), now: () => 0, ghListLimit: 100, orchBoardDegraded: "0" };
    const replyErr = Object.assign(new Error("WRONGTYPE"), { name: "ReplyError" });
    const down = createTurnSnapshotRedis({ ops: ops({ scoutTokens: async () => Promise.reject(new Error("ECONNREFUSED")) }, log) });
    const skipped = await collectScout({ ...base, redis: down });
    assert.deepEqual(skipped.value.mirrored, { ok: false, reason: "skipped-redis-unreachable" });
    assert.ok(!log.some((l) => l.startsWith("set")), "no SET when Redis is unreachable");
    const reachable = createTurnSnapshotRedis({ ops: ops({ scoutTokens: async () => Promise.reject(replyErr) }, log) });
    await collectScout({ ...base, redis: reachable });
    assert.ok(log.includes("set 1970-01-01 0 604800"), "an error reply still mirrors the normalised 0, as the bash did");
  });

  test("a hung op times out as ok:false instead of wedging the turn", async () => {
    const r = createTurnSnapshotRedis({ ops: ops({ architectureLastRun: () => new Promise(() => {}) }, []), timeoutMs: 20 });
    const started = Date.now();
    assert.deepEqual(await r.architectureLastRun(), { ok: false, reason: "redis-unreachable: timed out after 20ms" });
    assert.ok(Date.now() - started < 2000);
  });
});

describe("Turn Snapshot slice 5B — payload shapes and the gawk line (ported from the jq parity leaf, #5084)", () => {
  test("a payload's size: null 0, an object's keys, a number's magnitude — a boolean has none and degrades", async () => {
    const hitl = async (json: unknown) => (await runWorld({ collectors: ["hitl-grill"], gh: { [`issue-list:${HITL_GRILL_LABEL}:number`]: { json } } })).values["hitl-grill"];
    assert.deepEqual(await hitl(null), { ok: true, value: { open: 0, saturated: false } });
    assert.deepEqual(await hitl({ a: 1, b: 2 }), { ok: true, value: { open: 2, saturated: false } });
    assert.deepEqual(await hitl(-3), { ok: true, value: { open: 3, saturated: false } });
    assert.deepEqual(await hitl(true), { ok: false, reason: DEGRADE.MALFORMED_PAYLOAD });
  });

  test("map numbers walk null < false < true < numbers < strings < lists, stopping at the first non-integer", () => {
    const maps = (numbers: unknown[]) => foldWayfinderMaps({ kind: "ok", data: numbers.map((number) => ({ number, labels: [{ name: "wayfinder:map" }] })) });
    assert.deepEqual(maps([3, "2", true, 1, [0], { a: 1 }, false]), { ok: true, value: ["0", "1", "1", "3", "2"] });
    assert.deepEqual(maps([3, null, 1]), { ok: true, value: [] }, "a null number sorts first and ends the walk");
    assert.deepEqual(maps(["10", "9", "x"]), { ok: true, value: ["10", "9"] }, "strings walk in code-point order");
  });

  test("a string assignee count ranks above every number, so it counts as in flight", () => {
    const node = (totalCount: unknown) => ({ number: 7, state: "OPEN", labels: { nodes: [{ name: "wayfinder:task" }] }, assignees: { totalCount }, blockedBy: { nodes: [] } });
    const line = (totalCount: unknown) => foldWayfinderMapLine({ kind: "ok", data: { data: { repository: { issue: { subIssues: { nodes: [node(totalCount)] } } } } } });
    assert.deepEqual(line("1"), { ok: true, value: "1" });
    assert.deepEqual(line(0), { ok: true, value: "0 7 task" });
    assert.deepEqual(line(null), { ok: true, value: "0" }, "a null count is neither in flight nor unassigned");
  });

  test("the pick's number text: a string verbatim, anything else as JSON (only a bare digit string promotes)", async () => {
    const pick = async (number: unknown) =>
      (await runWorld({ collectors: ["tickets"], gh: { [`issue-list:${NEEDS_TICKETS_LABEL}:number,assignees`]: { json: [{ number, assignees: [] }] } } })).values.tickets;
    assert.deepEqual(await pick("12"), { ok: true, value: "12" });
    assert.deepEqual(await pick(12), { ok: true, value: "12" });
    assert.deepEqual(await pick(null), { ok: true, value: null });
    assert.deepEqual(await pick([1, "a"]), { ok: true, value: null });
  });

  test("the wayfinder GraphQL query is built from the resolved repo, not a literal", () => {
    assert.match(wayfinderFrontierQuery("acme/widgets"), /repository\(owner:"acme", name:"widgets"\)/);
  });
});

describe("Turn Snapshot wayfinder — bounded GraphQL fan-out", () => {
  test("mapWithConcurrency keeps input order and never exceeds the limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0, 6], 3, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    assert.deepEqual(out, [50, 10, 40, 20, 30, 0, 60]);
    assert.ok(peak <= 3, `peak concurrency ${peak} exceeded the limit`);
    assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), []);
  });

  test("the frontier walk caps concurrent per-map GraphQL reads and still picks the first map in order", async () => {
    assert.equal(WAYFINDER_GRAPHQL_CONCURRENCY, 4);
    const maps = Array.from({ length: 30 }, (_, i) => issue(100 + i, "wayfinder:map"));
    let inFlight = 0;
    let peak = 0;
    const github = createTurnSnapshotGithub({ transport: async () => ({ ok: false, stderr: "" }), repo: DEFAULT_GITHUB_REPO });
    const r = await collectWayfinderFrontier({
      github: {
        ...github,
        openIssueLabelsWithLabel: async () => ({ kind: "ok", data: maps }),
        wayfinderMapSubIssues: async (n) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          // Later maps answer FASTER, so an order bug would surface as a later pick.
          await new Promise((res) => setTimeout(res, 140 - Number(n)));
          inFlight--;
          const nodes = Number(n) >= 110 ? [wfNode(Number(n) * 10, "wayfinder:task")] : [];
          return { kind: "ok", data: { data: { repository: { issue: { subIssues: { nodes } } } } } };
        },
      },
      hydra: createTurnSnapshotHydra({ baseUrl: BASE, transport: async () => assert.fail("no HTTP read") }),
      ghListLimit: 100,
    });
    assert.ok(peak <= WAYFINDER_GRAPHQL_CONCURRENCY, `peak ${peak} exceeded the cap`);
    assert.deepEqual(r.value, { frontier: "1100", ticketType: "task", inflightGlobal: 0 });
  });
});

describe("Turn Snapshot slice 5B — CLI and fail-open runner", () => {
  test("a collector that throws returns its full fallback plus a note; the others still read; redis is closed", async () => {
    let closed = 0;
    const github = createTurnSnapshotGithub({ transport: async () => ({ ok: false, stderr: "" }), repo: DEFAULT_GITHUB_REPO });
    const run = await runRemainingCollectors(["tickets"], {
      github: { ...github, openIssueAssigneesWithLabel: async () => Promise.reject(new Error("boom")) },
      hydra: createTurnSnapshotHydra({ baseUrl: BASE, transport: async () => assert.fail("no HTTP read") }),
      redis: { ...fakeRedis({}, []), close: () => void closed++ },
      now: () => 0,
      ghListLimit: 100,
      orchBoardDegraded: "0",
    });
    assert.deepEqual(signalView(run.values), {
      tickets_available: "false",
      tickets_orch_pending_spec: "none",
    });
    assert.deepEqual(run.degraded, [{ collector: "tickets", field: "tickets", reason: "collector-crashed" }]);
    assert.deepEqual(run.notes, ["orch turn-snapshot tickets collector crashed (boom) — emitting its fail-open fallback (issue #4933)"]);
    assert.equal(closed, 1);
  });

  test("slice-5B collectors are known to --collectors and take --orch-board-degraded", () => {
    const args = parseArgs(["--collectors", "scout,tickets", "--format", "values", "--orch-board-degraded", "1"]);
    assert.ok(!("error" in args));
    assert.equal((args as { orchBoardDegraded: string }).orchBoardDegraded, "1");
    assert.match((parseArgs(["--collectors", "nope", "--format", "values"]) as { error: string }).error, /unknown collector/);
  });

  test("remaining deps missing → usage error (exit 2), nothing on stdout", async () => {
    let stdout = "";
    const github = createTurnSnapshotGithub({ transport: async () => ({ ok: false, stderr: "" }), repo: DEFAULT_GITHUB_REPO });
    const code = await main(["--collectors", "tickets", "--format", "values"], { github, now: () => 0, sleep: async () => {}, env: {} }, {
      stdout: (t) => (stdout += t),
      stderr: () => {},
    });
    assert.equal(code, 2);
    assert.equal(stdout, "");
  });

  test("every registry fallback equals the bash all-reads-failed goldens", () => {
    // Compared through the signal view: the degraded REASONs differ (which read failed vs a crash), and the
    const fb = (names: string[]) => signalView(Object.fromEntries(names.map((n) => [n, REMAINING_COLLECTORS[n as keyof typeof REMAINING_COLLECTORS].fallback])));
    assert.deepEqual(fb(["scout", "arch-cleanup-boards", "hitl-grill"]), signalView(loadGolden("remaining-group-a-all-failed.json").expected.values));
    assert.deepEqual(fb(["retro", "wayfinder-frontier", "tickets"]), signalView(loadGolden("remaining-group-b-all-failed.json").expected.values));
    assert.equal(REMAINING_COLLECTORS["arch-cleanup-boards"].fallback.orchBoardDegraded, "1");
  });
});

// ---------------------------------------------------------------------------
// A malformed payload degrades, never throws (#5084, the #4934 per-field contract)
// ---------------------------------------------------------------------------

describe("Turn Snapshot slice 5B — a malformed payload degrades, never throws (#5084)", () => {
  const ok = (data: unknown): GhJsonRead => ({ kind: "ok", data });
  /** A port whose every read returns `read`, except the `overrides`. */
  function everyRead(read: GhJsonRead, overrides: Partial<TurnSnapshotGithub> = {}): TurnSnapshotGithub {
    return new Proxy(overrides as TurnSnapshotGithub, {
      get: (t, prop) =>
        prop in t
          ? t[prop as keyof TurnSnapshotGithub]
          : async () => (prop === "listOpenPrMergeStates" ? { read, stderrHead: "" } : prop === "latestWorkflowRunCreatedAt" ? null : read),
    });
  }
  const deps = (github: TurnSnapshotGithub, body: string) => ({
    github,
    hydra: { get: async () => ({ kind: "ok" as const, body }) },
    redis: fakeRedis({}, []),
    now: () => Date.parse("2026-10-07T12:00:00Z"),
    ghListLimit: 100,
    orchBoardDegraded: "0",
    env: {},
  });
  const MALFORMED_READS: readonly GhJsonRead[] = [
    { kind: "unparseable" },
    ok(null),
    ok(true),
    ok("text"),
    ok({ a: 1 }),
    ok([null, 7, "x", []]),
    ok([{ number: 5, labels: null, assignees: true }, { number: [1], labels: [3] }]),
    ok({ data: { repository: { issue: { subIssues: { nodes: [{ labels: { nodes: [{ name: "wayfinder:task" }] }, state: "OPEN", assignees: 4, blockedBy: 5 }] } } } } }),
  ];
  const MALFORMED_BODIES = ["not json", "null", "[]", '{"runs": {"a": 1}}', '{"runs": [{"status": "ended", "run_id": []}]}', '{"runs": [{"status": 5, "run_id": {"a": 1}}]}'];

  MALFORMED_READS.forEach((read, i) => {
    test(`every read malformed (shape #${i}) → every slice-5B collector resolves`, async () => {
      for (const body of MALFORMED_BODIES) {
        for (const [name, entry] of Object.entries(REMAINING_COLLECTORS)) {
          const o = await entry.collect(deps(everyRead(read), body));
          assert.equal(o.collector, name);
          assert.doesNotThrow(() => JSON.stringify(o.value), `${name} returns a serialisable value`);
        }
      }
    });
  });

  test("one malformed map payload degrades ONLY that map — the next map's pick stands", async () => {
    const maps = ok([issue(10, "wayfinder:map"), issue(11, "wayfinder:map")]);
    const healthy = ok({ data: { repository: { issue: { subIssues: { nodes: [wfNode(70, "wayfinder:task")] } } } } });
    const github = everyRead(ok([]), {
      openIssueLabelsWithLabel: async () => maps,
      wayfinderMapSubIssues: async (n) => (n === "10" ? ok({ data: { repository: { issue: { subIssues: { nodes: null } } } } }) : healthy),
    });
    const o = await REMAINING_COLLECTORS["wayfinder-frontier"].collect(deps(github, "{}"));
    assert.deepEqual(o.value, { frontier: "70", ticketType: "task", inflightGlobal: 0 });
    assert.deepEqual(o.degraded, [{ field: "wayfinderMap:10", reason: DEGRADE.MALFORMED_PAYLOAD }]);
  });

  test("a bundle's drill inputs read as empty when they are an EMPTY list, object or string", () => {
    for (const empty of [[], {}, "", null, 0]) {
      assert.equal(foldRetroBundle(JSON.stringify(emptyBundle({ reflections: empty, stuckSignals: empty, recommendations: empty }))), false, `${JSON.stringify(empty)} is nothing to drill`);
    }
    assert.equal(foldRetroBundle(JSON.stringify(emptyBundle({ reflections: { r: 1 } }))), true, "a non-empty object is something to drill");
    assert.equal(foldRetroBundle(JSON.stringify(emptyBundle({ dispatches: [{ flagged: [] }, { flagged: {} }] }))), false, "an empty flag is not flagged");
  });

  test("the candidate run id: a numeric id is its text, an empty one is no candidate", () => {
    const runs = (run: Record<string, unknown>) => foldRetroRuns(JSON.stringify({ runs: [run] }));
    assert.deepEqual(runs({ status: "ended", run_id: 7 }), { ok: true, value: { available: true, candidate: "7" } });
    assert.deepEqual(runs({ status: "ended", run_id: [] }), { ok: true, value: { available: true, candidate: null } });
    assert.deepEqual(runs({ status: null, run_id: "r1" }), { ok: true, value: { available: true, candidate: "r1" } }, "a non-string status is finished");
    assert.deepEqual(runs({ run_id: "r1" }), { ok: true, value: { available: false, candidate: null } }, "a missing status is unfinished");
  });
});

describe("retro drillable provenance (#5406)", () => {
  const retroWith = (retroBody: { status: number; body: string } | "network") =>
    collectRetro({
      hydra: createTurnSnapshotHydra({
        baseUrl: BASE,
        transport: async (url) => {
          const path = url.slice(`${BASE}/api`.length);
          if (path.startsWith("/autopilot/runs?")) return { status: 200, body: JSON.stringify({ runs: [{ run_id: "r1", status: "ended" }] }) };
          if (path === "/qa/review-retro") return { status: 200, body: JSON.stringify({ due: false }) };
          if (retroBody === "network") throw new Error("socket hang up");
          return retroBody;
        },
      }),
    } as any);

  test("fail-open arms carry a reason and exactly one retroBundle marker", async () => {
    const cases: [{ status: number; body: string }, string][] = [
      [{ status: 200, body: "nope" }, "fail-open-unparseable"],
      [{ status: 200, body: "[]" }, "fail-open-not-object"],
      [{ status: 200, body: JSON.stringify({ runFound: false }) }, "fail-open-run-not-found"],
    ];
    for (const [resp, reason] of cases) {
      const o = await retroWith(resp);
      assert.equal(o.value.drillable, true);
      assert.equal(o.value.drillableReason, reason);
      assert.deepEqual(o.degraded, [{ field: "retroBundle", reason: `retro-bundle-fail-open: ${reason}` }]);
    }
  });

  test("an HTTP-failed bundle keeps its single pre-existing marker", async () => {
    const o = await retroWith({ status: 500, body: "" });
    assert.equal(o.value.drillableReason, "fail-open-bundle-read-failed");
    assert.equal(o.degraded.length, 1);
    assert.equal(o.degraded[0]!.field, "retroBundle");
    assert.ok(!String(o.degraded[0]!.reason).startsWith("retro-bundle-fail-open"));
  });

  test("clean and genuine-true arms add no marker; reason is none only when clean", async () => {
    const clean = await retroWith({ status: 200, body: JSON.stringify(emptyBundle()) });
    assert.deepEqual([clean.value.drillable, clean.value.drillableReason, clean.degraded], [false, "none", []]);
    const flagged = await retroWith({ status: 200, body: JSON.stringify(emptyBundle({ runFlagged: true })) });
    assert.deepEqual([flagged.value.drillable, flagged.value.drillableReason, flagged.degraded], [true, "run-flagged", []]);
  });

  test("foldRetroBundle is exactly foldRetroBundleReason !== none", () => {
    for (const b of [emptyBundle(), emptyBundle({ reflections: ["x"] }), emptyBundle({ recommendations: ["x"] }), emptyBundle({ stuckSignals: ["x"] })]) {
      const body = JSON.stringify(b);
      assert.equal(foldRetroBundle(body), foldRetroBundleReason(body) !== "none");
    }
  });
});
