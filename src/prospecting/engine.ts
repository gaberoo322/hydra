import { compareRanked, foldAssessment, provisionalScore, validExperiment } from "./fold.ts";
import { evaluateLens, LENSES, type ResultMap } from "./lenses.ts";
import type {
  Assessment,
  Brief,
  BudgetExhausted,
  Lens,
  Prospect,
  ProspectResearcher,
  ProspectingOptions,
  Slate,
  SlateFullEntry,
  SlateRow,
  ValidationExperiment,
} from "./types.ts";

const PROPOSE_LIMIT = 12;
const STAGE_C_LIMIT = 5;
const FULL_ENTRY_LIMIT = 3;

const STAGE_A: readonly Lens[] = ["fragility", "hydra-fit"];
const STAGE_B: readonly Lens[] = ["demand", "reach", "yield"];
const STAGE_C: readonly Lens[] = ["run-cost", "time-to-first-dollar"];

function stageOf(lens: Lens): number {
  if (STAGE_A.includes(lens)) return 1;
  return STAGE_B.includes(lens) ? 2 : 3;
}

interface Run {
  researcher: ProspectResearcher;
  now: Date;
  /** Once set, no further researcher call is made. */
  exhausted: boolean;
}

interface Work {
  prospect: Prospect;
  order: number;
  results: ResultMap;
  depth: number;
  killed: boolean;
}

function isBudgetExhausted(x: unknown): x is BudgetExhausted {
  return typeof x === "object" && x !== null && (x as { kind?: unknown }).kind === "budget-exhausted";
}

/** The one lens-runner shared by `scout()` and `assess()`. Returns true when the walk must stop. */
async function runLens(run: Run, w: Work, lens: Lens): Promise<boolean> {
  if (run.exhausted) return true;
  const out = await run.researcher.investigate(lens, w.prospect);
  if (isBudgetExhausted(out)) {
    run.exhausted = true;
    return true;
  }
  w.depth = Math.max(w.depth, stageOf(lens));
  const res = evaluateLens(lens, out, w.results, run.now);
  w.results[lens] = res;
  if (res.verdict === "fatal") {
    w.killed = true;
    return true;
  }
  return false;
}

async function runLenses(run: Run, w: Work, lenses: readonly Lens[]): Promise<void> {
  for (const lens of lenses) {
    if (await runLens(run, w, lens)) return;
  }
}

function newWork(prospect: Prospect, order: number): Work {
  return { prospect, order, results: {}, depth: 0, killed: false };
}

/** Run all seven Lenses in funnel order on one Prospect, stopping at the first fatal. */
export async function assess(
  prospect: Prospect,
  researcher: ProspectResearcher,
  opts: ProspectingOptions = {},
): Promise<Assessment> {
  const run: Run = { researcher, now: opts.now ?? new Date(), exhausted: false };
  const w = newWork(prospect, 0);
  await runLenses(run, w, LENSES);
  return foldAssessment(prospect, w.results, w.depth, run.exhausted, run.now);
}

function dedupe(proposed: Prospect[], brief: Brief): Prospect[] {
  const norm = (s: string) => s.trim().toLowerCase();
  const seen = new Set((brief.exclude ?? []).map(norm));
  const kept: Prospect[] = [];
  for (const p of proposed) {
    const key = norm(p.name);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(p);
    if (kept.length === PROPOSE_LIMIT) break;
  }
  return kept;
}

function experimentOf(a: Assessment): ValidationExperiment | null {
  const ev = a.lenses.find((r) => r.lens === "time-to-first-dollar")?.evidence;
  return ev?.lens === "time-to-first-dollar" && validExperiment(ev.experiment) ? ev.experiment : null;
}

/** Propose Prospects, walk them through the funnel and return the ranked Slate. */
export async function scout(
  brief: Brief,
  researcher: ProspectResearcher,
  opts: ProspectingOptions = {},
): Promise<Slate> {
  const run: Run = { researcher, now: opts.now ?? new Date(), exhausted: false };
  const proposed = await researcher.propose(brief);
  if (isBudgetExhausted(proposed)) return { full: [], rows: [], budgetExhausted: true };

  const works = dedupe(proposed, brief).map((p, i) => newWork(p, i));

  // Stage A: Fragility + Hydra-fit on every Prospect.
  for (const w of works) await runLenses(run, w, STAGE_A);
  // Stage B: Demand, Reach, Yield on survivors.
  for (const w of works) {
    if (w.killed || w.depth < 1) continue;
    await runLenses(run, w, STAGE_B);
  }
  // Stage C: Run cost + Time-to-first-dollar on the top 5 stage-B survivors.
  const finalists = works
    .filter((w) => !w.killed && w.depth >= 2)
    .map((w) => ({ w, score: provisionalScore(w.results, run.now) }))
    .sort((a, b) => b.score - a.score || a.w.order - b.w.order)
    .slice(0, STAGE_C_LIMIT);
  for (const { w } of finalists) await runLenses(run, w, STAGE_C);

  const assessments = works.map((w) => ({
    w,
    assessment: foldAssessment(w.prospect, w.results, w.depth, run.exhausted, run.now),
  }));
  const ranked = assessments
    .filter((x) => !x.w.killed && !x.assessment.killedBy)
    .map((x) => ({ assessment: x.assessment, order: x.w.order }))
    .sort(compareRanked);
  const rankOf = new Map(ranked.map((r, i) => [r.order, i + 1]));

  const full: SlateFullEntry[] = [];
  const skipReason = new Map<number, string>();
  const fullOrders = new Set<number>();
  for (const r of ranked) {
    const rank = rankOf.get(r.order) as number;
    if (full.length >= FULL_ENTRY_LIMIT) break;
    const experiment = experimentOf(r.assessment);
    if (experiment) {
      full.push({ rank, assessment: r.assessment, experiment });
      fullOrders.add(r.order);
    } else skipReason.set(r.order, "no valid validation experiment");
  }

  const rows: SlateRow[] = [];
  for (const { w, assessment } of assessments) {
    if (fullOrders.has(w.order)) continue;
    const rank = rankOf.get(w.order) ?? null;
    const killedBy = assessment.killedBy;
    let note: string;
    if (killedBy) note = `killed by ${killedBy.lens}: ${killedBy.reason}`;
    else if (skipReason.has(w.order)) note = `ranked ${rank}; ${skipReason.get(w.order)}`;
    else note = `ranked ${rank}`;
    rows.push({ name: w.prospect.name, revenueModel: w.prospect.revenueModel, rank, killedBy, note });
  }

  return { full, rows, budgetExhausted: run.exhausted };
}
