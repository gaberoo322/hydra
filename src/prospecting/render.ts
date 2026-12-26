import type {
  Assessment,
  Brief,
  EvidenceRecord,
  LensResult,
  Measure,
  Slate,
  SlateFullEntry,
  TradingProfile,
  VerdictBound,
} from "./types.ts";

/**
 * Pure markdown rendering for a Slate or one Assessment. No I/O, no clock: the date is an input,
 * and the net-edge margin and the days to a verdict are read from the Lens results, never recomputed here.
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

/** Researcher-supplied text (a quote, a mechanism, a name) on one line: the renderer's one whitespace collapse. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function citation(r: EvidenceRecord): string {
  return `${r.url} (retrieved ${r.retrievedAt}): "${oneLine(r.quote)}"`;
}

/** Drops the floating-point tail a product of cited numbers can carry. */
function tidy(n: number): number {
  return Number(n.toPrecision(12));
}

function rangeText(low: number, high: number): string {
  return low === high ? `${tidy(low)}` : `${tidy(low)} to ${tidy(high)}`;
}

function measureLines(label: string, m: Measure | null): string[] {
  if (!m) return [`  - ${label}: unknown`];
  return [`  - ${label}: ${rangeText(m.low, m.high)} — ${citation(m)}`];
}

function profileSummary(p: TradingProfile): string {
  return `${p.edgeSource} / ${p.instrumentClass} / ${p.venue} / ${p.holdingPeriod}`;
}

function profileLines(p: TradingProfile): string[] {
  return [
    `Trading profile: edge source ${p.edgeSource}; instrument class ${p.instrumentClass}; venue ${oneLine(p.venue)}; holding period ${oneLine(p.holdingPeriod)}; required data ${oneLine(p.requiredData)}.`,
  ];
}

/** Days for a bound; Infinity means no honest answer is reachable. */
function daysText(n: number): string {
  return Number.isFinite(n) ? `${Math.round(n * 10) / 10}` : "never (net edge at or below zero)";
}

function tradesText(n: number): string {
  return Number.isFinite(n) ? `${n}` : "unbounded (net edge at or below zero)";
}

function boundText(b: VerdictBound): string {
  return `${tradesText(b.requiredTrades)} trades required, ${b.usableHistory} usable history, ${daysText(b.days)} days`;
}

/** Every typed number or flag the researcher supplied for one lens, plus the values the core recorded, as bullet lines. */
function evidenceLines(r: LensResult): string[] {
  const ev = r.evidence;
  if (!ev) return [];
  const lines = ev.evidence.map((e) => `  - ${citation(e)}`);
  switch (ev.lens) {
    case "access":
      lines.push(
        `  - depends on ToS or legal violation: ${ev.dependsOnTosOrLegalViolation}; venue access restricted: ${ev.venueAccessRestricted}; no trading API: ${ev.noTradingApi}`,
      );
      lines.push(...measureLines("minimum account (USD)", ev.minAccountUsd));
      break;
    case "edge":
      lines.push(`  - mechanism: ${ev.mechanism === null || ev.mechanism.trim() === "" ? "none named" : oneLine(ev.mechanism)}`);
      lines.push(...measureLines("gross edge per trade", ev.grossEdge));
      lines.push(...measureLines("round-trip cost per trade", ev.roundTripCost));
      if (r.netEdge) lines.push(`  - net edge margin per trade: ${rangeText(r.netEdge.low, r.netEdge.high)}`);
      break;
    case "testability":
      lines.push(...measureLines("dispersion per trade", ev.dispersion));
      lines.push(...measureLines("trades per day", ev.tradesPerDay));
      lines.push(...measureLines("history trades", ev.historyTrades));
      lines.push(`  - LLM-derived signal: ${ev.llmDerivedSignal}; history recorded live: ${ev.historyRecordedLive}`);
      if (r.testability) {
        lines.push(`  - optimistic: ${boundText(r.testability.optimistic)}`);
        lines.push(`  - pessimistic: ${boundText(r.testability.pessimistic)}`);
      }
      break;
    case "economics":
      lines.push(...measureLines("fixed monthly cost (USD)", ev.fixedMonthlyCostUsd));
      break;
  }
  return lines;
}

function lensBlock(r: LensResult): string[] {
  return [`- **${r.lens}**: ${r.verdict} — ${r.reason}`, ...evidenceLines(r)];
}

/** The edge, cost, required-trade and days-to-verdict figures the core recorded; says so when none were computed. */
function figureLines(a: Assessment): string[] {
  const edge = a.lenses.find((r) => r.lens === "edge");
  const test = a.lenses.find((r) => r.lens === "testability");
  const lines: string[] = [];
  const ev = edge?.evidence;
  if (ev?.lens === "edge" && edge?.netEdge && ev.grossEdge && ev.roundTripCost) {
    lines.push(
      `Edge per trade: gross ${rangeText(ev.grossEdge.low, ev.grossEdge.high)}; round-trip cost ${rangeText(ev.roundTripCost.low, ev.roundTripCost.high)}; net margin ${rangeText(edge.netEdge.low, edge.netEdge.high)}.`,
    );
  } else {
    lines.push("Edge per trade: unevidenced.");
  }
  if (test?.testability) {
    const { optimistic, pessimistic } = test.testability;
    lines.push(
      `Required trades: ${tradesText(optimistic.requiredTrades)} optimistic, ${tradesText(pessimistic.requiredTrades)} pessimistic. Days to a verdict: ${daysText(optimistic.days)} optimistic, ${daysText(pessimistic.days)} pessimistic.`,
    );
  } else {
    lines.push("Required trades and days to a verdict: unevidenced.");
  }
  return lines;
}

function gapLines(a: Assessment): string[] {
  if (a.evidenceGaps.length === 0) return ["Evidence gaps: none."];
  return ["Evidence gaps:", ...a.evidenceGaps.map((g) => `- ${g.lens} / ${g.field}: ${g.reason}`)];
}

/** One Prospect's Assessment as markdown: every lens verdict, the edge figures and evidence gaps. */
export function renderAssessment(a: Assessment): string {
  const out = [
    `### ${a.prospect.name}`,
    "",
    ...profileLines(a.prospect.profile),
    "",
    ...figureLines(a),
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
    ...profileLines(a.prospect.profile),
    "",
    ...figureLines(a),
    "",
    "Lens verdicts:",
    ...a.lenses.flatMap(lensBlock),
    "",
    ...gapLines(a),
    "",
    "Validation experiment (a throwaway data study, designed and never run):",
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
    out.push("| Prospect | Trading profile | Rank or killing lens |", "|---|---|---|");
    for (const r of slate.rows) out.push(`| ${cell(r.name)} | ${cell(profileSummary(r.profile))} | ${cell(r.note)} |`);
  }
  out.push("", `${MARKER_PREFIX}${encodeNames(slateNames(slate))} -->`, "");
  return out.join("\n");
}
