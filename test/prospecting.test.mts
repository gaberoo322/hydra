import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assess, scout } from "../src/prospecting/index.ts";
import { renderAssessment, renderSlate } from "../src/prospecting/render.ts";
import { createFixtureResearcher } from "../src/prospecting/fixture-researcher.ts";
import { compareRanked, foldAssessment } from "../src/prospecting/fold.ts";
import {
  BANKROLL_USD,
  evaluateDistinctness,
  evaluateLens,
  evaluateSynergy,
  LENSES,
  MAX_DAYS_TO_VERDICT,
  RESEARCHED_LENSES,
  requiredTrades,
  type ResultMap,
} from "../src/prospecting/lenses.ts";
import { LISTED_TARGET_PROFILES } from "../src/prospecting/target-profiles.ts";
import { parseLensEvidence, parseProposal } from "../src/prospecting/researcher-schema.ts";
import {
  EDGE_SOURCES,
  INSTRUMENT_CLASSES,
  type Assessment,
  type LensEvidence,
  type Measure,
  type Prospect,
  type ResearchedLens,
  type TradingProfile,
  type ValidationExperiment,
} from "../src/prospecting/types.ts";

const NOW = new Date("2026-12-01T00:00:00Z");
const opts = { now: NOW };

const rec = (retrievedAt = "2026-11-01") => ({
  url: "https://example.com/source",
  retrievedAt,
  quote: "a quoted passage",
});
const meas = (low: number, high = low, retrievedAt = "2026-11-01"): Measure => ({
  ...rec(retrievedAt),
  low,
  high,
});
const experiment = (over: Partial<ValidationExperiment> = {}): ValidationExperiment => ({
  hypothesis: "the edge is real",
  method: "replay a week of quotes",
  costUsd: 50,
  durationDays: 7,
  successMetric: "net edge above zero",
  killCriterion: "net edge below zero after 200 trades",
  ...over,
});

/** A profile no listed Target shares. */
const FREE: TradingProfile = {
  edgeSource: "volatility-premium",
  instrumentClass: "equity-option",
  venue: "CBOE",
  holdingPeriod: "one week",
  requiredData: "option chains",
};
const prospect = (name: string, profile: Partial<TradingProfile> = {}): Prospect => ({
  name,
  profile: { ...FREE, ...profile },
});

type Ev<L extends ResearchedLens> = Extract<LensEvidence, { lens: L }>;

const access = (over: Partial<Ev<"access">> = {}): Ev<"access"> => ({
  lens: "access",
  evidence: [rec()],
  dependsOnTosOrLegalViolation: false,
  venueAccessRestricted: false,
  noTradingApi: false,
  minAccountUsd: meas(1000),
  ...over,
});
const edge = (over: Partial<Ev<"edge">> = {}): Ev<"edge"> => ({
  lens: "edge",
  evidence: [rec()],
  mechanism: "retail overpays for tail insurance",
  grossEdge: meas(0.0625),
  roundTripCost: meas(0),
  ...over,
});
/** Net edge 0.0625 and dispersion 0.2375: 90 required trades; at 0.5 trades per day that is exactly 180 days. */
const testability = (over: Partial<Ev<"testability">> = {}): Ev<"testability"> => ({
  lens: "testability",
  evidence: [rec()],
  dispersion: meas(0.2375),
  tradesPerDay: meas(0.5),
  historyTrades: null,
  llmDerivedSignal: false,
  historyRecordedLive: false,
  experiment: experiment(),
  ...over,
});
const economics = (over: Partial<Ev<"economics">> = {}): Ev<"economics"> => ({
  lens: "economics",
  evidence: [rec()],
  fixedMonthlyCostUsd: meas(100),
  ...over,
});

/** Evidence for every researched Lens that passes. */
const passing = () => ({ access: access(), edge: edge(), testability: testability(), economics: economics() });

/** Evaluate Edge on its own and return the result a later Lens reads. */
const edgeResult = (over: Partial<Ev<"edge">> = {}) => evaluateLens("edge", edge(over), {}, NOW);

describe("Access lens", () => {
  const fatalFlags: [string, Partial<Ev<"access">>][] = [
    ["a legal or terms violation", { dependsOnTosOrLegalViolation: true }],
    ["a venue that bans, restricts or limits a US resident to close-only", { venueAccessRestricted: true }],
    ["no trading API", { noTradingApi: true }],
  ];

  it("kills on each qualitative fatal when one well-formed evidence record backs it", () => {
    for (const [label, over] of fatalFlags) {
      assert.equal(evaluateLens("access", access(over), {}, NOW).verdict, "fatal", label);
    }
  });

  it("is unknown with a named gap, never a kill, when no well-formed evidence backs the fatal", () => {
    for (const [label, over] of fatalFlags) {
      const r = evaluateLens("access", access({ ...over, evidence: [] }), {}, NOW);
      assert.equal(r.verdict, "unknown", label);
      assert.ok(r.gaps.some((g) => g.reason === "no-well-formed-evidence"), label);
    }
  });

  it("kills when the cited minimum account low bound exceeds the bankroll, and passes at the bankroll", () => {
    assert.equal(evaluateLens("access", access({ minAccountUsd: meas(BANKROLL_USD + 1) }), {}, NOW).verdict, "fatal");
    assert.equal(evaluateLens("access", access({ minAccountUsd: meas(BANKROLL_USD) }), {}, NOW).verdict, "pass");
  });

  it("is unknown when the minimum account size is unevidenced, with a gap naming it", () => {
    const r = evaluateLens("access", access({ minAccountUsd: null }), {}, NOW);
    assert.equal(r.verdict, "unknown");
    assert.deepEqual(r.gaps.map((g) => g.field), ["minAccountUsd"]);
  });

  it("is unknown without well-formed evidence even when nothing is flagged", () => {
    const r = evaluateLens("access", access({ evidence: [] }), {}, NOW);
    assert.equal(r.verdict, "unknown");
    assert.ok(r.gaps.some((g) => g.field === "evidence"));
  });
});

describe("Distinctness lens", () => {
  it("kills a Prospect with the same edge source and instrument class as a listed Target, naming it and the Hypothesis route", () => {
    for (const t of LISTED_TARGET_PROFILES) {
      const r = evaluateDistinctness({ name: "Twin", profile: { ...FREE, ...t.profile } });
      assert.equal(r.verdict, "fatal", t.targetId);
      assert.ok(r.reason.includes(t.targetId), t.targetId);
      assert.match(r.reason, /file a Hypothesis there/);
    }
  });

  it("passes when only one of edge source or instrument class matches", () => {
    const t = LISTED_TARGET_PROFILES[0].profile;
    assert.equal(evaluateDistinctness(prospect("A", { edgeSource: t.edgeSource })).verdict, "pass");
    assert.equal(evaluateDistinctness(prospect("B", { instrumentClass: t.instrumentClass })).verdict, "pass");
  });

  it("never matches on the other member of either closed list", () => {
    const listed = [{ targetId: "odd", profile: { ...FREE, edgeSource: "other", instrumentClass: "other" } }] as const;
    const r = evaluateDistinctness(prospect("O", { edgeSource: "other", instrumentClass: "other" }), listed);
    assert.equal(r.verdict, "pass");
  });

  it("is not compared with the listed profile named like the pitch in assess(), ignoring case and spacing", async () => {
    const csb = LISTED_TARGET_PROFILES[0];
    const twin: Prospect = { name: "  Claw-Street-BETS ", profile: csb.profile };
    const a = await assess(twin, createFixtureResearcher({ prospects: [], lenses: { [twin.name]: passing() } }), opts);
    assert.equal(a.lenses.find((l) => l.lens === "distinctness")?.verdict, "pass");
  });

  it("still compares an assess() pitch with every other listed Target", async () => {
    const hb = LISTED_TARGET_PROFILES[1];
    const pitch: Prospect = { name: "claw-street-bets", profile: hb.profile };
    const a = await assess(pitch, createFixtureResearcher({ prospects: [], lenses: { [pitch.name]: passing() } }), opts);
    assert.equal(a.killedBy?.lens, "distinctness");
    assert.ok(a.killedBy?.reason.includes(hb.targetId));
  });

  it("skips no listed profile in scout(), so a Prospect named like a Target still dies on Distinctness", async () => {
    const csb = LISTED_TARGET_PROFILES[0];
    const twin: Prospect = { name: csb.targetId, profile: csb.profile };
    const slate = await scout({}, createFixtureResearcher({ prospects: [twin], lenses: { [twin.name]: passing() } }), opts);
    assert.equal(slate.rows[0].killedBy?.lens, "distinctness");
  });
});

describe("Edge lens", () => {
  it("kills when no mechanism is named, with well-formed evidence", () => {
    for (const mechanism of [null, "", "   "]) {
      assert.equal(evaluateLens("edge", edge({ mechanism }), {}, NOW).verdict, "fatal", String(mechanism));
    }
  });

  it("is unknown, never a kill, when no mechanism is named and nothing is well formed", () => {
    const r = evaluateLens("edge", edge({ mechanism: null, evidence: [] }), {}, NOW);
    assert.equal(r.verdict, "unknown");
    assert.ok(r.gaps.some((g) => g.field === "mechanism"));
  });

  it("kills when the gross edge high bound equals the round-trip cost low bound, and passes just above it", () => {
    assert.equal(edgeResult({ grossEdge: meas(0, 0.5), roundTripCost: meas(0.5, 0.75) }).verdict, "fatal");
    assert.equal(edgeResult({ grossEdge: meas(0, 0.5625), roundTripCost: meas(0.5, 0.75) }).verdict, "pass");
  });

  it("accepts a negative gross edge low bound but rejects a negative round-trip cost", () => {
    assert.equal(edgeResult({ grossEdge: meas(-0.25, 0.5) }).verdict, "pass");
    const r = edgeResult({ roundTripCost: meas(-0.25, 0.1) });
    assert.equal(r.verdict, "unknown");
    assert.deepEqual(r.gaps.map((g) => [g.field, g.reason]), [["roundTripCost", "bad-number"]]);
  });

  it("is unknown with a gap naming the field when the gross edge or the cost is unevidenced", () => {
    assert.deepEqual(edgeResult({ grossEdge: null }).gaps.map((g) => g.field), ["grossEdge"]);
    assert.deepEqual(edgeResult({ roundTripCost: null }).gaps.map((g) => g.field), ["roundTripCost"]);
    assert.equal(edgeResult({ grossEdge: null }).verdict, "unknown");
  });

  it("records the net-edge margin once: gross low minus cost high, gross high minus cost low", () => {
    const r = edgeResult({ grossEdge: meas(0.5, 1), roundTripCost: meas(0.125, 0.25) });
    assert.deepEqual(r.netEdge, { low: 0.25, high: 0.875 });
  });

  it("records no margin for a fatal or unevidenced Edge result", () => {
    assert.equal(edgeResult({ grossEdge: meas(0, 0.25), roundTripCost: meas(0.5) }).netEdge, undefined);
    assert.equal(edgeResult({ grossEdge: null }).netEdge, undefined);
  });
});

describe("requiredTrades", () => {
  it("rounds the one-sided 5% / 80% power sample size up", () => {
    assert.equal(requiredTrades(0.0625, 0.2375), 90);
    assert.equal(requiredTrades(0.005, 0.01), 25);
  });

  it("is infinite when the net edge is zero or negative", () => {
    assert.equal(requiredTrades(0, 0.1), Number.POSITIVE_INFINITY);
    assert.equal(requiredTrades(-0.01, 0.1), Number.POSITIVE_INFINITY);
  });
});

describe("Testability lens", () => {
  const prior = (e: Ev<"edge"> = edge()): ResultMap => ({ edge: evaluateLens("edge", e, {}, NOW) });
  const run = (over: Partial<Ev<"testability">> = {}, p: ResultMap = prior()) =>
    evaluateLens("testability", testability(over), p, NOW);

  it("passes at exactly the verdict horizon on the optimistic bound", () => {
    const r = run();
    assert.equal(r.verdict, "pass");
    assert.equal(r.testability?.optimistic.requiredTrades, 90);
    assert.equal(r.testability?.optimistic.days, MAX_DAYS_TO_VERDICT);
  });

  it("kills when even the optimistic bound needs more than the verdict horizon", () => {
    const r = run({ tradesPerDay: meas(0.49) });
    assert.equal(r.verdict, "fatal");
    assert.ok((r.testability?.optimistic.days ?? 0) > MAX_DAYS_TO_VERDICT);
  });

  it("waits zero days when usable history already holds the required trades", () => {
    const r = run({ tradesPerDay: meas(0.01), historyTrades: meas(90) });
    assert.equal(r.verdict, "pass");
    assert.equal(r.testability?.optimistic.days, 0);
  });

  it("gives no partial credit for history shorter than the required trades", () => {
    const r = run({ historyTrades: meas(89) });
    assert.equal(r.testability?.optimistic.days, 180);
    assert.equal(r.testability?.optimistic.usableHistory, 89);
  });

  it("counts history for an LLM-derived signal as zero unless it was recorded live", () => {
    const stale = run({ tradesPerDay: meas(0.49), historyTrades: meas(1000), llmDerivedSignal: true });
    assert.equal(stale.verdict, "fatal");
    assert.equal(stale.testability?.optimistic.usableHistory, 0);
    const live = run({
      tradesPerDay: meas(0.49),
      historyTrades: meas(1000),
      llmDerivedSignal: true,
      historyRecordedLive: true,
    });
    assert.equal(live.verdict, "pass");
    assert.equal(live.testability?.optimistic.usableHistory, 1000);
    const plain = run({ tradesPerDay: meas(0.49), historyTrades: meas(1000) });
    assert.equal(plain.verdict, "pass");
  });

  it("uses the favourable inputs for the optimistic bound and the unfavourable ones for the pessimistic bound", () => {
    const wide = edge({ grossEdge: meas(0.0625, 0.125), roundTripCost: meas(0) });
    const r = run({ dispersion: meas(0.125, 0.25), tradesPerDay: meas(1, 2), historyTrades: meas(10, 40) }, prior(wide));
    assert.equal(r.testability?.optimistic.usableHistory, 40);
    assert.equal(r.testability?.pessimistic.usableHistory, 10);
    assert.ok((r.testability?.optimistic.requiredTrades ?? Infinity) < (r.testability?.pessimistic.requiredTrades ?? 0));
    assert.ok((r.testability?.optimistic.days ?? Infinity) < (r.testability?.pessimistic.days ?? 0));
  });

  it("has infinite required trades and days for a bound whose net edge is not positive", () => {
    const flat = { edge: { ...edgeResult(), netEdge: { low: -0.125, high: 0.0625 } } };
    const r = run({}, flat);
    assert.equal(r.testability?.pessimistic.requiredTrades, Number.POSITIVE_INFINITY);
    assert.equal(r.testability?.pessimistic.days, Number.POSITIVE_INFINITY);
    assert.equal(r.verdict, "pass");
    const dead = run({}, { edge: { ...edgeResult(), netEdge: { low: -0.25, high: 0 } } });
    assert.equal(dead.verdict, "fatal");
  });

  it("is unknown with a gap naming each unevidenced input", () => {
    const r = run({ dispersion: null, tradesPerDay: null }, {});
    assert.equal(r.verdict, "unknown");
    assert.deepEqual(r.gaps.map((g) => g.field), ["dispersion", "tradesPerDay", "netEdge"]);
  });

  it("records an evidenced trade rate on an unknown verdict so Economics reads it", () => {
    const r = run({ dispersion: null, tradesPerDay: meas(0.25, 0.5) });
    assert.equal(r.verdict, "unknown");
    assert.deepEqual(r.tradesPerDay, { low: 0.25, high: 0.5 });
  });

  it("records no trade rate on an unknown verdict when the rate itself is unevidenced", () => {
    assert.equal(run({ tradesPerDay: null }).tradesPerDay, undefined);
  });

  it("records the trades per day it used for Economics", () => {
    assert.deepEqual(run({ tradesPerDay: meas(0.25, 0.5) }).tradesPerDay, { low: 0.25, high: 0.5 });
  });
});

describe("Economics lens", () => {
  const prior = (): ResultMap => {
    const e = evaluateLens("edge", edge(), {}, NOW);
    return { edge: e, testability: evaluateLens("testability", testability(), { edge: e }, NOW) };
  };
  // Net edge high 0.0625, 0.5 trades per day, 30 days, on the bankroll: 0.0625 * 10000 * 0.5 * 30 = 9375.
  const monthlyProfit = 9375;

  it("passes when the optimistic monthly profit equals the fixed monthly cost low bound", () => {
    const r = evaluateLens("economics", economics({ fixedMonthlyCostUsd: meas(monthlyProfit) }), prior(), NOW);
    assert.equal(r.verdict, "pass");
  });

  it("kills when the optimistic monthly profit is below the fixed monthly cost low bound", () => {
    const r = evaluateLens("economics", economics({ fixedMonthlyCostUsd: meas(monthlyProfit + 1) }), prior(), NOW);
    assert.equal(r.verdict, "fatal");
  });

  it("is unknown with gaps when the fixed cost, the edge margin or the trade rate is unevidenced", () => {
    const noCost = evaluateLens("economics", economics({ fixedMonthlyCostUsd: null }), prior(), NOW);
    assert.deepEqual(noCost.gaps.map((g) => g.field), ["fixedMonthlyCostUsd"]);
    const alone = evaluateLens("economics", economics(), {}, NOW);
    assert.equal(alone.verdict, "unknown");
    assert.deepEqual(alone.gaps.map((g) => g.field), ["netEdge", "tradesPerDay"]);
  });
});

describe("Synergy lens", () => {
  const csb = LISTED_TARGET_PROFILES[0].profile;

  it("counts the largest number of matching edge source, instrument class and venue over listed Targets", () => {
    assert.equal(evaluateSynergy({ name: "P", profile: csb }).synergy, 3);
    assert.equal(evaluateSynergy(prospect("P", { edgeSource: csb.edgeSource })).synergy, 1);
    assert.equal(evaluateSynergy(prospect("P", { venue: ` ${csb.venue.toUpperCase()} ` })).synergy, 1);
    assert.equal(evaluateSynergy(prospect("P")).synergy, 0);
  });

  it("never counts the other member of a closed list as a match", () => {
    const listed = [{ targetId: "odd", profile: { ...FREE, edgeSource: "other", instrumentClass: "other" } }] as const;
    assert.equal(evaluateSynergy(prospect("P", { edgeSource: "other", instrumentClass: "other", venue: "elsewhere" }), listed).synergy, 0);
  });

  it("is never fatal and never unknown", () => {
    for (const p of [prospect("P"), { name: "Q", profile: csb }]) {
      assert.equal(evaluateSynergy(p).verdict, "pass");
    }
  });
});

describe("the Lens list", () => {
  it("orders access, distinctness, edge, testability, economics, synergy and researches only four of them", () => {
    assert.deepEqual([...LENSES], ["access", "distinctness", "edge", "testability", "economics", "synergy"]);
    assert.deepEqual([...RESEARCHED_LENSES], ["access", "edge", "testability", "economics"]);
  });
});

describe("assess()", () => {
  it("calls the researcher once per researched Lens and never for Distinctness or Synergy", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: passing() } });
    const a = await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, ["access:P", "edge:P", "testability:P", "economics:P"]);
    assert.equal(a.killedBy, null);
    assert.deepEqual(a.lenses.map((l) => l.lens), [...LENSES]);
    assert.deepEqual(a.lenses.map((l) => l.verdict), ["pass", "pass", "pass", "pass", "pass", "pass"]);
  });

  it("stops at the first fatal and leaves the later Lenses not-run", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: { ...passing(), access: access({ noTradingApi: true }) } } });
    const a = await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, ["access:P"]);
    assert.equal(a.killedBy?.lens, "access");
    assert.deepEqual(
      a.lenses.map((l) => l.verdict),
      ["fatal", "not-run", "not-run", "not-run", "not-run", "pass"],
    );
  });

  it("kills a hydra-betting-shaped pitch on Access, for the venue restriction", async () => {
    const hb = LISTED_TARGET_PROFILES.find((t) => t.targetId === "hydra-betting");
    assert.ok(hb);
    const pitch: Prospect = { name: hb.targetId, profile: hb.profile };
    const r = createFixtureResearcher({
      prospects: [],
      lenses: { [pitch.name]: { ...passing(), access: access({ venueAccessRestricted: true }) } },
    });
    const a = await assess(pitch, r, opts);
    assert.equal(a.killedBy?.lens, "access");
    assert.match(a.killedBy?.reason ?? "", /bans, restricts or limits/);
  });

  it("kills a claw-street-bets-shaped pitch on Edge, for a gross edge no larger than its costs", async () => {
    const csb = LISTED_TARGET_PROFILES.find((t) => t.targetId === "claw-street-bets");
    assert.ok(csb);
    const pitch: Prospect = { name: csb.targetId, profile: csb.profile };
    const r = createFixtureResearcher({
      prospects: [],
      lenses: { [pitch.name]: { ...passing(), edge: edge({ grossEdge: meas(0.0005, 0.001), roundTripCost: meas(0.001, 0.002) }) } },
    });
    const a = await assess(pitch, r, opts);
    assert.equal(a.lenses.find((l) => l.lens === "access")?.verdict, "pass");
    assert.equal(a.killedBy?.lens, "edge");
  });

  it("never turns missing evidence into a kill or a pass", async () => {
    const a = await assess(prospect("P"), createFixtureResearcher({ prospects: [] }), opts);
    assert.equal(a.killedBy, null);
    for (const lens of RESEARCHED_LENSES) {
      assert.equal(a.lenses.find((l) => l.lens === lens)?.verdict, "unknown", lens);
    }
    assert.ok(a.evidenceGaps.length > 0);
  });

  it("stops every further call once the budget is exhausted", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: passing() }, callBudget: 2 });
    const a = await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, ["access:P", "edge:P"]);
    assert.equal(a.budgetExhausted, true);
  });
});

describe("scout() funnel", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `P${i + 1}`);
  /** Prospects whose net edge rises with their number. */
  const rising = (n: number) => {
    const lenses: Record<string, ReturnType<typeof passing>> = {};
    names(n).forEach((name, i) => {
      lenses[name] = { ...passing(), edge: edge({ grossEdge: meas(0.0625 + i * 0.0625) }) };
    });
    return { prospects: names(n).map((name) => prospect(name)), lenses };
  };

  it("runs Access on every Prospect, then Edge on the survivors, then Testability and Economics on the top 5 by pessimistic margin", async () => {
    const r = createFixtureResearcher(rising(7));
    await scout({}, r, opts);
    const kinds = (lens: string) => r.calls.filter((c) => c.startsWith(`${lens}:`)).map((c) => c.split(":")[1]);
    assert.deepEqual(kinds("access"), names(7));
    assert.deepEqual(kinds("edge"), names(7));
    assert.deepEqual(kinds("testability"), ["P7", "P6", "P5", "P4", "P3"]);
    assert.deepEqual(kinds("economics"), ["P7", "P6", "P5", "P4", "P3"]);
    assert.ok(r.calls.indexOf("edge:P1") > r.calls.indexOf("access:P7"), "stage B starts after stage A ends");
  });

  it("breaks a margin tie in the stage-C cut by propose order", async () => {
    const same = names(6).map((n) => prospect(n));
    const r = createFixtureResearcher({
      prospects: same,
      lenses: Object.fromEntries(same.map((p) => [p.name, passing()])),
    });
    await scout({}, r, opts);
    const staged = r.calls.filter((c) => c.startsWith("testability:")).map((c) => c.split(":")[1]);
    assert.deepEqual(staged, ["P1", "P2", "P3", "P4", "P5"]);
  });

  it("ends research on a Prospect at its first fatal and never asks the researcher about Distinctness", async () => {
    const csb = LISTED_TARGET_PROFILES[0].profile;
    const twin: Prospect = { name: "Twin", profile: csb };
    const bad = prospect("Bad");
    const r = createFixtureResearcher({
      prospects: [twin, bad],
      lenses: { Twin: passing(), Bad: { ...passing(), access: access({ venueAccessRestricted: true }) } },
    });
    const slate = await scout({}, r, opts);
    assert.deepEqual(r.calls, ["propose", "access:Twin", "access:Bad"]);
    assert.deepEqual(
      slate.rows.map((x) => [x.name, x.killedBy?.lens]),
      [["Twin", "distinctness"], ["Bad", "access"]],
    );
  });

  it("makes no further call once the budget is exhausted and still ranks what was assessed", async () => {
    const r = createFixtureResearcher({ ...rising(3), callBudget: 3 });
    const slate = await scout({}, r, opts);
    assert.deepEqual(r.calls, ["propose", "access:P1", "access:P2"]);
    assert.equal(slate.budgetExhausted, true);
    assert.equal(slate.rows.length + slate.full.length, 3);
  });

  it("returns an empty exhausted Slate when the budget ends before the proposal", async () => {
    const slate = await scout({}, createFixtureResearcher({ prospects: { kind: "budget-exhausted" } }), opts);
    assert.deepEqual(slate, { full: [], rows: [], budgetExhausted: true });
  });

  it("excludes names from earlier Slates and de-duplicates by trimmed, case-folded name", async () => {
    const r = createFixtureResearcher({ prospects: [prospect("Old"), prospect("new"), prospect(" NEW ")], lenses: {} });
    await scout({ exclude: [" old "] }, r, opts);
    assert.deepEqual(r.calls.filter((c) => c.startsWith("access:")), ["access:new"]);
  });

  it("proposes at most 12 Prospects", async () => {
    const r = createFixtureResearcher({ prospects: names(15).map((n) => prospect(n)) });
    await scout({}, r, opts);
    assert.equal(r.calls.filter((c) => c.startsWith("access:")).length, 12);
  });

  it("makes at most 34 researcher calls for a full proposal", async () => {
    const r = createFixtureResearcher(rising(12));
    await scout({}, r, opts);
    assert.equal(r.calls.filter((c) => c !== "propose").length, 12 + 12 + 5 + 5);
  });
});

describe("scout() Slate", () => {
  it("gives a full entry to a Prospect whose four researched Lenses pass and whose experiment is valid", async () => {
    const slate = await scout({}, createFixtureResearcher({ prospects: [prospect("P")], lenses: { P: passing() } }), opts);
    assert.equal(slate.full.length, 1);
    assert.equal(slate.full[0].rank, 1);
    assert.deepEqual(slate.rows, []);
    assert.equal(slate.full[0].experiment.costUsd, 50);
  });

  it("leaves a ranked row, not a full entry, when a researched Lens is unknown, naming the first gap", async () => {
    const lenses = { P: { ...passing(), economics: economics({ fixedMonthlyCostUsd: null }) } };
    const slate = await scout({}, createFixtureResearcher({ prospects: [prospect("P")], lenses }), opts);
    assert.deepEqual(slate.full, []);
    assert.equal(slate.rows[0].rank, 1);
    assert.equal(slate.rows[0].note, "ranked 1; economics / fixedMonthlyCostUsd: missing");
  });

  it("leaves a ranked row naming the lens when a researched Lens was never reached", async () => {
    const r = createFixtureResearcher({ prospects: [prospect("P")], lenses: { P: passing() }, callBudget: 2 });
    const slate = await scout({}, r, opts);
    assert.deepEqual(slate.full, []);
    assert.equal(slate.rows[0].note, "ranked 1; edge not run");
  });

  it("leaves a ranked row when the experiment is missing or breaks the cost or duration cap", async () => {
    for (const x of [null, experiment({ costUsd: 101 }), experiment({ durationDays: 15 }), experiment({ killCriterion: " " })]) {
      const lenses = { P: { ...passing(), testability: testability({ experiment: x }) } };
      const slate = await scout({}, createFixtureResearcher({ prospects: [prospect("P")], lenses }), opts);
      assert.deepEqual(slate.full, [], JSON.stringify(x));
      assert.equal(slate.rows[0].note, "ranked 1; no valid validation experiment", JSON.stringify(x));
    }
    const edge100 = { P: { ...passing(), testability: testability({ experiment: experiment({ costUsd: 100, durationDays: 14 }) }) } };
    const ok = await scout({}, createFixtureResearcher({ prospects: [prospect("P")], lenses: edge100 }), opts);
    assert.equal(ok.full.length, 1);
  });

  it("gives at most three full entries and ranks the rest as rows", async () => {
    const lenses: Record<string, ReturnType<typeof passing>> = {};
    const ps = ["A", "B", "C", "D"].map((n, i) => {
      lenses[n] = { ...passing(), edge: edge({ grossEdge: meas(0.0625 + i * 0.0625) }) };
      return prospect(n);
    });
    const slate = await scout({}, createFixtureResearcher({ prospects: ps, lenses }), opts);
    assert.deepEqual(slate.full.map((e) => [e.rank, e.assessment.prospect.name]), [[1, "D"], [2, "C"], [3, "B"]]);
    assert.deepEqual(slate.rows.map((r) => [r.name, r.rank, r.note]), [["A", 4, "ranked 4"]]);
  });

  it("shows no killed Prospect in the ranking and attributes every kill to a Lens", async () => {
    const lenses = {
      Dead: { ...passing(), edge: edge({ mechanism: null }) },
      Live: passing(),
    };
    const slate = await scout({}, createFixtureResearcher({ prospects: [prospect("Dead"), prospect("Live")], lenses }), opts);
    const dead = slate.rows.find((r) => r.name === "Dead");
    assert.equal(dead?.rank, null);
    assert.equal(dead?.killedBy?.lens, "edge");
    assert.equal(slate.full[0].assessment.prospect.name, "Live");
  });
});

describe("ranking", () => {
  /** An Assessment with only the ranking fields set. */
  const ranked = (
    order: number,
    margin: number | null,
    days: number | null,
    synergy: number,
  ): { assessment: Assessment; order: number } => ({
    order,
    assessment: {
      netEdge: margin === null ? null : { low: margin, high: margin + 1 },
      daysToVerdict: days === null ? null : { optimistic: 0, pessimistic: days },
      synergy,
    } as Assessment,
  });
  const order = (xs: ReturnType<typeof ranked>[]) => [...xs].sort(compareRanked).map((x) => x.order);

  it("ranks the larger pessimistic edge margin first", () => {
    assert.deepEqual(order([ranked(0, 0.1, 1, 0), ranked(1, 0.2, 99, 0)]), [1, 0]);
  });

  it("ranks an unevidenced margin after every evidenced one, even a negative one", () => {
    assert.deepEqual(order([ranked(0, null, 1, 3), ranked(1, -5, 99, 0)]), [1, 0]);
  });

  it("breaks a margin tie by the shorter pessimistic days to a verdict", () => {
    assert.deepEqual(order([ranked(0, 0.1, 50, 3), ranked(1, 0.1, 10, 0)]), [1, 0]);
  });

  it("ranks unevidenced days after any evidenced days on a margin tie", () => {
    assert.deepEqual(order([ranked(0, 0.1, null, 3), ranked(1, 0.1, 1000, 0)]), [1, 0]);
  });

  it("breaks a margin and days tie by the higher Synergy", () => {
    assert.deepEqual(order([ranked(0, 0.1, 10, 0), ranked(1, 0.1, 10, 2)]), [1, 0]);
  });

  it("breaks a full tie by propose order", () => {
    assert.deepEqual(order([ranked(1, 0.1, 10, 1), ranked(0, 0.1, 10, 1)]), [0, 1]);
  });

  it("orders a scouted Slate by net-edge margin, then days, then Synergy", async () => {
    const mk = (gross: number, rate: number) => ({
      ...passing(),
      edge: edge({ grossEdge: meas(gross) }),
      testability: testability({ tradesPerDay: meas(rate) }),
    });
    const lenses = { Slow: mk(0.125, 1), Fast: mk(0.125, 2), Big: mk(0.25, 1) };
    const ps = ["Slow", "Fast", "Big"].map((n) => prospect(n));
    const slate = await scout({}, createFixtureResearcher({ prospects: ps, lenses }), opts);
    assert.deepEqual(slate.full.map((e) => e.assessment.prospect.name), ["Big", "Fast", "Slow"]);
  });
});

describe("foldAssessment", () => {
  it("computes Synergy for a Prospect that no researched Lens reached", () => {
    const csb = LISTED_TARGET_PROFILES[0].profile;
    const a = foldAssessment({ name: "P", profile: csb }, {}, 0, false);
    assert.equal(a.synergy, 3);
    assert.equal(a.lenses.find((l) => l.lens === "synergy")?.verdict, "pass");
    assert.equal(a.lenses.find((l) => l.lens === "access")?.verdict, "not-run");
  });

  it("records the net-edge margin and the days to a verdict from the Lens results", async () => {
    const a = await assess(prospect("P"), createFixtureResearcher({ prospects: [], lenses: { P: passing() } }), opts);
    assert.deepEqual(a.netEdge, { low: 0.0625, high: 0.0625 });
    assert.deepEqual(a.daysToVerdict, { optimistic: 180, pessimistic: 180 });
  });
});

describe("proposal and Lens parsing", () => {
  const item = (name: string, profile: unknown) => ({ name, profile });

  it("keeps complete items and drops incomplete or out-of-list ones, naming the failing fields", () => {
    const parsed = parseProposal({
      prospects: [
        item("Good", FREE),
        item("No venue", { ...FREE, venue: "" }),
        item("Off list", { ...FREE, instrumentClass: "stamps" }),
        { name: "No profile" },
        "not an object",
      ],
    });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.prospects.map((p) => p.name), ["Good"]);
    assert.deepEqual(parsed.value.dropped, [
      { name: "No venue", fields: ["profile.venue"] },
      { name: "Off list", fields: ["profile.instrumentClass"] },
      { name: "No profile", fields: ["profile"] },
      { name: "item 5", fields: ["(item)"] },
    ]);
  });

  it("accepts every member of both closed lists, other included", () => {
    for (const edgeSource of EDGE_SOURCES) {
      assert.ok(parseProposal({ prospects: [item("P", { ...FREE, edgeSource })] }).ok, edgeSource);
    }
    for (const instrumentClass of INSTRUMENT_CLASSES) {
      const parsed = parseProposal({ prospects: [item("P", { ...FREE, instrumentClass })] });
      assert.ok(parsed.ok && parsed.value.prospects.length === 1, instrumentClass);
    }
    assert.ok(EDGE_SOURCES.includes("other") && INSTRUMENT_CLASSES.includes("other"));
  });

  it("rejects a proposal that is not an object with a prospects array", () => {
    assert.equal(parseProposal({ prospects: "nope" }).ok, false);
    assert.equal(parseProposal(null).ok, false);
  });

  it("strips a verdict the researcher volunteers and rejects another Lens's answer", () => {
    const parsed = parseLensEvidence("economics", { lens: "economics", evidence: [], fixedMonthlyCostUsd: null, verdict: "pass" });
    assert.ok(parsed.ok);
    assert.equal("verdict" in parsed.value, false);
    assert.equal(parseLensEvidence("economics", { lens: "edge", evidence: [] }).ok, false);
  });

  it("drops dropped proposal items in the fixture researcher the way the production parser does", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      proposalJson: { prospects: [item("Good", FREE), item("Bad", { ...FREE, venue: " " })] },
    });
    const out = await r.propose({});
    assert.deepEqual((out as Prospect[]).map((p) => p.name), ["Good"]);
    assert.deepEqual(r.dropped, ["Bad"]);
  });
});

describe("rendering", () => {
  it("renders the edge, cost, margin, required-trade and days figures with each citation for a passing Prospect", async () => {
    const a = await assess(prospect("P"), createFixtureResearcher({ prospects: [], lenses: { P: passing() } }), opts);
    const md = renderAssessment(a);
    assert.match(md, /Trading profile: edge source volatility-premium; instrument class equity-option; venue CBOE/);
    assert.match(md, /Edge per trade: gross 0\.0625; round-trip cost 0; net margin 0\.0625\./);
    assert.match(md, /Required trades: 90 optimistic, 90 pessimistic\. Days to a verdict: 180 optimistic, 180 pessimistic\./);
    assert.match(md, /gross edge per trade: 0\.0625 — https:\/\/example\.com\/source \(retrieved 2026-11-01\): "a quoted passage"/);
    assert.match(md, /mechanism: retail overpays for tail insurance/);
  });

  it("says the figures are unevidenced instead of printing numbers the core did not accept", async () => {
    const a = await assess(prospect("P"), createFixtureResearcher({ prospects: [] }), opts);
    const md = renderAssessment(a);
    assert.match(md, /Edge per trade: unevidenced\./);
    assert.match(md, /Required trades and days to a verdict: unevidenced\./);
    assert.match(md, /Evidence gaps:/);
  });

  it("names a bound whose net edge is not positive as never answerable", async () => {
    const flat = { ...passing(), edge: edge({ grossEdge: meas(-0.0625, 0.0625) }) };
    const a = await assess(prospect("P"), createFixtureResearcher({ prospects: [], lenses: { P: flat } }), opts);
    assert.match(renderAssessment(a), /pessimistic: unbounded \(net edge at or below zero\) trades required, 0 usable history, never/);
  });

  it("renders a Slate row with the profile summary and the killing lens, and a banner on an exhausted budget", async () => {
    const csb = LISTED_TARGET_PROFILES[0].profile;
    const r = createFixtureResearcher({ prospects: [{ name: "Twin", profile: csb }] });
    const slate = await scout({}, r, opts);
    const md = renderSlate({ ...slate, budgetExhausted: true }, { date: "2026-12-01", brief: { seeds: ["fx"] } });
    assert.match(md, /Seeds: fx\./);
    assert.match(md, /Budget exhausted/);
    assert.match(md, /\| Twin \| price-pattern \/ crypto \/ Coinbase Advanced Trade \/ intraday \| killed by distinctness:/);
  });
});
