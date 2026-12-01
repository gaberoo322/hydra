/**
 * scripts/qa/_lib.ts — the shared seam of the hydra-qa plumbing scripts
 * (issue #5269). Three things only: flag parsing, the {@link PlumbingPorts}
 * port (every outward read/write the scripts make) and its production adapter.
 *
 * No verdict rule lives here or in any `scripts/qa/*.ts` file: decisions come
 * from the qa-verdict engine (`src/qa/phases.ts`, reached through
 * `runQaVerdictPhase`), the scripts only fetch facts and perform effects.
 *
 * The production adapter is built with `await import()` inside the entrypoint
 * guard of each script (the `scripts/ci/qa-verdict.ts` pattern), so importing a
 * script from a test adds no ioredis/pino edge to the static graph.
 */

import { isEntrypoint as rawIsEntrypoint } from "../lib/entrypoint.mjs";
import { HydraError } from "../../src/errors.ts";
import type { CapCount } from "../../src/lifecycle/caps.ts";
import type { QaBounceInput, QaBounceResult } from "../../src/lifecycle/qa-bounce.ts";
import { runQaVerdictPhase, type QaVerdictFetchers } from "../../src/qa/phases.ts";
import { parseQaVerdictInput, type QaVerdictPhase } from "../../src/schemas/qa-verdict-cli.ts";

export const DEFAULT_REPO = "gaberoo322/hydra";
export const DEFAULT_API_BASE = "http://localhost:4000";

/** Result of one `gh` / `git` invocation. Never throws. */
export type CmdResult =
  | { ok: true; stdout: string; stderr?: string }
  | { ok: false; stderr: string; stdout?: string };

export interface HttpResult {
  status: number;
  body: string;
}

/** One in-process lifecycle-seam move (ADR-0047 D3, #5317); `qaBounce` covers the FAIL/defer exits. */
export interface SeamMoveInput {
  issue: number;
  to: string;
  evidence?: Record<string, string>;
  reason?: string;
  rationale?: string;
  actor: string;
}

/** Outcome of one seam move: accepted, or the refusal `code` (`parked:<arm>` carries `counts`). */
export type SeamMoveResult = { ok: true } | { ok: false; code: string; counts?: readonly CapCount[] };

export interface PlumbingPorts {
  /** The lifecycle seam's `advance`, in-process: the ONLY state-label writer. */
  advance(input: SeamMoveInput): Promise<SeamMoveResult>;
  /** A QA FAIL / defer exit off `needs-qa`: the seam picks the target from one live PR read. */
  qaBounce(input: QaBounceInput): Promise<QaBounceResult>;
  /**
   * Whether the PR's comment history (the deep-qa-fails ledger) is readable. Optional: absent = no preflight.
   * Read BEFORE any T4 FAIL side effect so an unreadable read refuses with nothing posted (ADR-0047 D6).
   */
  prBodiesReadable?(pr: number): Promise<boolean>;
  /** `gh <args>` (no leading `gh`). */
  gh(args: string[]): Promise<CmdResult>;
  /** `git <args>` (no leading `git`), run in the process cwd. */
  git(args: string[]): Promise<CmdResult>;
  /** GET against the orchestrator API; null when unreachable. */
  http(path: string): Promise<HttpResult | null>;
  /** The engine's fact fetchers (gh/git in production, fixtures in tests). */
  fetchers: QaVerdictFetchers;
  /** Run one engine phase in-process. */
  phase(phase: QaVerdictPhase, input: unknown): Promise<Record<string, unknown>>;
}

/** Value of `--name <value>`, or undefined. */
export function flagValue(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 || i === argv.length - 1 ? undefined : (argv[i + 1] as string);
}

export function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

/** A bad invocation: exit 2 with the engine's `schema-validation-failed` envelope. */
export class UsageError extends HydraError {
  /** The zod issues of a malformed phase input, when the failure came from a schema. */
  readonly issues: readonly unknown[] | undefined;
  constructor(message: string, issues?: readonly unknown[]) {
    super("schema-validation-failed", message);
    this.issues = issues;
  }
}

/** Positive integer from `--name`, undefined when absent; throws on a malformed value. */
export function intFlag(argv: readonly string[], name: string): number | undefined {
  const raw = flagValue(argv, name);
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1) {
    throw new UsageError(`${name} must be a positive integer (got '${raw}')`);
  }
  return Number(raw);
}

/** Build the in-process phase runner over a fetcher set. */
export function phaseRunner(fetchers: QaVerdictFetchers): PlumbingPorts["phase"] {
  return async (phase, input) => {
    // The in-process path validates exactly as the CLI path does (one parse home).
    const parsed = parseQaVerdictInput(phase, input);
    if ("issues" in parsed) {
      throw new UsageError(`invalid '${phase}' phase input`, parsed.issues);
    }
    // Spread: an interface-based result has no implicit index signature (flips to the typed map in #5790).
    return { ...(await runQaVerdictPhase(phase, parsed.data, fetchers)) };
  };
}

/**
 * Map one in-process seam `advance` to a SeamMoveResult, never throwing (STD-VERIFY-NEVER-THROW): a seam
 * crash becomes the `crashed` refusal, as the retired subprocess exit did, so the route's refusal/defer path runs.
 */
export async function guardedSeamMove(
  run: () => Promise<{ ok: true } | { ok: false; code: string; counts?: readonly CapCount[] }>,
): Promise<SeamMoveResult> {
  try {
    const res = await run();
    if (res.ok === true) return { ok: true };
    return res.counts !== undefined ? { ok: false, code: res.code, counts: res.counts } : { ok: false, code: res.code };
  } catch (err) {
    console.error("[hydra-qa] WARN: lifecycle advance crashed:", err);
    return { ok: false, code: "crashed" };
  }
}

/** The production ports: GitHub CLI Adapter + git seam + global fetch. */
export async function createProductionPorts(repo: string, apiBase: string): Promise<PlumbingPorts> {
  const { ghExec } = await import("../../src/github/gh.ts");
  const { gitExec } = await import("../../src/github/git.ts");
  const { createGhQaVerdictFetchers } = await import("../../src/qa/fetchers.ts");
  const fetchers = createGhQaVerdictFetchers(repo);
  const toCmd = (r: { ok: boolean; data?: { stdout: string }; stderr?: string }): CmdResult =>
    r.ok ? { ok: true, stdout: (r.data as { stdout: string }).stdout } : { ok: false, stderr: r.stderr ?? "" };
  const { advance, qaBounce, defaultSeamDeps } = await import("../../src/lifecycle/index.ts");
  const seamDeps = defaultSeamDeps();
  return {
    advance: (input) => guardedSeamMove(() => advance(input, seamDeps)),
    qaBounce: (input) => qaBounce(input, seamDeps),
    prBodiesReadable: async (pr) => (await seamDeps.fetch.prBodies(pr)).ok,
    async gh(args) {
      return toCmd(await ghExec(args));
    },
    async git(args) {
      return toCmd(await gitExec(args));
    },
    async http(path) {
      try {
        const res = await fetch(`${apiBase}${path}`, { signal: AbortSignal.timeout(5000) });
        return { status: res.status, body: await res.text() };
      } catch (err) {
        console.error(`[qa-plumbing] GET ${path} unreachable:`, err);
        return null;
      }
    },
    fetchers,
    phase: phaseRunner(fetchers),
  };
}

/** True when the module is the process entrypoint — typed re-export of the single implementation in scripts/lib/entrypoint.mjs. */
export const isEntrypoint: (metaUrl: string) => boolean = rawIsEntrypoint;

/**
 * Run `body` as a CLI: print its JSON result on stdout and exit once stdout
 * drains (a lazily opened ioredis handle must never hold the process).
 * Exit 0 = a result was produced, 1 = none could be, 2 = usage.
 */
export async function runCli(name: string, body: () => Promise<unknown>): Promise<void> {
  let code = 0;
  try {
    const result = await body();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(JSON.stringify({ code: err.code, issues: err.issues ?? [{ message: err.message }] }));
      code = 2;
    } else {
      console.error(`[${name}] failed, no result produced:`, err);
      code = 1;
    }
  }
  process.stdout.write("", () => process.exit(code));
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Parse JSON without throwing; undefined for an unparseable payload. */
export function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* intentional: callers treat an unparseable payload as an absent fact */
    return undefined;
  }
}
