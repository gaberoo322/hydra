/**
 * Regression test for issue #435 — per-turn heartbeat updates.
 *
 * Before #435, `/tmp/hydra-autopilot-heartbeat.txt` was written ONCE by
 * `scripts/autopilot/bootstrap.sh` and never updated. The 2026-05-15
 * silent-wedge incident exposed the gap: a live `claude -p` autopilot
 * process with a 20-min-old heartbeat looked identical to "still
 * working" by `find -mmin` alone. Operators had no <10-min mechanism
 * to distinguish "model is mid-turn" from "model is wedged".
 *
 * The fix: `scripts/autopilot/heartbeat.py` is invoked at Phase 5a of
 * every decision turn (and once at the end of bootstrap). It overwrites
 * the heartbeat file with one structured line that includes the turn
 * counter, dispatch count, token spend, pipeline fill, signal-active
 * count, and the type of the most recent action. File mtime advances
 * on every call so `find -mmin -5` works.
 *
 * The tests below pin five behaviors:
 *   1. bootstrap.sh writes pid + run_id into state.json AND overwrites
 *      the heartbeat with the new per-turn format on Phase 0.
 *   2. heartbeat.py writes a line matching the documented format.
 *   3. Simulating two consecutive turns advances both the file mtime
 *      and the embedded turn=<N> counter — the core acceptance.
 *   4. heartbeat.py degrades gracefully when state.json is missing
 *      (still writes a line so mtime advances; this is the wedge-
 *      detection escape hatch).
 *   5. status.sh exits 0 and surfaces the heartbeat line.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, utimesSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPTS = join(REPO_ROOT, "scripts", "autopilot");
const HEARTBEAT_PY = join(SCRIPTS, "heartbeat.py");
const BOOTSTRAP_SH = join(SCRIPTS, "bootstrap.sh");
const STATUS_SH = join(SCRIPTS, "status.sh");

/**
 * The Dispatch-Class Taxonomy — the single alphabet the heartbeat
 * denominators derive from (issue #4637). Read straight from classes.json
 * (not from decide.py) so the pin is independent of the code under test.
 */
const CLASSES_JSON = join(SCRIPTS, "classes.json");
const TAXONOMY_ROWS: Array<{ name: string; kind: string }> = JSON.parse(
  readFileSync(CLASSES_JSON, "utf-8"),
).classes;
const PIPELINE_COUNT = TAXONOMY_ROWS.filter((r) => r.kind === "pipeline").length;
const SIGNAL_COUNT = TAXONOMY_ROWS.filter((r) => r.kind === "signal").length;

/**
 * Documented heartbeat line format (issue #435; denominators derived from
 * classes.json since issue #4637):
 *
 *   <epoch> <pid> <run_id> turn=<N> dispatches=<M> tokens=<K>
 *       pipeline_filled=<F>/<P> signal_active=<S>/<Q> last_action=<type>
 *
 * where P = count of `kind: "pipeline"` rows and Q = count of
 * `kind: "signal"` rows in scripts/autopilot/classes.json. The regex embeds
 * the DERIVED counts, so every line any test matches (including bootstrap's
 * Phase 0 line) is pinned to the taxonomy, not to a literal.
 *
 * Anchored against the regex below so a field-order edit breaks the
 * playbook + status.sh awk grep at the same time.
 */
const HEARTBEAT_LINE_RE = new RegExp(
  `^(\\d+) (\\d+) (\\S+) turn=(\\d+) dispatches=(\\d+) tokens=(\\d+) ` +
    `pipeline_filled=(\\d+)\\/${PIPELINE_COUNT} signal_active=(\\d+)\\/${SIGNAL_COUNT} last_action=(\\S+)`,
);

function makeTmp(): {
  dir: string;
  state: string;
  heartbeat: string;
  log: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-heartbeat-"));
  return {
    dir,
    state: join(dir, "state.json"),
    heartbeat: join(dir, "heartbeat.txt"),
    log: join(dir, "nightly.log"),
  };
}

function runHeartbeat(
  envOverride: Record<string, string>,
  args: string[] = [],
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("python3", [HEARTBEAT_PY, ...args], {
    env: { ...process.env, ...envOverride, PATH: process.env.PATH ?? "" },
    encoding: "utf-8",
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function writeState(path: string, overrides: Record<string, unknown> = {}): void {
  const base = {
    started: "2026-05-15T00:00:00Z",
    started_epoch: 1747267200,
    pid: 12345,
    run_id: "test-run-abc",
    limits: { token_budget: 1_000_000 },
    cumulative_tokens: 0,
    dispatches: 0,
    turn: 0,
    burned_classes: [],
    reaped_task_ids: [],
    failure_log: [],
    slots: {
      dev_orch: null,
      qa_orch: null,
      research_orch: null,
      dev_target: null,
      qa_target: null,
      research_target: null,
    },
    signal_last_fired: {
      health: 0,
      sweep_orch: 0,
      sweep_target: 0,
      discover_orch: 0,
      discover_target: 0,
    },
  };
  writeFileSync(path, JSON.stringify({ ...base, ...overrides }));
}

describe("scripts/autopilot/heartbeat.py", () => {
  test("writes a line matching the documented format", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 7, dispatches: 3, cumulative_tokens: 12345 });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      }, ["--last-action=dispatch"]);
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m, `heartbeat line does not match documented format: ${JSON.stringify(body)}`);
      // Field-by-field assertions on the captured groups.
      assert.equal(m![2], "12345", "pid from state.json");
      assert.equal(m![3], "test-run-abc", "run_id from state.json");
      assert.equal(m![4], "7", "turn from state.json");
      assert.equal(m![5], "3", "dispatches from state.json");
      assert.equal(m![6], "12345", "tokens from state.json");
      assert.equal(m![7], "0", "pipeline_filled = 0 (all slots null)");
      assert.equal(m![8], "0", "signal_active = 0 (all last_fired = 0)");
      assert.equal(m![9], "dispatch", "last_action passed through --last-action");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("counts filled pipeline slots correctly", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, {
        slots: {
          dev_orch: { skill: "hydra-dev", task_id: "t1" },
          qa_orch: { skill: "hydra-qa", task_id: "t2" },
          research_orch: null,
          dev_target: { skill: "hydra-target-build", task_id: "t3" },
          qa_target: null,
          research_target: null,
        },
      });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m);
      assert.equal(m![7], "3", "three slots non-null");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("counts signal_active only for recently fired signals within cooldown", () => {
    const tmp = makeTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      // sweep_orch cooldown is 900s; fire it 60s ago — should count as active.
      // discover_orch (3600s since #959) fired 5000s ago is cooled. heartbeat.py
      // imports SIGNAL_COOLDOWNS from the sibling decide.py with NO fallback
      // table since #4637, so there is one cooldown source; the 5000s margin
      // (chosen under #1231 when a 1800s fallback table still existed) stays.
      // health cooldown is 0; fire it 10s ago — active (special-cased: within 60s).
      writeState(tmp.state, {
        signal_last_fired: {
          health: now - 10,
          sweep_orch: now - 60,
          sweep_target: 0,
          discover_orch: now - 5000,
          discover_target: 0,
        },
      });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m);
      assert.equal(m![8], "2", "health + sweep_orch active; discover_orch cooled");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the `(now - ts_i) < cooldown` direction (issue #447 mutation-gate
   * fix). The earlier signal_active test happens to yield count=2 under
   * BOTH the original `<` and the swapped `>` (different signals get
   * counted but the totals coincide). Mutation kept surviving as a
   * result — see issue #447 CI run 25939588265.
   *
   * This scenario picks counts that DIFFER between the two directions:
   *   - sweep_orch fired 100s ago, cooldown 900 → ACTIVE under `<`
   *     (100 < 900), NOT active under `>` (100 > 900 is false)
   *   - sweep_target fired 200s ago, cooldown 900 → ACTIVE under `<`,
   *     NOT active under `>`
   *   - all other signals zeroed
   * Expected total under unmutated code: 2 ; under mutant: 0.
   */
  test("counts cooldown-window membership in the correct direction (kills `<` → `>` mutant)", () => {
    const tmp = makeTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      writeState(tmp.state, {
        signal_last_fired: {
          health: 0,                  // not fired → not counted
          sweep_orch: now - 100,      // 100 < 900 cooldown → active
          sweep_target: now - 200,    // 200 < 900 cooldown → active
          discover_orch: 0,
          discover_target: 0,
        },
      });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m);
      assert.equal(
        m![8],
        "2",
        "two non-zero-cooldown signals fired within their windows must count as active",
      );
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("two consecutive turns advance both mtime and turn= counter (core AC)", () => {
    const tmp = makeTmp();
    try {
      // Turn 1
      writeState(tmp.state, { turn: 1, dispatches: 0 });
      let r = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action=wait"],
      );
      assert.equal(r.status, 0, `turn 1 heartbeat failed: ${r.stderr}`);
      const turn1Body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const turn1Mtime = statSync(tmp.heartbeat).mtimeMs;
      assert.match(turn1Body, /turn=1/, "turn 1 body shows turn=1");

      // Backdate the file mtime by 5 seconds so we can prove the next
      // write advances it, without needing a real sleep in CI.
      const past = (turn1Mtime - 5000) / 1000;
      utimesSync(tmp.heartbeat, past, past);
      const backdatedMtime = statSync(tmp.heartbeat).mtimeMs;
      assert.ok(backdatedMtime < turn1Mtime, "mtime was backdated for test");

      // Turn 2
      writeState(tmp.state, { turn: 2, dispatches: 1 });
      r = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action=dispatch"],
      );
      assert.equal(r.status, 0, `turn 2 heartbeat failed: ${r.stderr}`);
      const turn2Body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const turn2Mtime = statSync(tmp.heartbeat).mtimeMs;

      assert.match(turn2Body, /turn=2/, "turn 2 body shows turn=2");
      assert.match(turn2Body, /dispatches=1/, "turn 2 body shows dispatches=1");
      assert.match(turn2Body, /last_action=dispatch/, "turn 2 last_action updated");
      assert.ok(
        turn2Mtime > backdatedMtime,
        `turn 2 mtime (${turn2Mtime}) must advance past backdated turn 1 mtime (${backdatedMtime})`,
      );
      assert.notEqual(turn1Body, turn2Body, "heartbeat content changed between turns");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the `--last-action <value>` two-arg form (issue #447 mutation-gate
   * fix). All other tests use `--last-action=<value>` (the `=` form,
   * handled by the .startswith branch at heartbeat.py:207). The
   * two-arg branch lives at line 203:
   *   if arg in ("--last-action", "-a") and i + 1 < len(argv):
   * Under a `<` → `>` mutant, the inequality is never satisfied (i+1
   * is always <= len for a valid invocation) so the arg is dropped
   * and last_action stays at the default "(none)". This test asserts
   * the two-arg form is honored by inspecting the heartbeat line.
   */
  test("accepts `--last-action <value>` (two-arg form) and stamps last_action correctly", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 2 });
      const r = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action", "dispatch"],
      );
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m, `heartbeat line does not match: ${JSON.stringify(body)}`);
      assert.equal(m![9], "dispatch", "two-arg --last-action must populate last_action");
      assert.notEqual(m![9], "(none)", "must not fall back to default");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Mirror with the short form `-a <value>` (same code path as
   * `--last-action <value>`; ensures the `i+1 < len(argv)` guard is
   * exercised under both literal arg names — extra coverage if the
   * `--last-action` test ever changes shape).
   */
  test("accepts `-a <value>` (short two-arg form) and stamps last_action correctly", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 2 });
      const r = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["-a", "wait"],
      );
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m);
      assert.equal(m![9], "wait", "short -a form populates last_action");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("writes a degraded heartbeat when state.json is missing (mtime still advances)", () => {
    const tmp = makeTmp();
    try {
      // No writeState() call — state.json doesn't exist.
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      // Exit code 1 (degraded, not 0/healthy) but file still written so
      // operator-side `find -mmin` works.
      assert.equal(r.status, 1, "missing state should exit 1 (degraded)");
      assert.ok(existsSync(tmp.heartbeat), "heartbeat file written even when state is missing");
      const body = readFileSync(tmp.heartbeat, "utf-8");
      assert.match(body, /no-state/, "degraded line carries a note");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("type-invalid state still writes the heartbeat (lenient fallback, #5293 QA round 4)", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { failure_log: "not-a-list", turn: 7 });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0, `stderr=${r.stderr}`);
      assert.match(readFileSync(tmp.heartbeat, "utf-8"), /turn=7 /);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("sibling: an unparseable state.json still returns 2 without a heartbeat", () => {
    const tmp = makeTmp();
    try {
      writeFileSync(tmp.state, "{not json");
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 2);
      assert.ok(!existsSync(tmp.heartbeat));
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

/**
 * Issue #1732 — heartbeat.py post_turn must NOT attribute a stale plan.
 *
 * Before #1732, post_turn joined the live state.json with whatever the
 * default plan path (/tmp/hydra-autopilot-plan.json) held — with no check
 * that the plan belonged to the current run/turn. The autopilot session
 * frequently writes decide output to ad-hoc per-turn filenames
 * (`...-plan-r5t1.json`), leaving the default path holding a previous
 * run's plan; runs ebcfebd2/b2422e61 (2026-06-11) each recorded a turn
 * with a foreign run's `dispatch:dev_target` action, drifting the run's
 * dispatch counters and polluting the retro bundle's idle-streak signal.
 *
 * The fix: decide.py stamps `run_id` + `turn` into the plan JSON, and
 * post_turn posts empty actions with a `plan-stale-skipped: ...` reason
 * whenever the stamp is missing or mismatched. These tests pin the wire
 * contract against a local capture server (async spawn — spawnSync would
 * block the event loop and the server could never answer the POST).
 */
describe("scripts/autopilot/heartbeat.py — stale-plan freshness check (issue #1732)", () => {
  const RUN_ID = "test-run-1732";

  interface Captured { url: string; method: string; body: Record<string, unknown> }

  async function withCaptureServer(
    fn: (baseUrl: string, requests: Captured[]) => Promise<void>,
  ): Promise<void> {
    const requests: Captured[] = [];
    const server: Server = createServer((req, res) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        requests.push({
          url: req.url ?? "",
          method: req.method ?? "",
          body: buf ? JSON.parse(buf) : {},
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      await fn(`http://127.0.0.1:${port}`, requests);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  function spawnHeartbeatAsync(
    env: Record<string, string>,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolveSpawn) => {
      const child = spawn("python3", [HEARTBEAT_PY], {
        env: { ...process.env, ...env, PATH: process.env.PATH ?? "" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolveSpawn({ code, stdout, stderr }));
    });
  }

  /** Run heartbeat.py against a state + plan fixture; return the captured turn POST. */
  async function runWithPlan(
    plan: unknown | null,
    stateOverrides: Record<string, unknown> = {},
  ): Promise<{ requests: Captured[]; stderr: string }> {
    const tmp = makeTmp();
    const planPath = join(tmp.dir, "plan.json");
    let stderrOut = "";
    try {
      writeState(tmp.state, { run_id: RUN_ID, turn: 3, ...stateOverrides });
      if (plan !== null) writeFileSync(planPath, JSON.stringify(plan));
      let captured: Captured[] = [];
      await withCaptureServer(async (baseUrl, requests) => {
        const r = await spawnHeartbeatAsync({
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
          HYDRA_AUTOPILOT_PLAN: planPath,
          HYDRA_API_BASE: baseUrl,
        });
        assert.equal(r.code, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
        stderrOut = r.stderr;
        captured = requests;
      });
      return { requests: captured, stderr: stderrOut };
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  }

  test("fresh plan (matching run_id + turn stamp) is attributed verbatim", async () => {
    const { requests, stderr } = await runWithPlan({
      actions: [{ type: "dispatch", class: "dev_orch" }],
      reasons: ["ready-for-agent present"],
      run_id: RUN_ID,
      turn: 3,
    });
    assert.equal(requests.length, 1, "exactly one turn POST");
    assert.equal(requests[0].url, "/api/autopilot/turn");
    assert.equal(requests[0].body.run_id, RUN_ID);
    assert.equal(requests[0].body.turn_n, 3);
    assert.deepEqual(
      requests[0].body.actions,
      [{ type: "dispatch", class: "dev_orch" }],
      "fresh plan's actions pass through",
    );
    assert.deepEqual(requests[0].body.reasons, ["ready-for-agent present"]);
    assert.ok(!stderr.includes("stale plan"), "no stale warning for a fresh plan");
  });

  test("foreign run_id stamp → empty actions + plan-stale-skipped reason (core #1732 AC)", async () => {
    const { requests, stderr } = await runWithPlan({
      actions: [{ type: "dispatch", class: "dev_target" }],
      reasons: ["stale reason from a previous run"],
      run_id: "fb6ae849-dead-beef-0000-000000000000",
      turn: 3,
    });
    assert.equal(requests.length, 1, "turn POST still happens (record the turn, not the stale plan)");
    assert.deepEqual(requests[0].body.actions, [], "foreign-run plan actions must NOT be attributed");
    const reasons = requests[0].body.reasons as string[];
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /^plan-stale-skipped: /, "reason carries the stale-skip marker");
    assert.match(reasons[0], /run_id/, "reason names the mismatched field");
    assert.match(stderr, /stale plan skipped/, "skip is logged loud to stderr");
  });

  test("stale turn stamp (same run, 2 turns behind) → empty actions + plan-stale-skipped reason", async () => {
    const { requests } = await runWithPlan({
      actions: [{ type: "dispatch", class: "qa_orch" }],
      reasons: ["from turn 1"],
      run_id: RUN_ID,
      turn: 1, // state.turn is 3
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body.actions, [], "previous turn's plan must NOT be attributed");
    assert.match(
      (requests[0].body.reasons as string[])[0],
      /^plan-stale-skipped: plan turn=1 != state turn=3/,
    );
  });

  /**
   * Issue #1769 — strict equality, single-writer turn counter.
   *
   * decide.py's CLI is the single writer of state.turn (one pre-decide
   * bump, persisted atomically before the plan is stamped), so a fresh
   * plan matches state.turn by construction. The guard keeps STRICT
   * (run_id, turn) equality — the tolerance window PR #1777 tried was a
   * rejected alternative (it reopened a same-run window of the #1732
   * misattribution class). An exact one-behind lag can now only mean a
   * second writer (e.g. a session-improvised increment) violated the
   * single-writer contract, so the plan is zeroed loudly and the reason
   * string names the cause for the retro bundle.
   */
  test("off-by-one plan (same run, plan.turn = state.turn - 1) is STALE — zeroed with a self-diagnosing reason (issue #1769)", async () => {
    const { requests, stderr } = await runWithPlan({
      actions: [{ type: "dispatch", class: "dev_orch" }],
      reasons: ["ready-for-agent present"],
      run_id: RUN_ID,
      turn: 2, // state.turn is 3 — single-writer contract violated by a second writer
    });
    assert.equal(requests.length, 1, "exactly one turn POST — the record itself is never dropped");
    assert.equal(requests[0].body.turn_n, 3, "record posts at the state turn");
    assert.deepEqual(
      requests[0].body.actions,
      [],
      "a one-behind plan must NOT be attributed — strict equality, no tolerance window",
    );
    const reasons = requests[0].body.reasons as string[];
    assert.equal(reasons.length, 1);
    assert.match(
      reasons[0],
      /^plan-stale-skipped: plan turn=2 != state turn=3 \(exact off-by-one: state\.turn is only incremented by decide\.py — see #1769\)$/,
      "the reason self-diagnoses the single-writer contract violation",
    );
    assert.match(stderr, /stale plan skipped/, "violation is logged loud to stderr");
  });

  test("future plan stamp (plan.turn = state.turn + 1) is stale, without the off-by-one diagnostic", async () => {
    const { requests } = await runWithPlan({
      actions: [{ type: "dispatch", class: "dev_target" }],
      reasons: ["from the future"],
      run_id: RUN_ID,
      turn: 4, // state.turn is 3 — a future stamp is not the off-by-one signature
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body.actions, [], "a future-stamped plan must NOT be attributed");
    assert.match(
      (requests[0].body.reasons as string[])[0],
      /^plan-stale-skipped: plan turn=4 != state turn=3$/,
      "no off-by-one note — that diagnostic is reserved for the exact one-behind signature",
    );
  });

  /**
   * Issue #1769 retro evidence — idle-streak diagnosability. During the
   * 2026-06-11 idle streak (5 runs, ~800k tokens, zero dispatches) every
   * post-turn-1 record was plan-stale-zeroed, so the decide.py reasons that
   * would explain WHY each turn idled were destroyed and the retro could
   * not distinguish "no eligible work / grill-yield deadlock / signal bug".
   * Pin: a fresh plan with EMPTY actions (an idle turn) still posts its
   * reasons verbatim — the only durable diagnostic for idle streaks.
   */
  test("idle turn (fresh plan, empty actions) preserves the decide.py reasons verbatim (issue #1769)", async () => {
    const { requests, stderr } = await runWithPlan({
      actions: [],
      reasons: [
        "dev_orch: no ready-for-agent issues",
        "dev_target: grill-yield — orch_pending_grill_anchor=issue-1766",
      ],
      run_id: RUN_ID,
      turn: 3,
    });
    assert.equal(requests.length, 1, "idle turn still posts a record");
    assert.equal(requests[0].body.turn_n, 3);
    assert.deepEqual(requests[0].body.actions, [], "idle turn has no actions");
    assert.deepEqual(
      requests[0].body.reasons,
      [
        "dev_orch: no ready-for-agent issues",
        "dev_target: grill-yield — orch_pending_grill_anchor=issue-1766",
      ],
      "decide reasons survive on the idle turn record — never zeroed by the freshness guard",
    );
    assert.ok(!stderr.includes("stale plan"), "an idle fresh plan is not stale");
  });

  test("unstamped plan (pre-#1732 shape) → empty actions + plan-stale-skipped reason", async () => {
    const { requests } = await runWithPlan({
      actions: [{ type: "dispatch", class: "dev_target" }],
      reasons: ["unstamped"],
      // no run_id / turn keys — exactly what a stale pre-#1732 file holds
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body.actions, [], "unverifiable plan must NOT be attributed");
    assert.match(
      (requests[0].body.reasons as string[])[0],
      /^plan-stale-skipped: plan carries no run_id\/turn stamp/,
    );
  });

  test("missing plan file → turn POST with empty actions and NO stale marker (pre-#1732 behaviour)", async () => {
    const { requests, stderr } = await runWithPlan(null);
    assert.equal(requests.length, 1, "turn POST proceeds without a plan file");
    assert.deepEqual(requests[0].body.actions, []);
    assert.deepEqual(requests[0].body.reasons, [], "no plan ≠ stale plan — no skip reason");
    assert.ok(!stderr.includes("stale plan"), "no stale warning when the plan file is simply absent");
  });

  // -------------------------------------------------------------------------
  // Issue #4635 (ADR-0034 §9.2) — the turn POST forwards decide.py's
  // per-class decisions + usage-gate verdicts. Heartbeat FORWARDS, never
  // re-derives: the fields below are folded from the plan's own events /
  // debug block, and omitted entirely when the plan is stale or empty so
  // the server-side verdict freshness reads 'unknown' rather than trusting
  // a vacuous verdict.
  // -------------------------------------------------------------------------

  test("fresh plan forwards folded decisions + usage fields (issue #4635)", async () => {
    const { requests } = await runWithPlan(
      {
        actions: [{ type: "dispatch", class: "dev_orch" }],
        reasons: ["work available"],
        run_id: RUN_ID,
        turn: 3,
        events: [
          { event: "dispatch_decision", turn_n: 3, class: "dev_orch", outcome: "dispatched", reason: "w1 free", ts_epoch: 1 },
          // A later re-evaluation of the same class must NOT overwrite the
          // dispatch that already happened (dispatched is sticky).
          { event: "dispatch_decision", turn_n: 3, class: "dev_orch", outcome: "cooldown", reason: "would-be override", ts_epoch: 2 },
          { event: "dispatch_decision", turn_n: 3, class: "sweep_orch", outcome: "budget", reason: "token cap", ts_epoch: 3 },
          { event: "other_event", turn_n: 3, class: "dev_orch", outcome: "cooldown", reason: "not a decision" },
          // Malformed decisions (missing fields) are skipped, never raised on.
          { event: "dispatch_decision", turn_n: 3, class: "broken" },
        ],
        debug: { usage_shed: ["architecture_orch"], note: "opaque-to-heartbeat" },
      },
      { burned_classes: ["sweep_orch", "cleanup_orch"] },
    );
    const body = requests[0].body;
    assert.deepEqual(body.decisions, {
      dev_orch: { outcome: "dispatched", reason: "w1 free" },
      sweep_orch: { outcome: "budget", reason: "token cap" },
    });
    assert.deepEqual(body.usage_shed, ["architecture_orch"]);
    assert.equal(body.usage_allow, true, "no usage_dispatch_blocked key → allowed");
    assert.deepEqual(body.burned_classes, ["sweep_orch", "cleanup_orch"]);
  });

  describe("allocation_held fold", () => {
    const refusal = (cls: string, held: string | undefined, reason = "cap") => ({
      event: "dispatch_decision", turn_n: 3, class: cls, outcome: "budget", reason, ts_epoch: 1,
      ...(held === undefined ? {} : { allocation_held: held }),
    });
    const foldOf = async (events: unknown[]) =>
      (await runWithPlan({ actions: [], reasons: [], run_id: RUN_ID, turn: 3, events })).requests[0].body.decisions;

    test("a held refusal forwards allocation_held true as a JSON boolean", async () => {
      assert.deepEqual(await foldOf([refusal("dev_target", "true")]), {
        dev_target: { outcome: "budget", reason: "cap", allocation_held: true },
      });
    });

    test("an event with no allocation_held, or a value other than true/false, forwards no key", async () => {
      assert.deepEqual(await foldOf([refusal("a", undefined), refusal("b", "maybe")]), {
        a: { outcome: "budget", reason: "cap" },
        b: { outcome: "budget", reason: "cap" },
      });
    });

    test("an unheld refusal after a held one does not replace it", async () => {
      assert.deepEqual(await foldOf([refusal("dev_target", "true", "live"), refusal("dev_target", "false", "0%")]), {
        dev_target: { outcome: "budget", reason: "live", allocation_held: true },
      });
    });

    test("an unheld refusal before a held one is replaced by it", async () => {
      assert.deepEqual(await foldOf([refusal("dev_target", "false", "0%"), refusal("dev_target", "true", "live")]), {
        dev_target: { outcome: "budget", reason: "live", allocation_held: true },
      });
    });

    test("an unheld refusal never replaces a dispatched verdict", async () => {
      const dispatched = { event: "dispatch_decision", turn_n: 3, class: "dev_target", outcome: "dispatched", reason: "w1", ts_epoch: 1 };
      assert.deepEqual(await foldOf([dispatched, refusal("dev_target", "false")]), {
        dev_target: { outcome: "dispatched", reason: "w1" },
      });
    });
  });

  test("usage_dispatch_blocked in debug → usage_allow false (issue #4635)", async () => {
    const { requests } = await runWithPlan({
      actions: [],
      reasons: ["gate held every class"],
      run_id: RUN_ID,
      turn: 3,
      events: [],
      debug: { usage_dispatch_blocked: ["5h cap reached"], usage_shed: ["dev_orch", "qa_orch"] },
    });
    const body = requests[0].body;
    assert.equal(body.usage_allow, false);
    assert.deepEqual(body.usage_shed, ["dev_orch", "qa_orch"]);
    assert.deepEqual(body.decisions, {}, "a usable plan with no decision events folds to {}");
  });

  test("stale plan → decisions/usage fields OMITTED, burned_classes still carried (issue #4635)", async () => {
    const { requests } = await runWithPlan(
      {
        actions: [{ type: "dispatch", class: "dev_target" }],
        reasons: ["foreign run"],
        run_id: "fb6ae849-dead-beef-0000-000000000000",
        turn: 3,
        events: [
          { event: "dispatch_decision", turn_n: 3, class: "dev_target", outcome: "dispatched", reason: "r" },
        ],
        debug: { usage_shed: ["x"] },
      },
      { burned_classes: ["sweep_orch"] },
    );
    const body = requests[0].body;
    assert.equal("decisions" in body, false, "stale plan forwards no decisions");
    assert.equal("usage_shed" in body, false);
    assert.equal("usage_allow" in body, false, "never a fabricated true");
    assert.deepEqual(body.burned_classes, ["sweep_orch"], "burned_classes is state-sourced, sent every turn");
  });

  test("parent_exceptions mirror: forwards ledger rows for turn_n and turn_n-1 only; empty list (mirror marker) when none (issue #5324)", async () => {
    const row = (turn: number, cause: string, ts: number) => ({ cause, turn, source: "parent", detail: "", ts_epoch: ts });
    const { requests } = await runWithPlan(
      { actions: [], reasons: [], run_id: RUN_ID, turn: 3, events: [] },
      { parent_exceptions: [row(1, "script-error", 10), row(2, "notes-steer", 20), row(3, "defect-filed", 30), row(4, "script-error", 40)] },
    );
    assert.deepEqual(
      (requests[0].body.parent_exceptions as Array<{ turn: number }>).map((e) => e.turn),
      [2, 3],
    );
    const none = await runWithPlan({ actions: [], reasons: [], run_id: RUN_ID, turn: 3, events: [] });
    assert.deepEqual(none.requests[0].body.parent_exceptions, [], "a clean turn still marks the run mirror-era");
  });

  test("missing plan file → observability fields omitted, burned_classes defaults to [] (issue #4635)", async () => {
    const { requests } = await runWithPlan(null);
    const body = requests[0].body;
    assert.equal("decisions" in body, false);
    assert.equal("usage_shed" in body, false);
    assert.equal("usage_allow" in body, false);
    assert.deepEqual(body.burned_classes, []);
  });
});

describe("scripts/autopilot/bootstrap.sh — heartbeat integration (issue #435)", () => {
  /**
   * Helper: invoke bootstrap.sh with HYDRA_AUTOPILOT_STATE/HEARTBEAT/LOG
   * pointing at the temp dir, so each test is isolated from the live
   * /tmp/hydra-autopilot-state.json and skips the live run-start POST.
   */
  function runBootstrap(tmp: { state: string; heartbeat: string; log: string }) {
    return spawnSync(BOOTSTRAP_SH, [], {
      env: {
        ...process.env,
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_AUTOPILOT_LOG: tmp.log,
        PATH: process.env.PATH ?? "",
      },
      encoding: "utf-8",
    });
  }

  test("records pid + run_id into state.json", () => {
    const tmp = makeTmp();
    try {
      const r = runBootstrap(tmp);
      assert.equal(r.status, 0, `bootstrap failed: ${r.stderr}`);
      const s = JSON.parse(readFileSync(tmp.state, "utf-8"));
      assert.equal(typeof s.pid, "number", "state.pid is a number");
      assert.ok(s.pid > 0, "state.pid > 0");
      assert.equal(typeof s.run_id, "string", "state.run_id is a string");
      assert.match(s.run_id, /^[0-9a-f-]{36}$/i, "state.run_id is a uuid");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the file-redirect operator on bootstrap.sh's heartbeat seed
   * write (issue #447 mutation-gate fix):
   *   echo "$(date ...) start pid=${PID} run_id=${RUN_ID}" > "${HEARTBEAT_PATH}"
   * A `swap-comparison` mutant turns the `>` into `<`, which under
   * `set -euo pipefail` attempts to open the heartbeat file as STDIN of
   * `echo`. If the path doesn't exist (clean run), bash errors out
   * before any of the rest of bootstrap can execute and the script
   * exits non-zero. We force the clean-run condition by NOT creating
   * the heartbeat file in our temp dir, then asserting bootstrap exits
   * 0 AND the heartbeat file is non-empty afterwards.
   */
  test("bootstrap's heartbeat seed-write uses `>` (kills `<` mutant on heredoc line)", () => {
    const tmp = makeTmp();
    try {
      // tmp dir is fresh — heartbeat file does not exist, so a `<`-mutant
      // would fail to open it for reading and bootstrap would exit non-zero.
      const r = runBootstrap(tmp);
      assert.equal(
        r.status,
        0,
        `bootstrap exited non-zero (likely a <-mutant on heartbeat seed write): ${r.stderr}`,
      );
      assert.ok(existsSync(tmp.heartbeat), "heartbeat file must be created by bootstrap");
      const body = readFileSync(tmp.heartbeat, "utf-8");
      assert.ok(body.length > 0, "heartbeat file must be non-empty after bootstrap");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("Phase 0 heartbeat carries the per-turn format with last_action=bootstrap", () => {
    const tmp = makeTmp();
    try {
      const r = runBootstrap(tmp);
      assert.equal(r.status, 0, `bootstrap failed: ${r.stderr}`);
      const body = readFileSync(tmp.heartbeat, "utf-8").trim();
      const m = body.match(HEARTBEAT_LINE_RE);
      assert.ok(m, `Phase 0 heartbeat is not in per-turn format: ${JSON.stringify(body)}`);
      assert.equal(m![9], "bootstrap", "Phase 0 stamps last_action=bootstrap");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/autopilot/status.sh", () => {
  /**
   * Helper: invoke status.sh against a test-isolated tempdir.
   * Returns the spawnSync result (stdout/stderr/status).
   */
  function runStatus(
    envOverride: Record<string, string>,
  ): { status: number; stdout: string; stderr: string } {
    const r = spawnSync("bash", [STATUS_SH], {
      env: { ...process.env, ...envOverride, PATH: process.env.PATH ?? "" },
      encoding: "utf-8",
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  test("exits 0 and surfaces the heartbeat line", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 5, dispatches: 2, cumulative_tokens: 5000 });
      // Prime the heartbeat via heartbeat.py so status.sh has something
      // to print.
      const hb = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action=dispatch"],
      );
      assert.equal(hb.status, 0);

      const r = runStatus({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_AUTOPILOT_LOG: join(tmp.dir, "log.txt"),
      });
      assert.equal(r.status, 0, `status.sh exited non-zero: ${r.stderr}`);
      assert.match(r.stdout, /heartbeat/, "status output mentions heartbeat section");
      assert.match(r.stdout, /turn=5/, "status output prints the heartbeat line");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the three section header banners (issue #447 mutation-gate fix).
   *
   * Originals (status.sh lines 38, 64, 75):
   *   echo "=== heartbeat (...) ==="
   *   echo "=== state (...) ==="
   *   echo "=== log tail (...) ==="
   *
   * Without exact-substring assertions, a `swap-comparison` mutant that
   * rewrites the leading `==` to `!=` (yielding "!== heartbeat (...) ===")
   * survives any test that only does `/heartbeat/`-style fuzzy matching.
   * Asserting the exact `=== heartbeat (` prefix kills the mutant
   * because the rewritten line no longer starts that way.
   *
   * The trailing ` ===` is asserted by the prefix presence — if the
   * leading `===` is intact, the format is intact.
   */
  test("prints exact '=== <section> (' banners for all three sections", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 9 });
      const hb = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action=test"],
      );
      assert.equal(hb.status, 0);
      const logPath = join(tmp.dir, "log.txt");
      writeFileSync(logPath, "log-line-1\nlog-line-2\n");

      const r = runStatus({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_AUTOPILOT_LOG: logPath,
      });
      assert.equal(r.status, 0, `status.sh exited non-zero: ${r.stderr}`);
      // Each banner must start with literal "=== " — kills `!==` mutants
      // on status.sh lines 38, 64, 75 (the three echo banners).
      assert.ok(
        r.stdout.includes(`=== heartbeat (${tmp.heartbeat}) ===`),
        `missing exact heartbeat banner; got: ${r.stdout.slice(0, 200)}`,
      );
      assert.ok(
        r.stdout.includes(`=== state (${tmp.state}) ===`),
        `missing exact state banner; got: ${r.stdout.slice(0, 200)}`,
      );
      assert.ok(
        r.stdout.includes(`=== log tail (${logPath}) ===`),
        `missing exact log-tail banner; got: ${r.stdout.slice(0, 200)}`,
      );
      // Negative assertion: `!== heartbeat` etc. must NOT appear (the
      // mutant form). Belt and braces — the positive includes() above
      // is the primary kill signal, this catches partial-match edges.
      assert.ok(!r.stdout.includes("!== heartbeat"), "mutant banner leaked");
      assert.ok(!r.stdout.includes("!== state"), "mutant state banner leaked");
      assert.ok(!r.stdout.includes("!== log tail"), "mutant log banner leaked");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the wedge-verdict copy (issue #447 mutation-gate fix).
   *
   * Original (status.sh line 56):
   *   echo "!!! WEDGE LIKELY: heartbeat is ${age}s old (> ${THRESHOLD}s) ..."
   *
   * A `swap-comparison` mutant flips the literal `>` inside the
   * parenthetical to `<`, yielding "(< ${THRESHOLD}s)" which is
   * semantically backwards (the heartbeat is OLDER than the threshold,
   * not younger). Operators reading the wedge line need the correct
   * direction. We exercise the wedge path by writing a heartbeat with
   * the CURRENT process pid (so the kill -0 liveness check succeeds),
   * back-dating its mtime, and lowering the threshold so the
   * `age > threshold` condition fires deterministically.
   */
  test("WEDGE LIKELY message uses literal '>' in the age comparison", () => {
    const tmp = makeTmp();
    try {
      // Write a heartbeat whose pid is the current node process pid.
      // status.sh awks $2 of the first line as the pid; that pid must
      // be alive for the wedge branch to take. process.pid is alive by
      // definition while this test runs.
      const pid = process.pid;
      const heartbeatLine =
        `1000 ${pid} test-run-447 turn=1 dispatches=0 tokens=0 ` +
        `pipeline_filled=0/6 signal_active=0/5 last_action=test`;
      writeFileSync(tmp.heartbeat, heartbeatLine + "\n");
      // Back-date the mtime so age > threshold (we pick threshold=1s
      // and date the file to a year ago for an enormous margin).
      const past = Math.floor(Date.now() / 1000) - 31_536_000; // -1y
      utimesSync(tmp.heartbeat, past, past);

      const r = runStatus({
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_LOG: join(tmp.dir, "log.txt"),
        WEDGE_THRESHOLD_SEC: "1",
      });
      assert.equal(r.status, 0, `status.sh exited non-zero: ${r.stderr}`);
      assert.match(r.stdout, /WEDGE LIKELY/, "wedge banner fires");
      // The mutant flips `(> ${THRESHOLD}s)` → `(< ${THRESHOLD}s)`.
      // Assert the original direction is present.
      assert.match(
        r.stdout,
        /\(> 1s\) but pid \d+ is still alive\./,
        "wedge message must contain '(> 1s)' (the unmutated direction)",
      );
      // And confirm the mutant form is absent.
      assert.ok(
        !/\(< 1s\)/.test(r.stdout),
        "mutant '(< 1s)' must NOT appear in WEDGE message",
      );
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the jq stdout suppression (issue #447 mutation-gate fix).
   *
   * Original (status.sh line 65):
   *   if [ -f "$STATE" ] && command -v jq >/dev/null 2>&1; then
   *
   * A `swap-comparison` mutant turns `>/dev/null` into `</dev/null`,
   * which redirects the command's STDIN rather than discarding its
   * STDOUT. As a result, `command -v jq` (a successful lookup) leaks
   * the resolved binary path (e.g. `/usr/bin/jq`) into the status
   * stdout. We can detect this by asserting that no bare jq path
   * appears in the captured stdout when status.sh is run with a
   * state.json present (which makes the `[ -f $STATE ]` left side of
   * the `&&` true and forces the right side to run).
   */
  test("does not leak the jq binary path into stdout (kills `>` → `<` mutant on jq probe)", (t) => {
    // Skip if jq isn't installed locally — the leak only manifests when
    // command -v jq succeeds. CI / dev machines have jq installed (it
    // is a project pre-req for status.sh to pretty-print at all).
    const probe = spawnSync("command", ["-v", "jq"], { shell: true });
    if (probe.status !== 0) {
      t.skip("jq not installed; mutant cannot be observed");
      return;
    }
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { turn: 3 });
      const hb = runHeartbeat(
        {
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        },
        ["--last-action=test"],
      );
      assert.equal(hb.status, 0);

      const r = runStatus({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_AUTOPILOT_LOG: join(tmp.dir, "log.txt"),
      });
      assert.equal(r.status, 0, `status.sh exited non-zero: ${r.stderr}`);
      // jq path leaks look like `/usr/bin/jq` or `/usr/local/bin/jq` on
      // their own line. Assert NO such bare path appears anywhere in
      // stdout (the legitimate stdout content is banner lines, a
      // heartbeat dump, a jq-formatted JSON, and a log tail — none of
      // which contain `/jq` as a path suffix).
      assert.ok(
        !/^\/\S*\/jq\s*$/m.test(r.stdout),
        `jq binary path leaked to stdout (mutant survived): ${JSON.stringify(r.stdout.slice(0, 400))}`,
      );
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

/**
 * Issue #4637 — heartbeat.py derives its denominators, counted keys and
 * cooldowns from the Dispatch-Class Taxonomy (scripts/autopilot/classes.json,
 * via decide.py's PIPELINE_SLOTS / SIGNAL_CLASSES / SIGNAL_COOLDOWNS) — no
 * hardcoded `/6` `/5`, no fallback cooldown table, no try/except around the
 * import. Own top-level describe; no shared Redis, no server.
 */
describe("scripts/autopilot/heartbeat.py — taxonomy-derived denominators (issue #4637)", () => {
  const DENOMINATORS_RE = /pipeline_filled=(\d+)\/(\d+) signal_active=(\d+)\/(\d+) /;

  test("the taxonomy has both kinds (the derivation has something to derive)", () => {
    assert.ok(PIPELINE_COUNT > 0, "classes.json carries pipeline rows");
    assert.ok(SIGNAL_COUNT > 0, "classes.json carries signal rows");
  });

  test("normal line: denominators equal the classes.json pipeline / signal row counts", () => {
    const tmp = makeTmp();
    try {
      writeState(tmp.state);
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const m = readFileSync(tmp.heartbeat, "utf-8").match(DENOMINATORS_RE);
      assert.ok(m, "line carries both ratios");
      assert.equal(Number(m![2]), PIPELINE_COUNT, "pipeline denominator = pipeline rows");
      assert.equal(Number(m![4]), SIGNAL_COUNT, "signal denominator = signal rows");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("no-state line: carries the SAME derived denominators", () => {
    const tmp = makeTmp();
    try {
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 1, "missing state is the degraded exit");
      const body = readFileSync(tmp.heartbeat, "utf-8");
      assert.match(body, /note=no-state/);
      const m = body.match(DENOMINATORS_RE);
      assert.ok(m, "no-state line carries both ratios");
      assert.equal(Number(m![1]), 0);
      assert.equal(Number(m![2]), PIPELINE_COUNT);
      assert.equal(Number(m![3]), 0);
      assert.equal(Number(m![4]), SIGNAL_COUNT);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("stale non-taxonomy keys never count — numerators stay <= denominators", () => {
    const tmp = makeTmp();
    try {
      const now = Math.floor(Date.now() / 1000);
      // Every taxonomy pipeline slot filled PLUS two stale keys.
      const slots: Record<string, unknown> = {};
      for (const r of TAXONOMY_ROWS) {
        if (r.kind === "pipeline") slots[r.name] = { skill: "x", task_id: r.name };
      }
      slots.fictional_retired_slot_a = { skill: "x" };
      slots.fictional_retired_slot_b = { skill: "y" };
      // Only stale (non-taxonomy) signal keys fired recently.
      const signal_last_fired: Record<string, number> = {
        fictional_retired_signal_a: now - 5,
        fictional_retired_signal_b: now - 5,
      };
      writeState(tmp.state, { slots, signal_last_fired });
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
      });
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const m = readFileSync(tmp.heartbeat, "utf-8").match(DENOMINATORS_RE);
      assert.ok(m);
      assert.equal(Number(m![1]), PIPELINE_COUNT, "exactly the taxonomy slots count, stale keys ignored");
      assert.ok(Number(m![1]) <= Number(m![2]), "pipeline numerator <= denominator");
      assert.equal(Number(m![3]), 0, "stale signal keys never count as active");
      assert.ok(Number(m![3]) <= Number(m![4]), "signal numerator <= denominator");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("an import failure of taxonomy.py propagates (fail loud) — no fallback alphabet", () => {
    const tmp = makeTmp();
    try {
      // A sibling taxonomy.py whose import raises, next to a copy of heartbeat.py.
      const hb = join(tmp.dir, "heartbeat.py");
      writeFileSync(hb, readFileSync(HEARTBEAT_PY, "utf-8"));
      writeFileSync(
        join(tmp.dir, "taxonomy.py"),
        'raise RuntimeError("fictional taxonomy load failure")\n',
      );
      writeState(tmp.state);
      const r = spawnSync("python3", [hb], {
        env: {
          ...process.env,
          HYDRA_AUTOPILOT_STATE: tmp.state,
          HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
          PATH: process.env.PATH ?? "",
        },
        encoding: "utf-8",
      });
      assert.notEqual(r.status, 0, "a broken taxonomy.py must not be masked");
      assert.match(r.stderr ?? "", /fictional taxonomy load failure/);
      assert.equal(existsSync(tmp.heartbeat), false, "no line fabricated from a fallback alphabet");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("source pins: no literal /6 or /5, no class-name literal, no guarded import", () => {
    const src = readFileSync(HEARTBEAT_PY, "utf-8");
    assert.equal(/\/[56](?!\d)/.test(src), false, "no literal /6 or /5 denominator");
    for (const r of TAXONOMY_ROWS) {
      assert.equal(src.includes(`"${r.name}"`), false, `no "${r.name}" literal (fallback table)`);
      assert.equal(src.includes(`'${r.name}'`), false, `no '${r.name}' literal (fallback table)`);
    }
    assert.match(
      src,
      /^import taxonomy\b/m,
      "top-level (unguarded) import of the one taxonomy loader",
    );
    assert.equal(/try:\s*\n\s+import taxonomy/.test(src), false, "the import is not wrapped in try/except");
    assert.match(src, /len\(PIPELINE_SLOTS\)/);
    assert.match(src, /len\(SIGNAL_CLASSES\)/);
  });
});

describe("scripts/autopilot/heartbeat.py — denominators against a fixture taxonomy (issue #5202)", () => {
  const DENOMINATORS_RE = /pipeline_filled=(\d+)\/(\d+) signal_active=(\d+)\/(\d+) /;
  const ADD_PIPELINE = 2;
  const ADD_SIGNAL = 3;

  /** Fixture = real classes.json + fictional scope=orch rows (target rows would trip _validate_target_isolation). */
  function writeFixture(dir: string): { path: string; pipelines: number; signals: number } {
    const doc = JSON.parse(readFileSync(CLASSES_JSON, "utf-8"));
    const rows = doc.classes as Array<Record<string, unknown>>;
    const pRow = rows.find((r) => r.kind === "pipeline" && r.scope === "orch");
    const sRow = rows.find((r) => r.kind === "signal" && r.scope === "orch");
    assert.ok(pRow && sRow, "real taxonomy has orch pipeline + signal rows to clone");
    for (let i = 0; i < ADD_PIPELINE; i++) rows.push({ ...pRow, name: `fixture_pipeline_${i}` });
    for (let i = 0; i < ADD_SIGNAL; i++) rows.push({ ...sRow, name: `fixture_signal_${i}` });
    const path = join(dir, "classes.fixture.json");
    writeFileSync(path, JSON.stringify(doc));
    return {
      path,
      pipelines: rows.filter((r) => r.kind === "pipeline").length,
      signals: rows.filter((r) => r.kind === "signal").length,
    };
  }

  test("fixture counts discriminate from shipped counts and from each other", () => {
    const tmp = makeTmp();
    try {
      const fx = writeFixture(tmp.dir);
      assert.notEqual(fx.pipelines, PIPELINE_COUNT);
      assert.notEqual(fx.signals, SIGNAL_COUNT);
      assert.notEqual(fx.pipelines, fx.signals);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("normal line: denominators follow the HYDRA_CLASSES_JSON fixture", () => {
    const tmp = makeTmp();
    try {
      const fx = writeFixture(tmp.dir);
      writeState(tmp.state);
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_CLASSES_JSON: fx.path,
      });
      assert.equal(r.status, 0, `heartbeat.py exited non-zero: ${r.stderr}`);
      const m = readFileSync(tmp.heartbeat, "utf-8").match(DENOMINATORS_RE);
      assert.ok(m, "line carries both ratios");
      assert.equal(Number(m![2]), fx.pipelines);
      assert.equal(Number(m![4]), fx.signals);
      assert.ok(Number(m![1]) <= Number(m![2]));
      assert.ok(Number(m![3]) <= Number(m![4]));
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("no-state line: carries the fixture denominators", () => {
    const tmp = makeTmp();
    try {
      const fx = writeFixture(tmp.dir);
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_CLASSES_JSON: fx.path,
      });
      assert.equal(r.status, 1);
      const body = readFileSync(tmp.heartbeat, "utf-8");
      assert.match(body, /note=no-state/);
      const m = body.match(DENOMINATORS_RE);
      assert.ok(m);
      assert.equal(Number(m![2]), fx.pipelines);
      assert.equal(Number(m![4]), fx.signals);
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  test("a missing override path fails loud naming the path — no fallback to the shipped taxonomy", () => {
    const tmp = makeTmp();
    try {
      const missing = join(tmp.dir, "does-not-exist.json");
      writeState(tmp.state);
      const r = runHeartbeat({
        HYDRA_AUTOPILOT_STATE: tmp.state,
        HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
        HYDRA_CLASSES_JSON: missing,
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /TaxonomyError|file is missing/);
      assert.ok(r.stderr.includes(missing), "stderr names the override path");
      assert.equal(existsSync(tmp.heartbeat), false, "no heartbeat written from a fallback alphabet");
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

/**
 * Issue #5488 — prior-turn back-fill (`--backfill-prior-turn`) and the quiet
 * bootstrap heartbeat (`--no-turn-post`). POST-only; never writes the
 * heartbeat file or state.json; never posts turn 0.
 */
describe("scripts/autopilot/heartbeat.py — prior-turn back-fill (issue #5488)", () => {
  const RUN_ID = "test-run-5488";
  const MARKER = "heartbeat-backfilled-by-turn.sh";
  interface Cap { url: string; body: Record<string, any> }

  async function withServer(fn: (base: string, reqs: Cap[]) => Promise<void>): Promise<void> {
    const reqs: Cap[] = [];
    const server: Server = createServer((req, res) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        reqs.push({ url: req.url ?? "", body: buf ? JSON.parse(buf) : {} });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, reqs);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  function run(env: Record<string, string>, args: string[]): Promise<{ code: number | null; stderr: string }> {
    return new Promise((res) => {
      const child = spawn("python3", [HEARTBEAT_PY, ...args], {
        env: { ...process.env, ...env, PATH: process.env.PATH ?? "" },
      });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => res({ code, stderr }));
    });
  }

  async function scenario(
    args: string[],
    stateOverrides: Record<string, unknown>,
    plan: unknown | null,
  ): Promise<{ reqs: Cap[]; code: number | null; heartbeatExists: boolean }> {
    const tmp = makeTmp();
    try {
      writeState(tmp.state, { run_id: RUN_ID, ...stateOverrides });
      const planPath = join(tmp.dir, "plan.json");
      if (plan !== null) writeFileSync(planPath, JSON.stringify(plan));
      let out: Cap[] = [];
      let code: number | null = null;
      await withServer(async (base, reqs) => {
        const r = await run(
          {
            HYDRA_AUTOPILOT_STATE: tmp.state,
            HYDRA_AUTOPILOT_HEARTBEAT: tmp.heartbeat,
            HYDRA_AUTOPILOT_PLAN: planPath,
            HYDRA_API_BASE: base,
          },
          args,
        );
        code = r.code;
        out = reqs;
      });
      return { reqs: out, code, heartbeatExists: existsSync(tmp.heartbeat) };
    } finally {
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  }

  test("back-fill posts the prior turn with the marker and does not write the heartbeat file", async () => {
    const r = await scenario(
      ["--backfill-prior-turn"],
      { turn: 3 },
      { actions: [{ type: "reap" }], reasons: ["r1"], run_id: RUN_ID, turn: 3 },
    );
    assert.equal(r.code, 0);
    assert.equal(r.reqs.length, 1);
    assert.equal(r.reqs[0].url, "/api/autopilot/turn");
    assert.equal(r.reqs[0].body.turn_n, 3);
    assert.deepEqual(r.reqs[0].body.actions, [{ type: "reap" }]);
    assert.deepEqual(r.reqs[0].body.reasons, ["r1", MARKER]);
    assert.equal(r.heartbeatExists, false, "back-fill must not touch the heartbeat file");
  });

  test("back-fill is a silent no-op at turn 0 (bootstrap is not a turn)", async () => {
    const r = await scenario(["--backfill-prior-turn"], { turn: 0 }, null);
    assert.equal(r.code, 0);
    assert.equal(r.reqs.length, 0);
  });

  test("back-fill with a stale plan still posts a diagnosed row plus the marker", async () => {
    const r = await scenario(
      ["--backfill-prior-turn"],
      { turn: 3 },
      { actions: [{ type: "dispatch" }], reasons: [], run_id: "other-run", turn: 3 },
    );
    assert.equal(r.reqs.length, 1);
    assert.deepEqual(r.reqs[0].body.actions, []);
    const reasons = r.reqs[0].body.reasons as string[];
    assert.match(reasons[0], /^plan-stale-skipped: /);
    assert.equal(reasons[reasons.length - 1], MARKER);
  });

  test("--no-turn-post writes the heartbeat line and makes zero HTTP calls", async () => {
    const r = await scenario(["--last-action=bootstrap", "--no-turn-post"], { turn: 2 }, null);
    assert.equal(r.code, 0);
    assert.equal(r.heartbeatExists, true);
    assert.equal(r.reqs.length, 0);
  });

  test("a normal heartbeat never carries the back-fill marker", async () => {
    const r = await scenario(
      ["--last-action=reap"],
      { turn: 3 },
      { actions: [], reasons: ["x"], run_id: RUN_ID, turn: 3 },
    );
    assert.deepEqual(r.reqs[0].body.reasons, ["x"]);
  });

  test("bootstrap.sh's Phase 0 heartbeat call carries --no-turn-post", () => {
    const src = readFileSync(BOOTSTRAP_SH, "utf-8");
    assert.match(src, /heartbeat\.py" --last-action=bootstrap --no-turn-post/);
  });
});
