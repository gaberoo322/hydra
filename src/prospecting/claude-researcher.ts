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
import { BANKROLL_USD, emptyEvidence, MAX_DAYS_TO_VERDICT } from "./lenses.ts";
import {
  jsonSchemaFor,
  LENS_SCHEMAS,
  parseLensEvidence,
  parseProposal,
  PROPOSAL_SCHEMA,
} from "./researcher-schema.ts";
import { LISTED_TARGET_PROFILES } from "./target-profiles.ts";
import {
  EDGE_SOURCES,
  INSTRUMENT_CLASSES,
  type Brief,
  type BudgetExhausted,
  type LensEvidence,
  type Prospect,
  type ProspectResearcher,
  type ResearchedLens,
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

/** Diagnostic code for one proposed item the proposal parser dropped for an incomplete or out-of-list trading profile. */
export const INCOMPLETE_PROFILE_CODE = "incomplete-profile";

/**
 * Every diagnostic a researcher call can record. Discriminate on this, never on `detail`. Only a
 * code recorded by a spawned investigate call counts toward `degradation()`. Anything recorded by
 * `propose` (a dropped item) and a `meter-unavailable` refusal, which never spawns, are recorded
 * but are not degradations.
 */
type ResearcherDiagnosticCode =
  | typeof INCOMPLETE_PROFILE_CODE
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
 * The one statement of the unit edge, cost and dispersion are given in. The Edge and Testability
 * guides both embed it, so a gross edge, a round-trip cost and a dispersion are stated per the same unit.
 */
export const TRADE_UNIT =
  "Edge, cost and dispersion are per trade, as a fraction of the capital committed to that trade (0.002 means 0.2%).";

const LENS_GUIDE: Record<ResearchedLens, string> = {
  access: `Can an operator in ${OPERATOR_JURISDICTION} trade this through an API with a $${BANKROLL_USD} account? Does it depend on violating a platform's terms of service or the law (dependsOnTosOrLegalViolation)? Does the venue ban, geo-restrict or limit a resident of ${OPERATOR_JURISDICTION} to close-only or reduce-only status TODAY (venueAccessRestricted)? A venue that is open today but could revoke access is NOT this flag. Is there no trading API at all (noTradingApi)? Give the smallest account the venue or strategy needs in dollars (minAccountUsd).`,
  edge: `Who is on the other side of this trade, and why do they keep paying (mechanism)? Name the counterparty and the reason in a sentence; null if you cannot name one. ${TRADE_UNIT} Give the gross edge (grossEdge, may be negative) and the round-trip cost (roundTripCost: fees, spread and slippage for opening and closing), each with its own citation. A published edge is usually before costs and after survivorship: give the range the sources support, not the best case.`,
  testability: `How long until an honest answer about the edge? ${TRADE_UNIT} Give the per-trade standard deviation of the net return (dispersion), the trades per day the strategy would make (tradesPerDay), and the number of trades of point-in-time history that could already be tested without look-ahead (historyTrades; null if none). Is the signal produced or scored by a language model (llmDerivedSignal)? A model scoring an old post may know what happened next, so set historyRecordedLive true only when the signal history was stored at the time, with a timestamp and the model version. Also design a validation experiment: a throwaway data study of the edge, costUsd at most 100, durationDays at most 14, with a kill criterion written in advance. No Target repo is created until it passes. Design it only; it is never run. The core needs an answer within ${MAX_DAYS_TO_VERDICT} days.`,
  economics: `Give the fixed monthly cost in dollars of running this at a $${BANKROLL_USD} bankroll: market data, platform or API fees that do not scale with trades, and hosting (fixedMonthlyCostUsd).`,
};

const EVIDENCE_RULE =
  "Evidence rule: every number must carry a url, a retrievedAt ISO date (within the last 12 months) and a verbatim quoted passage from that source. If you cannot cite a number, set that field to null. Never invent a source.";

function header(): string {
  return `${PROSPECT_SENTINEL}\n`;
}

function profileSummary(p: Prospect["profile"]): string {
  return `edge source ${p.edgeSource}, instrument class ${p.instrumentClass}, venue ${p.venue}, holding period ${p.holdingPeriod}, required data ${p.requiredData}`;
}

function proposePrompt(brief: Brief, today: string): string {
  const seeds = brief.seeds?.length ? `Operator seeds: ${brief.seeds.join("; ")}.` : "No operator seeds.";
  const exclude = brief.exclude?.length ? `Do not propose any of these: ${brief.exclude.join("; ")}.` : "";
  const listed = LISTED_TARGET_PROFILES.map((t) => `${t.targetId} (${profileSummary(t.profile)})`).join("; ");
  return (
    header() +
    `Today is ${today}. Use web search to propose 12 candidate trading apps that trade the operator's own capital, each different enough to be its own repo. Only own-capital trading: no small businesses and no audience products. Propose a specific strategy, not a category. Every candidate needs a complete trading profile: edgeSource (one of ${EDGE_SOURCES.join(", ")}), instrumentClass (one of ${INSTRUMENT_CLASSES.join(", ")}), venue, holdingPeriod and requiredData; a candidate with an incomplete profile or a value outside those lists is discarded. Use "other" only when no listed value fits: it never counts as distinct from a listed Target. Existing Targets, which a candidate must differ from in edge source or instrument class: ${listed}. A new Target needs a different source of edge, not the same signals on another market. ${seeds} ${exclude}\n` +
    `Respond with ONLY a JSON object matching this JSON schema, no prose:\n${jsonSchemaFor(PROPOSAL_SCHEMA)}`
  );
}

function investigatePrompt(lens: ResearchedLens, prospect: Prospect, today: string): string {
  return (
    header() +
    `Today is ${today}. Use web search to research one lens of one candidate own-capital trading app.\n` +
    "You MUST run at least one WebSearch before answering; an answer given without searching is discarded.\n" +
    `Candidate: ${prospect.name}. Trading profile: ${profileSummary(prospect.profile)}.${prospect.description ? ` Description: ${prospect.description}.` : ""}\n` +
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
      for (const d of parsed.value.dropped) {
        record("propose", INCOMPLETE_PROFILE_CODE, `${d.name}: missing or invalid profile fields: ${d.fields.join(", ")}`);
      }
      return parsed.value.prospects;
    },
    async investigate(lens: ResearchedLens, prospect: Prospect): Promise<LensEvidence | BudgetExhausted> {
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
