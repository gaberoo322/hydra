/**
 * scripts/artifact-page.ts — the one CLI for artifact pages.
 *
 * A workflow (`/hydra-digest`) refreshes its pages by building every page's data
 * file, uploading each, pointing each page's dataset at the upload and sending each
 * page's link to the operator's phone. The pages are rows of the registry in
 * `scripts/lib/artifact-page-registry.ts`; this script is page-neutral.
 *
 *   build --refreshed-by <workflow> [--window-hours N] [--count N]
 *     Builds every registry row whose `refreshedBy` is the workflow, in order, and
 *     prints {pages: [...]} as JSON: one row per page, {page, status, ...}. The
 *     status is one of ARTIFACT_PAGE_STATUSES (scripts/lib/artifact-page.ts):
 *       built        the page's data file is written to a fresh temp directory; the
 *                    row also carries artifactUrl, datasetId, dataFile and summary
 *                    (a one-line notice summary, or null when the workflow writes it)
 *       unpublished  the page's config file does not exist yet, so it was never
 *                    published; nothing is built or written
 *       failed       the config was unreadable or the build threw; the row carries
 *                    error {code, message}, the error is on stderr under the page
 *                    id, and the other pages still build
 *     Exits 0 whenever the JSON was printed, failed and unpublished rows included.
 *     Exits non-zero, printing nothing on stdout, only when no page was attempted:
 *     an unknown mode, a flag value that is not a positive whole number, a missing
 *     --refreshed-by, or a workflow no row names.
 *   patch --page <id> --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset once its data file
 *     is uploaded, as JSON. Exits non-zero for an unknown page id or an address that
 *     is not an upload address.
 *   notify --page <id> [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice
 *     (ADR-0045 Decision 3) and prints {kind, result} as JSON. Exits non-zero for an
 *     unknown page id or an unreadable config, never for a delivery problem: that is
 *     in the printed result.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { InvalidArgumentError } from "../src/errors.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import {
  ARTIFACT_NOTICE_KIND,
  blobDatasetPatch,
  readArtifactConfig,
  type ArtifactPageDef,
  type ArtifactPageRow,
} from "./lib/artifact-page.ts";
import { ARTIFACT_PAGES } from "./lib/artifact-page-registry.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const USAGE = [
  "Usage:",
  "  npx tsx scripts/artifact-page.ts build --refreshed-by <workflow> [--window-hours N] [--count N]",
  "  npx tsx scripts/artifact-page.ts patch --page <id> --blob-url </_blob/<id>>",
  "  npx tsx scripts/artifact-page.ts notify --page <id> [--summary <one line>]",
].join("\n");

/** What the entry point reads and reports through; tests pass fakes. */
export interface EntryDeps {
  pages: readonly ArtifactPageDef[];
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
  log: (line: string) => void;
}

export const liveDeps: EntryDeps = {
  pages: ARTIFACT_PAGES,
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
  log: (line) => process.stderr.write(line + "\n"),
};

function positiveInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError(`${flag} must be a positive whole number, got ${JSON.stringify(raw)}`);
  return n;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function findPage(pages: readonly ArtifactPageDef[], id: string | undefined): ArtifactPageDef {
  const page = pages.find((p) => p.id === id);
  if (!page) throw new InvalidArgumentError(`unknown page ${JSON.stringify(id ?? "")}\n${USAGE}`);
  return page;
}

async function buildPage(page: ArtifactPageDef, windowHours: number, count: number, log: EntryDeps["log"]): Promise<ArtifactPageRow> {
  let cfg;
  try {
    cfg = readArtifactConfig(page.configPath);
  } catch (err) {
    // intentional: not-found is the typed "unpublished" outcome; any other error goes through failedRow, which logs it under the page id
    if (errorCode(err) === "not-found") return { page: page.id, status: "unpublished" };
    return failedRow(page, err, log);
  }
  try {
    const built = await page.build({ windowHours, count });
    const dataFile = join(mkdtempSync(join(tmpdir(), `hydra-${page.id}-`)), page.dataFileName);
    writeFileSync(dataFile, JSON.stringify(built.data, null, 1));
    return { page: page.id, status: "built", artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: built.summary };
  } catch (err) {
    // intentional: failedRow logs the error under the page id and records it in the row
    return failedRow(page, err, log);
  }
}

function failedRow(page: ArtifactPageDef, err: unknown, log: EntryDeps["log"]): ArtifactPageRow {
  const message = err instanceof Error ? err.message : String(err);
  log(`artifact-page: ${page.id} failed (${errorCode(err)}): ${message}`);
  return { page: page.id, status: "failed", error: { code: errorCode(err), message } };
}

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: EntryDeps = liveDeps): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      "refreshed-by": { type: "string" },
      "window-hours": { type: "string" },
      count: { type: "string" },
      page: { type: "string" },
      "blob-url": { type: "string" },
      summary: { type: "string" },
    },
  });
  if (mode === "build") {
    const windowHours = positiveInt(values["window-hours"], "--window-hours", 24);
    const count = positiveInt(values.count, "--count", 50);
    const workflow = values["refreshed-by"];
    const pages = deps.pages.filter((p) => p.refreshedBy === workflow);
    if (!workflow || pages.length === 0) {
      throw new InvalidArgumentError(`build needs --refreshed-by naming a workflow that refreshes a page, got ${JSON.stringify(workflow ?? "")}\n${USAGE}`);
    }
    const rows: ArtifactPageRow[] = [];
    for (const page of pages) rows.push(await buildPage(page, windowHours, count, deps.log));
    return { pages: rows };
  }
  if (mode === "patch") {
    const page = findPage(deps.pages, values.page);
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return blobDatasetPatch(values["blob-url"], new Date(), { dataFileName: page.dataFileName, updatedBy: page.refreshedBy });
  }
  if (mode === "notify") {
    const page = findPage(deps.pages, values.page);
    const cfg = readArtifactConfig(page.configPath);
    const payload: Record<string, unknown> = { name: page.noticeName, url: cfg.artifactUrl };
    if (values.summary) payload.summary = values.summary;
    return { kind: ARTIFACT_NOTICE_KIND, result: await deps.notify(ARTIFACT_NOTICE_KIND, payload) };
  }
  throw new InvalidArgumentError(`unknown mode ${JSON.stringify(mode ?? "")}\n${USAGE}`);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
    .catch((err) => {
      process.stderr.write(`artifact-page: ${errorCode(err)}: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    })
    .finally(() => closeRedisConnections());
}
