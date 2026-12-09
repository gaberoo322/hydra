import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assess, scout } from "../src/prospecting/index.ts";
import { createFixtureResearcher } from "../src/prospecting/fixture-researcher.ts";
import { parseLensEvidence } from "../src/prospecting/researcher-schema.ts";
import type {
  Lens,
  LensEvidence,
  Measure,
  Prospect,
  ValidationExperiment,
} from "../src/prospecting/index.ts";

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
      needsRecurringLabour: false,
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
    assert.equal(a.killedBy, null);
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
    assert.equal(await withYield(0.005), null);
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
            needsRecurringLabour: false,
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
      ["hydra-fit", { needsRecurringLabour: true }],
      ["reach", { incumbentsOwnResults: true }],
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
    assert.equal(a.killedBy, null);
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
          needsRecurringLabour: false,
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
