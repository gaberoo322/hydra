/**
 * scripts/attention-artifact.ts — the data side of the Hydra Attention feed page.
 *
 * The page lists what needs the operator in drain order, each row with its
 * recommended action. This script reads `GET /api/attention/feed` over HTTP and
 * turns the answer into the one data file the artifact page reads, plus the
 * dataset fields that point the page at a freshly uploaded copy of it.
 *
 *   build [--out <data.json>]
 *     Reads the feed (base URL from HYDRA_API_URL, default the local service),
 *     writes the data file (to a fresh temp directory unless --out names one),
 *     and prints {artifactUrl, datasetId, dataFile} as JSON. An unreachable
 *     service, a non-200 answer or a body that fails the schema exits non-zero
 *     and writes no file, so the published page stays as it was.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset document once
 *     the data file is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel
 *     notice and prints the channel's result as JSON. Never fails on a delivery
 *     problem: the outcome is in the printed result.
 *
 * Rows keep the route's order (each with a 1-based `position`); every value in
 * the data file is copied or reshaped from a response field. The page shows the
 * response's `generatedAt` as its as-of time: it is refreshed only when the
 * playbook step runs, never live.
 *
 * The page's committed source is config/orchestrator/attention-artifact/index.html;
 * its address and dataset id are in config/orchestrator/attention-artifact/artifact.json.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ArtifactSourceError, InvalidArgumentError } from "../src/errors.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { AttentionFeedResponseSchema, type AttentionFeedResponse } from "../src/schemas/attention.ts";
import { ARTIFACT_NOTICE_KIND, blobDatasetPatch, noticePayload, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ATTENTION_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "attention-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-attention-data.json";

const FEED_TIMEOUT_MS = 15_000;

export interface AttentionDataFile {
  sections: {
    summary: [{ generatedAt: string; scanned: number; sourcesOk: "yes" | "no"; itemCount: number }];
    items: Array<{
      position: number;
      bucket: string;
      rank: number;
      title: string;
      url: string;
      thresholdLabel: string;
      crossedAt: string;
      detail: string;
      actionLabel: string;
      actionKind: string;
      actionCommand: string;
      consequence: string;
      rationale: string;
      alternatives: string;
    }>;
    buckets: Array<{ rank: number; bucket: string; wired: "yes" | "no"; count: number; scanned: number; sourcesOk: "yes" | "no"; sourceErrors: string }>;
  };
}

type FeedAction = AttentionFeedResponse["items"][number]["action"];

/** The command or route an action runs, as text; empty for an action that has neither. */
function commandOf(action: FeedAction["recommended"]): string {
  if (action.kind === "terminal-skill") return action.command;
  if (action.kind === "in-dashboard") return `${action.method} ${action.route}`;
  return "";
}

const yesNo = (v: boolean): "yes" | "no" => (v ? "yes" : "no");

/** Build the page's data file from one feed response. Pure; keeps the response's order. */
export function buildAttentionDataset(feed: AttentionFeedResponse): AttentionDataFile {
  return {
    sections: {
      summary: [{ generatedAt: feed.generatedAt, scanned: feed.scanned, sourcesOk: yesNo(feed.sourcesOk), itemCount: feed.items.length }],
      items: feed.items.map((item, i) => ({
        position: i + 1,
        bucket: item.bucket,
        rank: item.rank,
        title: item.title,
        url: item.url,
        thresholdLabel: item.thresholdLabel,
        crossedAt: item.crossedAt,
        detail: item.detail ?? "",
        actionLabel: item.action.recommended.label,
        actionKind: item.action.recommended.kind,
        actionCommand: commandOf(item.action.recommended),
        consequence: item.action.recommended.consequence,
        rationale: item.action.rationale,
        alternatives: item.action.alternatives.map((a: FeedAction["recommended"]) => a.label).join("; "),
      })),
      buckets: feed.buckets.map((b) => ({
        rank: b.rank,
        bucket: b.bucket,
        wired: yesNo(b.wired),
        count: b.count,
        scanned: b.scanned,
        sourcesOk: yesNo(b.sourcesOk),
        sourceErrors: b.sourceErrors.join("; "),
      })),
    },
  };
}

/** Parse a feed response body through the route's schema; a body that fails it is an unreadable source. */
export function parseFeed(body: unknown): AttentionFeedResponse {
  const parsed = AttentionFeedResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new ArtifactSourceError(`attention feed body failed its schema: ${parsed.error.issues[0]?.message ?? "unknown issue"}`);
  }
  return parsed.data;
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  return blobDatasetPatch(blobUrl, DATA_FILE_NAME, "/hydra-review", now);
}

/** Read and check the attention artifact config. */
export function readConfig(path: string = ATTENTION_ARTIFACT_CONFIG): ArtifactConfig {
  return readArtifactConfig(path);
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/attention-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/attention-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/attention-artifact.ts notify [--summary <one line>]",
].join("\n");

/** The live read `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface BuildDeps {
  /** The parsed JSON body of the feed route; throws `ArtifactSourceError` when unreachable or non-200. */
  fetchFeed: () => Promise<unknown>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** The artifact config to read; defaults to the committed one. */
  configPath?: string;
}

export const liveDeps: BuildDeps = {
  fetchFeed: async () => {
    const url = `${process.env.HYDRA_API_URL ?? "http://localhost:4000"}/api/attention/feed`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    } catch (err) {
      throw new ArtifactSourceError(`attention feed unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status !== 200) throw new ArtifactSourceError(`attention feed answered ${res.status} at ${url}`);
    try {
      return await res.json();
    } catch (err) {
      throw new ArtifactSourceError(`attention feed body is not JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: BuildDeps = liveDeps): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = readConfig(deps.configPath);
    const feed = parseFeed(await deps.fetchFeed());
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-attention-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(buildAttentionDataset(feed), null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], new Date());
  }
  if (mode === "notify") {
    const cfg = readConfig(deps.configPath);
    const payload = noticePayload("Hydra attention feed", cfg.artifactUrl, values.summary);
    return { kind: ARTIFACT_NOTICE_KIND, result: await deps.notify(ARTIFACT_NOTICE_KIND, payload) };
  }
  throw new InvalidArgumentError(`unknown mode ${JSON.stringify(mode ?? "")}\n${USAGE}`);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
    .finally(() => closeRedisConnections());
}
