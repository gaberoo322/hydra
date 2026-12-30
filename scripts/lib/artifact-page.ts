/**
 * scripts/lib/artifact-page.ts — the plumbing every Hydra artifact page script shares.
 *
 * A page script (scripts/digest-artifact.ts, scripts/allocation-artifact.ts) builds one data file;
 * what is common to all of them lives here once: reading and checking the committed
 * `artifact.json` (the page's address and dataset id), the guard on an upload's `/_blob/`
 * address with the dataset fields that point the page at it, and the Operator Channel kind a
 * page's link is sent as.
 */
import { readFileSync } from "node:fs";
import { InvalidArgumentError } from "../../src/errors.ts";

/** The Operator Channel kind a page's link is sent as (a notice row in its per-kind table). */
export const ARTIFACT_NOTICE_KIND = "artifact:ready";

const BLOB_URL = /^\/_blob\/[0-9a-f]{32}$/;

export interface ArtifactConfig {
  artifactUrl: string;
  datasetId: string;
}

/** Read and check one page's committed config. */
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
export function artifactDatasetPatch(
  blobUrl: string,
  now: Date,
  page: { dataFileName: string; updatedBy: string },
): Record<string, unknown> {
  if (!BLOB_URL.test(blobUrl)) {
    throw new InvalidArgumentError(`--blob-url must look like /_blob/<32 hex characters>, got ${JSON.stringify(blobUrl)}`);
  }
  return {
    source: { kind: "file", url: blobUrl, name: page.dataFileName, format: "json" },
    updated: { at: now.toISOString(), by: page.updatedBy },
  };
}
