/**
 * scripts/attention-artifact.ts — the data side of the Hydra Attention feed page.
 *
 * The page lists what needs the operator, in drain order, with each row's
 * recommended action. It replaces the dashboard's Attention feed view for a reader
 * on a phone (ADR-0049 Decision 4, slice 2).
 *
 *   build [--out <data.json>]
 *     Reads GET /api/attention/feed (base URL from HYDRA_API_URL, default the local
 *     service), writes the data file (to a fresh temp directory unless --out names
 *     one) and prints {artifactUrl, datasetId, dataFile} as JSON. An unreachable
 *     service, a non-200 answer or a body that fails the response schema exits
 *     non-zero and writes nothing, so the published page stays as it was.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset once the data file
 *     is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice
 *     and prints the channel's result as JSON. A delivery problem is in the printed
 *     result, never a non-zero exit.
 *
 * Every value in the data file is copied or reshaped from a response field. Rows
 * keep the route's order (each with its 1-based position); the script holds no
 * action table, bucket list or label map. The page is refreshed only when the
 * playbook step runs, so the data file carries the response's `generatedAt`.
 *
 * The page's committed source is config/orchestrator/attention-artifact/index.html;
 * its address and dataset id are in config/orchestrator/attention-artifact/artifact.json.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HydraError, InvalidArgumentError } from "../src/errors.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { logger } from "../src/logger.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { AttentionFeedResponseSchema, type AttentionFeedResponse } from "../src/schemas/attention.ts";
import { ARTIFACT_NOTICE_KIND, blobDatasetPatch, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ATTENTION_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "attention-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-attention-data.json";

/** The feed route, relative to the orchestrator's base URL. */
export const FEED_PATH = "/api/attention/feed";

/** The feed read failed: service unreachable, non-200 answer, or a body that fails the schema. */
export class AttentionFeedReadError extends HydraError {
  constructor(message: string) {
    super("attention-feed-read-failed", message);
  }
}

export interface AttentionDataFile {
  sections: {
    summary: [{ generatedAt: string; sourcesOk: boolean; scanned: number; itemCount: number }];
    items: Array<{
      position: number;
      id: string;
      bucket: string;
      rank: number;
      signal: string;
      title: string;
      url: string;
      thresholdLabel: string;
      crossedAt: string;
      detail: string | null;
      actionLabel: string;
      actionCommand: string | null;
      consequence: string;
      rationale: string;
      alternatives: string;
    }>;
    buckets: Array<{ rank: number; bucket: string; wired: boolean; count: number; scanned: number; sourcesOk: boolean; sourceErrors: string }>;
  };
  meta: Array<{ label: string; value: string }>;
}

type FeedItem = AttentionFeedResponse["items"][number];
type FeedAction = FeedItem["action"]["recommended"];

/** What a person would run or open for an action, copied from the action's own fields; null when it names none. */
function commandOf(action: FeedAction): string | null {
  if (action.kind === "terminal-skill") return action.command;
  if (action.kind === "in-dashboard") return `${action.method} ${action.route}`;
  if (action.kind === "config-env") return action.file;
  return null;
}

/** The one-line Notice summary: row count and top row title, or all-clear / incomplete when no rows. Pure. */
export function summaryLine(feed: AttentionFeedResponse): string {
  if (feed.items.length === 0) return feed.sourcesOk ? "Nothing needs you" : "Nothing found, but a source failed: the feed is incomplete";
  const n = feed.items.length;
  return `${n} ${n === 1 ? "item needs" : "items need"} you, top: ${feed.items[0].title}`;
}

/** Build the page's data file from one feed response. Pure; keeps the response's order. */
export function buildAttentionDataset(feed: AttentionFeedResponse): AttentionDataFile {
  return {
    sections: {
      summary: [{ generatedAt: feed.generatedAt, sourcesOk: feed.sourcesOk, scanned: feed.scanned, itemCount: feed.items.length }],
      items: feed.items.map((item, i) => ({
        position: i + 1,
        id: item.id,
        bucket: item.bucket,
        rank: item.rank,
        signal: item.signal,
        title: item.title,
        url: item.url,
        thresholdLabel: item.thresholdLabel,
        crossedAt: item.crossedAt,
        detail: item.detail ?? null,
        actionLabel: item.action.recommended.label,
        actionCommand: commandOf(item.action.recommended),
        consequence: item.action.recommended.consequence,
        rationale: item.action.rationale,
        alternatives: (item.action.alternatives as readonly FeedAction[]).map((a) => a.label).join(" · "),
      })),
      buckets: feed.buckets.map((b) => ({
        rank: b.rank,
        bucket: b.bucket,
        wired: b.wired,
        count: b.count,
        scanned: b.scanned,
        sourcesOk: b.sourcesOk,
        sourceErrors: b.sourceErrors.join("; "),
      })),
    },
    meta: [
      { label: "Source", value: `GET ${FEED_PATH}` },
      { label: "Collected at", value: feed.generatedAt },
    ],
  };
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  return blobDatasetPatch(blobUrl, now, { dataFileName: DATA_FILE_NAME, updatedBy: "/hydra-review" });
}

/** Read and check the Attention artifact config. */
export function readConfig(path: string = ATTENTION_ARTIFACT_CONFIG): ArtifactConfig {
  return readArtifactConfig(path);
}

/** One HTTP answer: the status code and the body text. */
export interface FeedAnswer {
  status: number;
  body: string;
}

/** The live read `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface AttentionDeps {
  fetchFeed: (url: string) => Promise<FeedAnswer>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export const liveDeps: AttentionDeps = {
  fetchFeed: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: await res.text() };
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

/** Read and validate the feed. Throws AttentionFeedReadError on any failed read. */
export async function readFeed(baseUrl: string, deps: AttentionDeps): Promise<AttentionFeedResponse> {
  const url = baseUrl.replace(/\/+$/, "") + FEED_PATH;
  let answer: FeedAnswer;
  try {
    answer = await deps.fetchFeed(url);
  } catch (err) {
    throw new AttentionFeedReadError(`${url} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (answer.status !== 200) throw new AttentionFeedReadError(`${url} answered ${answer.status}`);
  let json: unknown;
  try {
    json = JSON.parse(answer.body);
  } catch (err) {
    throw new AttentionFeedReadError(`${url} did not answer JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = AttentionFeedResponseSchema.safeParse(json);
  if (!parsed.success) throw new AttentionFeedReadError(`${url} answered a body that fails the feed schema: ${parsed.error.message}`);
  return parsed.data;
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/attention-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/attention-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/attention-artifact.ts notify [--summary <one line>]",
].join("\n");

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: AttentionDeps = liveDeps, configPath: string = ATTENTION_ARTIFACT_CONFIG): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = readConfig(configPath);
    const feed = await readFeed(process.env.HYDRA_API_URL ?? "http://localhost:4000", deps);
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-attention-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(buildAttentionDataset(feed), null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: summaryLine(feed) };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], new Date());
  }
  if (mode === "notify") {
    const cfg = readConfig(configPath);
    const payload: Record<string, unknown> = { name: "Hydra attention feed", url: cfg.artifactUrl };
    if (values.summary) payload.summary = values.summary;
    try {
      return { kind: ARTIFACT_NOTICE_KIND, result: await deps.notify(ARTIFACT_NOTICE_KIND, payload) };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn({ err: error, kind: ARTIFACT_NOTICE_KIND }, "attention-artifact: notice delivery failed");
      return { kind: ARTIFACT_NOTICE_KIND, result: { delivered: false, error } };
    }
  }
  throw new InvalidArgumentError(`unknown mode ${JSON.stringify(mode ?? "")}\n${USAGE}`);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
    .finally(() => closeRedisConnections());
}
