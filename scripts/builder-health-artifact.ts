/**
 * scripts/builder-health-artifact.ts — the data side of the Hydra Builder Health page.
 *
 * The page shows review rounds and operator rescues per merged PR (each drawn from
 * its recorded baseline to the current window), first-pass QA yield, the autonomy
 * rate, yield per dispatch class, the stagnation states and the per-PR rescue list.
 * It replaces the dashboard's Builder health view for a reader on a phone
 * (ADR-0049 Decision 4, slice 2).
 *
 *   build [--out <data.json>]
 *     Makes exactly two reads, GET /api/builder-health and GET
 *     /api/autopilot/class-stats (base URL from HYDRA_API_URL, default the local
 *     service), with no window query so every metric uses the route's own PR cap and
 *     look-back (the ones the recorded baselines were measured with). Writes the
 *     data file (to a fresh temp directory unless --out names one) and prints
 *     {artifactUrl, datasetId, dataFile, summary} as JSON. All-null slots, an empty
 *     class list and a degraded board are valid answers and still build; an
 *     unreachable service, a non-200 answer or a body that is not the route's body
 *     exits non-zero and writes nothing, so the published page stays as it was.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset once the data file
 *     is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice and
 *     prints the channel's result as JSON. A delivery problem is in the printed
 *     result, never a non-zero exit.
 *
 * Values are the routes'. "Over time" is two dated points per metric: the current
 * window and the recorded baseline, nothing in between, no history kept. Derived
 * fields, every one a unit conversion or a rename: class `mergeRatePct` (fraction to
 * percent), class cost and cost per merge in dollars (usage unit micros to dollars),
 * the class board's `windowHours` (ms to hours) and `computedAt` (epoch ms to ISO),
 * the expensive-class threshold in dollars, and the autonomy row's `population`
 * (PRs judged) and `total` (autonomous PRs). Unknown is null, never zero: a null
 * slot keeps its metric row with every figure null, and a degraded class board
 * nulls every class figure and verdict while keeping the class names. The script
 * carries values; the page carries the words.
 *
 * The page's committed source is config/orchestrator/builder-health-artifact/index.html;
 * its address and dataset id are in config/orchestrator/builder-health-artifact/artifact.json.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { BuilderHealthScorecard } from "../src/aggregators/builder-health.ts";
import type { ClassScoreboard, ClassStat } from "../src/autopilot/class-stats-math.ts";
import { HydraError, InvalidArgumentError } from "../src/errors.ts";
import { DEFAULT_GITHUB_REPO } from "../src/github/repo-handle.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { ARTIFACT_NOTICE_KIND, blobDatasetPatch, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BUILDER_HEALTH_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "builder-health-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-builder-health-data.json";

/** The dataset id the page's calcs read; the operator records it in artifact.json when publishing the page. */
export const DATASET_ID = "builder-health";

/** The two routes `build` reads, relative to the orchestrator's base URL. */
export const SCORECARD_PATH = "/api/builder-health";
export const CLASS_STATS_PATH = "/api/autopilot/class-stats";

/** The scorecard slots the `metrics` section holds, in the page's order. */
export const METRIC_SLOTS = ["reviewRoundsPerMergedPr", "operatorRescuesPerMergedPr", "firstPassQaYield", "autonomyRate"] as const;
export type MetricSlot = (typeof METRIC_SLOTS)[number];

/** The builder-health read failed: service unreachable, non-200 answer, or a body that is not the route's body. */
export class BuilderHealthReadError extends HydraError {
  constructor(message: string) {
    super("builder-health-read-failed", message);
  }
}

type Cell = string | number | boolean | null;

export interface MetricRow {
  metric: MetricSlot;
  current: number | null;
  currentAt: string | null;
  baselineValue: number | null;
  baselineCoveredFrom: string | null;
  baselineCoveredTo: string | null;
  baselineSource: string | null;
  baselineMethod: string | null;
  population: number | null;
  total: number | null;
  mergedPrs: number | null;
  unreadable: number | null;
  unreviewed: number | null;
  prCap: number | null;
  lookbackDays: number | null;
}

export interface BuilderHealthDataFile {
  sections: {
    summary: [Record<string, Cell>];
    metrics: MetricRow[];
    rescue_kinds: Array<{ kind: string; count: number }>;
    classes: Array<{
      class: string;
      role: string;
      dispatches: number | null;
      merged: number | null;
      mergeRatePct: number | null;
      costUsd: number | null;
      costPerMergeUsd: number | null;
      beta: number | null;
      betaSuspect: boolean | null;
      verdict: string | null;
    }>;
    stagnation: Array<{ signal: string; realm: string; state: string; current: number | null; baseline: number | null; sustainedCycles: number }>;
    prs: Array<{ pr: number; autonomous: boolean; reason: string; url: string }>;
  };
  meta: Array<{ label: string; value: string; type?: "code"; lang?: string }>;
}

const toUsd = (micros: number | null): number | null => (micros === null || micros === undefined ? null : micros / 1_000_000);
const orNull = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);

/** The metric row for one slot; every figure null when the slot is. */
function metricRow(slot: MetricSlot, card: BuilderHealthScorecard): MetricRow {
  const row: MetricRow = {
    metric: slot,
    current: null,
    currentAt: null,
    baselineValue: null,
    baselineCoveredFrom: null,
    baselineCoveredTo: null,
    baselineSource: null,
    baselineMethod: null,
    population: null,
    total: null,
    mergedPrs: null,
    unreadable: null,
    unreviewed: null,
    prCap: null,
    lookbackDays: null,
  };
  const echo = (b: { value: number | null; source: string; method?: string | null; coveredFrom?: string | null; coveredTo?: string | null } | null) => {
    if (!b) return;
    row.baselineValue = b.value;
    row.baselineCoveredFrom = orNull(b.coveredFrom);
    row.baselineCoveredTo = orNull(b.coveredTo);
    row.baselineSource = b.source;
    row.baselineMethod = orNull(b.method);
  };
  if (slot === "reviewRoundsPerMergedPr" && card.reviewRoundsPerMergedPr) {
    const m = card.reviewRoundsPerMergedPr;
    Object.assign(row, {
      current: m.mean, currentAt: card.generatedAt, population: m.population, total: m.total, mergedPrs: m.mergedPrs,
      unreadable: m.unreadable, unreviewed: m.unreviewed, prCap: m.window, lookbackDays: m.windowDays,
    });
    echo(m.baseline);
  } else if (slot === "operatorRescuesPerMergedPr" && card.operatorRescuesPerMergedPr) {
    const m = card.operatorRescuesPerMergedPr;
    Object.assign(row, {
      current: m.mean, currentAt: card.generatedAt, population: m.population, total: m.total, mergedPrs: m.mergedPrs,
      unreadable: m.unreadable, prCap: m.window, lookbackDays: m.windowDays,
    });
    echo(m.baseline);
  } else if (slot === "firstPassQaYield" && card.firstPassQaYield) {
    const m = card.firstPassQaYield;
    Object.assign(row, { current: m.yield, currentAt: card.generatedAt, population: m.population, total: m.firstPass, lookbackDays: m.windowDays });
    echo(m.baseline);
  } else if (slot === "autonomyRate" && card.autonomyRate) {
    const m = card.autonomyRate;
    Object.assign(row, { current: m.rate, currentAt: card.generatedAt, population: m.total, total: m.autonomous, prCap: m.window });
  }
  return row;
}

function classRow(c: ClassStat, degraded: boolean): BuilderHealthDataFile["sections"]["classes"][number] {
  if (degraded) {
    return { class: c.className, role: c.role, dispatches: null, merged: null, mergeRatePct: null, costUsd: null, costPerMergeUsd: null, beta: null, betaSuspect: null, verdict: null };
  }
  return {
    class: c.className,
    role: c.role,
    dispatches: c.dispatches,
    merged: c.mergedCount,
    mergeRatePct: c.mergeRate === null ? null : c.mergeRate * 100,
    costUsd: toUsd(c.costUsdMicros),
    costPerMergeUsd: toUsd(c.costUsdMicrosPerMerge),
    beta: c.beta,
    betaSuspect: c.betaSuspect,
    verdict: c.verdict,
  };
}

/** Build the page's data file from one scorecard and one class board. Pure; keeps both routes' order. */
export function buildBuilderHealthDataset(card: BuilderHealthScorecard, board: ClassScoreboard, scriptText: string): BuilderHealthDataFile {
  const degraded = board.degraded === true;
  const metrics = METRIC_SLOTS.map((slot) => metricRow(slot, card));
  const mergedPrs = metrics.find((m) => m.mergedPrs !== null)?.mergedPrs ?? null;
  const classesAt = new Date(board.computedAt).toISOString();
  return {
    sections: {
      summary: [
        {
          generatedAt: card.generatedAt,
          classesComputedAt: classesAt,
          classesWindowHours: board.windowMs / 3_600_000,
          classesMinSample: board.minSample,
          devWeakMergeRatePct: board.thresholds.devWeakMergeRate * 100,
          producerWeakBeta: board.thresholds.producerWeakBeta,
          devExpensiveCostPerMergeUsd: toUsd(board.thresholds.devExpensiveCostUsdMicrosPerMerge),
          classesDegraded: degraded,
          mergedPrs,
        },
      ],
      metrics,
      rescue_kinds: Object.entries(card.operatorRescuesPerMergedPr?.byKind ?? {}).map(([kind, count]) => ({ kind, count })),
      classes: board.classes.map((c) => classRow(c, degraded)),
      stagnation: Object.entries(card.stagnation?.signals ?? {}).flatMap(([signal, realms]) =>
        Object.entries(realms).flatMap(([realm, r]) =>
          r ? [{ signal, realm, state: r.state as string, current: r.current, baseline: r.baseline, sustainedCycles: r.sustainedCycles }] : [],
        ),
      ),
      prs: (card.autonomyRate?.breakdown ?? []).map((b) => ({
        pr: b.prNumber,
        autonomous: b.autonomous,
        reason: b.reason,
        url: `https://github.com/${DEFAULT_GITHUB_REPO}/pull/${b.prNumber}`,
      })),
    },
    meta: [
      { label: "scripts/builder-health-artifact.ts", value: scriptText, type: "code", lang: "typescript" },
      { label: "Input", value: `GET ${SCORECARD_PATH} and GET ${CLASS_STATS_PATH}` },
      { label: "Collected at", value: card.generatedAt },
    ],
  };
}

const num = (n: number | null): string => (n === null ? "no data" : String(Math.round(n * 100) / 100));

/** One line for the Notice: review rounds and rescues per merged PR, each against its baseline, over the merge volume. */
export function summaryLine(data: BuilderHealthDataFile): string {
  const find = (slot: MetricSlot) => data.sections.metrics.find((m) => m.metric === slot);
  const part = (label: string, m: MetricRow | undefined) =>
    `${label} ${num(m?.current ?? null)} per merged PR (baseline ${num(m?.baselineValue ?? null)})`;
  const volume = data.sections.summary[0].mergedPrs;
  return `${part("review rounds", find("reviewRoundsPerMergedPr"))}, ${part("rescues", find("operatorRescuesPerMergedPr"))}, over ${volume === null ? "no recorded" : volume} merged PRs`;
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  return blobDatasetPatch(blobUrl, now, { dataFileName: DATA_FILE_NAME, updatedBy: "/hydra-digest" });
}

/** Read and check the Builder Health artifact config. */
export function readConfig(path: string = BUILDER_HEALTH_ARTIFACT_CONFIG): ArtifactConfig {
  return readArtifactConfig(path);
}

/** One HTTP answer: the status code and the body text. */
export interface HttpAnswer {
  status: number;
  body: string;
}

/** The live reads `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface BuilderHealthDeps {
  fetchJson: (url: string) => Promise<HttpAnswer>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
}

/** The scorecard read took about 19 s against the live service; the timeout sits well above that. */
export const READ_TIMEOUT_MS = 120_000;

export const liveDeps: BuilderHealthDeps = {
  fetchJson: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

async function readRoute(baseUrl: string, path: string, deps: BuilderHealthDeps): Promise<Record<string, unknown>> {
  const url = baseUrl.replace(/\/+$/, "") + path;
  let answer: HttpAnswer;
  try {
    answer = await deps.fetchJson(url);
  } catch (err) {
    throw new BuilderHealthReadError(`${url} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (answer.status !== 200) throw new BuilderHealthReadError(`${url} answered ${answer.status}`);
  let json: unknown;
  try {
    json = JSON.parse(answer.body);
  } catch (err) {
    throw new BuilderHealthReadError(`${url} did not answer JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new BuilderHealthReadError(`${url} did not answer a JSON object`);
  return json as Record<string, unknown>;
}

/** Read both routes. Throws BuilderHealthReadError unless both answer their own body; no half result. */
export async function readBoth(baseUrl: string, deps: BuilderHealthDeps): Promise<{ card: BuilderHealthScorecard; board: ClassScoreboard }> {
  const [card, stats] = await Promise.all([readRoute(baseUrl, SCORECARD_PATH, deps), readRoute(baseUrl, CLASS_STATS_PATH, deps)]);
  if (typeof card.generatedAt !== "string") throw new BuilderHealthReadError(`${SCORECARD_PATH} answered a body without generatedAt`);
  const board = stats.scoreboard as ClassScoreboard | undefined;
  if (typeof board !== "object" || board === null || !Array.isArray(board.classes)) {
    throw new BuilderHealthReadError(`${CLASS_STATS_PATH} answered a body without scoreboard.classes`);
  }
  return { card: card as unknown as BuilderHealthScorecard, board };
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/builder-health-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/builder-health-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/builder-health-artifact.ts notify [--summary <one line>]",
].join("\n");

/** Run one CLI mode and return what it prints. */
export async function main(
  argv: string[],
  deps: BuilderHealthDeps = liveDeps,
  configPath: string = BUILDER_HEALTH_ARTIFACT_CONFIG,
): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = readConfig(configPath);
    const { card, board } = await readBoth(process.env.HYDRA_API_URL ?? "http://localhost:4000", deps);
    const data = buildBuilderHealthDataset(card, board, readFileSync(fileURLToPath(import.meta.url), "utf8"));
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-builder-health-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(data, null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: summaryLine(data) };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], new Date());
  }
  if (mode === "notify") {
    const cfg = readConfig(configPath);
    const payload: Record<string, unknown> = { name: "Hydra builder health", url: cfg.artifactUrl };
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
