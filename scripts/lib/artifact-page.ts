/**
 * scripts/lib/artifact-page.ts — the plumbing every artifact-page script shares.
 *
 * An artifact page (the digest, the Attention feed) is published once; each refresh
 * uploads a new data file and points the page's dataset at it. Three pieces are the
 * same for every page and live here once:
 *
 *   - `readArtifactConfig`: read and check a page's `artifact.json` (address + dataset id).
 *   - `blobDatasetPatch`: guard the `/_blob/<32 hex>` upload address and build the
 *     dataset fields that point the page at it.
 *   - `ARTIFACT_NOTICE_KIND`: the Operator Channel kind a page's link is sent as.
 *
 * Page-specific parts (data-file name, the `updated.by` stamp, the data shape) are
 * parameters or stay in the page's own script.
 */
import { readFileSync } from "node:fs";
import { InvalidArgumentError, NotFoundError } from "../../src/errors.ts";

/** The Operator Channel kind a page's link is sent as (a notice row in its per-kind table). */
export const ARTIFACT_NOTICE_KIND = "artifact:ready";

const BLOB_URL = /^\/_blob\/[0-9a-f]{32}$/;

export interface ArtifactConfig {
  artifactUrl: string;
  datasetId: string;
}

/**
 * Read and check an artifact page's config file. A missing file is a NotFoundError
 * (the page is not yet published and recorded); an unparseable one an InvalidArgumentError.
 */
export function readArtifactConfig(path: string): ArtifactConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new NotFoundError(`${path} does not exist: publish the page, then record its address and dataset id there`);
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new InvalidArgumentError(`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const cfg = raw as Partial<ArtifactConfig>;
  if (typeof cfg.artifactUrl !== "string" || !cfg.artifactUrl.startsWith("https://claude.ai/")) {
    throw new InvalidArgumentError(`${path}: artifactUrl must be a https://claude.ai/ artifact link`);
  }
  if (typeof cfg.datasetId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cfg.datasetId)) {
    throw new InvalidArgumentError(`${path}: datasetId must be 1-64 letters, digits, _ or -`);
  }
  return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId };
}

/** What differs per page in the dataset patch. */
export interface BlobPatchOptions {
  /** File name the uploaded data file carries in the artifact's Sources panel. */
  dataFileName: string;
  /** The `updated.by` stamp (the skill that refreshed the page). */
  updatedBy: string;
}

/** The dataset fields that point a page at an uploaded data file. */
export function blobDatasetPatch(blobUrl: string, now: Date, opts: BlobPatchOptions): Record<string, unknown> {
  if (!BLOB_URL.test(blobUrl)) {
    throw new InvalidArgumentError(`--blob-url must look like /_blob/<32 hex characters>, got ${JSON.stringify(blobUrl)}`);
  }
  return {
    source: { kind: "file", url: blobUrl, name: opts.dataFileName, format: "json" },
    updated: { at: now.toISOString(), by: opts.updatedBy },
  };
}
