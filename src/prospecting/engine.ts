import { compareRanked, firstGap, foldAssessment, pessimisticMargin, validExperiment } from "./fold.ts";
import { evaluateDistinctness, evaluateLens, LENSES, RESEARCHED_LENSES, type ResultMap } from "./lenses.ts";
import { LISTED_TARGET_PROFILES, type ListedTargetProfile } from "./target-profiles.ts";
import type {
  Assessment,
  Brief,
  BudgetExhausted,
  Lens,
  LensResult,
  Prospect,
  ProspectResearcher,
  ProspectingOptions,
  ResearchedLens,
  Slate,
  SlateFullEntry,
  SlateRow,
  ValidationExperiment,
} from "./types.ts";

const PROPOSE_LIMIT = 12;
const STAGE_C_LIMIT = 5;
const FULL_ENTRY_LIMIT = 3;

/** Stage A: Access (researched), then Distinctness (computed). Stage B: Edge. Stage C: Testability, Economics. */
const STAGE_A: readonly Lens[] = ["access", "distinctness"];
const STAGE_B: readonly Lens[] = ["edge"];
const STAGE_C: readonly Lens[] = ["testability", "economics"];

function stageOf(lens: Lens): number {
  if (STAGE_A.includes(lens)) return 1;
  return STAGE_B.includes(lens) ? 2 : 3;
}

const norm = (s: string): string => s.trim().toLowerCase();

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
  /** The listed Target profiles this Prospect is compared with. */
  listed: readonly ListedTargetProfile[];
  depth: number;
  killed: boolean;
}

function isBudgetExhausted(x: unknown): x is BudgetExhausted {
  return typeof x === "object" && x !== null && (x as { kind?: unknown }).kind === "budget-exhausted";
}

function isResearched(lens: Lens): lens is ResearchedLens {
  return (RESEARCHED_LENSES as readonly Lens[]).includes(lens);
}

/** The one lens-runner shared by `scout()` and `assess()`. Returns true when the walk must stop. */
async function runLens(run: Run, w: Work, lens: Lens): Promise<boolean> {
  if (run.exhausted) return true;
  let res: LensResult;
  if (isResearched(lens)) {
    const out = await run.researcher.investigate(lens, w.prospect);
    if (isBudgetExhausted(out)) {
      run.exhausted = true;
      return true;
    }
    res = evaluateLens(lens, out, w.results, run.now);
  } else if (lens === "distinctness") {
    // Computed from the profiles: never reaches the researcher.
    res = evaluateDistinctness(w.prospect, w.listed);
  } else {
    // Synergy is computed at fold time, for every Prospect.
    return false;
  }
  w.depth = Math.max(w.depth, stageOf(lens));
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

function newWork(prospect: Prospect, order: number, listed: readonly ListedTargetProfile[]): Work {
  return { prospect, order, results: {}, listed, depth: 0, killed: false };
}

/**
 * Run every Lens in funnel order on one Prospect, stopping at the first fatal. A pitch named after
 * a listed Target is not compared with that Target's own profile, so the operator can calibrate
 * on a known Target.
 */
export async function assess(
  prospect: Prospect,
  researcher: ProspectResearcher,
  opts: ProspectingOptions = {},
): Promise<Assessment> {
  const run: Run = { researcher, now: opts.now ?? new Date(), exhausted: false };
  const listed = LISTED_TARGET_PROFILES.filter((t) => norm(t.targetId) !== norm(prospect.name));
  const w = newWork(prospect, 0, listed);
  await runLenses(run, w, LENSES);
  return foldAssessment(prospect, w.results, w.depth, run.exhausted, listed);
}

function dedupe(proposed: Prospect[], brief: Brief): Prospect[] {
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
  const ev = a.lenses.find((r) => r.lens === "testability")?.evidence;
  return ev?.lens === "testability" && validExperiment(ev.experiment) ? ev.experiment : null;
}

/** True when every researched Lens passed. */
function allResearchedPass(a: Assessment): boolean {
  return RESEARCHED_LENSES.every((lens) => a.lenses.find((r) => r.lens === lens)?.verdict === "pass");
}

/** Propose Prospects, walk them through the funnel and return the ranked Slate. scout() skips no listed profile. */
export async function scout(
  brief: Brief,
  researcher: ProspectResearcher,
  opts: ProspectingOptions = {},
): Promise<Slate> {
  const run: Run = { researcher, now: opts.now ?? new Date(), exhausted: false };
  const proposed = await researcher.propose(brief);
  if (isBudgetExhausted(proposed)) return { full: [], rows: [], budgetExhausted: true };

  const works = dedupe(proposed, brief).map((p, i) => newWork(p, i, LISTED_TARGET_PROFILES));

  // Stage A: Access, then Distinctness, on every Prospect.
  for (const w of works) await runLenses(run, w, STAGE_A);
  // Stage B: Edge on survivors.
  for (const w of works) {
    if (w.killed || w.depth < 1) continue;
    await runLenses(run, w, STAGE_B);
  }
  // Stage C: Testability + Economics on the top 5 stage-B survivors by pessimistic edge margin.
  const finalists = works
    .filter((w) => !w.killed && w.depth >= 2)
    .map((w) => ({ w, margin: pessimisticMargin(w.results.edge?.netEdge) }))
    .sort((a, b) => (a.margin === b.margin ? 0 : b.margin - a.margin) || a.w.order - b.w.order)
    .slice(0, STAGE_C_LIMIT);
  for (const { w } of finalists) await runLenses(run, w, STAGE_C);

  const assessments = works.map((w) => ({
    w,
    assessment: foldAssessment(w.prospect, w.results, w.depth, run.exhausted, w.listed),
  }));
  const ranked = assessments
    .filter((x) => !x.w.killed && !x.assessment.killedBy)
    .map((x) => ({ assessment: x.assessment, order: x.w.order }))
    .sort(compareRanked);
  const rankOf = new Map(ranked.map((r, i) => [r.order, i + 1]));

  const full: SlateFullEntry[] = [];
  const fullOrders = new Set<number>();
  for (const r of ranked) {
    if (full.length >= FULL_ENTRY_LIMIT) break;
    const experiment = experimentOf(r.assessment);
    if (experiment && allResearchedPass(r.assessment)) {
      full.push({ rank: rankOf.get(r.order) as number, assessment: r.assessment, experiment });
      fullOrders.add(r.order);
    }
  }

  const rows: SlateRow[] = [];
  for (const { w, assessment } of assessments) {
    if (fullOrders.has(w.order)) continue;
    const rank = rankOf.get(w.order) ?? null;
    const killedBy = assessment.killedBy;
    let note: string;
    if (killedBy) note = `killed by ${killedBy.lens}: ${killedBy.reason}`;
    else {
      // A ranked Prospect without a full entry names what stopped it: its first gap, else the missing experiment.
      const gap = firstGap(assessment) ?? (experimentOf(assessment) ? null : "no valid validation experiment");
      note = gap ? `ranked ${rank}; ${gap}` : `ranked ${rank}`;
    }
    rows.push({ name: w.prospect.name, profile: w.prospect.profile, rank, killedBy, note });
  }

  return { full, rows, budgetExhausted: run.exhausted };
}
