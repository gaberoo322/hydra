/**
 * scripts/usage-quota-artifact.ts — the data side of the Hydra Usage against quota page.
 *
 * The page answers two questions on a phone: how much of the weekly quota is used, and
 * what burns it. It replaces the usage half of the dashboard's cost panel
 * (ADR-0049 Decision 4, slice 2); the efficiency half (cost per merged PR, by outcome)
 * is dropped and gets no page.
 *
 *   build [--out <data.json>]
 *     Makes exactly four reads, GET /api/metrics/cost, GET /api/metrics/cost-by-class
 *     (no `date` query, so the trailing-24h transcript arm), GET /api/now/cost-burn and
 *     GET /api/outcomes/quota (base URL from HYDRA_API_URL, default the local service).
 *     Writes the data file (to a fresh temp directory unless --out names one) and prints
 *     {artifactUrl, datasetId, dataFile, summary} as JSON. One failed read nulls its own
 *     section and is recorded in the `sources` section; the build still exits 0. When
 *     every read fails, it throws UsageQuotaReadError (exit non-zero) and writes nothing,
 *     so the published page stays as it was.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset once the data file
 *     is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice and
 *     prints the channel's result as JSON. A delivery problem is in the printed
 *     result, never a non-zero exit.
 *
 * Two meters, never blended: the class rows are all sessions over the trailing 24 hours
 * (cost-by-class); the skill rows are tokens reported by dispatched subagents for the
 * current UTC day (/metrics/cost), a partial meter. Each section carries its own total,
 * window label and source, and no share is computed across them. The quota figure is the
 * route's latest reading or null, never zero.
 *
 * Derived fields, every one a copy or a reshape of a response field: the quota `percentUsed`
 * and `headroomPercent` (the last point of each series, null when uncalibrated or empty),
 * `quotaAt` (that point's time), the class rows' `sharePct` (fraction to percent, done by
 * `collectCostByClass`) with zero-token classes dropped, and the Notice `summary` (the
 * first row of the already-ranked class list is its "top class"). The script computes no
 * projection, no pace verdict and no threshold colour; the page carries the words.
 *
 * The page's committed source is config/orchestrator/usage-quota-artifact/index.html;
 * its address and dataset id are in config/orchestrator/usage-quota-artifact/artifact.json.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HydraError, InvalidArgumentError } from "../src/errors.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { CostResponseSchema } from "../src/schemas/metrics.ts";
import { CostBurnResponseSchema } from "../src/schemas/now-page.ts";
import { QuotaTrendResponseSchema } from "../src/schemas/outcomes-page.ts";
import { ARTIFACT_NOTICE_KIND, blobDatasetPatch, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";
import { collectCostByClass } from "./ops-collect-logic.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const USAGE_QUOTA_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "usage-quota-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-usage-quota-data.json";

/** The dataset id the page's calcs read; the operator records it in artifact.json when publishing the page. */
export const DATASET_ID = "usage-quota";

/** The four routes `build` reads, relative to the orchestrator's base URL. No route carries a query. */
export const ROUTES = {
  cost: "/api/metrics/cost",
  costByClass: "/api/metrics/cost-by-class",
  costBurn: "/api/now/cost-burn",
  quota: "/api/outcomes/quota",
} as const;
export type RouteKey = keyof typeof ROUTES;

/** Every read failed, so there is nothing to say and the page is left as it was. */
export class UsageQuotaReadError extends HydraError {
  constructor(message: string) {
    super("usage-quota-read-failed", message);
  }
}

/** The outcome of one route read: its parsed body, or the failure code. */
export interface SourceRead<T> {
  ok: boolean;
  /** The parsed body; null exactly when `ok` is false. */
  body: T | null;
  generatedAt: string | null;
  /** Failure code and reason; null exactly when `ok` is true. */
  code: string | null;
  reason: string | null;
}

const good = <T>(body: T, generatedAt: string | null): SourceRead<T> => ({ ok: true, body, generatedAt, code: null, reason: null });
const bad = <T>(code: string, reason: string): SourceRead<T> => ({ ok: false, body: null, generatedAt: null, code, reason });

export interface UsageQuotaReads {
  cost: SourceRead<ReturnType<typeof CostResponseSchema.parse>>;
  costByClass: SourceRead<{ summary: Extract<ReturnType<typeof collectCostByClass>, { ok: true }>["data"] }>;
  costBurn: SourceRead<ReturnType<typeof CostBurnResponseSchema.parse>>;
  quota: SourceRead<ReturnType<typeof QuotaTrendResponseSchema.parse>>;
}

type Cell = string | number | boolean | null;

export interface UsageQuotaDataFile {
  sections: {
    summary: [Record<string, Cell>];
    classes: Array<{ class: string; tokens: number; sharePct: number; topSkills: string }>;
    skills: Array<{ skill: string; tokens: number; pct: number }>;
    sources: Array<{ route: string; ok: boolean; generatedAt: string | null; code: string | null }>;
  };
  meta: Array<{ label: string; value: string; type?: "code"; lang?: string }>;
}

const lastPoint = (points: Array<{ t: string; v: number }>): { t: string; v: number } | null => (points.length ? points[points.length - 1] : null);

/** Build the page's data file from the four reads. Pure; a failed read leaves its rows empty and its summary fields null. */
export function buildUsageQuotaDataset(reads: UsageQuotaReads, scriptText: string, builtAt: string): UsageQuotaDataFile {
  const quota = reads.quota.body;
  const percent = quota && quota.calibrated ? lastPoint(quota.percentBurned.points) : null;
  const headroom = quota && quota.calibrated ? lastPoint(quota.headroom.points) : null;
  const burn = reads.costBurn.body;
  const byClass = reads.costByClass.body?.summary ?? null;
  const cost = reads.cost.body;
  const generatedAt = (r: SourceRead<unknown>): string | null => (r.ok ? r.generatedAt : null);
  return {
    sections: {
      summary: [
        {
          builtAt,
          quotaRead: quota !== null,
          quotaCalibrated: quota ? quota.calibrated : null,
          quotaWindowDays: quota ? quota.windowDays : null,
          quotaPercentUsed: percent ? percent.v : null,
          quotaHeadroomPercent: headroom ? headroom.v : null,
          quotaAt: percent ? percent.t : null,
          quotaGeneratedAt: generatedAt(reads.quota),
          burnRead: burn !== null,
          tokensPerHour5h: burn ? burn.tokensPerHour5h : null,
          tokensPerHour24h: burn ? burn.tokensPerHour24h : null,
          burnGeneratedAt: generatedAt(reads.costBurn),
          classesRead: byClass !== null,
          classesTotalTokens: byClass ? byClass.totalTokens : null,
          classesWindow: byClass ? (typeof byClass.window === "string" ? byClass.window : null) : null,
          classesSource: byClass ? byClass.source : null,
          classesGeneratedAt: generatedAt(reads.costByClass),
          skillsRead: cost !== null,
          skillsTotalTokens: cost ? cost.tokens : null,
          skillsDate: cost ? cost.date : null,
          skillsGeneratedAt: generatedAt(reads.cost),
        },
      ],
      classes: (byClass?.classes ?? []).filter((c) => c.tokens > 0).map((c) => ({ class: c.class, tokens: c.tokens, sharePct: c.sharePct, topSkills: c.topSkills.join(", ") })),
      skills: (cost?.bySkill ?? []).map((s) => ({ skill: s.skill, tokens: s.tokens, pct: s.pct })),
      sources: (Object.keys(ROUTES) as RouteKey[]).map((key) => {
        const r = reads[key];
        return { route: ROUTES[key], ok: r.ok, generatedAt: generatedAt(r), code: r.code };
      }),
    },
    meta: [
      { label: "scripts/usage-quota-artifact.ts", value: scriptText, type: "code", lang: "typescript" },
      { label: "Input", value: Object.values(ROUTES).map((p) => `GET ${p}`).join(", ") },
      { label: "Built at", value: builtAt },
    ],
  };
}

const compact = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));

/** One line for the Notice: weekly quota used (or the uncalibrated state), 24h tokens and the top class. */
export function summaryLine(data: UsageQuotaDataFile): string {
  const s = data.sections.summary[0];
  let quota: string;
  if (s.quotaRead === false) quota = "weekly quota unread";
  else if (s.quotaPercentUsed === null) quota = "weekly quota has no verified reading";
  else quota = `weekly quota ${s.quotaPercentUsed}% used`;
  const top = data.sections.classes[0];
  const tokens = s.classesTotalTokens === null ? "24h tokens unread" : `${compact(Number(s.classesTotalTokens))} tokens in 24h${top ? `, top class ${top.class}` : ""}`;
  return `${quota}, ${tokens}`;
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  return blobDatasetPatch(blobUrl, now, { dataFileName: DATA_FILE_NAME, updatedBy: "/hydra-digest" });
}

/** Read and check the Usage against quota artifact config. */
export function readConfig(path: string = USAGE_QUOTA_ARTIFACT_CONFIG): ArtifactConfig {
  return readArtifactConfig(path);
}

/** One HTTP answer: the status code and the body text. */
export interface HttpAnswer {
  status: number;
  body: string;
}

/** The live reads `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface UsageQuotaDeps {
  fetchJson: (url: string) => Promise<HttpAnswer>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export const READ_TIMEOUT_MS = 60_000;

export const liveDeps: UsageQuotaDeps = {
  fetchJson: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

/** Fetch one route and return its parsed JSON, or the failure. Never throws. */
async function readJson(baseUrl: string, path: string, deps: UsageQuotaDeps): Promise<SourceRead<unknown>> {
  const url = baseUrl.replace(/\/+$/, "") + path;
  let answer: HttpAnswer;
  try {
    answer = await deps.fetchJson(url);
  } catch (err) {
    /* intentional: a failed read is data, not an exception (INV-6) */
    return bad("unreachable", `${url} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (answer.status !== 200) return bad(`http-${answer.status}`, `${url} answered ${answer.status}`);
  try {
    return good<unknown>(JSON.parse(answer.body), null);
  } catch (err) {
    /* intentional: a failed read is data, not an exception (INV-6) */
    return bad("not-json", `${url} did not answer JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseWith<T extends { generatedAt: string }>(
  raw: SourceRead<unknown>,
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { message: string } } },
): SourceRead<T> {
  if (!raw.ok) return bad(raw.code ?? "unknown", raw.reason ?? "");
  const parsed = schema.safeParse(raw.body);
  if (!parsed.success || !parsed.data) return bad("schema-mismatch", parsed.error?.message ?? "body did not match the route's schema");
  return good(parsed.data, parsed.data.generatedAt);
}

/** Read all four routes. Never throws: each read's outcome is in its own slot. */
export async function readAll(baseUrl: string, deps: UsageQuotaDeps): Promise<UsageQuotaReads> {
  let settled: Array<SourceRead<unknown>>;
  try {
    settled = await Promise.all([
      readJson(baseUrl, ROUTES.cost, deps),
      readJson(baseUrl, ROUTES.costByClass, deps),
      readJson(baseUrl, ROUTES.costBurn, deps),
      readJson(baseUrl, ROUTES.quota, deps),
    ]);
  } catch (err) {
    // readJson returns its failures, so this is an injected dep misbehaving: every read fails loudly, none throws.
    const reason = `a read threw past its guard: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[usage-quota-artifact] ${reason}`);
    settled = [bad("unexpected", reason), bad("unexpected", reason), bad("unexpected", reason), bad("unexpected", reason)];
  }
  const [cost, byClass, burn, quota] = settled;
  let costByClass: UsageQuotaReads["costByClass"];
  if (!byClass.ok) costByClass = bad(byClass.code ?? "unknown", byClass.reason ?? "");
  else {
    const summary = collectCostByClass(byClass.body);
    const at = (byClass.body as { generatedAt?: unknown } | null)?.generatedAt;
    costByClass = "data" in summary ? good({ summary: summary.data }, typeof at === "string" ? at : null) : bad("schema-mismatch", String(summary.reason));
  }
  return {
    cost: parseWith(cost, CostResponseSchema),
    costByClass,
    costBurn: parseWith(burn, CostBurnResponseSchema),
    quota: parseWith(quota, QuotaTrendResponseSchema),
  };
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/usage-quota-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/usage-quota-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/usage-quota-artifact.ts notify [--summary <one line>]",
].join("\n");

/** Run one CLI mode and return what it prints. */
export async function main(
  argv: string[],
  deps: UsageQuotaDeps = liveDeps,
  configPath: string = USAGE_QUOTA_ARTIFACT_CONFIG,
  now: () => Date = () => new Date(),
): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = readConfig(configPath);
    const reads = await readAll(process.env.HYDRA_API_URL ?? "http://localhost:4000", deps);
    const failures = (Object.keys(ROUTES) as RouteKey[]).flatMap((k) => {
      const r = reads[k];
      return r.ok ? [] : [`${ROUTES[k]}: ${r.reason}`];
    });
    if (failures.length === Object.keys(ROUTES).length) throw new UsageQuotaReadError(`every read failed; ${failures.join("; ")}`);
    const data = buildUsageQuotaDataset(reads, readFileSync(fileURLToPath(import.meta.url), "utf8"), now().toISOString());
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-usage-quota-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(data, null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: summaryLine(data) };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], now());
  }
  if (mode === "notify") {
    const cfg = readConfig(configPath);
    const payload: Record<string, unknown> = { name: "Hydra usage against quota", url: cfg.artifactUrl };
    if (values.summary) payload.summary = values.summary;
    return { kind: ARTIFACT_NOTICE_KIND, result: await deps.notify(ARTIFACT_NOTICE_KIND, payload) };
  }
  throw new InvalidArgumentError(`unknown mode ${JSON.stringify(mode ?? "")}\n${USAGE}`);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
    .finally(() => closeRedisConnections());
}
