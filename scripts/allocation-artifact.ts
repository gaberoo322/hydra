/**
 * scripts/allocation-artifact.ts — the data side of the Hydra Allocation page.
 *
 * The page shows each Allocation line's share of the trailing-window usage against
 * its set share. It replaces the dashboard's Allocation view for a reader on a phone
 * (ADR-0049 Decision 4, slice 2).
 *
 *   build [--out <data.json>]
 *     Makes one read of GET /api/allocation (base URL from HYDRA_API_URL, default the
 *     local service), writes the data file (to a fresh temp directory unless --out
 *     names one) and prints {artifactUrl, datasetId, dataFile, summary} as JSON. An
 *     unmetered payload or one with no lines is a valid answer and still builds; an
 *     unreachable service, a non-200 answer or a body that fails the response schema
 *     exits non-zero and writes nothing, so the published page stays as it was.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset once the data file
 *     is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice and
 *     prints the channel's result as JSON. A delivery problem is in the printed
 *     result, never a non-zero exit.
 *
 * Values are the server's. Set share is copied; actual share, deficit, cost and
 * overhead are copied or unit-converted (fraction to percent, micros to dollars, ms
 * to hours or seconds). Derived fields, each a named pure function: `overheadSharePct`
 * (overhead's percentage of lines-plus-overhead usage) and `inFlightTotal`.
 * Unknown is null, never zero: see `buildAllocationDataset`. The script carries
 * values; the page carries the words.
 *
 * The page's committed source is config/orchestrator/allocation-artifact/index.html;
 * its address and dataset id are in config/orchestrator/allocation-artifact/artifact.json.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HydraError, InvalidArgumentError } from "../src/errors.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { AllocationSnapshotSchema, type AllocationSnapshot } from "../src/schemas/allocation-query.ts";
import { ARTIFACT_NOTICE_KIND, blobDatasetPatch, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ALLOCATION_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "allocation-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-allocation-data.json";

/** The allocation route, relative to the orchestrator's base URL. */
export const ALLOCATION_PATH = "/api/allocation";

/** The allocation read failed: service unreachable, non-200 answer, or a body that fails the schema. */
export class AllocationReadError extends HydraError {
  constructor(message: string) {
    super("allocation-read-failed", message);
  }
}

export interface AllocationDataFile {
  sections: {
    summary: [
      {
        asOf: string;
        windowHours: number;
        metered: boolean;
        unmeteredReason: string | null;
        unmeteredSince: string | null;
        concurrencyCap: number | null;
        inFlightTotal: number | null;
        lineCount: number;
        nonAnthropicUsd: number | null;
      },
    ];
    lines: Array<{
      position: number;
      line: string;
      setSharePct: number;
      actualSharePct: number | null;
      deficitUsd: number | null;
      normalizedDeficit: number | null;
      costUsd: number | null;
      expectedUsd: number;
      active: boolean;
      lifecycle: string | null;
      paused: boolean | null;
      inFlight: number | null;
      slotWaitP50Sec: number | null;
      slotWaitP95Sec: number | null;
    }>;
    /** First row is the total; then one row per reason and one per target, in name order. */
    overhead: Array<{ kind: "total" | "reason" | "target"; name: string; usd: number | null; sharePct: number | null }>;
  };
  meta: Array<{ label: string; value: string }>;
}

const toUsd = (micros: number): number => micros / 1_000_000;
const toSec = (ms: number | null): number | null => (ms === null ? null : ms / 1000);

/** Overhead's percentage of lines-plus-overhead usage; null when there is no usage to divide. */
export function overheadSharePct(linesMicros: number, overheadMicros: number): number | null {
  const total = linesMicros + overheadMicros;
  return total > 0 ? (overheadMicros / total) * 100 : null;
}

function overheadRows(
  kind: "reason" | "target",
  byName: Record<string, number>,
  measured: boolean,
  share: (micros: number) => number | null,
): AllocationDataFile["sections"]["overhead"] {
  return Object.entries(byName)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, micros]) => ({ kind, name, usd: measured ? toUsd(micros) : null, sharePct: share(micros) }));
}

/** Open dispatches across every line. */
export function inFlightTotal(lines: ReadonlyArray<{ inFlight: number }>): number {
  return lines.reduce((sum, l) => sum + l.inFlight, 0);
}

/**
 * Build the page's data file from one allocation response. Pure; keeps the response's
 * line order. Null where the figure is unknown: every measured field while unmetered,
 * every actual share while no line has a charge, a line's deficit while its expected
 * usage is 0, every in-flight count while `inFlightKnown` is false.
 */
export function buildAllocationDataset(snap: AllocationSnapshot): AllocationDataFile {
  const measured = snap.metered;
  const linesMicros = snap.lines.reduce((sum, l) => sum + l.actualMicros, 0);
  const charged = snap.lines.some((l) => l.actualMicros > 0);
  const inFlightKnown = snap.inFlightKnown !== false;
  const asOf = new Date(snap.asOfMs).toISOString();
  // Every row's share is over the same denominator: lines plus total overhead.
  const share = (micros: number): number | null => {
    const total = linesMicros + snap.overhead.totalMicros;
    return measured && total > 0 ? (micros / total) * 100 : null;
  };
  return {
    sections: {
      summary: [
        {
          asOf,
          windowHours: snap.windowMs / 3_600_000,
          metered: snap.metered,
          unmeteredReason: snap.unmeteredReason,
          unmeteredSince: snap.unmeteredSinceMs == null ? null : new Date(snap.unmeteredSinceMs).toISOString(),
          concurrencyCap: snap.concurrencyCap,
          inFlightTotal: inFlightKnown ? inFlightTotal(snap.lines) : null,
          lineCount: snap.lines.length,
          nonAnthropicUsd: measured ? toUsd(snap.nonAnthropic.micros) : null,
        },
      ],
      lines: snap.lines.map((l, i) => ({
        position: i + 1,
        line: l.line,
        setSharePct: l.setShare,
        actualSharePct: measured && charged ? l.actualShare * 100 : null,
        deficitUsd: measured && l.expectedMicros > 0 ? toUsd(l.deficitMicros) : null,
        normalizedDeficit: measured && l.expectedMicros > 0 ? l.normalizedDeficit : null,
        costUsd: measured ? toUsd(l.actualMicros) : null,
        expectedUsd: toUsd(l.expectedMicros),
        active: l.active,
        lifecycle: l.lifecycle,
        paused: l.paused ?? null,
        inFlight: inFlightKnown ? l.inFlight : null,
        slotWaitP50Sec: toSec(l.slotWaitP50Ms),
        slotWaitP95Sec: toSec(l.slotWaitP95Ms),
      })),
      overhead: [
        { kind: "total" as const, name: "total", usd: measured ? toUsd(snap.overhead.totalMicros) : null, sharePct: share(snap.overhead.totalMicros) },
        ...overheadRows("reason", snap.overhead.byReason, measured, share),
        ...overheadRows("target", snap.overhead.byTarget, measured, share),
      ],
    },
    meta: [
      { label: "Source", value: `GET ${ALLOCATION_PATH}` },
      { label: "As of", value: asOf },
    ],
  };
}

/** One line for the Notice: each line's actual share against its set share, or the unmetered reason. */
export function summaryLine(data: AllocationDataFile): string {
  const s = data.sections.summary[0];
  if (!s.metered) return `unmetered: ${s.unmeteredReason ?? "unknown"}`;
  const parts = data.sections.lines.map((l) =>
    l.actualSharePct === null ? `${l.line} no usage vs ${l.setSharePct}%` : `${l.line} ${Math.round(l.actualSharePct)}% vs ${l.setSharePct}%`,
  );
  return parts.length > 0 ? parts.join(", ") : "no lines";
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  return blobDatasetPatch(blobUrl, now, { dataFileName: DATA_FILE_NAME, updatedBy: "/hydra-digest" });
}

/** Read and check the Allocation artifact config. */
export function readConfig(path: string = ALLOCATION_ARTIFACT_CONFIG): ArtifactConfig {
  return readArtifactConfig(path);
}

/** One HTTP answer: the status code and the body text. */
export interface HttpAnswer {
  status: number;
  body: string;
}

/** The live read `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface AllocationDeps {
  fetchAllocation: (url: string) => Promise<HttpAnswer>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export const liveDeps: AllocationDeps = {
  fetchAllocation: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: await res.text() };
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

/** Read and validate the allocation snapshot. Throws AllocationReadError on any failed read. */
export async function readAllocation(baseUrl: string, deps: AllocationDeps): Promise<AllocationSnapshot> {
  const url = baseUrl.replace(/\/+$/, "") + ALLOCATION_PATH;
  let answer: HttpAnswer;
  try {
    answer = await deps.fetchAllocation(url);
  } catch (err) {
    throw new AllocationReadError(`${url} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (answer.status !== 200) throw new AllocationReadError(`${url} answered ${answer.status}`);
  let json: unknown;
  try {
    json = JSON.parse(answer.body);
  } catch (err) {
    throw new AllocationReadError(`${url} did not answer JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = AllocationSnapshotSchema.safeParse(json);
  if (!parsed.success) throw new AllocationReadError(`${url} answered a body that fails the allocation schema: ${parsed.error.message}`);
  return parsed.data;
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/allocation-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/allocation-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/allocation-artifact.ts notify [--summary <one line>]",
].join("\n");

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: AllocationDeps = liveDeps, configPath: string = ALLOCATION_ARTIFACT_CONFIG): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    // No config file means the page is not published yet: say so with exit 0, so it is told apart from a real failure.
    if (!existsSync(configPath)) return { published: false, summary: "allocation page not published yet" };
    const cfg = readConfig(configPath);
    const snap = await readAllocation(process.env.HYDRA_API_URL ?? "http://localhost:4000", deps);
    const data = buildAllocationDataset(snap);
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-allocation-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(data, null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: summaryLine(data) };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], new Date());
  }
  if (mode === "notify") {
    const cfg = readConfig(configPath);
    const payload: Record<string, unknown> = { name: "Hydra allocation", url: cfg.artifactUrl };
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
