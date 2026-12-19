import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { assess, scout } from "../src/prospecting/index.ts";
import { renderAssessment, renderSlate } from "../src/prospecting/render.ts";
import { createFixtureResearcher } from "../src/prospecting/fixture-researcher.ts";
import {
  EVIDENCED_LOSS_REASON,
  labourCost,
  NO_EVIDENCED_REVENUE_REASON,
  provisionalScore,
} from "../src/prospecting/fold.ts";
import {
  effectiveReach,
  effectiveYield,
  evaluateLens,
  LENSES,
  MAX_OPERATOR_HOURS_PER_WEEK,
  MIN_COMPARABLES,
  NEW_ENTRANT_SHARE,
  type ResultMap,
} from "../src/prospecting/lenses.ts";
import { parseLensEvidence, parseProposal } from "../src/prospecting/researcher-schema.ts";
import type {
  Lens,
  LensEvidence,
  Measure,
  Prospect,
  ValidationExperiment,
} from "../src/prospecting/index.ts";
import type {
  Assessment,
  Brief,
  ProspectResearcher,
  ReachComparable,
  YieldFactor,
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
  hypothesis: "people pay",
  method: "landing page",
  costUsd: 50,
  durationDays: 7,
  successMetric: "10 signups",
  killCriterion: "fewer than 3 signups",
  ...over,
});
const prospect = (name: string): Prospect => ({ name, revenueModel: "affiliate" });

type Table = Record<Lens, LensEvidence>;

/** A Prospect that passes every Lens: revenue 1000..4000, run cost 20..30, build 2%. */
function good(over: Partial<Table> = {}): Table {
  const base: Table = {
    fragility: {
      lens: "fragility",
      evidence: [rec()],
      dependsOnTosOrLegalViolation: false,
      venueAccessRestricted: false,
      singleChannel: false,
    },
    "hydra-fit": {
      lens: "hydra-fit",
      evidence: [rec()],
      revenueApi: "stripe",
      operatorHoursPerWeek: meas(0),
      buildCostPct: meas(2),
    },
    demand: { lens: "demand", evidence: [], demandSignal: meas(100) },
    reach: {
      lens: "reach",
      evidence: [rec()],
      needsAudience: true,
      incumbentsOwnResults: false,
      aiAnswersAbsorbQuery: false,
      reach: meas(1000, 2000),
    },
    yield: { lens: "yield", evidence: [], yieldPerUnit: meas(1, 2), runCostFloor: meas(10) },
    "run-cost": { lens: "run-cost", evidence: [], runCost: meas(20, 30) },
    "time-to-first-dollar": {
      lens: "time-to-first-dollar",
      evidence: [],
      days: meas(30),
      experiment: experiment(),
    },
  };
  return { ...base, ...over };
}

/** Retrieved more than 12 months before NOW: fails the evidence rule. */
const STALE = "2025-01-01";
const cite = (tag: string, retrievedAt: string) => ({
  url: `https://example.com/${tag}`,
  retrievedAt,
  quote: `passage about ${tag}`,
});
const factor = (label: string, low: number, high = low, retrievedAt = "2026-11-01"): YieldFactor => ({
  ...cite(label, retrievedAt),
  low,
  high,
  label,
});
const comparable = (name: string, low: number, high = low, retrievedAt = "2026-11-01"): ReachComparable => ({
  ...cite(name, retrievedAt),
  low,
  high,
  name,
});

/** A monthly price of 10..20 dollars at a 2%..5% conversion: a yield of 0.2..1 per unit of reach. */
const PRICE = factor("price", 10, 20);
const CONVERSION = factor("conversion", 0.02, 0.05);
const BIG = comparable("big-incumbent", 5000, 9000);
const SMALL = comparable("small-incumbent", 3000, 4000);

/** Yield evidence whose direct figure is `direct` (null by default), so only the factors can evidence it. */
const yieldFrom = (factors: YieldFactor[] | undefined, direct: Measure | null = null): LensEvidence => ({
  lens: "yield",
  evidence: [],
  yieldPerUnit: direct,
  runCostFloor: meas(10),
  ...(factors ? { factors } : {}),
});
/** Audience reach evidence with no direct figure, so only the comparables can evidence it. */
const reachFrom = (comparables: ReachComparable[], over: Record<string, unknown> = {}): LensEvidence =>
  ({ ...good().reach, reach: null, comparables, ...over }) as LensEvidence;
const assessTable = (over: Partial<Table>): Promise<Assessment> =>
  assess(prospect("P"), createFixtureResearcher({ prospects: [], lenses: { P: good(over) } }), opts);
const lensOf = (a: Assessment, lens: Lens) => a.lenses.find((l) => l.lens === lens);

describe("assess", () => {
  it("makes no further researcher calls after a fatal Lens", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: {
        P: {
          fragility: good({
            fragility: {
              lens: "fragility",
              evidence: [rec()],
              dependsOnTosOrLegalViolation: true,
              venueAccessRestricted: false,
              singleChannel: false,
            },
          }).fragility,
        },
      },
    });
    const a = await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, ["fragility:P"]);
    assert.equal(a.killedBy?.lens, "fragility");
    assert.equal(a.lenses.filter((l) => l.verdict === "not-run").length, 6);
  });

  it("runs all seven Lenses in funnel order on a passing Prospect", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good() } });
    const a = await assess(prospect("P"), r, opts);
    assert.deepEqual(
      r.calls.map((c) => c.split(":")[0]),
      ["fragility", "hydra-fit", "demand", "reach", "yield", "run-cost", "time-to-first-dollar"],
    );
    assert.ok(a.lenses.every((l) => l.verdict === "pass"));
    assert.equal(a.profit.low, 1000 - 30);
    assert.equal(a.score, 970 / 2);
  });

  it("stops at the first budget-exhausted result and records unreached Lenses as not-run", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good() }, callBudget: 3 });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(r.calls.length, 3);
    assert.equal(a.budgetExhausted, true);
    const verdicts = a.lenses.map((l) => l.verdict);
    assert.deepEqual(verdicts.slice(0, 3), ["pass", "pass", "pass"]);
    assert.ok(verdicts.slice(3).every((v) => v === "not-run"));
    assert.equal(verdicts.length, 7);
    // Revenue and run cost were never reached: the cost gap clamps profit to zero or below.
    assert.ok(a.profit.low <= 0);
  });

  it("treats a number without a citation as unknown, never pass, and lists the gap", async () => {
    const stale = { ...meas(100), quote: "   " };
    const r = createFixtureResearcher({
      prospects: [],
      lenses: { P: { demand: { lens: "demand", evidence: [], demandSignal: stale } } },
    });
    const a = await assess(prospect("P"), r, opts);
    const demand = a.lenses.find((l) => l.lens === "demand");
    assert.equal(demand?.verdict, "unknown");
    assert.ok(a.evidenceGaps.some((g) => g.lens === "demand" && g.field === "demandSignal"));
  });

  it("never kills on an unsourced qualitative flag", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: {
        P: {
          fragility: {
            lens: "fragility",
            evidence: [],
            dependsOnTosOrLegalViolation: true,
            venueAccessRestricted: false,
            singleChannel: false,
          },
        },
      },
    });
    const a = await assess(prospect("P"), r, opts);
    // The unsourced flag is not a lens kill; only the missing revenue evidence kills, via the profit rule.
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
    assert.equal(a.lenses[0].verdict, "unknown");
    assert.equal(r.calls.length, 7);
  });

  it("accepts evidence retrieved exactly 12 months ago and rejects one day older", async () => {
    const run = async (date: string) => {
      const r = createFixtureResearcher({
        prospects: [],
        lenses: { P: { demand: { lens: "demand", evidence: [], demandSignal: meas(5, 5, date) } } },
      });
      const a = await assess(prospect("P"), r, opts);
      return a.lenses.find((l) => l.lens === "demand")?.verdict;
    };
    assert.equal(await run("2025-12-01T00:00:00Z"), "pass");
    assert.equal(await run("2025-11-30T00:00:00Z"), "unknown");
    assert.equal(await run("2026-12-02T00:00:00Z"), "unknown");
  });

  it("fatal on zero evidenced demand, unknown otherwise", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: { P: { demand: { lens: "demand", evidence: [], demandSignal: meas(0) } } },
    });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(a.killedBy?.lens, "demand");
  });

  it("time-to-first-dollar: 90 days passes, 91 is fatal", async () => {
    const days = async (n: number) => {
      const r = createFixtureResearcher({
        prospects: [],
        lenses: {
          P: good({
            "time-to-first-dollar": {
              lens: "time-to-first-dollar",
              evidence: [],
              days: meas(n),
              experiment: experiment(),
            },
          }),
        },
      });
      return (await assess(prospect("P"), r, opts)).killedBy;
    };
    assert.equal(await days(90), null);
    assert.equal((await days(91))?.lens, "time-to-first-dollar");
  });

  it("yield is fatal only when yield x reach is below the evidenced run-cost floor", async () => {
    const withYield = async (yieldHigh: number) => {
      const r = createFixtureResearcher({
        prospects: [],
        lenses: {
          P: good({
            yield: { lens: "yield", evidence: [], yieldPerUnit: meas(0, yieldHigh), runCostFloor: meas(10) },
            reach: good().reach,
          }),
        },
      });
      return (await assess(prospect("P"), r, opts)).killedBy?.lens ?? null;
    };
    // reach.high = 2000, floor.low = 10: 0.004 * 2000 = 8 < 10 kills; 0.005 * 2000 = 10 survives.
    assert.equal(await withYield(0.004), "yield");
    // At the floor the yield Lens survives; revenue high (10) then sits under run cost, so profit kills.
    assert.equal(await withYield(0.005), "profit");
  });

  describe("signed yieldPerUnit", () => {
    const yieldEv = (y: Measure | null, floor: Measure | null = meas(10)): LensEvidence => ({
      lens: "yield",
      evidence: [],
      yieldPerUnit: y,
      runCostFloor: floor,
    });
    const reachResult: ResultMap = { reach: evaluateLens("reach", good().reach, {}, NOW) };
    const run = (ev: LensEvidence, prior: ResultMap = reachResult) => evaluateLens("yield", ev, prior, NOW);

    it("a sourced all-negative yield is fatal 'yield is not positive'", () => {
      const r = run(yieldEv(meas(-0.164, -0.011)));
      assert.equal(r.verdict, "fatal");
      assert.equal(r.reason, "yield is not positive");
    });

    it("a zero-high yield is fatal", () => {
      assert.equal(run(yieldEv(meas(-1, 0))).verdict, "fatal");
    });

    it("a non-positive yield kills with reach unevidenced and the floor missing", () => {
      const r = run(yieldEv(meas(-0.5, -0.1), null), {});
      assert.equal(r.verdict, "fatal");
      assert.ok(r.gaps.some((g) => g.field === "runCostFloor"));
    });

    it("a yield straddling zero is not killed by the non-positive rule", () => {
      assert.equal(run(yieldEv(meas(-0.1, 0.5))).verdict, "pass");
      assert.equal(run(yieldEv(meas(-0.1, 0.5)), {}).verdict, "unknown");
    });

    it("a malformed yield is a gap, never a kill", () => {
      const r = run(yieldEv(meas(0.5, -0.5)));
      assert.equal(r.verdict, "unknown");
      assert.ok(r.gaps.some((g) => g.field === "yieldPerUnit" && g.reason === "bad-number"));
    });

    it("measures that cannot be negative still reject low < 0", () => {
      const r = evaluateLens("run-cost", { lens: "run-cost", evidence: [], runCost: meas(-1, 5) }, {}, NOW);
      assert.equal(r.verdict, "unknown");
      assert.ok(r.gaps.some((g) => g.field === "runCost" && g.reason === "bad-number"));
      const f = run(yieldEv(meas(0.5), meas(-1, 5)));
      assert.ok(f.gaps.some((g) => g.field === "runCostFloor" && g.reason === "bad-number"));
    });

    it("a negative yield lowers score and profit versus treating it as unevidenced", async () => {
      const a = async (y: Measure) =>
        assess(
          prospect("P"),
          createFixtureResearcher({
            prospects: [],
            lenses: { P: good({ yield: yieldEv(y) }) },
          }),
          opts,
        );
      const neg = await a(meas(-0.1, 0.5));
      // revenue low = -0.1 * reach.high (2000) = -200, not -0.1 * 1000
      assert.equal(neg.profit.low, -200 - 30 - labourCost(0));
      assert.equal(neg.profit.high, 0.5 * 2000 - 20 - labourCost(0));
    });
  });

  it("a missing cost-side number can never raise the score", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: {
        P: good({ "run-cost": { lens: "run-cost", evidence: [], runCost: null } }),
        Q: good({
          "hydra-fit": {
            lens: "hydra-fit",
            evidence: [rec()],
            revenueApi: "stripe",
            operatorHoursPerWeek: meas(0),
            buildCostPct: null,
          },
        }),
      },
    });
    const a = await assess(prospect("P"), r, opts);
    const b = await assess(prospect("Q"), r, opts);
    assert.ok(a.profit.low <= 0);
    assert.ok(b.profit.low <= 0);
    assert.ok(b.score <= 0);
  });

  it("rejects negative evidenced numbers so they can never raise a score or pass a gate", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: {
        P: good({ "run-cost": { lens: "run-cost", evidence: [], runCost: meas(-5000, -5000) } }),
        Q: good({
          "time-to-first-dollar": {
            lens: "time-to-first-dollar",
            evidence: [],
            days: meas(-10),
            experiment: experiment(),
          },
        }),
        R: good({ "run-cost": { lens: "run-cost", evidence: [], runCost: meas(0, 0) } }),
      },
    });
    const p = await assess(prospect("P"), r, opts);
    assert.ok(p.profit.low <= 0, "negative run cost must not inflate profit");
    assert.ok(p.evidenceGaps.some((g) => g.lens === "run-cost"));
    const q = await assess(prospect("Q"), r, opts);
    assert.equal(q.lenses.find((l) => l.lens === "time-to-first-dollar")?.verdict, "unknown");
    // sibling shape: zero is a valid evidenced number and keeps its verdict
    const z = await assess(prospect("R"), r, opts);
    assert.equal(z.lenses.find((l) => l.lens === "run-cost")?.verdict, "pass");
  });

  it("qualitative flags are fatal when sourced and unknown when unsourced", async () => {
    const cases: Array<[Lens, Record<string, unknown>]> = [
      ["hydra-fit", { revenueApi: null }],
      ["reach", { aiAnswersAbsorbQuery: true }],
      ["fragility", { venueAccessRestricted: true }],
    ];
    for (const [lens, flag] of cases) {
      for (const sourced of [true, false]) {
        const base = good()[lens] as Record<string, unknown>;
        const ev = { ...base, ...flag, evidence: sourced ? [rec()] : [] } as unknown as LensEvidence;
        const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ [lens]: ev }) } });
        const a = await assess(prospect("P"), r, opts);
        if (sourced) assert.equal(a.killedBy?.lens, lens, JSON.stringify(flag));
        else assert.equal(a.killedBy, null, JSON.stringify(flag));
      }
    }
  });

  const fit = (hours: Measure | null, over: Record<string, unknown> = {}): LensEvidence =>
    ({ ...good()["hydra-fit"], operatorHoursPerWeek: hours, ...over }) as LensEvidence;
  const incumbents = (over: Record<string, unknown> = {}): LensEvidence =>
    ({ ...good().reach, incumbentsOwnResults: true, ...over }) as LensEvidence;

  it("hydra-fit: about one operator hour per week passes", async () => {
    const a = await assessTable({ "hydra-fit": fit(meas(1)) });
    assert.equal(a.lenses.find((l) => l.lens === "hydra-fit")?.verdict, "pass");
    assert.equal(a.killedBy, null);
  });

  it("hydra-fit: about twenty operator hours per week is killed", async () => {
    const a = await assessTable({ "hydra-fit": fit(meas(20)) });
    assert.equal(a.killedBy?.lens, "hydra-fit");
    assert.match(a.killedBy?.reason ?? "", /operator hours/);
  });

  it("hydra-fit: labour kills only when the low bound is above the threshold", async () => {
    const atThreshold = await assessTable({ "hydra-fit": fit(meas(MAX_OPERATOR_HOURS_PER_WEEK, 40)) });
    assert.equal(atThreshold.killedBy, null);
    const above = await assessTable({ "hydra-fit": fit(meas(MAX_OPERATOR_HOURS_PER_WEEK + 0.5)) });
    assert.equal(above.killedBy?.lens, "hydra-fit");
  });

  it("hydra-fit: unsourced or null operator hours is a gap, never a kill or a pass", async () => {
    for (const hours of [null, { ...meas(20), quote: " " }]) {
      const a = await assessTable({ "hydra-fit": fit(hours) });
      const f = a.lenses.find((l) => l.lens === "hydra-fit");
      assert.equal(f?.verdict, "unknown");
      assert.ok(f?.gaps.some((g) => g.field === "operatorHoursPerWeek"));
      assert.equal(a.killedBy, null);
    }
  });

  it("hydra-fit: an unreadable revenue API is the kill reason even when labour is also over", async () => {
    const a = await assessTable({ "hydra-fit": fit(meas(20), { revenueApi: null }) });
    assert.match(a.killedBy?.reason ?? "", /API/);
  });

  it("charges operator hours against profit as a monthly cost, high hours on the low bound", async () => {
    const a = await assessTable({ "hydra-fit": fit(meas(1, 3)) });
    assert.equal(a.profit.low, 1000 - 30 - labourCost(3));
    assert.equal(a.profit.high, 4000 - 20 - labourCost(1));
    assert.equal(a.score, a.profit.low / 2);
  });

  it("an unevidenced operator-hours measure clamps the profit low bound", async () => {
    const rich: LensEvidence = { lens: "yield", evidence: [], yieldPerUnit: meas(10), runCostFloor: meas(10) };
    const a = await assessTable({ "hydra-fit": fit(null), yield: rich });
    assert.equal(a.profit.low, 0);
    assert.equal(a.score, 0);
  });

  it("an unevidenced operator-hours measure never outscores evidenced hours at the threshold", async () => {
    const evidencedHours = await assessTable({ "hydra-fit": fit(meas(MAX_OPERATOR_HOURS_PER_WEEK)) });
    const gap = await assessTable({ "hydra-fit": fit(null) });
    assert.ok(evidencedHours.profit.low < 0);
    assert.equal(gap.score, evidencedHours.score);
  });

  it("a loss scores the same at any build cost", async () => {
    const hours = meas(MAX_OPERATOR_HOURS_PER_WEEK);
    const cheap = await assessTable({ "hydra-fit": fit(hours, { buildCostPct: meas(1) }) });
    const costly = await assessTable({ "hydra-fit": fit(hours, { buildCostPct: meas(20) }) });
    assert.ok(cheap.profit.low < 0);
    assert.equal(costly.score, cheap.score);
    assert.equal(cheap.score, cheap.profit.low);
  });

  // Revenue low 1000 at build 2%.
  const stageB = (hours: Measure | null, over: Partial<Table> = {}): number => {
    const results: ResultMap = {};
    const table = good({ "hydra-fit": fit(hours), ...over });
    for (const lens of ["hydra-fit", "reach", "yield"] as const) {
      results[lens] = evaluateLens(lens, table[lens], results, NOW);
    }
    return provisionalScore(results, NOW);
  };

  it("provisional score charges the high operator hours against revenue", () => {
    assert.equal(stageB(meas(1, 3)), (1000 - labourCost(3)) / 2);
  });

  it("provisional score of a loss does not rise with build cost", () => {
    const hours = meas(MAX_OPERATOR_HOURS_PER_WEEK);
    const at = (pct: number) => stageB(hours, { "hydra-fit": fit(hours, { buildCostPct: meas(pct) }) });
    assert.ok(at(1) < 0);
    assert.equal(at(20), at(1));
  });

  it("provisional score of a zero-labour prospect is revenue over build cost", () => {
    assert.equal(stageB(meas(0)), 1000 / 2);
  });

  it("provisional score charges unevidenced operator hours at the threshold", () => {
    assert.equal(stageB(null), stageB(meas(MAX_OPERATOR_HOURS_PER_WEEK)));
  });

  it("provisional score clamps a high-revenue operator-hours gap at zero", () => {
    const rich: LensEvidence = { lens: "yield", evidence: [], yieldPerUnit: meas(10), runCostFloor: meas(10) };
    assert.equal(stageB(null, { yield: rich }), 0);
  });

  it("reach: incumbents with evidenced reach fail without killing and research continues", async () => {
    const a = await assessTable({ reach: incumbents() });
    const reach = a.lenses.find((l) => l.lens === "reach");
    assert.equal(reach?.verdict, "fail");
    assert.match(reach?.reason ?? "", /incumbents/);
    assert.equal(a.killedBy, null);
    assert.equal(a.lenses.find((l) => l.lens === "yield")?.verdict, "pass");
  });

  it("reach: incumbents with an evidenced reach of zero is killed", async () => {
    const a = await assessTable({ reach: incumbents({ reach: meas(0) }) });
    assert.equal(a.killedBy?.lens, "reach");
  });

  it("reach: incumbents with unsourced reach is unknown with a reach gap, not a kill", async () => {
    const a = await assessTable({ reach: incumbents({ reach: null }) });
    const reach = a.lenses.find((l) => l.lens === "reach");
    assert.equal(reach?.verdict, "unknown");
    assert.ok(reach?.gaps.some((g) => g.field === "reach"));
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("reach: incumbents plus AI answers absorbing the query is still killed", async () => {
    const a = await assessTable({ reach: incumbents({ aiAnswersAbsorbQuery: true }) });
    assert.equal(a.killedBy?.lens, "reach");
    assert.match(a.killedBy?.reason ?? "", /AI answers/);
  });

  it("fragility: sourced singleChannel fails without killing", async () => {
    const ev: LensEvidence = {
      lens: "fragility",
      evidence: [rec()],
      dependsOnTosOrLegalViolation: false,
      venueAccessRestricted: false,
      singleChannel: true,
    };
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ fragility: ev }) } });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(a.lenses.find((l) => l.lens === "fragility")?.verdict, "fail");
    assert.equal(a.killedBy, null);
  });

  it("fragility: a sourced venue restriction kills and the reason names venue access", async () => {
    const ev = { ...good().fragility, venueAccessRestricted: true } as LensEvidence;
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ fragility: ev }) } });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(a.killedBy?.lens, "fragility");
    assert.match(a.killedBy?.reason ?? "", /venue/);
  });

  it("fragility: an unsourced venue restriction is a gap, not a kill", async () => {
    const ev = { ...good().fragility, venueAccessRestricted: true, evidence: [] } as LensEvidence;
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ fragility: ev }) } });
    const a = await assess(prospect("P"), r, opts);
    const f = a.lenses.find((l) => l.lens === "fragility");
    assert.equal(f?.verdict, "unknown");
    assert.ok(f?.gaps.some((g) => g.field === "venueAccessRestricted"));
    assert.equal(a.killedBy, null);
  });

  it("reach: a no-audience prospect is not killed by incumbents or AI answers", async () => {
    const ev = {
      ...good().reach,
      needsAudience: false,
      incumbentsOwnResults: true,
      aiAnswersAbsorbQuery: true,
    } as LensEvidence;
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ reach: ev }) } });
    const a = await assess(prospect("P"), r, opts);
    const reach = a.lenses.find((l) => l.lens === "reach");
    assert.equal(reach?.verdict, "pass");
    assert.match(reach?.reason ?? "", /no audience/);
    assert.equal(a.killedBy, null);
  });

  it("reach: a no-audience prospect with an unsourced reach measure is unknown", async () => {
    const ev = { ...good().reach, needsAudience: false, incumbentsOwnResults: true, reach: null } as LensEvidence;
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ reach: ev }) } });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(a.lenses.find((l) => l.lens === "reach")?.verdict, "unknown");
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("a venue-restricted own-capital prospect is killed on fragility, before reach is researched", async () => {
    const fragility = { ...good().fragility, venueAccessRestricted: true } as LensEvidence;
    const reach = { ...good().reach, needsAudience: false, incumbentsOwnResults: true } as LensEvidence;
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good({ fragility, reach }) } });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(a.killedBy?.lens, "fragility");
    assert.ok(!r.calls.includes("reach:P"));
  });

  it("the researcher schema rejects fragility and reach payloads that omit the new flags", () => {
    const { venueAccessRestricted: _v, ...fragility } = good().fragility as Record<string, unknown>;
    const { needsAudience: _n, ...reach } = good().reach as Record<string, unknown>;
    assert.equal(parseLensEvidence("fragility", fragility).ok, false);
    assert.equal(parseLensEvidence("reach", reach).ok, false);
    assert.equal(parseLensEvidence("fragility", good().fragility).ok, true);
    assert.equal(parseLensEvidence("reach", good().reach).ok, true);
  });

  it("the researcher schema requires operator hours as a cited measure or null", () => {
    const { operatorHoursPerWeek: _h, ...fit } = good()["hydra-fit"] as Record<string, unknown>;
    assert.equal(parseLensEvidence("hydra-fit", fit).ok, false);
    assert.equal(parseLensEvidence("hydra-fit", { ...fit, operatorHoursPerWeek: true }).ok, false);
    assert.equal(parseLensEvidence("hydra-fit", { ...fit, operatorHoursPerWeek: null }).ok, true);
    assert.equal(parseLensEvidence("hydra-fit", good()["hydra-fit"]).ok, true);
  });

  it("evidence with a non-http URL form is a gap, never a pass", async () => {
    for (const url of ["not a url", "ftp://example.com/x", "file:///etc/passwd"]) {
      const r = createFixtureResearcher({
        prospects: [],
        lenses: { P: { demand: { lens: "demand", evidence: [], demandSignal: { ...meas(100), url } } } },
      });
      const a = await assess(prospect("P"), r, opts);
      assert.equal(a.lenses.find((l) => l.lens === "demand")?.verdict, "unknown", url);
    }
  });
});

describe("scout", () => {
  it("runs Lenses 3-5 only on survivors and 6-7 only on the top 5", async () => {
    const names = ["A", "B", "C", "D", "E", "F", "G", "H"];
    const lenses: Record<string, Partial<Table>> = {};
    names.forEach((n) => (lenses[n] = good()));
    lenses.A = {
      fragility: {
        lens: "fragility",
        evidence: [rec()],
        dependsOnTosOrLegalViolation: true,
        venueAccessRestricted: false,
        singleChannel: false,
      },
    };
    const r = createFixtureResearcher({ prospects: names.map(prospect), lenses });
    const slate = await scout({}, r, opts);
    assert.ok(!r.calls.includes("demand:A"));
    assert.ok(r.calls.includes("demand:B"));
    assert.equal(r.calls.filter((c) => c.startsWith("run-cost:")).length, 5);
    assert.equal(r.calls.filter((c) => c.startsWith("time-to-first-dollar:")).length, 5);
    assert.equal(slate.full.length, 3);
    assert.equal(slate.full.length + slate.rows.length, names.length);
    assert.equal(slate.rows.find((x) => x.name === "A")?.killedBy?.lens, "fragility");
  });

  it("ranks by low-bound profit / max(build cost, 1%) and breaks ties on shorter time-to-first-dollar", async () => {
    const withBuild = (pct: number, days: number): Table =>
      good({
        "hydra-fit": {
          lens: "hydra-fit",
          evidence: [rec()],
          revenueApi: "stripe",
          operatorHoursPerWeek: meas(0),
          buildCostPct: meas(pct),
        },
        "time-to-first-dollar": {
          lens: "time-to-first-dollar",
          evidence: [],
          days: meas(days),
          experiment: experiment(),
        },
      });
    const r = createFixtureResearcher({
      prospects: [prospect("half"), prospect("one"), prospect("two")],
      lenses: { half: withBuild(0.5, 40), one: withBuild(1, 20), two: withBuild(2, 10) },
    });
    const slate = await scout({}, r, opts);
    // half and one both divide by 1 (floor), so tie: one has the shorter time-to-first-dollar.
    assert.deepEqual(
      slate.full.map((f) => f.assessment.prospect.name),
      ["one", "half", "two"],
    );
    assert.equal(slate.full[0].assessment.score, 970);
    assert.equal(slate.full[2].assessment.score, 485);
  });

  it("returns a Slate over whatever was assessed when the researcher runs out of budget", async () => {
    const names = ["A", "B", "C"];
    const lenses: Record<string, Partial<Table>> = {};
    names.forEach((n) => (lenses[n] = good()));
    const r = createFixtureResearcher({ prospects: names.map(prospect), lenses, callBudget: 8 });
    const slate = await scout({}, r, opts);
    assert.equal(slate.budgetExhausted, true);
    assert.equal(r.calls.length, 8);
    assert.equal(slate.full.length + slate.rows.length, 3);
  });

  it("returns an empty exhausted Slate when propose is out of budget", async () => {
    const r = createFixtureResearcher({ prospects: [prospect("A")], callBudget: 0 });
    const slate = await scout({}, r, opts);
    assert.deepEqual(slate, { full: [], rows: [], budgetExhausted: true });
  });

  it("excludes, dedupes and caps proposals at 12", async () => {
    const names = Array.from({ length: 15 }, (_, i) => `P${i}`);
    const proposed = [prospect("Seen"), prospect(" p0 "), ...names.map(prospect)];
    const r = createFixtureResearcher({ prospects: proposed });
    const slate = await scout({ exclude: ["seen"] }, r, opts);
    const covered = [...slate.full.map((f) => f.assessment.prospect.name), ...slate.rows.map((x) => x.name)];
    assert.equal(covered.length, 12);
    assert.equal(new Set(covered.map((n) => n.trim().toLowerCase())).size, 12);
    assert.ok(!covered.includes("Seen"));
  });

  it("gives a full entry only to Prospects with a valid experiment ($100 / 14 days)", async () => {
    const withExp = (over: Partial<ValidationExperiment>): Table =>
      good({
        "time-to-first-dollar": {
          lens: "time-to-first-dollar",
          evidence: [],
          days: meas(30),
          experiment: experiment(over),
        },
      });
    const r = createFixtureResearcher({
      prospects: ["ok100", "ok14", "over101", "over15"].map(prospect),
      lenses: {
        ok100: withExp({ costUsd: 100 }),
        ok14: withExp({ durationDays: 14 }),
        over101: withExp({ costUsd: 101 }),
        over15: withExp({ durationDays: 15 }),
      },
    });
    const slate = await scout({}, r, opts);
    const fullNames = slate.full.map((f) => f.assessment.prospect.name).sort();
    assert.deepEqual(fullNames, ["ok100", "ok14"]);
    const row = slate.rows.find((x) => x.name === "over101");
    assert.ok(row && row.rank !== null);
    assert.match(row.note, /no valid validation experiment/);
  });

  it("caps full entries at three", async () => {
    const names = ["A", "B", "C", "D"];
    const lenses: Record<string, Partial<Table>> = {};
    names.forEach((n) => (lenses[n] = good()));
    const r = createFixtureResearcher({ prospects: names.map(prospect), lenses });
    const slate = await scout({}, r, opts);
    assert.equal(slate.full.length, 3);
    assert.equal(slate.rows.length, 1);
    assert.equal(slate.rows[0].rank, 4);
  });
});

describe("profit kill (month-6 profit high bound <= 0)", () => {
  it("kills with the evidenced-loss reason when yield and reach are evidenced and profit.high <= 0", async () => {
    // revenue high = 0.001 * 2000 = 2, below the run cost low: profit.high < 0 with both inputs evidenced.
    const a = await assessTable({
      yield: { lens: "yield", evidence: [], yieldPerUnit: meas(0, 0.001), runCostFloor: meas(0) },
    });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: EVIDENCED_LOSS_REASON });
    assert.ok(a.profit.high <= 0);
  });

  it("kills with the no-evidenced-revenue reason when yield is unevidenced", async () => {
    const a = await assessTable({ yield: { lens: "yield", evidence: [], yieldPerUnit: null, runCostFloor: null } });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("kills with the no-evidenced-revenue reason when reach is unevidenced", async () => {
    const reach = { ...good().reach, needsAudience: false, incumbentsOwnResults: true, reach: null } as LensEvidence;
    const a = await assessTable({ reach });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("does not kill a Prospect whose profit.high is above zero", async () => {
    const a = await assessTable({});
    assert.ok(a.profit.high > 0);
    assert.equal(a.killedBy, null);
  });

  it("keeps a fatal Lens as the killer even when profit.high <= 0", async () => {
    const a = await assessTable({
      demand: { lens: "demand", evidence: [], demandSignal: meas(0) },
      yield: { lens: "yield", evidence: [], yieldPerUnit: null, runCostFloor: null },
    });
    assert.equal(a.killedBy?.lens, "demand");
  });

  it("does not kill when reach or yield was never reached", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good() }, callBudget: 3 });
    const a = await assess(prospect("P"), r, opts);
    assert.equal(lensOf(a, "yield")?.verdict, "not-run");
    assert.ok(a.profit.high <= 0);
    assert.equal(a.killedBy, null);
  });

  it("renders the two reasons differently on the Slate row and in the Assessment", async () => {
    const loss = await assessTable({
      yield: { lens: "yield", evidence: [], yieldPerUnit: meas(0, 0.001), runCostFloor: meas(0) },
    });
    const gap = await assessTable({ yield: { lens: "yield", evidence: [], yieldPerUnit: null, runCostFloor: null } });
    assert.notEqual(renderAssessment(loss), renderAssessment(gap));
    assert.match(renderAssessment(loss), new RegExp(EVIDENCED_LOSS_REASON.slice(0, 20)));
    const slate = await scout(
      {},
      createFixtureResearcher({
        prospects: [prospect("P"), prospect("Q")],
        lenses: {
          P: good({ yield: { lens: "yield", evidence: [], yieldPerUnit: meas(0, 0.001), runCostFloor: meas(0) } }),
          Q: good({ yield: { lens: "yield", evidence: [], yieldPerUnit: null, runCostFloor: null } }),
        },
      }),
      opts,
    );
    assert.equal(slate.full.length, 0);
    const notes = slate.rows.map((x) => x.note);
    assert.ok(notes.includes(`killed by profit: ${EVIDENCED_LOSS_REASON}`));
    assert.ok(notes.includes(`killed by profit: ${NO_EVIDENCED_REVENUE_REASON}`));
  });

  it("kills with the evidenced-loss reason when a derived yield and a derived reach leave profit.high <= 0", async () => {
    // Derived reach high 3000 at a derived yield high of 0.002: revenue high 6, under the run cost low of 20.
    const a = await assessTable({
      reach: reachFrom([BIG, SMALL]),
      yield: {
        lens: "yield",
        evidence: [],
        yieldPerUnit: null,
        factors: [factor("price", 1, 2), factor("conversion", 0.0005, 0.001)],
        runCostFloor: meas(0),
      },
    });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: EVIDENCED_LOSS_REASON });
  });

  it("kills an own-capital Prospect with no cited yield for no evidenced revenue", async () => {
    // Capacity is evidenced and comparables are supplied, but an own-capital yield has no factors to fall back on.
    const reach = { ...good().reach, needsAudience: false, comparables: [BIG, SMALL] } as LensEvidence;
    const a = await assessTable({ reach, yield: yieldFrom(undefined) });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });
});

describe("yield from cited factors", () => {
  const priorReach: ResultMap = { reach: evaluateLens("reach", good().reach, {}, NOW) };
  const yieldLens = (ev: LensEvidence) => evaluateLens("yield", ev, priorReach, NOW);

  it("multiplies the low bounds and the high bounds of evidenced factors into the yield", () => {
    const ev = yieldFrom([PRICE, CONVERSION]);
    assert.ok(ev.lens === "yield");
    assert.deepEqual(effectiveYield(ev, NOW).value, {
      low: PRICE.low * CONVERSION.low,
      high: PRICE.high * CONVERSION.high,
      derived: true,
    });
  });

  it("records on the Yield result the value the one yield derivation computes", () => {
    const ev = yieldFrom([PRICE, CONVERSION]);
    assert.ok(ev.lens === "yield");
    assert.deepEqual(yieldLens(ev).effective, effectiveYield(ev, NOW).value);
  });

  it("passes the Yield Lens with no gap when every factor is evidenced", () => {
    const r = yieldLens(yieldFrom([PRICE, CONVERSION]));
    assert.equal(r.verdict, "pass");
    assert.deepEqual(r.gaps, []);
  });

  it("folds the factor-derived yield into the month-6 profit range", async () => {
    const a = await assessTable({ yield: yieldFrom([PRICE, CONVERSION]) });
    // Reach 1000..2000 at the derived yield, less run cost 20..30.
    assert.deepEqual(a.profit, {
      low: PRICE.low * CONVERSION.low * 1000 - 30,
      high: PRICE.high * CONVERSION.high * 2000 - 20,
    });
    assert.equal(a.killedBy, null);
  });

  it("ranks on the factor-derived yield in the provisional score", () => {
    const results: ResultMap = {};
    const table = good({ yield: yieldFrom([PRICE, CONVERSION]) });
    for (const lens of ["hydra-fit", "reach", "yield"] as const) {
      results[lens] = evaluateLens(lens, table[lens], results, NOW);
    }
    // Revenue low (derived yield low x reach low 1000) over the 2% build cost.
    assert.equal(provisionalScore(results, NOW), (PRICE.low * CONVERSION.low * 1000) / 2);
  });

  it("uses an evidenced direct yield unchanged when factors are also present", async () => {
    const direct = meas(1, 2);
    const a = await assessTable({ yield: yieldFrom([PRICE, CONVERSION], direct) });
    assert.deepEqual(lensOf(a, "yield")?.effective, { low: direct.low, high: direct.high, derived: false });
  });

  it("uses a negative direct yield unchanged when factors are also present", () => {
    const direct = meas(-0.164, -0.011);
    const r = yieldLens(yieldFrom([PRICE, CONVERSION], direct));
    assert.deepEqual(r.effective, { low: direct.low, high: direct.high, derived: false });
    assert.equal(r.reason, "yield is not positive");
  });

  it("leaves the yield unevidenced when one factor fails the evidence rule", async () => {
    const a = await assessTable({ yield: yieldFrom([PRICE, factor("conversion", 0.02, 0.05, STALE)]) });
    assert.equal(lensOf(a, "yield")?.verdict, "unknown");
    assert.equal(lensOf(a, "yield")?.effective, undefined);
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("names the failing factor by its label in the evidence gap", () => {
    const r = yieldLens(yieldFrom([PRICE, factor("conversion", 0.02, 0.05, STALE)]));
    const named = r.gaps.filter((g) => g.field.includes(CONVERSION.label));
    assert.deepEqual(named.map((g) => g.reason), ["stale-date"]);
    assert.ok(!r.gaps.some((g) => g.field.includes(PRICE.label)));
  });

  it("rejects a negative factor as a gap, never a multiplicand", () => {
    const r = yieldLens(yieldFrom([PRICE, factor("refunds", -1, 2)]));
    assert.equal(r.effective, undefined);
    assert.ok(r.gaps.some((g) => g.field.includes("refunds") && g.reason === "bad-number"));
  });

  it("gives an empty factor list with no direct yield the verdict and gaps of a null yield", () => {
    const empty = yieldLens(yieldFrom([]));
    assert.equal(empty.verdict, "unknown");
    assert.equal(empty.reason, "yield or run-cost floor unsourced");
    assert.deepEqual(empty.gaps, [{ lens: "yield", field: "yieldPerUnit", reason: "missing" }]);
    const absent = yieldLens(yieldFrom(undefined));
    assert.deepEqual([absent.verdict, absent.reason, absent.gaps], [empty.verdict, empty.reason, empty.gaps]);
  });

  it("ignores a malformed direct yield beside fully evidenced factors, with no gap", () => {
    const r = yieldLens(yieldFrom([PRICE, CONVERSION], meas(0.5, -0.5)));
    assert.equal(r.effective?.derived, true);
    assert.deepEqual(r.gaps, []);
  });
});

describe("reach from named comparables", () => {
  const reachLens = (ev: LensEvidence) => evaluateLens("reach", ev, {}, NOW);
  /** One comparable short of the minimum a reach can be derived from. */
  const tooFew = Array.from({ length: MIN_COMPARABLES - 1 }, (_, i) => comparable(`lone-${i}`, 1000 + i));

  it("derives a reach whose high bound is the smallest evidenced comparable's low bound", () => {
    const ev = reachFrom([BIG, SMALL]);
    assert.ok(ev.lens === "reach");
    const { value } = effectiveReach(ev, NOW);
    assert.equal(value?.high, SMALL.low);
    assert.equal(value?.derived, true);
  });

  it("records on the Reach result the value the one reach derivation computes", () => {
    const ev = reachFrom([BIG, SMALL]);
    assert.ok(ev.lens === "reach");
    assert.deepEqual(reachLens(ev).effective, effectiveReach(ev, NOW).value);
  });

  it("sets the derived reach low bound to the high bound times the new-entrant share", () => {
    const r = reachLens(reachFrom([BIG, SMALL]));
    assert.equal(r.effective?.low, SMALL.low * NEW_ENTRANT_SHARE);
    // A share below 1 keeps the pessimistic bound under the smallest comparable.
    assert.ok((r.effective?.low ?? Number.NaN) < SMALL.low);
  });

  it("passes the Reach Lens with no gap on a derived reach", () => {
    const r = reachLens(reachFrom([BIG, SMALL]));
    assert.equal(r.verdict, "pass");
    assert.deepEqual(r.gaps, []);
  });

  it("leaves a comparable that fails the evidence rule out of the derivation", () => {
    const r = reachLens(reachFrom([BIG, comparable("tiny-but-stale", 10, 10, STALE), SMALL]));
    assert.equal(r.effective?.high, SMALL.low);
  });

  it("uses an evidenced direct reach unchanged when comparables are also present", () => {
    const direct = meas(1000, 2000);
    const r = reachLens(reachFrom([BIG, SMALL], { reach: direct }));
    assert.deepEqual(r.effective, { low: direct.low, high: direct.high, derived: false });
  });

  it("leaves reach unevidenced with a too-few-comparables gap below the minimum", () => {
    const r = reachLens(reachFrom(tooFew));
    assert.equal(r.verdict, "unknown");
    assert.equal(r.effective, undefined);
    assert.ok(r.gaps.some((g) => g.field === "comparables" && g.reason.startsWith("too-few-comparables")));
  });

  it("does not count a comparable that fails the evidence rule towards the minimum", () => {
    const r = reachLens(reachFrom([...tooFew, comparable("stale", 5000, 5000, STALE)]));
    assert.equal(r.effective, undefined);
    assert.ok(r.gaps.some((g) => g.field === "comparables"));
  });

  it("kills a Prospect whose reach has too few comparables for no evidenced revenue", async () => {
    const a = await assessTable({ reach: reachFrom(tooFew) });
    assert.deepEqual(a.killedBy, { lens: "profit", reason: NO_EVIDENCED_REVENUE_REASON });
  });

  it("ignores comparables when the business needs no audience", () => {
    const r = reachLens(reachFrom([BIG, SMALL], { needsAudience: false }));
    assert.equal(r.effective, undefined);
    assert.deepEqual(r.gaps, [{ lens: "reach", field: "reach", reason: "missing" }]);
  });

  it("folds the comparable-derived reach into the month-6 profit range", async () => {
    const a = await assessTable({ reach: reachFrom([BIG, SMALL]) });
    // Yield 1..2 on the derived reach, less run cost 20..30.
    assert.deepEqual(a.profit, { low: SMALL.low * NEW_ENTRANT_SHARE - 30, high: 2 * SMALL.low - 20 });
    assert.equal(a.killedBy, null);
  });

  it("compares the run-cost floor against the comparable-derived reach in the Yield Lens", async () => {
    // Derived reach high is 3000: a yield high of 0.003 earns 9, under the floor of 10.
    const a = await assessTable({
      reach: reachFrom([BIG, SMALL]),
      yield: { lens: "yield", evidence: [], yieldPerUnit: meas(0, 0.003), runCostFloor: meas(10) },
    });
    assert.deepEqual(a.killedBy, { lens: "yield", reason: "yield x realistic reach is below run cost" });
  });
});

describe("researcher seam and call budget", () => {
  const onePerLens = LENSES.map((lens) => `${lens}:P`);

  it("makes exactly one investigate call per Lens when yield and reach are derived", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: { P: good({ reach: reachFrom([BIG, SMALL]), yield: yieldFrom([PRICE, CONVERSION]) }) },
    });
    await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, onePerLens);
  });

  it("makes no second investigate call for a Lens whose yield or reach stayed unevidenced", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      lenses: {
        P: good({ reach: reachFrom([BIG]), yield: yieldFrom([factor("conversion", 0.02, 0.05, STALE)]) }),
      },
    });
    await assess(prospect("P"), r, opts);
    assert.deepEqual(r.calls, onePerLens);
  });

  it("calls the seam as propose(brief) and investigate(lens, prospect), with no further argument", async () => {
    const inner = createFixtureResearcher({ prospects: [prospect("P")], lenses: { P: good() } });
    // One key per seam method: a third method on the seam is a type error here.
    const arities: Record<keyof ProspectResearcher, number[]> = { propose: [], investigate: [] };
    const spy: ProspectResearcher = {
      propose(...args: [Brief]) {
        arities.propose.push(args.length);
        return inner.propose(...args);
      },
      investigate(...args: [Lens, Prospect]) {
        arities.investigate.push(args.length);
        return inner.investigate(...args);
      },
    };
    await scout({}, spy, opts);
    assert.deepEqual(arities.propose, [1]);
    assert.deepEqual(arities.investigate, LENSES.map(() => 2));
  });
});

describe("the Slate shows its working", () => {
  const derivedTable = (): Table => good({ reach: reachFrom([BIG, SMALL]), yield: yieldFrom([PRICE, CONVERSION]) });
  const derived = (): Promise<Assessment> => assessTable(derivedTable());
  const lineWith = (md: string, text: string) => md.split("\n").find((l) => l.includes(text)) ?? "";
  /** The evidence bullet that reports a derived value for `lens`, or "" when there is none. */
  const derivedLine = (md: string, lens: "yield" | "reach") =>
    md.split("\n").find((l) => l.startsWith(`  - ${lens}`) && l.includes("derived")) ?? "";

  it("lists every yield factor with its label, URL, retrieval date and quote", async () => {
    const md = renderAssessment(await derived());
    for (const f of [PRICE, CONVERSION]) {
      const line = lineWith(md, f.url);
      for (const part of [f.label, f.retrievedAt, f.quote]) assert.ok(line.includes(part), `${f.label}: ${part}`);
    }
  });

  it("lists every reach comparable with its name, URL, retrieval date and quote", async () => {
    const md = renderAssessment(await derived());
    for (const c of [BIG, SMALL]) {
      const line = lineWith(md, c.url);
      for (const part of [c.name, c.retrievedAt, c.quote]) assert.ok(line.includes(part), `${c.name}: ${part}`);
    }
  });

  it("marks a factor-derived yield as derived and shows its range", async () => {
    const line = derivedLine(renderAssessment(await derived()), "yield");
    assert.ok(line.includes(`${PRICE.low * CONVERSION.low} to ${PRICE.high * CONVERSION.high}`), line);
  });

  it("marks a comparable-derived reach as derived and states the new-entrant share beside it", async () => {
    const line = derivedLine(renderAssessment(await derived()), "reach");
    assert.ok(line.includes(`${SMALL.low}`), line);
    assert.ok(line.includes(`${NEW_ENTRANT_SHARE}`), line);
  });

  it("does not mark a directly cited yield or reach as derived", async () => {
    const md = renderAssessment(await assessTable({}));
    assert.equal(derivedLine(md, "yield"), "");
    assert.equal(derivedLine(md, "reach"), "");
  });

  it("shows the factors, the comparables and the derived marks in a full Slate entry", async () => {
    const slate = await scout(
      {},
      createFixtureResearcher({ prospects: [prospect("P")], lenses: { P: derivedTable() } }),
      opts,
    );
    assert.equal(slate.full.length, 1);
    const md = renderSlate(slate, { date: "2026-12-01" });
    for (const cited of [PRICE, CONVERSION, BIG, SMALL]) assert.ok(lineWith(md, cited.url).includes(cited.quote));
    assert.notEqual(derivedLine(md, "yield"), "");
    assert.ok(derivedLine(md, "reach").includes(`${NEW_ENTRANT_SHARE}`));
  });

  it("renders a derived value identically at any wall-clock time", async () => {
    const a = await derived();
    const rendered = renderAssessment(a);
    assert.notEqual(derivedLine(rendered, "reach"), "");
    // Every citation is stale by 2040: a renderer that re-checked evidence against a clock would drop the marks.
    mock.timers.enable({ apis: ["Date"], now: new Date("2040-01-01T00:00:00Z") });
    try {
      assert.equal(renderAssessment(a), rendered);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("grounded proposals", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `Existing Product ${i + 1}`);
  const item = (name: string, comparableNames?: string[]) => ({
    name,
    revenueModel: "micro-SaaS",
    ...(comparableNames ? { comparableNames } : {}),
  });
  const parsed = (items: unknown[]) => {
    const r = parseProposal({ prospects: items });
    if (r.ok === false) assert.fail(r.detail);
    return r.value;
  };

  it("keeps a proposed item that gives the minimum number of comparable names, carrying them", () => {
    const v = parsed([item("Grounded", names(MIN_COMPARABLES))]);
    assert.deepEqual(v.prospects.map((p) => [p.name, p.comparableNames]), [["Grounded", names(MIN_COMPARABLES)]]);
    assert.deepEqual(v.dropped, []);
  });

  it("drops a proposed item giving fewer than the minimum comparable names and keeps the other items", () => {
    const v = parsed([
      item("Grounded", names(MIN_COMPARABLES)),
      item("Thin", names(MIN_COMPARABLES - 1)),
      item("Also grounded", names(MIN_COMPARABLES + 1)),
    ]);
    assert.deepEqual(v.prospects.map((p) => p.name), ["Grounded", "Also grounded"]);
    assert.deepEqual(v.dropped.map((d) => d.name), ["Thin"]);
  });

  it("drops a proposed item with no comparable-names list without failing the proposal", () => {
    const v = parsed([item("No list"), item("Grounded", names(MIN_COMPARABLES))]);
    assert.deepEqual(v.prospects.map((p) => p.name), ["Grounded"]);
    assert.deepEqual(v.dropped.map((d) => d.name), ["No list"]);
  });

  it("counts a blank or repeated comparable name once", () => {
    const padded = [...names(MIN_COMPARABLES - 1), "  ", names(1)[0].toUpperCase()];
    assert.ok(padded.length >= MIN_COMPARABLES);
    assert.deepEqual(parsed([item("Padded", padded)]).dropped.map((d) => d.name), ["Padded"]);
  });

  it("never researches a proposal item the parser dropped", async () => {
    const r = createFixtureResearcher({
      prospects: [],
      proposalJson: { prospects: [item("Grounded", names(MIN_COMPARABLES)), item("Thin", [])] },
    });
    const slate = await scout({}, r, opts);
    assert.deepEqual(r.dropped, ["Thin"]);
    assert.deepEqual(slate.rows.map((x) => x.name), ["Grounded"]);
    assert.ok(!r.calls.some((c) => c.endsWith(":Thin")));
  });

  it("assesses an operator pitch that carries no comparable names through every Lens", async () => {
    const r = createFixtureResearcher({ prospects: [], lenses: { P: good() } });
    const pitch: Prospect = { name: "P", revenueModel: "affiliate" };
    const a = await assess(pitch, r, opts);
    assert.deepEqual(r.calls, LENSES.map((lens) => `${lens}:P`));
    assert.ok(a.lenses.every((l) => l.verdict === "pass"));
  });

  it("reads a null comparable-names list as empty, dropping that item and keeping the others", () => {
    const v = parsed([
      { name: "Null list", revenueModel: "ads", comparableNames: null },
      item("Grounded", names(MIN_COMPARABLES)),
    ]);
    assert.deepEqual(v.prospects.map((p) => p.name), ["Grounded"]);
    assert.deepEqual(v.dropped, [{ name: "Null list", comparableCount: 0 }]);
  });

  it("reads a comparable-names list holding a malformed entry as empty, keeping the other items", () => {
    const v = parsed([
      { name: "Bad entry", revenueModel: "ads", comparableNames: [...names(MIN_COMPARABLES), 7] },
      item("Grounded", names(MIN_COMPARABLES)),
    ]);
    assert.deepEqual(v.prospects.map((p) => p.name), ["Grounded"]);
    assert.deepEqual(v.dropped, [{ name: "Bad entry", comparableCount: 0 }]);
  });

  it("reports the item whose comparable-names list held a malformed entry as a discarded list", () => {
    const v = parsed([
      { name: "Bad entry", revenueModel: "ads", comparableNames: [...names(MIN_COMPARABLES), 7] },
      item("Grounded", names(MIN_COMPARABLES)),
    ]);
    assert.deepEqual(v.discardedLists, ["Bad entry"]);
  });

  it("reports the item whose comparable-names value is not a list as a discarded list", () => {
    const v = parsed([{ name: "Not a list", revenueModel: "ads", comparableNames: "Acme, Beta" }]);
    assert.deepEqual(v.discardedLists, ["Not a list"]);
  });

  it("reports no discarded list for a proposal item whose comparable-names list is null or absent", () => {
    const v = parsed([{ name: "Null list", revenueModel: "ads", comparableNames: null }, item("No list")]);
    assert.deepEqual(v.discardedLists, []);
  });
});

describe("a researcher answer with an unusable list", () => {
  const parsedAnswer = (lens: Lens, raw: unknown) => {
    const r = parseLensEvidence(lens, raw);
    if (r.ok === false) assert.fail(r.detail);
    return r;
  };
  const answer = (lens: Lens, raw: unknown): Record<string, unknown> =>
    parsedAnswer(lens, raw).value as unknown as Record<string, unknown>;
  const reach = good().reach;
  const yld = good().yield;

  it("reports a Reach comparables list holding a malformed entry as discarded", () => {
    const r = parsedAnswer("reach", { ...reach, comparables: [BIG, { name: "no size" }] });
    assert.deepEqual(r.discardedLists, ["comparables"]);
  });

  it("reports a Yield factors list holding a malformed entry as discarded", () => {
    const r = parsedAnswer("yield", { ...yld, factors: [PRICE, { label: "no number" }] });
    assert.deepEqual(r.discardedLists, ["factors"]);
  });

  it("reports a Yield factors value that is not a list as discarded", () => {
    assert.deepEqual(parsedAnswer("yield", { ...yld, factors: "price times conversion" }).discardedLists, ["factors"]);
  });

  it("reports nothing discarded for a null or absent Reach comparables list", () => {
    assert.deepEqual(parsedAnswer("reach", { ...reach, comparables: null }).discardedLists, []);
    assert.deepEqual(parsedAnswer("reach", reach).discardedLists, []);
  });

  it("reports nothing discarded for a null or absent Yield factors list", () => {
    assert.deepEqual(parsedAnswer("yield", { ...yld, factors: null }).discardedLists, []);
    assert.deepEqual(parsedAnswer("yield", yld).discardedLists, []);
  });

  it("reports nothing discarded for a well-formed list", () => {
    assert.deepEqual(parsedAnswer("yield", { ...yld, factors: [PRICE, CONVERSION] }).discardedLists, []);
  });

  it("gives each answer whose list read as empty its own empty list", () => {
    const first = answer("yield", { ...yld, factors: null });
    const second = answer("yield", { ...yld, factors: null });
    assert.notEqual(first.factors, second.factors);
  });

  it("reads a null Reach comparables list as empty and keeps the cited direct reach and the flags", () => {
    assert.deepEqual(answer("reach", { ...reach, comparables: null }), { ...reach, comparables: [] });
  });

  it("reads a Reach comparables list holding a malformed entry as empty and keeps the cited direct reach", () => {
    assert.deepEqual(answer("reach", { ...reach, comparables: [BIG, { name: "no size" }] }), {
      ...reach,
      comparables: [],
    });
  });

  it("reads a null Yield factors list as empty and keeps the cited direct yield and run-cost floor", () => {
    assert.deepEqual(answer("yield", { ...yld, factors: null }), { ...yld, factors: [] });
  });

  it("reads a Yield factors list holding a malformed entry as empty and keeps the cited direct yield", () => {
    assert.deepEqual(answer("yield", { ...yld, factors: [PRICE, { label: "no number" }] }), { ...yld, factors: [] });
  });

  it("still rejects an answer whose other fields are malformed", () => {
    assert.equal(parseLensEvidence("yield", { ...yld, factors: null, runCostFloor: "cheap" }).ok, false);
  });
});
