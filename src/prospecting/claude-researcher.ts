import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultClaudeSpawn,
  runClaudeCli,
  type ClaudeCliSpawnResult,
  type SpawnFn,
} from "../claude-cli/exec.ts";
import { logger } from "../logger.ts";
import { emptyEvidence, MAX_OPERATOR_HOURS_PER_WEEK, MIN_COMPARABLES } from "./lenses.ts";
import {
  jsonSchemaFor,
  LENS_SCHEMAS,
  parseLensEvidence,
  parseProposal,
  PROPOSAL_SCHEMA,
} from "./researcher-schema.ts";
import type {
  Brief,
  BudgetExhausted,
  Lens,
  LensEvidence,
  Prospect,
  ProspectResearcher,
} from "./types.ts";

/**
 * The production `ProspectResearcher`: headless `claude -p --model sonnet` with web search,
 * spawned only through the Claude CLI Adapter. The ONE file under `src/prospecting/` that does
 * I/O, and the owner of the per-run quota budget.
 */

/** Spend (in weekly-quota percentage points) after which every call is `budget-exhausted`. */
const BUDGET_POINTS = 5;
const CALL_TIMEOUT_MS = 600_000;
const METER_TIMEOUT_MS = 60_000;
/** How much of a failed CLI run's output a diagnostic carries. */
const DETAIL_TAIL_CHARS = 500;

/**
 * First line of every spawned prompt. The `hydra-dispatch` sentinel attributes the session to
 * `hydra-prospect` in `/api/usage` (`deriveSkill`). It carries no dispatchId or runId on purpose:
 * the SessionStart hook then registers no subagent-dispatch row (that registry is Redis).
 */
export const PROSPECT_SENTINEL = "<!-- hydra-dispatch v1 skill=hydra-prospect -->";

export interface WeeklyMeterReading {
  /** Rolling 7-day quota usage, in percent. */
  percent: number;
  /** When the weekly window resets; a change means the window rolled over. */
  resetsAt: string | null;
  emergencyStop: boolean;
}

type WeeklyMeter = () => Promise<WeeklyMeterReading | null>;

/** Diagnostic code for one proposed item the proposal parser dropped as ungrounded. */
export const UNGROUNDED_PROPOSAL_CODE = "ungrounded-proposal";

/**
 * Diagnostic code for a supplied list (factors, comparables, comparable names) that was malformed
 * and so read as empty. The rest of the answer is kept.
 */
export const DISCARDED_LIST_CODE = "discarded-list";

/**
 * Every diagnostic a researcher call can record. Discriminate on this, never on `detail`. Only a
 * code recorded by a spawned investigate call counts toward `degradation()`, a discarded list
 * included: the answer is kept but evidence was lost. Anything recorded by `propose` (a dropped
 * item, a discarded list) and a `meter-unavailable` refusal, which never spawns, are recorded but
 * are not degradations.
 */
type ResearcherDiagnosticCode =
  | typeof UNGROUNDED_PROPOSAL_CODE
  | typeof DISCARDED_LIST_CODE
  | "spawn-failed"
  | "claude-cli-timeout"
  | "cli-exit-nonzero"
  | "cli-error-envelope"
  | "unparseable-response"
  | "empty-result"
  | "no-research"
  | "schema-invalid"
  /** The weekly meter gave no usable reading, so the call was refused. Not a spend limit. */
  | "meter-unavailable";

interface ResearcherDiagnostic {
  call: string;
  code: ResearcherDiagnosticCode;
  detail: string;
}

export interface ClaudeResearcherOptions {
  spawnImpl?: SpawnFn;
  meter?: WeeklyMeter;
  budgetPoints?: number;
  /** Working directory for spawned sessions. Defaults to a per-run temp dir. */
  cwd?: string;
  timeoutMs?: number;
  now?: () => Date;
}

interface ResearcherDegradation {
  /** Investigate calls that actually spawned; budget-exhausted short-circuits are not calls. */
  calls: number;
  /** How many of those recorded a diagnostic. */
  degraded: number;
  /** Degraded investigate calls per diagnostic code. */
  codes: Record<string, number>;
}

export interface ClaudeResearcher extends ProspectResearcher {
  readonly diagnostics: ResearcherDiagnostic[];
  degradation(): ResearcherDegradation;
  /** Remove the per-run temp dir. Safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Default meter: the service's meter-only `/api/usage/eligibility` (no transcript scan, no OAuth
 * hit or Redis here). Only the usage numbers are read: autopilot pause and pace do not gate an
 * operator-invoked run.
 */
export function createHttpWeeklyMeter(
  opts: { base?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): WeeklyMeter {
  const root = (opts.base ?? process.env.HYDRA_API_BASE ?? "http://localhost:4000").replace(/\/$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? METER_TIMEOUT_MS;
  return async () => {
    // Not AbortSignal.timeout: node:test mock timers do not drive it.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${root}/api/usage/eligibility`, { signal: abort.signal });
      if (!res.ok) return null;
      const { usage } = (await res.json()) as { usage?: Record<string, unknown> };
      if (typeof usage?.percentLast7d !== "number") return null;
      return {
        percent: usage.percentLast7d,
        resetsAt: typeof usage.weeklyResetAnchor === "string" ? usage.weeklyResetAnchor : null,
        emergencyStop: usage.weeklyEmergencyStop === true,
      };
    } catch (err) {
      logger.warn({ err }, "[prospecting] weekly meter read failed; meter unavailable");
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The operator's jurisdiction, named only in prompt text (never on Brief, Prospect or the seam). */
const OPERATOR_JURISDICTION = "the United States";

/**
 * The one definition of a unit of reach. The Reach and Yield guides both embed it, so a comparable's
 * size and a yield's factors are stated per the same unit.
 */
export const REACH_UNIT =
  "A unit of reach is one person who reaches the product in a month (a visitor, installer or viewer), not a paying customer.";

/** The Lenses whose prompt carries the comparable names a Prospect was proposed with. */
export const COMPARABLE_NAME_LENSES: readonly Lens[] = ["reach", "yield"];

/** What a discarded-list diagnostic says after naming the field or the proposal item. */
const DISCARDED_LIST_DETAIL = "the supplied list was malformed and was read as empty";

const LENS_GUIDE: Record<Lens, string> = {
  fragility:
    `Does the business depend on violating a platform's terms of service or the law (dependsOnTosOrLegalViolation)? Does a venue or platform the revenue model REQUIRES restrict the operator's access TODAY (venueAccessRestricted): a ban, a geo-restriction, or close-only/reduce-only status for an operator in ${OPERATOR_JURISDICTION} or its account class? A venue that is open today but could revoke access is NOT this flag; that is singleChannel. Does it rely on a single acquisition or revenue channel (singleChannel)?`,
  "hydra-fit":
    `Name the API through which revenue is readable (Stripe, AdSense, Ad Manager, affiliate reporting) or null if none. Give the operator hours per week the business needs at month 6 (operatorHoursPerWeek). An operator hour is human-only work the agent cannot do itself: support inbox, content upkeep and rule updates count only their human share. The business does not exist yet, so do not return null just because it has no hours of its own: cite the weekly hours that the owner of a comparable existing business reports, with its url and quote, and set the range to cover how it differs. Occasional human work is a cost, not a disqualification; only a business needing above ${MAX_OPERATOR_HOURS_PER_WEEK} operator hours per week even at the low end is ruled out. Give the build cost as a percent of one weekly Claude quota (buildCostPct).`,
  demand: "Give a measurable demand signal (searches per month, waitlists, comparable sales) as demandSignal.",
  reach:
    `Does the revenue model need an audience at all (needsAudience)? Set it false for a business that earns on its own capital (e.g. trading), where incumbentsOwnResults and aiAnswersAbsorbQuery are then ignored. Do incumbents own the results (incumbentsOwnResults)? Incumbent-owned results are not disqualifying on their own: a niche is ruled out only if the reach left to it cannot cover its run cost at its yield. Do AI answers absorb the query (aiAnswersAbsorbQuery)? ${REACH_UNIT} The business does not exist yet, so no page states its reach, and that is no reason to leave the answer empty. For an audience business, list in comparables at least ${MIN_COMPARABLES} named existing comparable products, each with its published size in that same unit (people reaching it per month: monthly users, visitors, installs or sales) as low and high, with its own url, retrievedAt and quote. Leave out a comparable whose size you cannot cite. The reach is derived from the comparables, pessimistically. Set reach itself only when a source states the month-6 monthly reach of this business, else null. When needsAudience is false the comparables are ignored: give reach as the deployable capacity (e.g. dollars of own capital the venue's liquidity can absorb per month).`,
  yield:
    `${REACH_UNIT} Yield is the dollars per month that one such unit brings in. No page states that for a business that does not exist yet, so give it as factors: a list of labelled, separately cited numbers whose product is dollars per unit of reach per month. Examples: a comparable product's monthly price times a published free-to-paid conversion rate; an ad rate stated per single view; an affiliate commission rate times an average order value times a click-to-purchase rate. Because a unit of reach is not a paying customer, the factors of a paid product must include a conversion rate. State each factor per single unit (an ad rate of 5 dollars per thousand views is 0.005), never negative, each with its own label, low, high, url, retrievedAt and quote; they are multiplied together. If a factor the product needs cannot be cited, return an empty factors list instead of leaving that factor out: a partial product overstates the yield. Set yieldPerUnit only when a source states the yield directly, else null; when reach is capacity it is the monthly return per dollar of capacity and may be negative. Also give the minimum monthly run cost (runCostFloor, dollars).`,
  "run-cost": "Give the all-in monthly run cost in dollars (runCost).",
  "time-to-first-dollar":
    "Give days from start to first revenue (days), and a validation experiment (costUsd at most 100, durationDays at most 14, with a kill criterion written in advance). Design it only; it is never run.",
};

const EVIDENCE_RULE =
  "Evidence rule: every number must carry a url, a retrievedAt ISO date (within the last 12 months) and a verbatim quoted passage from that source. If you cannot cite a number, set that field to null. Never invent a source.";

function header(): string {
  return `${PROSPECT_SENTINEL}\n`;
}

function proposePrompt(brief: Brief, today: string): string {
  const seeds = brief.seeds?.length ? `Operator seeds: ${brief.seeds.join("; ")}.` : "No operator seeds.";
  const exclude = brief.exclude?.length ? `Do not propose any of these: ${brief.exclude.join("; ")}.` : "";
  return (
    header() +
    `Today is ${today}. Use web search to propose 12 candidate small businesses that a software agent could build and run with little human labour. Any revenue model is in scope (ads, utility tools, affiliate, lead-gen, micro-SaaS, data/API, extensions, templates); do not assume one. Propose a specific product, not a category. Each candidate must name in comparableNames at least ${MIN_COMPARABLES} existing products that already charge money or disclose revenue; a candidate that names fewer is discarded. Search where prices and revenue are published: store and marketplace listings with prices, sales or install counts, pricing pages, and founders' public revenue reports. ${seeds} ${exclude}\n` +
    `Respond with ONLY a JSON object matching this JSON schema, no prose:\n${jsonSchemaFor(PROPOSAL_SCHEMA)}`
  );
}

function investigatePrompt(lens: Lens, prospect: Prospect, today: string): string {
  const comparableNames =
    COMPARABLE_NAME_LENSES.includes(lens) && prospect.comparableNames?.length
      ? ` Existing comparable products to start from: ${prospect.comparableNames.join("; ")}.`
      : "";
  return (
    header() +
    `Today is ${today}. Use web search to research one lens of one candidate business.\n` +
    "You MUST run at least one WebSearch before answering; an answer given without searching is discarded.\n" +
    `Business: ${prospect.name}. Revenue model: ${prospect.revenueModel}.${prospect.description ? ` Description: ${prospect.description}.` : ""}${comparableNames}\n` +
    `Lens: ${lens}. ${LENS_GUIDE[lens]}\n${EVIDENCE_RULE}\n` +
    `Report facts only; do not give a verdict. Respond with ONLY a JSON object matching this JSON schema, with "lens" set to "${lens}", no prose:\n${jsonSchemaFor(LENS_SCHEMAS[lens])}`
  );
}

type Called =
  | { ok: true; json: unknown }
  | { ok: false; code: ResearcherDiagnosticCode; detail: string };

interface CliEnvelope {
  is_error?: unknown;
  result?: unknown;
  num_turns?: unknown;
  stop_reason?: unknown;
  terminal_reason?: unknown;
  usage?: { server_tool_use?: { web_search_requests?: unknown; web_fetch_requests?: unknown } };
  modelUsage?: Record<string, { webSearchRequests?: unknown } | null>;
}

function parseEnvelope(stdout: string): CliEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as CliEnvelope) : null;
  } catch {
    // intentional: the caller turns a missing envelope into a named diagnostic, logged by record()
    return null;
  }
}

/** Pull the JSON payload out of the envelope's `result` text. Throws on anything unparseable. */
function extractJson(result: string): unknown {
  let text = result.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
  if (fence) text = fence[1] ?? text;
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first > 0 && last > first) text = text.slice(first, last + 1);
  return JSON.parse(text);
}

/**
 * Searches and fetches the envelope counted, or null when it carries no counter. The CLI runs
 * WebSearch as a side query on another model, so `usage.server_tool_use` (the main loop only)
 * reads 0 after a real search; `modelUsage[*].webSearchRequests` is where it is counted.
 */
function retrievalCount(envelope: CliEnvelope): number | null {
  const main = envelope.usage?.server_tool_use;
  const counters = [
    main?.web_search_requests,
    main?.web_fetch_requests,
    ...Object.values(envelope.modelUsage ?? {}).map((m) => m?.webSearchRequests),
  ].filter((n): n is number => typeof n === "number");
  return counters.length === 0 ? null : counters.reduce((sum, n) => sum + n, 0);
}

function exitDetail(run: ClaudeCliSpawnResult): string {
  const tail = run.stderr.replace(/\s+/g, " ").trim().slice(-DETAIL_TAIL_CHARS);
  return `exit ${run.code ?? "signal"}; stderr: ${tail || "(empty)"}`;
}

/** Classify one finished CLI run. The first matching failure wins. */
function readRun(run: ClaudeCliSpawnResult, requireResearch: boolean): Called {
  const fail = (code: ResearcherDiagnosticCode, detail: string): Called => ({ ok: false, code, detail });
  const envelope = parseEnvelope(run.stdout);
  if (!envelope) {
    return run.code !== 0
      ? fail("cli-exit-nonzero", exitDetail(run))
      : fail("unparseable-response", "stdout is not a JSON envelope");
  }
  if (envelope.is_error === true) {
    const said = typeof envelope.result === "string" ? envelope.result.slice(0, DETAIL_TAIL_CHARS) : "(no result)";
    return fail("cli-error-envelope", `${said}; ${exitDetail(run)}`);
  }
  if (run.code !== 0) return fail("cli-exit-nonzero", exitDetail(run));
  if (typeof envelope.result !== "string") return fail("unparseable-response", "envelope without a result string");
  if (envelope.result.trim() === "") {
    const why = (["num_turns", "stop_reason", "terminal_reason"] as const)
      .filter((k) => envelope[k] !== undefined && envelope[k] !== null)
      .map((k) => `${k}=${String(envelope[k])}`);
    return fail("empty-result", ["the envelope result is empty", ...why].join("; "));
  }
  let json: unknown;
  try {
    json = extractJson(envelope.result);
  } catch (err) {
    /* intentional: the failure is returned as a diagnostic and logged by record() */
    return fail("unparseable-response", err instanceof Error ? err.message : String(err));
  }
  if (requireResearch && retrievalCount(envelope) === 0) {
    return fail("no-research", "the envelope counts no web search or fetch");
  }
  return { ok: true, json };
}

/** The diagnostic code for a rejected `runClaudeCli`: its typed timeout, else a spawn failure. */
function rejectionCode(err: unknown): ResearcherDiagnosticCode {
  return (err as { code?: unknown } | null)?.code === "claude-cli-timeout" ? "claude-cli-timeout" : "spawn-failed";
}

const EXHAUSTED: BudgetExhausted = { kind: "budget-exhausted" };

export function createClaudeResearcher(opts: ClaudeResearcherOptions = {}): ClaudeResearcher {
  const spawnImpl = opts.spawnImpl ?? defaultClaudeSpawn;
  const meter = opts.meter ?? createHttpWeeklyMeter();
  const limit = opts.budgetPoints ?? BUDGET_POINTS;
  const timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  const now = opts.now ?? (() => new Date());
  const diagnostics: ResearcherDiagnostic[] = [];
  const investigations: ResearcherDegradation = { calls: 0, degraded: 0, codes: {} };

  let tempDir: string | null = null;
  const ownsCwd = opts.cwd === undefined;

  // Budget state: spend is summed across weekly-window resets.
  let exhausted = false;
  let baseline: number | null = null;
  let last = 0;
  let banked = 0;

  /** True when the next call may proceed. Sticky and fail closed. */
  async function withinBudget(call: string): Promise<boolean> {
    if (exhausted) return false;
    let reading: WeeklyMeterReading | null = null;
    let failure = "weekly meter returned no reading";
    try {
      reading = await meter();
    } catch (err) {
      /* intentional: the failure becomes the meter-unavailable diagnostic, logged by record() */
      failure = err instanceof Error ? err.message : String(err);
    }
    if (reading?.emergencyStop) {
      exhausted = true;
      return false;
    }
    if (!reading || !Number.isFinite(reading.percent)) {
      exhausted = true;
      record(call, "meter-unavailable", failure);
      return false;
    }
    if (baseline === null) {
      baseline = reading.percent;
    } else if (reading.percent < last) {
      // A rollover is a percent DROP. The reset anchor is floored against wall-clock time
      // by the meter service, so it can change before (or without) the percent moving.
      banked += Math.max(0, last - baseline);
      baseline = reading.percent;
    }
    last = reading.percent;
    if (banked + Math.max(0, last - baseline) >= limit) {
      exhausted = true;
      return false;
    }
    return true;
  }

  async function workingDir(): Promise<string> {
    if (opts.cwd !== undefined) return opts.cwd;
    tempDir ??= await mkdtemp(join(tmpdir(), "hydra-prospect-"));
    return tempDir;
  }

  async function callClaude(prompt: string, requireResearch: boolean): Promise<Called> {
    let run: ClaudeCliSpawnResult;
    try {
      run = await runClaudeCli(
        spawnImpl,
        "claude",
        [
          "--model", "sonnet",
          "--output-format", "json",
          "--tools", "WebSearch", "WebFetch",
          "--allowedTools", "WebSearch", "WebFetch",
          "--strict-mcp-config",
          // Load no user, project or local settings, so no hooks run: a blocking Stop hook
          // empties `result`. Not `--bare`, which never reads OAuth.
          "--setting-sources", "",
          "-p", prompt,
        ],
        timeoutMs,
        { label: "prospect-researcher", cwd: await workingDir() },
      );
    } catch (err) {
      /* intentional: the failure is returned as a diagnostic and logged by record() */
      return { ok: false, code: rejectionCode(err), detail: err instanceof Error ? err.message : String(err) };
    }
    return readRun(run, requireResearch);
  }

  function record(call: string, code: ResearcherDiagnosticCode, detail: string): void {
    diagnostics.push({ call, code, detail });
    logger.warn({ call, code, detail }, "[prospecting] researcher call degraded");
  }

  function recordInvestigation(call: string, code: ResearcherDiagnosticCode, detail: string): void {
    investigations.degraded++;
    investigations.codes[code] = (investigations.codes[code] ?? 0) + 1;
    record(call, code, detail);
  }

  return {
    diagnostics,
    degradation: () => ({ ...investigations, codes: { ...investigations.codes } }),
    async propose(brief: Brief): Promise<Prospect[] | BudgetExhausted> {
      if (!(await withinBudget("propose"))) return EXHAUSTED;
      const called = await callClaude(proposePrompt(brief, now().toISOString().slice(0, 10)), false);
      if (called.ok === false) {
        record("propose", called.code, called.detail);
        return [];
      }
      const parsed = parseProposal(called.json);
      if (parsed.ok === false) {
        record("propose", "schema-invalid", parsed.detail);
        return [];
      }
      for (const name of parsed.value.discardedLists) {
        record("propose", DISCARDED_LIST_CODE, `${name}: comparableNames: ${DISCARDED_LIST_DETAIL}`);
      }
      for (const d of parsed.value.dropped) {
        record(
          "propose",
          UNGROUNDED_PROPOSAL_CODE,
          `${d.name}: gives ${d.comparableCount} distinct comparable names, ${MIN_COMPARABLES} needed`,
        );
      }
      return parsed.value.prospects;
    },
    async investigate(lens: Lens, prospect: Prospect): Promise<LensEvidence | BudgetExhausted> {
      const call = `investigate:${lens}:${prospect.name}`;
      if (!(await withinBudget(call))) return EXHAUSTED;
      investigations.calls++;
      const called = await callClaude(investigatePrompt(lens, prospect, now().toISOString().slice(0, 10)), true);
      if (called.ok === false) {
        recordInvestigation(call, called.code, called.detail);
        return emptyEvidence(lens);
      }
      const parsed = parseLensEvidence(lens, called.json);
      if (parsed.ok === false) {
        recordInvestigation(call, "schema-invalid", parsed.detail);
        return emptyEvidence(lens);
      }
      // The answer stands, but a supplied list was lost: one degraded call, whatever the field count.
      if (parsed.discardedLists.length > 0) {
        recordInvestigation(call, DISCARDED_LIST_CODE, `${parsed.discardedLists.join(", ")}: ${DISCARDED_LIST_DETAIL}`);
      }
      return parsed.value;
    },
    async close(): Promise<void> {
      if (!ownsCwd || tempDir === null) return;
      const dir = tempDir;
      tempDir = null;
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (err) {
        logger.warn({ err, dir }, "[prospecting] temp dir cleanup failed");
      }
    },
  };
}
