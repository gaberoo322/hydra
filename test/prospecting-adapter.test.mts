import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { deriveSkill, parseSentinel } from "../src/cost/token-breakdown.ts";
import { NO_EVIDENCED_REVENUE_REASON } from "../src/prospecting/fold.ts";
import { LENSES, MAX_OPERATOR_HOURS_PER_WEEK, MIN_COMPARABLES } from "../src/prospecting/lenses.ts";
import {
  COMPARABLE_NAME_LENSES,
  createClaudeResearcher,
  DISCARDED_LIST_CODE,
  createHttpWeeklyMeter,
  PROSPECT_SENTINEL,
  REACH_UNIT,
  UNGROUNDED_PROPOSAL_CODE,
  type WeeklyMeterReading,
} from "../src/prospecting/claude-researcher.ts";
import {
  decodeSlateNames,
  renderSlate,
  scout,
  type Lens,
  type Prospect,
} from "../src/prospecting/index.ts";
import { runProspect, type GhPort, type ProspectDeps } from "../scripts/prospect.ts";

const NOW = new Date("2026-12-01T00:00:00Z");

const rec = () => ({ url: "https://example.com/s", retrievedAt: "2026-11-01", quote: "quoted passage" });
const meas = (low: number, high = low) => ({ ...rec(), low, high });

/** A spawn mock: each call answers with the next scripted behaviour. */
type Behaviour = { stdout: string; code?: number; stderr?: string } | { never: true } | { throws: Error };
function mockSpawn(script: Behaviour[]) {
  const calls: string[][] = [];
  const impl = ((_bin: string, args: string[]) => {
    calls.push(args);
    const b = script[Math.min(calls.length - 1, script.length - 1)];
    if ("throws" in b) throw b.throws;
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    if ("stdout" in b) {
      setImmediate(() => {
        if (b.stderr) child.stderr.emit("data", b.stderr);
        child.stdout.emit("data", b.stdout);
        child.emit("close", b.code ?? 0);
      });
    }
    return child;
  }) as never;
  return { impl, calls };
}

const envelope = (result: unknown, isError = false, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ is_error: isError, result: typeof result === "string" ? result : JSON.stringify(result), ...extra });

/** The envelope counters as the live CLI reports them: WebSearch is counted on a side-query model. */
const counters = (searches: number) => ({
  usage: { server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
  modelUsage: { "claude-sonnet": { webSearchRequests: 0 }, "claude-haiku": { webSearchRequests: searches } },
});

const fixedMeter = (percent = 10) => async (): Promise<WeeklyMeterReading> => ({
  percent,
  resetsAt: "2026-12-05T00:00:00Z",
  emergencyStop: false,
});

/** Just enough comparable names for the proposal parser to keep an item. */
const grounding = Array.from({ length: MIN_COMPARABLES }, (_, i) => `Existing Product ${i + 1}`);

const proposal = (names: string[]) => ({
  prospects: names.map((name) => ({ name, revenueModel: "affiliate", comparableNames: grounding })),
});

describe("claude researcher adapter", () => {
  it("reports a schema-invalid, timed-out or error-envelope response as an unknown lens, never a pass", async () => {
    for (const bad of [
      { stdout: envelope({ lens: "fragility", evidence: "not-an-array" }) },
      { stdout: envelope("this is not json at all") },
      { stdout: envelope("boom", true) },
      { never: true as const },
    ]) {
      const spawn = mockSpawn([{ stdout: envelope(proposal(["P"])) }, bad]);
      const researcher = createClaudeResearcher({
        spawnImpl: spawn.impl,
        meter: fixedMeter(),
        cwd: process.cwd(),
        timeoutMs: 50,
      });
      const slate = await scout({}, researcher, { now: NOW });
      assert.equal(slate.full.length, 0);
      assert.equal(slate.rows.length, 1);
      assert.deepEqual(slate.rows[0].killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
      assert.ok(researcher.diagnostics.length >= 1);
      assert.equal(researcher.diagnostics[0].call, "investigate:fragility:P");
    }
  });

  it("returns an unknown (not pass) verdict for a lens mismatch", async () => {
    const spawn = mockSpawn([
      { stdout: envelope({ lens: "demand", evidence: [], demandSignal: null }) },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = await researcher.investigate("fragility", { name: "P", revenueModel: "x" });
    assert.ok("lens" in out && out.lens === "fragility");
    assert.deepEqual((out as { evidence: unknown[] }).evidence, []);
    assert.equal(researcher.diagnostics[0].code, "schema-invalid");
  });

  it("never lets the researcher supply a verdict: unknown keys are stripped", async () => {
    const spawn = mockSpawn([
      {
        stdout: envelope({
          lens: "run-cost",
          evidence: [],
          runCost: meas(20),
          verdict: "pass",
        }),
      },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = await researcher.investigate("run-cost", { name: "P", revenueModel: "x" });
    assert.equal("verdict" in out, false);
  });

  it("keeps the cited yield factors of a researcher answer", async () => {
    const factors = [{ ...meas(10, 20), label: "price" }, { ...meas(0.02, 0.05), label: "conversion" }];
    const spawn = mockSpawn([
      { stdout: envelope({ lens: "yield", evidence: [], yieldPerUnit: null, factors, runCostFloor: null }) },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = await researcher.investigate("yield", { name: "P", revenueModel: "x" });
    assert.deepEqual((out as { factors?: unknown }).factors, factors);
  });

  it("keeps the sized reach comparables of a researcher answer", async () => {
    const comparables = [{ ...meas(5000, 9000), name: "Acme Notes" }, { ...meas(3000), name: "Beta Clipper" }];
    const spawn = mockSpawn([
      {
        stdout: envelope({
          lens: "reach",
          evidence: [],
          needsAudience: true,
          incumbentsOwnResults: false,
          aiAnswersAbsorbQuery: false,
          reach: null,
          comparables,
        }),
      },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = await researcher.investigate("reach", { name: "P", revenueModel: "x" });
    assert.deepEqual((out as { comparables?: unknown }).comparables, comparables);
  });

  it("accepts a fenced JSON response and spawns only through the claude CLI argv", async () => {
    const fenced = "```json\n" + JSON.stringify(proposal(["A", "B"])) + "\n```";
    const spawn = mockSpawn([{ stdout: envelope(fenced) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = (await researcher.propose({ seeds: ["x"] })) as Prospect[];
    assert.deepEqual(out.map((p) => p.name), ["A", "B"]);
    const args = spawn.calls[0];
    assert.deepEqual(args.slice(0, 4), ["--model", "sonnet", "--output-format", "json"]);
    assert.ok(args.includes("WebSearch"));
    assert.equal(args[args.length - 2], "-p");
  });

  it("returns budget-exhausted once the meter shows 5 points of spend, and scout still renders a Slate", async () => {
    const readings = [80, 82, 85, 85, 85];
    let i = 0;
    const meter = async (): Promise<WeeklyMeterReading> => ({
      percent: readings[Math.min(i++, readings.length - 1)],
      resetsAt: "2026-12-05T00:00:00Z",
      emergencyStop: false,
    });
    const spawn = mockSpawn([
      { stdout: envelope(proposal(["P1", "P2"])) },
      { stdout: envelope({ lens: "fragility", evidence: [], dependsOnTosOrLegalViolation: false, venueAccessRestricted: false, singleChannel: false }) },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter, cwd: process.cwd() });
    const slate = await scout({}, researcher, { now: NOW });
    assert.equal(slate.budgetExhausted, true);
    assert.equal(spawn.calls.length, 2, "the third call is refused before spawning");
    assert.deepEqual(researcher.diagnostics.filter((d) => d.code === "meter-unavailable"), []);
    const md = renderSlate(slate, { date: "2026-12-01" });
    assert.match(md, /Budget exhausted/);
    assert.deepEqual(decodeSlateNames(md).sort(), ["P1", "P2"]);
  });

  it("sums spend across a weekly-window reset", async () => {
    const readings: WeeklyMeterReading[] = [
      { percent: 90, resetsAt: "A", emergencyStop: false },
      { percent: 93, resetsAt: "A", emergencyStop: false },
      { percent: 1, resetsAt: "B", emergencyStop: false },
      { percent: 3, resetsAt: "B", emergencyStop: false },
    ];
    let i = 0;
    const researcher = createClaudeResearcher({
      spawnImpl: mockSpawn([{ stdout: envelope(proposal(["P"])) }]).impl,
      meter: async () => readings[i++],
      cwd: process.cwd(),
    });
    const p = { name: "P", revenueModel: "x" };
    assert.ok(Array.isArray(await researcher.propose({})));
    assert.ok(!("kind" in (await researcher.investigate("demand", p))));
    assert.ok(!("kind" in (await researcher.investigate("demand", p))));
    assert.deepEqual(await researcher.investigate("demand", p), { kind: "budget-exhausted" });
  });

  async function callsUntilRefused(readings: WeeklyMeterReading[]): Promise<number> {
    let i = 0;
    const researcher = createClaudeResearcher({
      spawnImpl: mockSpawn([{ stdout: envelope(proposal(["P"])) }]).impl,
      meter: async () => readings[i++],
      cwd: process.cwd(),
    });
    const p = { name: "P", revenueModel: "x" };
    let served = 0;
    if (Array.isArray(await researcher.propose({}))) served++;
    for (let n = 0; n < readings.length; n++) {
      const r = await researcher.investigate("demand", p);
      if ("kind" in r && r.kind === "budget-exhausted") break;
      served++;
    }
    return served;
  }

  it("keeps the baseline when only the reset anchor changes", async () => {
    const served = await callsUntilRefused([
      { percent: 10, resetsAt: "A", emergencyStop: false },
      { percent: 13, resetsAt: "B", emergencyStop: false },
      { percent: 15, resetsAt: "B", emergencyStop: false },
      { percent: 16, resetsAt: "B", emergencyStop: false },
    ]);
    assert.equal(served, 2, "5 points spent since the first read refuses the third call");
  });

  it("counts spend when the anchor flips one read before the percent drops", async () => {
    const served = await callsUntilRefused([
      { percent: 90, resetsAt: "A", emergencyStop: false },
      { percent: 90, resetsAt: "B", emergencyStop: false },
      { percent: 1, resetsAt: "B", emergencyStop: false },
      { percent: 6, resetsAt: "B", emergencyStop: false },
    ]);
    assert.equal(served, 3, "5 points spent after the rollover refuses the fourth call");
  });

  it("records one meter-unavailable diagnostic and spawns nothing when the meter cannot be read", async () => {
    const failures: [string, () => Promise<WeeklyMeterReading | null>, RegExp][] = [
      ["null", async () => null, /no reading/],
      ["throws", async () => { throw new Error("socket hang up"); }, /socket hang up/],
      ["NaN", async () => ({ percent: NaN, resetsAt: null, emergencyStop: false }), /no reading/],
    ];
    for (const [label, meter, detail] of failures) {
      const spawn = mockSpawn([{ stdout: envelope(proposal(["P"])) }]);
      const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter, cwd: process.cwd() });
      const first = await researcher.investigate("demand", { name: "P", revenueModel: "x" });
      assert.deepEqual(first, { kind: "budget-exhausted" }, label);
      assert.deepEqual(await researcher.propose({}), { kind: "budget-exhausted" }, label);
      assert.deepEqual(
        researcher.diagnostics.map((d) => [d.call, d.code]),
        [["investigate:demand:P", "meter-unavailable"]],
        label,
      );
      assert.match(researcher.diagnostics[0].detail, detail, label);
      assert.deepEqual(researcher.degradation(), { calls: 0, degraded: 0, codes: {} }, label);
      assert.equal(spawn.calls.length, 0, label);
    }
  });

  it("fails closed on an unreadable meter or an emergency stop, and stays exhausted", async () => {
    const spawn = mockSpawn([{ stdout: envelope(proposal(["P"])) }]);
    const nullMeter = createClaudeResearcher({ spawnImpl: spawn.impl, meter: async () => null, cwd: process.cwd() });
    assert.deepEqual(await nullMeter.propose({}), { kind: "budget-exhausted" });
    const stop = createClaudeResearcher({
      spawnImpl: spawn.impl,
      meter: async () => ({ percent: 1, resetsAt: null, emergencyStop: true }),
      cwd: process.cwd(),
    });
    assert.deepEqual(await stop.propose({}), { kind: "budget-exhausted" });
    assert.deepEqual(stop.diagnostics, []);
    assert.equal(spawn.calls.length, 0);
  });

  it("spawns every call with an empty --setting-sources, never --bare, keeping -p last", async () => {
    const spawn = mockSpawn([{ stdout: envelope(proposal(["P"])) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    await researcher.propose({});
    await researcher.investigate("demand", { name: "P", revenueModel: "x" });
    assert.equal(spawn.calls.length, 2);
    for (const args of spawn.calls) {
      const at = args.indexOf("--setting-sources");
      assert.ok(at >= 0);
      assert.equal(args[at + 1], "");
      assert.equal(args.indexOf("-p"), args.length - 2);
      assert.equal(args.includes("--bare"), false);
    }
    assert.match(spawn.calls[1][spawn.calls[1].length - 1], /MUST run at least one WebSearch/);
  });

  it("names each failed run with its own diagnostic code and returns an unknown lens", async () => {
    const answer = { lens: "demand", evidence: [], demandSignal: null };
    const cases: [Behaviour, string][] = [
      [{ stdout: "", code: 1, stderr: "auth expired" }, "cli-exit-nonzero"],
      [{ stdout: "garbage" }, "unparseable-response"],
      [{ stdout: envelope("quota", true), code: 1, stderr: "limit" }, "cli-error-envelope"],
      [{ stdout: envelope(answer), code: 2 }, "cli-exit-nonzero"],
      [{ stdout: JSON.stringify({ is_error: false }) }, "unparseable-response"],
      [{ stdout: envelope("", false, { num_turns: 10, ...counters(0) }) }, "empty-result"],
      [{ stdout: envelope("not json", false, counters(0)) }, "unparseable-response"],
      [{ stdout: envelope(answer, false, counters(0)) }, "no-research"],
      [{ stdout: envelope({ lens: "demand" }, false, counters(1)) }, "schema-invalid"],
      [{ throws: new Error("ENOENT") }, "spawn-failed"],
      [{ never: true }, "claude-cli-timeout"],
    ];
    for (const [behaviour, expected] of cases) {
      const researcher = createClaudeResearcher({
        spawnImpl: mockSpawn([behaviour]).impl,
        meter: fixedMeter(),
        cwd: process.cwd(),
        timeoutMs: 50,
      });
      const out = await researcher.investigate("demand", { name: "P", revenueModel: "x" });
      assert.deepEqual((out as { evidence: unknown[] }).evidence, [], expected);
      assert.equal(researcher.diagnostics[0].code, expected);
      assert.deepEqual(researcher.degradation(), { calls: 1, degraded: 1, codes: { [expected]: 1 } });
    }
  });

  it("carries the exit code and a bounded stderr tail on a non-zero exit, and turn counts on an empty result", async () => {
    const spawn = mockSpawn([
      { stdout: "", code: 7, stderr: `${"x".repeat(900)}\n\n  the real   cause` },
      { stdout: envelope("", false, { num_turns: 10, stop_reason: "end_turn" }) },
    ]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const p = { name: "P", revenueModel: "x" };
    await researcher.investigate("demand", p);
    await researcher.investigate("demand", p);
    const [exited, empty] = researcher.diagnostics.map((d) => d.detail);
    assert.match(exited, /exit 7/);
    assert.match(exited, /the real cause$/);
    assert.ok(exited.length < 600);
    assert.match(empty, /num_turns=10/);
    assert.match(empty, /stop_reason=end_turn/);
  });

  it("accepts an answer whose search was counted on a side-query model, or whose envelope has no counter", async () => {
    const answer = { lens: "demand", evidence: [], demandSignal: null };
    const spawn = mockSpawn([{ stdout: envelope(answer, false, counters(1)) }, { stdout: envelope(answer) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    await researcher.investigate("demand", { name: "P", revenueModel: "x" });
    await researcher.investigate("demand", { name: "P", revenueModel: "x" });
    assert.deepEqual(researcher.degradation(), { calls: 2, degraded: 0, codes: {} });
  });

  it("counts neither propose calls nor budget-exhausted short-circuits as investigate calls", async () => {
    const spawn = mockSpawn([{ stdout: envelope("not json") }]);
    const proposing = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    await proposing.propose({});
    const stopped = createClaudeResearcher({ spawnImpl: spawn.impl, meter: async () => null, cwd: process.cwd() });
    await stopped.investigate("demand", { name: "P", revenueModel: "x" });
    for (const r of [proposing, stopped]) assert.deepEqual(r.degradation(), { calls: 0, degraded: 0, codes: {} });
  });

  it("opens every prompt with the hydra-prospect sentinel that deriveSkill attributes", async () => {
    const spawn = mockSpawn([{ stdout: envelope(proposal(["P"])) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    await researcher.propose({});
    await researcher.investigate("demand", { name: "P", revenueModel: "x" });
    for (const args of spawn.calls) {
      const prompt = args[args.length - 1];
      assert.equal(prompt.split("\n")[0], "<!-- hydra-dispatch v1 skill=hydra-prospect -->");
      assert.equal(deriveSkill(prompt), "hydra-prospect");
      assert.equal(parseSentinel(prompt)?.dispatchId, null);
      assert.equal(parseSentinel(prompt)?.runId, null);
    }
    assert.equal(PROSPECT_SENTINEL, "<!-- hydra-dispatch v1 skill=hydra-prospect -->");
  });
});

describe("grounded proposals at the adapter", () => {
  const ungrounded = {
    prospects: [
      { name: "Grounded", revenueModel: "micro-SaaS", comparableNames: grounding },
      { name: "Thin", revenueModel: "ads", comparableNames: grounding.slice(1) },
      { name: "Bare", revenueModel: "ads" },
    ],
  };
  const proposing = (raw: unknown) => {
    const spawn = mockSpawn([{ stdout: envelope(raw) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    return { spawn, researcher };
  };

  it("keeps the grounded items of a proposal that also holds ungrounded ones, with their comparable names", async () => {
    const { researcher } = proposing(ungrounded);
    const out = (await researcher.propose({})) as Prospect[];
    assert.deepEqual(out.map((p) => [p.name, p.comparableNames]), [["Grounded", grounding]]);
  });

  it("records each dropped proposal item as a diagnostic under its own code", async () => {
    const { researcher } = proposing(ungrounded);
    await researcher.propose({});
    assert.deepEqual(
      researcher.diagnostics.map((d) => [d.call, d.code, d.detail.split(":")[0]]),
      [
        ["propose", UNGROUNDED_PROPOSAL_CODE, "Thin"],
        ["propose", UNGROUNDED_PROPOSAL_CODE, "Bare"],
      ],
    );
  });

  it("does not count a dropped proposal item as a degraded investigate call", async () => {
    const { researcher } = proposing(ungrounded);
    await researcher.propose({});
    assert.deepEqual(researcher.degradation(), { calls: 0, degraded: 0, codes: {} });
  });

  it("records a proposal item's malformed comparable-names list as a discarded-list diagnostic naming the item", async () => {
    const { researcher } = proposing({
      prospects: [{ name: "Bad entry", revenueModel: "ads", comparableNames: [...grounding, 7] }],
    });
    await researcher.propose({});
    assert.deepEqual(
      researcher.diagnostics.map((d) => [d.call, d.code, d.detail.split(":")[0]]),
      [
        ["propose", DISCARDED_LIST_CODE, "Bad entry"],
        ["propose", UNGROUNDED_PROPOSAL_CODE, "Bad entry"],
      ],
    );
  });

  it("records no discarded-list diagnostic for a proposal item whose comparable-names list is null", async () => {
    const { researcher } = proposing({ prospects: [{ name: "Null list", revenueModel: "ads", comparableNames: null }] });
    await researcher.propose({});
    assert.deepEqual(researcher.diagnostics.map((d) => d.code), [UNGROUNDED_PROPOSAL_CODE]);
  });

  it("does not count a list discarded from a proposal as a degraded investigate call", async () => {
    const { researcher } = proposing({
      prospects: [{ name: "Bad entry", revenueModel: "ads", comparableNames: [...grounding, 7] }],
    });
    await researcher.propose({});
    assert.deepEqual(researcher.degradation(), { calls: 0, degraded: 0, codes: {} });
  });

  it("states the minimum number of comparable names from its home in the propose prompt", async () => {
    const { spawn, researcher } = proposing(proposal(["P"]));
    await researcher.propose({});
    const prompt = spawn.calls[0][spawn.calls[0].length - 1];
    assert.ok(prompt.includes(`at least ${MIN_COMPARABLES} existing products that already charge money or disclose revenue`));
  });
});

describe("a discarded list at the adapter", () => {
  const yieldAnswer = (factors: unknown) => ({
    lens: "yield",
    evidence: [],
    yieldPerUnit: meas(1, 2),
    factors,
    runCostFloor: meas(10),
  });
  const investigating = async (factors: unknown) => {
    const spawn = mockSpawn([{ stdout: envelope(yieldAnswer(factors)) }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    const out = await researcher.investigate("yield", { name: "P", revenueModel: "x" });
    return { researcher, out: out as Record<string, unknown> };
  };
  const malformed = [{ ...meas(10, 20), label: "price" }, { label: "no number" }];

  it("keeps the rest of an answer whose list was discarded", async () => {
    const { out } = await investigating(malformed);
    assert.deepEqual(out, yieldAnswer([]));
  });

  it("records a discarded list as a diagnostic under its own code, naming the field", async () => {
    const { researcher } = await investigating(malformed);
    assert.deepEqual(
      researcher.diagnostics.map((d) => [d.call, d.code, d.detail.split(":")[0]]),
      [["investigate:yield:P", DISCARDED_LIST_CODE, "factors"]],
    );
  });

  it("counts an investigate call that lost a list as degraded", async () => {
    const { researcher } = await investigating(malformed);
    assert.deepEqual(researcher.degradation(), { calls: 1, degraded: 1, codes: { [DISCARDED_LIST_CODE]: 1 } });
  });

  it("records nothing and counts no degradation for a null list", async () => {
    const { researcher } = await investigating(null);
    assert.deepEqual(researcher.diagnostics, []);
    assert.deepEqual(researcher.degradation(), { calls: 1, degraded: 0, codes: {} });
  });
});

describe("researcher lens prompts", () => {
  /** The prompt one investigate call spawns with. */
  async function promptFor(lens: Lens, prospect: Prospect): Promise<string> {
    const spawn = mockSpawn([{ stdout: envelope("not json") }]);
    const researcher = createClaudeResearcher({ spawnImpl: spawn.impl, meter: fixedMeter(), cwd: process.cwd() });
    await researcher.investigate(lens, prospect);
    return spawn.calls[0][spawn.calls[0].length - 1];
  }
  const bare: Prospect = { name: "P", revenueModel: "x" };
  const grounded: Prospect = { ...bare, comparableNames: ["Acme Notes", "Beta Clipper"] };
  const groundedNames = grounded.comparableNames ?? [];

  it("asks hydra-fit for operator hours and states the threshold from its home", async () => {
    const prompt = await promptFor("hydra-fit", bare);
    assert.ok(prompt.includes("(operatorHoursPerWeek)"));
    assert.ok(prompt.includes(`above ${MAX_OPERATOR_HOURS_PER_WEEK} operator hours per week`));
  });

  it("embeds the one unit-of-reach definition in both the Reach and the Yield prompt", async () => {
    // The Reach and Yield guides embed the definition themselves; no exported list drives it.
    for (const lens of ["reach", "yield"] as const) {
      assert.ok((await promptFor(lens, bare)).includes(REACH_UNIT), lens);
    }
  });

  it("tells the Yield researcher that a paid product's factors include a conversion rate", async () => {
    assert.match(await promptFor("yield", bare), /factors of a paid product must include a conversion rate/);
  });

  it("asks the Reach researcher for the minimum number of sized comparables from its home", async () => {
    const prompt = await promptFor("reach", bare);
    assert.ok(prompt.includes(`at least ${MIN_COMPARABLES} named existing comparable products`));
  });

  it("embeds a Prospect's comparable names in the prompt of every Lens that receives them", async () => {
    assert.ok(COMPARABLE_NAME_LENSES.length > 0);
    for (const lens of COMPARABLE_NAME_LENSES) {
      const prompt = await promptFor(lens, grounded);
      for (const name of groundedNames) assert.ok(prompt.includes(name), `${lens}: ${name}`);
    }
  });

  it("hands the Reach researcher a Prospect's comparable names", async () => {
    const prompt = await promptFor("reach", grounded);
    for (const name of groundedNames) assert.ok(prompt.includes(name), name);
  });

  it("hands the Yield researcher a Prospect's comparable names", async () => {
    const prompt = await promptFor("yield", grounded);
    for (const name of groundedNames) assert.ok(prompt.includes(name), name);
  });

  it("keeps a Prospect's comparable names out of every other Lens prompt", async () => {
    const others = LENSES.filter((l) => !COMPARABLE_NAME_LENSES.includes(l));
    // Demand never receives the names, so the scan below can never be empty.
    assert.ok(others.includes("demand"));
    for (const lens of others) {
      const prompt = await promptFor(lens, grounded);
      for (const name of groundedNames) assert.equal(prompt.includes(name), false, `${lens}: ${name}`);
    }
  });

  it("gives a Prospect with no comparable names the Reach prompt of one with an empty list", async () => {
    assert.equal(await promptFor("reach", bare), await promptFor("reach", { ...bare, comparableNames: [] }));
    assert.notEqual(await promptFor("reach", bare), await promptFor("reach", grounded));
  });
});

describe("createHttpWeeklyMeter", () => {
  const usage = { percentLast7d: 79, weeklyEmergencyStop: true, weeklyResetAnchor: "2026-12-02T17:00:00Z" };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  /** Run one read under fake time against a fetch that answers after `delayMs`, or never. */
  async function readAfter(delayMs: number | null, tickMs: number) {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const fetchImpl = ((_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          if (delayMs !== null) setTimeout(() => resolve(reply({ usage })), delayMs);
        })) as typeof fetch;
      let settled: unknown = "pending";
      void createHttpWeeklyMeter({ fetchImpl })().then((r) => (settled = r));
      mock.timers.tick(tickMs);
      await new Promise((resolve) => setImmediate(resolve));
      return settled;
    } finally {
      mock.timers.reset();
    }
  }

  it("completes a read that takes 30s", async () => {
    assert.deepEqual(await readAfter(30_000, 30_000), {
      percent: 79,
      resetsAt: "2026-12-02T17:00:00Z",
      emergencyStop: true,
    });
  });

  it("gives up with null on a read that outlasts 60s", async () => {
    assert.equal(await readAfter(null, 59_999), "pending");
    assert.equal(await readAfter(null, 60_000), null);
  });

  it("reads the meter-only eligibility route", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return reply({ allow: false, usage: { percentLast7d: 3, weeklyResetAnchor: null } });
    }) as typeof fetch;
    const reading = await createHttpWeeklyMeter({ base: "http://x:1/", fetchImpl })();
    assert.deepEqual(urls, ["http://x:1/api/usage/eligibility"]);
    assert.deepEqual(reading, { percent: 3, resetsAt: null, emergencyStop: false });
  });

  it("returns null for a non-2xx answer, a null percent or a rejected fetch", async () => {
    const answers: (() => Promise<Response>)[] = [
      async () => reply({ usage }, 500),
      async () => reply({ usage: { percentLast7d: null } }),
      async () => reply({}),
      async () => { throw new Error("ECONNREFUSED"); },
    ];
    for (const answer of answers) {
      assert.equal(await createHttpWeeklyMeter({ fetchImpl: answer as typeof fetch })(), null);
    }
  });
});

// ---- scripts/prospect.ts -------------------------------------------------

interface GhHarness {
  gh: GhPort;
  execCalls: string[][];
  listCalls: number;
}

function ghHarness(opts: { slateBodies?: string[]; listFails?: boolean } = {}): GhHarness {
  const h: GhHarness = { execCalls: [], listCalls: 0 } as GhHarness;
  h.gh = {
    exec: (async (args: string[]) => {
      h.execCalls.push(args);
      return { ok: true, data: { stdout: "https://github.com/x/y/issues/1\n", stderr: "" } };
    }) as never,
    listByLabel: (async () => {
      h.listCalls++;
      if (opts.listFails) return { ok: false, code: "gh-failed" };
      return {
        ok: true,
        rows: (opts.slateBodies ?? []).map((body, i) => ({ number: i + 1, title: "", url: "", createdAt: "", labels: [], body, state: "" })),
      };
    }) as never,
  };
  return h;
}

const lensJson = {
  fragility: { lens: "fragility", evidence: [rec()], dependsOnTosOrLegalViolation: false, venueAccessRestricted: false, singleChannel: false },
  "hydra-fit": { lens: "hydra-fit", evidence: [rec()], revenueApi: "stripe", operatorHoursPerWeek: meas(1), buildCostPct: meas(2) },
  demand: { lens: "demand", evidence: [], demandSignal: meas(100) },
  reach: { lens: "reach", evidence: [rec()], needsAudience: true, incumbentsOwnResults: false, aiAnswersAbsorbQuery: false, reach: meas(1000, 2000) },
  yield: { lens: "yield", evidence: [], yieldPerUnit: meas(1, 2), runCostFloor: meas(10) },
  "run-cost": { lens: "run-cost", evidence: [], runCost: meas(20, 30) },
  "time-to-first-dollar": {
    lens: "time-to-first-dollar",
    evidence: [],
    days: meas(30),
    experiment: { hypothesis: "h", method: "m", costUsd: 50, durationDays: 7, successMetric: "s", killCriterion: "k" },
  },
};

function goodSpawn(names: string[]) {
  const impl = ((_bin: string, args: string[]) => {
    const prompt = args[args.length - 1];
    const lens = /"lens" set to "([a-z-]+)"/.exec(prompt)?.[1];
    const body = lens ? lensJson[lens as keyof typeof lensJson] : proposal(names);
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit("data", envelope(body));
      child.emit("close", 0);
    });
    return child;
  }) as never;
  return impl;
}

function deps(h: GhHarness, names: string[], out: string[], spawnImpl = goodSpawn(names)): ProspectDeps {
  return {
    gh: h.gh,
    createResearcher: () => createClaudeResearcher({ spawnImpl, meter: fixedMeter(), cwd: process.cwd() }),
    now: () => NOW,
    out: (t) => out.push(t),
  };
}

describe("scripts/prospect.ts", () => {
  it("dry-run writes nothing to GitHub", async () => {
    const h = ghHarness();
    const out: string[] = [];
    const code = await runProspect([], deps(h, ["Alpha"], out));
    assert.equal(code, 0);
    assert.equal(h.execCalls.length, 0);
    assert.match(out.join("\n"), /Prospect Slate 2026-12-01/);
  });

  it("--post files exactly one issue labelled prospect-slate and keep-open after an idempotent label create", async () => {
    const h = ghHarness();
    const code = await runProspect(["--post"], deps(h, ["Alpha"], []));
    assert.equal(code, 0);
    assert.equal(h.execCalls.length, 2);
    assert.deepEqual(h.execCalls[0].slice(0, 4), ["label", "create", "prospect-slate", "--force"]);
    const create = h.execCalls[1];
    assert.deepEqual(create.slice(0, 2), ["issue", "create"]);
    const labels = create.flatMap((a, i) => (a === "--label" ? [create[i + 1]] : []));
    assert.deepEqual(labels, ["prospect-slate", "keep-open"]);
  });

  it("excludes every Prospect named in earlier open and closed slates", async () => {
    const earlier = (names: string[]) =>
      renderSlate(
        {
          full: [],
          rows: names.map((name) => ({ name, revenueModel: "x", rank: null, killedBy: null, note: "n" })),
          budgetExhausted: false,
        },
        { date: "2026-11-01" },
      );
    const h = ghHarness({ slateBodies: [earlier(["Old One", "Old Two"]), earlier(["Closed Three"]), "no marker here"] });
    const prompts: string[] = [];
    const inner = goodSpawn(["Old One", "Fresh"]);
    const spawnImpl = ((bin: string, args: string[]) => {
      prompts.push(args[args.length - 1]);
      return (inner as never as (b: string, a: string[]) => unknown)(bin, args);
    }) as never;
    const out: string[] = [];
    await runProspect(["--seed", "indie tools"], deps(h, [], out, spawnImpl));
    const propose = prompts[0];
    for (const n of ["Old One", "Old Two", "Closed Three"]) assert.ok(propose.includes(n), n);
    assert.match(propose, /indie tools/);
    assert.match(out.join("\n"), /excluded from earlier Slates: 3/);
  });

  it("aborts before any researcher call when earlier slates cannot be read", async () => {
    const h = ghHarness({ listFails: true });
    let created = 0;
    const d = deps(h, ["A"], []);
    const code = await runProspect(["--post"], {
      ...d,
      createResearcher: () => {
        created++;
        return d.createResearcher();
      },
    });
    assert.equal(code, 1);
    assert.equal(created, 0);
    assert.equal(h.execCalls.length, 0);
  });

  it("prints but never posts a Slate whose propose call failed, and exits 1", async () => {
    const h = ghHarness();
    const failing = mockSpawn([{ stdout: envelope("not json") }]).impl;
    const out: string[] = [];
    const code = await runProspect(["--post"], deps(h, [], out, failing));
    assert.equal(code, 1);
    assert.equal(h.execCalls.length, 0);
    assert.ok(out.length > 0);
  });

  it("--assess without --revenue-model exits 1 and never posts", async () => {
    const h = ghHarness();
    const code = await runProspect(["--assess", "a pitch"], deps(h, [], []));
    assert.equal(code, 1);
    assert.equal(h.execCalls.length, 0);
  });

  it("--assess prints one Assessment and never posts", async () => {
    const h = ghHarness();
    const out: string[] = [];
    const code = await runProspect(["--assess", "a pitch", "--revenue-model", "affiliate", "--post"], deps(h, [], out));
    assert.equal(code, 0);
    assert.equal(h.execCalls.length, 0);
    assert.equal(h.listCalls, 0);
    assert.match(out.join("\n"), /### a pitch/);
    assert.match(out.join("\n"), /operator hours per week \(month 6\): 1 /);
  });
});

/** Proposals and every lens answer well, except the lenses `broken` picks, which return an empty result. */
function degradingSpawn(names: string[], broken: (lens: string) => boolean) {
  type Spawn = (bin: string, args: string[]) => unknown;
  const good = goodSpawn(names) as never as Spawn;
  const empty = mockSpawn([{ stdout: envelope("") }]).impl as never as Spawn;
  return ((bin: string, args: string[]) => {
    const lens = /"lens" set to "([a-z-]+)"/.exec(args[args.length - 1])?.[1];
    return lens && broken(lens) ? empty(bin, args) : good(bin, args);
  }) as never;
}

describe("scripts/prospect.ts researcher degradation", () => {
  const assessArgs = ["--assess", "a pitch", "--revenue-model", "affiliate"];

  it("refuses an --assess whose every investigate call degraded and renders no Assessment", async () => {
    const out: string[] = [];
    const code = await runProspect(assessArgs, deps(ghHarness(), [], out, degradingSpawn([], () => true)));
    assert.equal(code, 1);
    assert.equal(out.length, 1);
    assert.match(out[0], /^researcher-degraded: (\d+)\/\1 .*empty-result: \1/);
  });

  it("refuses an all-degraded Slate before posting it", async () => {
    const h = ghHarness();
    const out: string[] = [];
    const code = await runProspect(["--post"], deps(h, [], out, degradingSpawn(["Alpha"], () => true)));
    assert.equal(code, 1);
    assert.equal(h.execCalls.length, 0);
    assert.equal(out.length, 1);
    assert.match(out[0], /^researcher-degraded:/);
  });

  it("renders a partially degraded --assess with the degradation count", async () => {
    const out: string[] = [];
    const code = await runProspect(assessArgs, deps(ghHarness(), [], out, degradingSpawn([], (l) => l === "demand")));
    assert.equal(code, 0);
    assert.match(out.join("\n"), /### a pitch/);
    assert.match(out.join("\n"), /Researcher degraded on 1 of \d+ investigate calls \(empty-result: 1\)/);
  });

  it("appends the degradation count to a posted partially degraded Slate", async () => {
    const h = ghHarness();
    const code = await runProspect(["--post"], deps(h, [], [], degradingSpawn(["Alpha"], (l) => l === "demand")));
    assert.equal(code, 0);
    const create = h.execCalls[1];
    const body = create[create.indexOf("--body") + 1];
    assert.match(body, /Researcher degraded on 1 of \d+ investigate calls \(empty-result: 1\)/);
    assert.deepEqual(decodeSlateNames(body), ["Alpha"]);
  });

  it("keeps the budget-exhausted rendering when no investigate call spawned", async () => {
    const out: string[] = [];
    const d = deps(ghHarness(), [], out);
    const code = await runProspect(assessArgs, {
      ...d,
      createResearcher: () => createClaudeResearcher({ spawnImpl: goodSpawn([]), meter: async () => null, cwd: process.cwd() }),
    });
    assert.equal(code, 0);
    assert.match(out.join("\n"), /research budget ran out/);
  });
});

describe("renderSlate names marker", () => {
  it("round-trips names containing pipes and unicode", () => {
    const names = ["A | B", "Café Ünïcode"];
    const md = renderSlate(
      {
        full: [],
        rows: names.map((name) => ({ name, revenueModel: "x", rank: null, killedBy: null, note: "n" })),
        budgetExhausted: false,
      },
      { date: "2026-12-01" },
    );
    assert.deepEqual(decodeSlateNames(md), names);
    assert.deepEqual(decodeSlateNames("<!-- prospect-slate-names: ***corrupt*** -->"), []);
  });
});
