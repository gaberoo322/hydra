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

/** What one page row of `build` reports: a closed union the entry point prints and a reader branches on. */
export const ARTIFACT_PAGE_STATUSES = ["built", "unpublished", "failed"] as const;
export type ArtifactPageStatus = (typeof ARTIFACT_PAGE_STATUSES)[number];

/** The knobs a workflow passes to every page's build; a page ignores the ones it does not read. */
export interface ArtifactBuildOptions {
  windowHours: number;
  count: number;
}

/** What one page's build returns: the data file's content and the one-line notice summary, or null when the workflow writes its own. */
export interface ArtifactPageBuild {
  data: unknown;
  summary: string | null;
}

/** One artifact page: everything the entry point needs to build, patch and notify it. */
export interface ArtifactPageDef {
  /** Stable page id, the value of `--page`. */
  id: string;
  /** Repo-relative path of the page script that exports this definition. */
  script: string;
  /** Absolute path of the page's `artifact.json`. */
  configPath: string;
  /** File name the uploaded data file carries in the artifact's Sources panel. */
  dataFileName: string;
  /** The page's name in the Operator Channel notice. */
  noticeName: string;
  /** The workflow that refreshes the page; also the dataset patch's `updated.by` stamp. */
  refreshedBy: string;
  build: (opts: ArtifactBuildOptions) => Promise<ArtifactPageBuild>;
}

/** One row of the `build` output, one per page the workflow refreshes. */
export type ArtifactPageRow =
  | { page: string; status: "built"; artifactUrl: string; datasetId: string; dataFile: string; summary: string | null }
  | { page: string; status: "unpublished" }
  | { page: string; status: "failed"; error: { code: string; message: string } };
