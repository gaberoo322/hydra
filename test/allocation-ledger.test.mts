/**
 * Allocation ledger (ADR-0048 Decisions 3/4): write-time attribution, the
 * read-time charge of usage events to Allocation lines, and the stamp-slot
 * recorder argv.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const {
  MAX_PARENT_DEPTH,
  ORCHESTRATOR_LINE,
  attributeDispatch,
  chargeUsage,
  microsByRootDispatch,
} = await import("../src/allocation/ledger.ts");
const { CLASS_STATS_MIN_SAMPLE, CLASS_STATS_WINDOW_MS } = await import("../src/autopilot/class-stats-math.ts");
const { ALLOCATION_OVERHEAD_CLASS_NAMES } = await import("../src/taxonomy/classes.ts");
const { DEFAULT_GITHUB_REPO } = await import("../src/github/repo-handle.ts");

const REPO_ROOT = resolve(import.meta.dirname, "..");
const NOW = 1_800_000_000_000;
const TARGET = "csb";
const TARGET_REPO = "gaberoo322/csb";

let seq = 0;
const aid = (n: number) => `a${n.toString(16).padStart(16, "0")}`;

function event(agentId: string | null, micros: number, extra: Record<string, unknown> = {}) {
  seq += 1;
  return {
    requestId: `req_${seq}`,
    tsMs: NOW - 1000,
    model: "claude-sonnet-4-5" as string | null,
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheCreation: 0,
    costUsdMicros: micros,
    agentId,
    parentAgentId: null as string | null,
    ...extra,
  };
}

function record(agentId: string, cls: string, extra: Record<string, unknown> = {}) {
  return {
    agentId,
    dispatchId: `branch-${agentId}`,
    class: cls,
    anchorRepo: DEFAULT_GITHUB_REPO,
    targetId: null as string | null,
    anchor: null as string | null,
    runId: "run1",
    stampedMs: NOW - 60_000,
    ...extra,
  };
}

const none = new Set<string>();
const targetRecord = (id: string, cls = "dev_target", extra: Record<string, unknown> = {}) =>
  record(id, cls, { anchorRepo: TARGET_REPO, targetId: TARGET, ...extra });

describe("chargeUsage — line resolution", () => {
  test("a nested child event charges its root dispatch's line through a two-hop parent walk", () => {
    const root = aid(1);
    const mid = aid(2);
    const leaf = aid(3);
    const out = chargeUsage({
      events: [
        event(mid, 0, { parentAgentId: root }),
        event(leaf, 700, { parentAgentId: mid }),
      ],
      records: [record(root, "dev_orch")],
      openAgentIds: none,
      nowMs: NOW,
    });
    assert.equal(out.lines[ORCHESTRATOR_LINE].settledMicros, 700);
    assert.equal(out.overhead.totalMicros, 0);
  });

  test("an Orchestrator-anchored dispatch charges the orchestrator line", () => {
    const out = chargeUsage({ events: [event(aid(1), 50)], records: [record(aid(1), "dev_orch")], openAgentIds: none, nowMs: NOW });
    assert.deepEqual(Object.keys(out.lines), [ORCHESTRATOR_LINE]);
  });

  test("a Target-anchored dispatch charges that Target's line", () => {
    const out = chargeUsage({ events: [event(aid(1), 50)], records: [targetRecord(aid(1))], openAgentIds: none, nowMs: NOW });
    assert.deepEqual(Object.keys(out.lines), [TARGET]);
    assert.equal(out.lines[TARGET].totalMicros, 50);
  });
});

describe("chargeUsage — Allocation overhead", () => {
  for (const cls of ALLOCATION_OVERHEAD_CLASS_NAMES) {
    test(`an event under the ${cls} overhead class lands in overhead, not a line`, () => {
      const out = chargeUsage({ events: [event(aid(1), 90)], records: [record(aid(1), cls)], openAgentIds: none, nowMs: NOW });
      assert.equal(out.overhead.byReason["overhead-class"], 90);
      assert.deepEqual(out.lines, {});
    });
  }

  test("an overhead-class event whose record carries a Target is also reported by that Target", () => {
    const out = chargeUsage({
      events: [event(aid(1), 90)],
      records: [targetRecord(aid(1), ALLOCATION_OVERHEAD_CLASS_NAMES[0])],
      openAgentIds: none,
      nowMs: NOW,
    });
    assert.deepEqual(out.overhead.byTarget, { [TARGET]: 90 });
  });

  test("an agent id whose walk ends without a record is unresolved overhead", () => {
    const out = chargeUsage({ events: [event(aid(9), 30)], records: [], openAgentIds: none, nowMs: NOW });
    assert.equal(out.overhead.byReason.unresolved, 30);
  });

  test("a parent cycle terminates as unresolved overhead", () => {
    const out = chargeUsage({
      events: [event(aid(1), 10, { parentAgentId: aid(2) }), event(aid(2), 20, { parentAgentId: aid(1) })],
      records: [],
      openAgentIds: none,
      nowMs: NOW,
    });
    assert.equal(out.overhead.byReason.unresolved, 30);
  });

  /** A child agent whose root dispatch record sits `hops` parent links above it. */
  function chainOf(hops: number) {
    const events = [event(aid(1), 7, { parentAgentId: aid(2) })];
    for (let i = 2; i <= hops; i++) events.push(event(aid(i), 0, { parentAgentId: aid(i + 1) }));
    return chargeUsage({ events, records: [record(aid(hops + 1), "dev_orch")], openAgentIds: none, nowMs: NOW });
  }

  test("a chain of exactly MAX_PARENT_DEPTH hops resolves to the root line", () => {
    const out = chainOf(MAX_PARENT_DEPTH);
    assert.equal(out.lines[ORCHESTRATOR_LINE].settledMicros, 7);
    assert.equal(out.overhead.byReason.unresolved, 0);
  });

  test("a chain one hop longer than MAX_PARENT_DEPTH is unresolved overhead", () => {
    const out = chainOf(MAX_PARENT_DEPTH + 1);
    assert.equal(out.overhead.byReason.unresolved, 7);
    assert.equal(out.lines[ORCHESTRATOR_LINE]?.settledMicros, 0);
  });

  test("an event with no agent id is no-agent-id overhead", () => {
    const out = chargeUsage({ events: [event(null, 25)], records: [], openAgentIds: none, nowMs: NOW });
    assert.equal(out.overhead.byReason["no-agent-id"], 25);
  });

  test("a non-first-party model is counted as nonAnthropic and never charged or overhead", () => {
    const out = chargeUsage({
      events: [event(aid(1), 40, { model: "glm-4.6" })],
      records: [record(aid(1), "dev_orch")],
      openAgentIds: none,
      nowMs: NOW,
    });
    assert.deepEqual(out.nonAnthropic, { micros: 40, requests: 1 });
    assert.deepEqual(out.lines, {});
    assert.equal(out.overhead.totalMicros, 0);
  });

  test("every event's cost lands in exactly one of a line, overhead, or nonAnthropic", () => {
    const events = [
      event(aid(1), 11),
      event(aid(2), 22),
      event(null, 33),
      event(aid(7), 44),
      event(aid(1), 55, { model: "glm-4.6" }),
    ];
    const out = chargeUsage({
      events,
      records: [record(aid(1), "dev_orch"), record(aid(2), ALLOCATION_OVERHEAD_CLASS_NAMES[0])],
      openAgentIds: none,
      nowMs: NOW,
    });
    const lines = Object.values(out.lines).reduce((s, l) => s + l.totalMicros, 0);
    assert.equal(lines + out.overhead.totalMicros + out.nonAnthropic.micros, events.reduce((s, e) => s + e.costUsdMicros, 0));
  });
});

describe("chargeUsage — in-flight charge", () => {
  const OPEN = aid(100);
  /** n completed dev_orch dispatches of `micros` each, on `target` (null = orchestrator). */
  function completed(n: number, micros: number, target: string | null, base: number) {
    const events = [];
    const records = [];
    for (let i = 0; i < n; i++) {
      const id = aid(base + i);
      events.push(event(id, micros));
      records.push(target === null ? record(id, "dev_orch") : targetRecord(id, "dev_orch"));
    }
    return { events, records };
  }

  test("an open dispatch charges the (class, Target) median when its actual is lower", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE, 1000, null, 200);
    const out = chargeUsage({
      events: [...c.events, event(OPEN, 100)],
      records: [...c.records, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.deepEqual(out.inFlight, [{ agentId: OPEN, line: ORCHESTRATOR_LINE, actualMicros: 100, chargedMicros: 1000, basis: "class-target-median" }]);
    assert.equal(out.lines[ORCHESTRATOR_LINE].inFlightMicros, 1000);
  });

  test("an open dispatch with a record but no events yet is charged the median", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE, 1000, null, 200);
    const out = chargeUsage({
      events: c.events,
      records: [...c.records, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.deepEqual(out.inFlight, [{ agentId: OPEN, line: ORCHESTRATOR_LINE, actualMicros: 0, chargedMicros: 1000, basis: "class-target-median" }]);
  });

  test("a closed dispatch with a record but no events charges nothing", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE, 1000, null, 200);
    const out = chargeUsage({
      events: c.events,
      records: [...c.records, record(OPEN, "dev_orch")],
      openAgentIds: none,
      nowMs: NOW,
    });
    assert.deepEqual(out.inFlight, []);
    assert.equal(out.lines[ORCHESTRATOR_LINE].dispatches, CLASS_STATS_MIN_SAMPLE);
  });

  test("an open dispatch charges its actual when that is higher than the median", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE, 1000, null, 200);
    const out = chargeUsage({
      events: [...c.events, event(OPEN, 5000)],
      records: [...c.records, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.equal(out.inFlight[0].chargedMicros, 5000);
  });

  test("an even sample's median is the floored mean of the middle two", () => {
    const events = [];
    const records = [];
    for (let i = 0; i < CLASS_STATS_MIN_SAMPLE; i++) {
      const id = aid(300 + i);
      events.push(event(id, i < CLASS_STATS_MIN_SAMPLE / 2 ? 1 : 4));
      records.push(record(id, "dev_orch"));
    }
    const out = chargeUsage({
      events: [...events, event(OPEN, 0)],
      records: [...records, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.equal(out.inFlight[0].chargedMicros, 2);
  });

  test("a short (class, Target) sample falls back to the class median across Targets", () => {
    const a = completed(CLASS_STATS_MIN_SAMPLE - 1, 2000, TARGET, 400);
    const b = completed(CLASS_STATS_MIN_SAMPLE, 2000, null, 500);
    const out = chargeUsage({
      events: [...a.events, ...b.events, event(OPEN, 10)],
      records: [...a.records, ...b.records, targetRecord(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    // the open dispatch is on TARGET: only CLASS_STATS_MIN_SAMPLE-1 completed there
    assert.equal(out.inFlight[0].basis, "class-median");
    assert.equal(out.inFlight[0].chargedMicros, 2000);
  });

  test("when both samples are short the open dispatch charges its actual", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE - 1, 9000, null, 600);
    const out = chargeUsage({
      events: [...c.events, event(OPEN, 10)],
      records: [...c.records, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.deepEqual([out.inFlight[0].basis, out.inFlight[0].chargedMicros], ["actual", 10]);
  });

  test("completed dispatches older than the lookback window do not feed the median", () => {
    const c = completed(CLASS_STATS_MIN_SAMPLE, 9000, null, 700);
    const old = c.records.map((r) => ({ ...r, stampedMs: NOW - CLASS_STATS_WINDOW_MS - 1 }));
    const out = chargeUsage({
      events: [...c.events, event(OPEN, 10)],
      records: [...old, record(OPEN, "dev_orch")],
      openAgentIds: new Set([OPEN]),
      nowMs: NOW,
    });
    assert.equal(out.inFlight[0].basis, "actual");
  });

  test("a completed dispatch charges its actual as settled", () => {
    const out = chargeUsage({ events: [event(aid(1), 77)], records: [record(aid(1), "dev_orch")], openAgentIds: none, nowMs: NOW });
    assert.deepEqual(out.lines[ORCHESTRATOR_LINE], { settledMicros: 77, inFlightMicros: 0, totalMicros: 77, dispatches: 1 });
  });
});

describe("microsByRootDispatch — per-root dispatch micros", () => {
  test("sums a root's own and nested-child events under the root's agent id", () => {
    const root = aid(1);
    const child = aid(2);
    const got = microsByRootDispatch({
      events: [
        event(root, 100),
        event(child, 40, { parentAgentId: root }),
      ],
      records: [record(root, "dev_orch")],
    });
    assert.deepEqual([...got], [[root, 140]]);
  });

  test("an overhead-class root is included (the scoreboard reports its cost)", () => {
    const root = aid(3);
    const got = microsByRootDispatch({
      events: [event(root, 70)],
      records: [record(root, ALLOCATION_OVERHEAD_CLASS_NAMES[0])],
    });
    assert.equal(got.get(root), 70);
  });

  test("non-first-party, agent-less and unresolved events charge no root", () => {
    const root = aid(4);
    const got = microsByRootDispatch({
      events: [
        event(root, 10, { model: "glm-5" }),
        event(null, 20),
        event(aid(5), 30),
      ],
      records: [record(root, "dev_orch")],
    });
    assert.equal(got.size, 0);
  });
});

describe("attributeDispatch", () => {
  const target = { id: TARGET, repo: TARGET_REPO } as never;
  const deps = {
    lookupTarget: (id: string) =>
      id === TARGET
        ? { ok: true as const, target }
        : { ok: false as const, code: "unknown-target" as const, errors: [] },
    resolveCurrentTarget: () => ({ ok: true as const, target }),
  };

  test("an orch-scope class attributes to the Orchestrator repo with no Target", () => {
    assert.deepEqual(attributeDispatch({ className: "dev_orch" }, deps), { ok: true, anchorRepo: DEFAULT_GITHUB_REPO, targetId: null });
  });

  test("a target-scope class with a --target hint attributes to the hinted Target", () => {
    assert.deepEqual(attributeDispatch({ className: "dev_target", targetHint: TARGET }, deps), { ok: true, anchorRepo: TARGET_REPO, targetId: TARGET });
  });

  test("a target-scope class with no hint attributes to the current Target", () => {
    assert.deepEqual(attributeDispatch({ className: "dev_target" }, deps), { ok: true, anchorRepo: TARGET_REPO, targetId: TARGET });
  });

  test("an unknown hinted Target refuses with the registry code", () => {
    assert.deepEqual(attributeDispatch({ className: "dev_target", targetHint: "nope" }, deps), { ok: false, code: "unknown-target" });
  });

  test("a registry failure on the current Target refuses with its code", () => {
    const failing = { ...deps, resolveCurrentTarget: () => ({ ok: false as const, code: "no-active-target" as const, errors: [] }) };
    assert.deepEqual(attributeDispatch({ className: "dev_target" }, failing), { ok: false, code: "no-active-target" });
  });

  test("an unknown class refuses", () => {
    assert.deepEqual(attributeDispatch({ className: "no_such_class" }, deps), { ok: false, code: "unknown-class" });
  });
});

describe("stamp-slot dispatch-agent recorder", () => {
  const run = (code: string) =>
    spawnSync(
      "python3",
      [
        "-c",
        `import importlib.util, json, sys\n` +
          `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, "scripts", "autopilot"))})\n` +
          `spec = importlib.util.spec_from_file_location('stamp_slot', ${JSON.stringify(join(REPO_ROOT, "scripts", "autopilot", "stamp-slot.py"))})\n` +
          `m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n${code}`,
      ],
      { encoding: "utf-8" },
    );

  test("build_record_argv for a pipeline action carries the anchor and the branch", () => {
    const r = run(
      `a = {'type':'dispatch','slot':'dev_orch','skill':'hydra-dev','worktreeBranch':'wb','intent':{'kind':'Fresh','anchor':'issue-7'}}\n` +
        `print(json.dumps(m.build_record_argv(a, 'abc123', 'dev_orch', 'run1', 3)))`,
    );
    const argv: string[] = JSON.parse(r.stdout);
    assert.deepEqual(argv.slice(argv.indexOf("--agent")), [
      "--agent", "abc123", "--dispatch", "wb", "--class", "dev_orch", "--run", "run1", "--anchor", "issue-7",
    ]);
  });

  test("build_record_argv for a signal action with a Target hint passes --target", () => {
    const r = run(
      `a = {'type':'dispatch','slot':'research_target','skill':'x','targetId':'csb'}\n` +
        `print(json.dumps(m.build_record_argv(a, 'abc123', 'research_target', 'run1', 3)))`,
    );
    const argv = JSON.parse(r.stdout);
    assert.deepEqual(argv.slice(-2), ["--target", "csb"]);
    assert.equal(argv.includes("--anchor"), false);
  });

  test("a failing recorder prints one stderr line and raises nothing", () => {
    const r = run(
      `import subprocess\n` +
        `def boom(*a, **k): raise OSError('no npx')\n` +
        `subprocess.run = boom\n` +
        `m.record_dispatch_agent({'slot':'dev_orch'}, 'abc123', 'dev_orch', 'run1', 3)\n` +
        `print('survived')`,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /survived/);
    assert.match(r.stderr, /dispatch-agent record failed for agent abc123/);
  });

  test("a recorder exiting non-zero prints one stderr line and raises nothing", () => {
    const r = run(
      `import subprocess\n` +
        `subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 1, '{"ok":false,"code":"no-active-target"}', '')\n` +
        `m.record_dispatch_agent({'slot':'dev_target'}, 'abc123', 'dev_target', 'run1', 3)\n` +
        `print('survived')`,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /exit 1 .*no-active-target/);
  });
});
