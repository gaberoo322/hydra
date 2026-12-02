import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClaudeSpawn, runClaudeCli, type SpawnFn } from "../claude-cli/exec.ts";
import { HydraError } from "../errors.ts";
import { logger } from "../logger.ts";
import { emptyEvidence } from "./lenses.ts";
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
export const BUDGET_POINTS = 5;
const CALL_TIMEOUT_MS = 600_000;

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

export type WeeklyMeter = () => Promise<WeeklyMeterReading | null>;

export interface ResearcherDiagnostic {
  call: string;
  code: string;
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

export interface ClaudeResearcher extends ProspectResearcher {
  readonly diagnostics: ResearcherDiagnostic[];
  /** Remove the per-run temp dir. Safe to call more than once. */
  close(): Promise<void>;
}

/** Default meter: the service's memoized `/api/usage` (no OAuth hit, no Redis here). */
export function createHttpWeeklyMeter(base?: string): WeeklyMeter {
  const root = (base ?? process.env.HYDRA_API_BASE ?? "http://localhost:4000").replace(/\/$/, "");
  return async () => {
    try {
      const res = await fetch(`${root}/api/usage`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const j = (await res.json()) as Record<string, unknown>;
      if (typeof j.percentLast7d !== "number") return null;
      return {
        percent: j.percentLast7d,
        resetsAt: typeof j.oauthSevenDayResetsAt === "string" ? j.oauthSevenDayResetsAt : null,
        emergencyStop: j.weeklyEmergencyStop === true,
      };
    } catch (err) {
      logger.warn({ err }, "[prospecting] weekly meter read failed; treating as exhausted");
      return null;
    }
  };
}

const LENS_GUIDE: Record<Lens, string> = {
  fragility:
    "Does the business depend on violating a platform's terms of service or the law (dependsOnTosOrLegalViolation)? Does it rely on a single acquisition or revenue channel (singleChannel)?",
  "hydra-fit":
    "Name the API through which revenue is readable (Stripe, AdSense, Ad Manager, affiliate reporting) or null if none. Does it need recurring human labour? Give the build cost as a percent of one weekly Claude quota (buildCostPct).",
  demand: "Give a measurable demand signal (searches per month, waitlists, comparable sales) as demandSignal.",
  reach:
    "Do incumbents own the results (incumbentsOwnResults)? Do AI answers absorb the query (aiAnswersAbsorbQuery)? Give the realistic monthly audience at month 6 as reach.",
  yield:
    "Give revenue per unit of reach (yieldPerUnit, dollars per audience member per month) and the minimum monthly run cost (runCostFloor, dollars).",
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
    `Today is ${today}. Use web search to propose 12 candidate small businesses that a software agent could build and run with little human labour. Any revenue model is in scope (ads, utility tools, affiliate, lead-gen, micro-SaaS, data/API, extensions, templates); do not assume one. ${seeds} ${exclude}\n` +
    `Respond with ONLY a JSON object matching this JSON schema, no prose:\n${jsonSchemaFor(PROPOSAL_SCHEMA)}`
  );
}

function investigatePrompt(lens: Lens, prospect: Prospect, today: string): string {
  return (
    header() +
    `Today is ${today}. Use web search to research one lens of one candidate business.\n` +
    `Business: ${prospect.name}. Revenue model: ${prospect.revenueModel}.${prospect.description ? ` Description: ${prospect.description}.` : ""}\n` +
    `Lens: ${lens}. ${LENS_GUIDE[lens]}\n${EVIDENCE_RULE}\n` +
    `Report facts only; do not give a verdict. Respond with ONLY a JSON object matching this JSON schema, with "lens" set to "${lens}", no prose:\n${jsonSchemaFor(LENS_SCHEMAS[lens])}`
  );
}

/** Pull the JSON payload out of the CLI envelope's `result` text. Throws on anything unparseable. */
function extractJson(stdout: string): unknown {
  const envelope = JSON.parse(stdout) as { is_error?: unknown; result?: unknown };
  if (envelope.is_error === true) throw new HydraError("schema-validation-failed", "cli-error-envelope");
  if (typeof envelope.result !== "string") throw new HydraError("schema-validation-failed", "envelope-without-result");
  let text = envelope.result.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
  if (fence) text = fence[1] ?? text;
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first > 0 && last > first) text = text.slice(first, last + 1);
  return JSON.parse(text);
}

const EXHAUSTED: BudgetExhausted = { kind: "budget-exhausted" };

export function createClaudeResearcher(opts: ClaudeResearcherOptions = {}): ClaudeResearcher {
  const spawnImpl = opts.spawnImpl ?? defaultClaudeSpawn;
  const meter = opts.meter ?? createHttpWeeklyMeter();
  const limit = opts.budgetPoints ?? BUDGET_POINTS;
  const timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  const now = opts.now ?? (() => new Date());
  const diagnostics: ResearcherDiagnostic[] = [];

  let tempDir: string | null = null;
  const ownsCwd = opts.cwd === undefined;

  // Budget state: spend is summed across weekly-window resets.
  let exhausted = false;
  let baseline: number | null = null;
  let last = 0;
  let resetsAt: string | null = null;
  let banked = 0;

  /** True when the next call may proceed. Sticky and fail closed. */
  async function withinBudget(): Promise<boolean> {
    if (exhausted) return false;
    let reading: WeeklyMeterReading | null = null;
    try {
      reading = await meter();
    } catch (err) {
      logger.warn({ err }, "[prospecting] weekly meter threw; treating as exhausted");
    }
    if (!reading || reading.emergencyStop || !Number.isFinite(reading.percent)) {
      exhausted = true;
      return false;
    }
    if (baseline === null) {
      baseline = reading.percent;
      resetsAt = reading.resetsAt;
    } else if (reading.resetsAt !== resetsAt) {
      banked += Math.max(0, last - baseline);
      baseline = reading.percent;
      resetsAt = reading.resetsAt;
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

  type Called = { ok: true; json: unknown } | { ok: false; code: string; detail: string };

  async function callClaude(prompt: string): Promise<Called> {
    let stdout: string;
    try {
      const res = await runClaudeCli(
        spawnImpl,
        "claude",
        [
          "--model", "sonnet",
          "--output-format", "json",
          "--tools", "WebSearch", "WebFetch",
          "--allowedTools", "WebSearch", "WebFetch",
          "--strict-mcp-config",
          "-p", prompt,
        ],
        timeoutMs,
        { label: "prospect-researcher", cwd: await workingDir() },
      );
      stdout = res.stdout;
    } catch (err) {
      /* intentional: the failure is returned as a diagnostic and logged by record() */
      const code = (err as { code?: unknown } | null)?.code;
      return {
        ok: false,
        code: typeof code === "string" ? code : "spawn-failed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      return { ok: true, json: extractJson(stdout) };
    } catch (err) {
      /* intentional: the failure is returned as a diagnostic and logged by record() */
      return { ok: false, code: "unparseable-response", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  function record(call: string, code: string, detail: string): void {
    diagnostics.push({ call, code, detail });
    logger.warn({ call, code, detail }, "[prospecting] researcher call degraded");
  }

  return {
    diagnostics,
    async propose(brief: Brief): Promise<Prospect[] | BudgetExhausted> {
      if (!(await withinBudget())) return EXHAUSTED;
      const called = await callClaude(proposePrompt(brief, now().toISOString().slice(0, 10)));
      if (called.ok === false) {
        record("propose", called.code, called.detail);
        return [];
      }
      const parsed = parseProposal(called.json);
      if (parsed.ok === false) {
        record("propose", "schema-invalid", parsed.detail);
        return [];
      }
      return parsed.value;
    },
    async investigate(lens: Lens, prospect: Prospect): Promise<LensEvidence | BudgetExhausted> {
      if (!(await withinBudget())) return EXHAUSTED;
      const call = `investigate:${lens}:${prospect.name}`;
      const called = await callClaude(investigatePrompt(lens, prospect, now().toISOString().slice(0, 10)));
      if (called.ok === false) {
        record(call, called.code, called.detail);
        return emptyEvidence(lens);
      }
      const parsed = parseLensEvidence(lens, called.json);
      if (parsed.ok === false) {
        record(call, "schema-invalid", parsed.detail);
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
