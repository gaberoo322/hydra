import { NEW_ENTRANT_SHARE } from "./lenses.ts";
import type {
  Assessment,
  Brief,
  EffectiveValue,
  EvidenceRecord,
  LensResult,
  Measure,
  Slate,
  SlateFullEntry,
} from "./types.ts";

/**
 * Pure markdown rendering for a Slate or one Assessment. No I/O, no clock: the date is an input,
 * and a derived yield or reach is read from the Lens result, never recomputed here.
 */

const MARKER_PREFIX = "<!-- prospect-slate-names: ";
const MARKER_RE = /<!-- prospect-slate-names: ([A-Za-z0-9_-]*) -->/;

interface RenderContext {
  /** ISO date (YYYY-MM-DD) shown in the header. */
  date: string;
  brief?: Brief;
}

function cell(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function money(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

/** Researcher-supplied text (a quote, a label, a name) on one line: the renderer's one whitespace collapse. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function citation(r: EvidenceRecord): string {
  return `${r.url} (retrieved ${r.retrievedAt}): "${oneLine(r.quote)}"`;
}

function rangeText(low: number, high: number): string {
  return low === high ? `${low}` : `${low} to ${high}`;
}

function measureLines(label: string, m: Measure | null): string[] {
  if (!m) return [`  - ${label}: unknown`];
  return [`  - ${label}: ${rangeText(m.low, m.high)} — ${citation(m)}`];
}

/** Drops the floating-point tail a product of cited numbers can carry. */
function tidy(n: number): number {
  return Number(n.toPrecision(12));
}

/** The line that marks a derived value and states how the core worked it out; none for a cited one. */
function derivedLines(label: string, v: EffectiveValue | undefined, working: string): string[] {
  if (!v?.derived) return [];
  return [`  - ${label} (derived): ${rangeText(tidy(v.low), tidy(v.high))} — ${working}`];
}

/** Every typed number or flag the researcher supplied for one lens, plus any value derived from them, as bullet lines. */
function evidenceLines(r: LensResult): string[] {
  const ev = r.evidence;
  if (!ev) return [];
  const lines = ev.evidence.map((e) => `  - ${citation(e)}`);
  switch (ev.lens) {
    case "fragility":
      lines.push(`  - depends on ToS or legal violation: ${ev.dependsOnTosOrLegalViolation}; venue access restricted: ${ev.venueAccessRestricted}; single channel: ${ev.singleChannel}`);
      break;
    case "hydra-fit":
      lines.push(`  - revenue API: ${ev.revenueApi ?? "none"}`);
      lines.push(...measureLines("operator hours per week (month 6)", ev.operatorHoursPerWeek));
      lines.push(...measureLines("build cost (% of weekly quota)", ev.buildCostPct));
      break;
    case "demand":
      lines.push(...measureLines("demand signal", ev.demandSignal));
      break;
    case "reach":
      lines.push(`  - needs audience: ${ev.needsAudience}`);
      lines.push(`  - incumbents own results: ${ev.incumbentsOwnResults}; AI answers absorb query: ${ev.aiAnswersAbsorbQuery}`);
      lines.push(...measureLines("reach", ev.reach));
      for (const c of ev.comparables ?? []) lines.push(...measureLines(`reach comparable: ${oneLine(c.name)}`, c));
      lines.push(
        ...derivedLines(
          "reach",
          r.effective,
          `high bound is the smallest comparable's low bound; low bound is that times the new-entrant share of ${NEW_ENTRANT_SHARE}`,
        ),
      );
      break;
    case "yield":
      lines.push(...measureLines("yield per unit", ev.yieldPerUnit));
      for (const f of ev.factors ?? []) lines.push(...measureLines(`yield factor: ${oneLine(f.label)}`, f));
      lines.push(
        ...derivedLines("yield per unit", r.effective, "the factors' low bounds multiplied, to their high bounds multiplied"),
        ...measureLines("run-cost floor", ev.runCostFloor),
      );
      break;
    case "run-cost":
      lines.push(...measureLines("run cost ($/month)", ev.runCost));
      break;
    case "time-to-first-dollar":
      lines.push(...measureLines("days to first dollar", ev.days));
      break;
  }
  return lines;
}

function lensBlock(r: LensResult): string[] {
  return [`- **${r.lens}**: ${r.verdict} — ${r.reason}`, ...evidenceLines(r)];
}

function profitLine(a: Assessment): string {
  const build = a.buildCostPct === null ? "unknown" : `${a.buildCostPct}%`;
  const days = a.daysToFirstDollar === null ? "unknown" : `${a.daysToFirstDollar}`;
  return `Month-6 profit ${money(a.profit.low)} to ${money(a.profit.high)} per month; build cost ${build} of weekly quota; score ${a.score.toFixed(2)}; days to first dollar ${days}.`;
}

function gapLines(a: Assessment): string[] {
  if (a.evidenceGaps.length === 0) return ["Evidence gaps: none."];
  return ["Evidence gaps:", ...a.evidenceGaps.map((g) => `- ${g.lens} / ${g.field}: ${g.reason}`)];
}

/** One Prospect's Assessment as markdown: every lens verdict, profit range and evidence gaps. */
export function renderAssessment(a: Assessment): string {
  const out = [
    `### ${a.prospect.name}`,
    "",
    `Revenue model: ${a.prospect.revenueModel}`,
    "",
    profitLine(a),
    "",
    a.killedBy ? `Killed by ${a.killedBy.lens}: ${a.killedBy.reason}` : "Not killed by any lens.",
    "",
    "Lens verdicts:",
    ...a.lenses.flatMap(lensBlock),
    "",
    ...gapLines(a),
  ];
  if (a.budgetExhausted) out.push("", "The research budget ran out before every lens was reached.");
  return out.join("\n") + "\n";
}

function fullEntry(e: SlateFullEntry): string {
  const a = e.assessment;
  const x = e.experiment;
  return [
    `### ${e.rank}. ${a.prospect.name}`,
    "",
    `Revenue model: ${a.prospect.revenueModel}`,
    "",
    profitLine(a),
    "",
    "Lens verdicts:",
    ...a.lenses.flatMap(lensBlock),
    "",
    ...gapLines(a),
    "",
    "Validation experiment (designed, never run):",
    `- Hypothesis: ${x.hypothesis}`,
    `- Method: ${x.method}`,
    `- Cost: ${money(x.costUsd)}; duration: ${x.durationDays} days`,
    `- Success metric: ${x.successMetric}`,
    `- Kill criterion: ${x.killCriterion}`,
  ].join("\n");
}

/** Every Prospect name in a Slate, full entries then rows. */
function slateNames(slate: Slate): string[] {
  return [...slate.full.map((e) => e.assessment.prospect.name), ...slate.rows.map((r) => r.name)];
}

function encodeNames(names: string[]): string {
  return Buffer.from(JSON.stringify(names), "utf8").toString("base64url");
}

/** Names carried by the hidden marker of an earlier Slate body; `[]` when absent or corrupt. */
export function decodeSlateNames(body: string): string[] {
  const m = MARKER_RE.exec(body);
  if (!m) return [];
  try {
    const parsed: unknown = JSON.parse(Buffer.from(m[1] ?? "", "base64url").toString("utf8"));
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
  } catch {
    // intentional: a corrupt marker contributes no names; the caller treats it like a missing one
    return [];
  }
}

/** The Slate as one markdown document, ending in the hidden names marker. */
export function renderSlate(slate: Slate, ctx: RenderContext): string {
  const seeds = ctx.brief?.seeds?.length ? ctx.brief.seeds.join("; ") : "none";
  const excluded = ctx.brief?.exclude?.length ?? 0;
  const out: string[] = [
    `# Prospect Slate ${ctx.date}`,
    "",
    `Run date: ${ctx.date}. Seeds: ${seeds}. Prospects excluded from earlier Slates: ${excluded}.`,
  ];
  if (slate.budgetExhausted) {
    out.push("", "> Budget exhausted: the research budget ran out, so this Slate ranks only what was assessed.");
  }
  out.push("", "## Top Prospects", "");
  out.push(slate.full.length === 0 ? "No Prospect earned a full entry." : slate.full.map(fullEntry).join("\n\n"));
  out.push("", "## Every other Prospect", "");
  if (slate.rows.length === 0) {
    out.push("None.");
  } else {
    out.push("| Prospect | Revenue model | Rank or killing lens |", "|---|---|---|");
    for (const r of slate.rows) out.push(`| ${cell(r.name)} | ${cell(r.revenueModel)} | ${cell(r.note)} |`);
  }
  out.push("", `${MARKER_PREFIX}${encodeNames(slateNames(slate))} -->`, "");
  return out.join("\n");
}
