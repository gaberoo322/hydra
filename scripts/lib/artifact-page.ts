/**
 * scripts/lib/artifact-page.ts — the plumbing every operator artifact page
 * shares (the digest page, the Attention feed page): reading and checking the
 * page's config file, the `/_blob/` address guard plus the dataset fields that
 * point a page at an uploaded data file, and the Operator Channel kind a page's
 * link is sent as. Each page's script parameterises these by its own data-file
 * name and updater; the data shaping stays in the page's script.
 */
import { readFileSync } from "node:fs";
import { InvalidArgumentError } from "../../src/errors.ts";

/** The Operator Channel kind an artifact page's link is sent as (a notice row in its per-kind table). */
export const ARTIFACT_NOTICE_KIND = "artifact:ready";

const BLOB_URL = /^\/_blob\/[0-9a-f]{32}$/;

export interface ArtifactConfig {
  artifactUrl: string;
  datasetId: string;
}

/** Read and check an artifact page's config file. */
export function readArtifactConfig(path: string): ArtifactConfig {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const cfg = raw as Partial<ArtifactConfig>;
  if (typeof cfg.artifactUrl !== "string" || !cfg.artifactUrl.startsWith("https://claude.ai/")) {
    throw new InvalidArgumentError(`${path}: artifactUrl must be a https://claude.ai/ artifact link`);
  }
  if (typeof cfg.datasetId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cfg.datasetId)) {
    throw new InvalidArgumentError(`${path}: datasetId must be 1-64 letters, digits, _ or -`);
  }
  return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId };
}

/** The dataset fields that point a page at an uploaded data file. */
export function blobDatasetPatch(blobUrl: string, dataFileName: string, updatedBy: string, now: Date): Record<string, unknown> {
  if (!BLOB_URL.test(blobUrl)) {
    throw new InvalidArgumentError(`--blob-url must look like /_blob/<32 hex characters>, got ${JSON.stringify(blobUrl)}`);
  }
  return {
    source: { kind: "file", url: blobUrl, name: dataFileName, format: "json" },
    updated: { at: now.toISOString(), by: updatedBy },
  };
}

/** The notice payload for a page's link: its name and address, plus a one-line summary when given. */
export function noticePayload(name: string, url: string, summary: string | undefined): Record<string, unknown> {
  const payload: Record<string, unknown> = { name, url };
  if (summary) payload.summary = summary;
  return payload;
}
