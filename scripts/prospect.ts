/**
 * scripts/prospect.ts: operator-invoked Prospecting entry point (#5879).
 *
 *   npx tsx scripts/prospect.ts [--seed <text>]... [--post]
 *   npx tsx scripts/prospect.ts --assess "<pitch>" --revenue-model "<model>"
 *
 * Dry-run by default: prints the Slate and writes nothing to GitHub. With --post it files
 * exactly one `prospect-slate` issue. Exit codes: 0 ok, 1 refused or failed.
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { HydraError, InvalidArgumentError } from "../src/errors.ts";
import { ghExec } from "../src/github/gh.ts";
import { isGhFailure } from "../src/github/exec.ts";
import { isIssueReadFailure, listIssuesByLabel, resolveGithubRepo } from "../src/github/issues.ts";
import { logger } from "../src/logger.ts";
import {
  assess,
  createClaudeResearcher,
  decodeSlateNames,
  renderAssessment,
  renderSlate,
  scout,
  type Brief,
  type ClaudeResearcher,
} from "../src/prospecting/index.ts";

export const SLATE_LABEL = "prospect-slate";
/** Exempts the Slate issue from the lifecycle zero-state backstop (isZeroStateExempt). */
export const KEEP_OPEN_LABEL = "keep-open";

/** The two GitHub operations the script performs, injectable so tests never reach gh. */
export interface GhPort {
  exec: typeof ghExec;
  listByLabel: typeof listIssuesByLabel;
}

export interface ProspectDeps {
  gh: GhPort;
  createResearcher: () => ClaudeResearcher;
  now: () => Date;
  out: (text: string) => void;
  repo?: string;
}

export function defaultDeps(): ProspectDeps {
  return {
    gh: { exec: ghExec, listByLabel: listIssuesByLabel },
    createResearcher: () => createClaudeResearcher(),
    now: () => new Date(),
    out: (text) => {
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    },
  };
}

interface Flags {
  seeds: string[];
  post: boolean;
  assess: string | null;
  revenueModel: string | null;
}

function parseFlags(argv: string[]): Flags {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        seed: { type: "string", multiple: true },
        post: { type: "boolean" },
        assess: { type: "string" },
        "revenue-model": { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    throw new InvalidArgumentError(`bad arguments: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    seeds: values.seed ?? [],
    post: values.post === true,
    assess: values.assess ?? null,
    revenueModel: values["revenue-model"] ?? null,
  };
}

/** Prospect names from every open and closed `prospect-slate` issue. Throws before any research. */
async function earlierNames(deps: ProspectDeps): Promise<string[]> {
  const res = await deps.gh.listByLabel(SLATE_LABEL, { state: "all", limit: 100, repo: deps.repo });
  if (isIssueReadFailure(res)) {
    throw new HydraError(res.code, `could not read earlier ${SLATE_LABEL} issues (${res.code})`);
  }
  const names = new Set<string>();
  for (const row of res.rows) {
    const found = decodeSlateNames(row.body);
    if (found.length === 0) logger.info({ issue: row.number }, "[prospect] earlier slate has no names marker");
    for (const n of found) names.add(n);
  }
  return [...names];
}

async function postSlate(deps: ProspectDeps, title: string, body: string): Promise<string> {
  const repo = resolveGithubRepo(deps.repo);
  const label = await deps.gh.exec([
    "label", "create", SLATE_LABEL, "--force", "--repo", repo,
    "--description", "Prospecting Slate of candidate next-Target businesses",
  ]);
  if (isGhFailure(label)) throw new HydraError(label.code, `gh label create failed (${label.code})`);
  const created = await deps.gh.exec([
    "issue", "create", "--repo", repo, "--title", title, "--body", body,
    "--label", SLATE_LABEL, "--label", KEEP_OPEN_LABEL,
  ]);
  if (isGhFailure(created)) throw new HydraError(created.code, `gh issue create failed (${created.code})`);
  return created.data.stdout.trim();
}

function reportDiagnostics(researcher: ClaudeResearcher): void {
  for (const d of researcher.diagnostics) {
    logger.warn({ call: d.call, code: d.code, detail: d.detail }, "[prospect] researcher diagnostic");
  }
}

async function runAssess(flags: Flags, deps: ProspectDeps): Promise<number> {
  if (!flags.revenueModel) {
    throw new InvalidArgumentError('--assess requires --revenue-model "<model>" (the revenue model is never defaulted)');
  }
  const researcher = deps.createResearcher();
  try {
    const prospect = { name: flags.assess as string, revenueModel: flags.revenueModel, description: flags.assess as string };
    const a = await assess(prospect, researcher, { now: deps.now() });
    reportDiagnostics(researcher);
    deps.out(renderAssessment(a));
    return 0;
  } finally {
    await researcher.close();
  }
}

async function runScout(flags: Flags, deps: ProspectDeps): Promise<number> {
  const exclude = await earlierNames(deps);
  const brief: Brief = { seeds: flags.seeds, exclude };
  const researcher = deps.createResearcher();
  try {
    const now = deps.now();
    const slate = await scout(brief, researcher, { now });
    reportDiagnostics(researcher);
    const date = now.toISOString().slice(0, 10);
    const body = renderSlate(slate, { date, brief });
    deps.out(body);
    if (slate.full.length + slate.rows.length === 0) {
      logger.error(
        { diagnostics: researcher.diagnostics.length, budgetExhausted: slate.budgetExhausted },
        "[prospect] the Slate has no Prospects; refusing to post it",
      );
      return 1;
    }
    if (flags.post) {
      const url = await postSlate(deps, `Prospect Slate ${date}`, body);
      deps.out(`Posted: ${url}`);
    }
    return 0;
  } finally {
    await researcher.close();
  }
}

export async function runProspect(argv: string[], deps: ProspectDeps = defaultDeps()): Promise<number> {
  try {
    const flags = parseFlags(argv);
    return flags.assess !== null ? await runAssess(flags, deps) : await runScout(flags, deps);
  } catch (err) {
    logger.error({ err }, "[prospect] failed");
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runProspect(process.argv.slice(2)).then((code) => {
    // ghExec arms a lazy Redis side-channel; exit explicitly rather than wait on it.
    process.exit(code);
  });
}
