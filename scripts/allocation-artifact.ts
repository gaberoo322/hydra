/**
 * scripts/allocation-artifact.ts — the data side of the Allocation page.
 *
 * Follows scripts/digest-artifact.ts: this script turns `GET /api/allocation` into the one data
 * file the page reads. The page's address and dataset id are in
 * config/orchestrator/allocation-artifact/artifact.json and its committed source is
 * config/orchestrator/allocation-artifact/index.html. The artifact plumbing (config check, upload
 * address guard, notice kind) is scripts/lib/artifact-page.ts.
 *
 *   build [--out <data.json>]
 *     Reads the allocation object over HTTP (base URL from HYDRA_API_URL), checks it against
 *     AllocationSnapshotSchema, writes the data file (to a fresh temp directory unless --out names
 *     one), and prints {artifactUrl, datasetId, dataFile, summary} as JSON. An unmetered payload or
 *     one with no lines is a valid answer. An unreachable service, a non-200 answer or a body that
 *     fails the schema throws an ArtifactSourceError and writes no file.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset document once the data file is
 *     uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel notice and prints the
 *     channel's result as JSON. Never fails on a delivery problem.
 *
 * Every value is copied from the allocation object or unit-converted: fractions to percent, micros
 * to dollars, milliseconds to seconds (slot waits) or hours (the window), a time to ISO text. The
 * only derived fields are `overheadSharePct` (overhead's percentage of lines-plus-overhead usage) and `inFlightTotal` (the sum of the lines' in-flight counts). Unknown is
 * null, never zero: see `buildAllocationDataset`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ArtifactSourceError, InvalidArgumentError } from "../src/errors.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import { AllocationSnapshotSchema, type AllocationSnapshot } from "../src/schemas/allocation-query.ts";
import { ARTIFACT_NOTICE_KIND, artifactDatasetPatch, readArtifactConfig, type ArtifactConfig } from "./lib/artifact-page.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ALLOCATION_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "allocation-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const ALLOCATION_DATA_FILE_NAME = "hydra-allocation-data.json";

const BASE = process.env.HYDRA_API_URL ?? "http://localhost:4000";
const MICROS_PER_USD = 1_000_000;

type Cell = string | number | boolean | null;

export interface AllocationLineRow {
  line: string;
  lifecycle: string | null;
  active: boolean;
  paused: boolean | null;
  setSharePct: number;
  actualSharePct: number | null;
  expectedUsd: number | null;
  actualUsd: number | null;
  deficitUsd: number | null;
  normalizedDeficitPct: number | null;
  inFlight: number | null;
  slotWaitP50Sec: number | null;
  slotWaitP95Sec: number | null;
}

export interface AllocationDataFile {
  sections: {
    summary: [Record<string, Cell>];
    lines: AllocationLineRow[];
    overhead: Array<{ reason: string; usd: number | null }>;
  };
  meta: Array<{ label: string; value: string }>;
}

const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;
const percent = (fraction: number): number => round(fraction * 100, 1);
const usd = (micros: number): number => round(micros / MICROS_PER_USD, 2);

/** The sum of the lines' in-flight counts; null while the server cannot prove the counts. */
export function inFlightTotal(snapshot: AllocationSnapshot): number | null {
  if (snapshot.inFlightKnown !== true) return null;
  return snapshot.lines.reduce((sum, l) => sum + l.inFlight, 0);
}

/** Overhead's percentage of lines-plus-overhead usage; null while unmetered or with no usage at all. */
export function overheadSharePct(snapshot: AllocationSnapshot): number | null {
  if (!snapshot.metered) return null;
  const lines = snapshot.lines.reduce((sum, l) => sum + l.actualMicros, 0);
  const total = lines + snapshot.overhead.totalMicros;
  return total === 0 ? null : round((snapshot.overhead.totalMicros / total) * 100, 1);
}

/** One line the operator's phone shows in the Notice: each line's actual share against its set share, or why there is none. */
export function summaryLine(snapshot: AllocationSnapshot): string {
  if (!snapshot.metered) return `unmetered: ${snapshot.unmeteredReason ?? "unknown"}`;
  if (snapshot.lines.length === 0) return "no allocation lines";
  const charged = snapshot.lines.some((l) => l.actualMicros > 0);
  return snapshot.lines
    .map((l) => (charged ? `${l.line} ${percent(l.actualShare)}% of ${l.setShare}%` : `${l.line} no usage of ${l.setShare}%`))
    .join("; ");
}

/** Build the Allocation page's data file from one validated allocation object. Pure. */
export function buildAllocationDataset(snapshot: AllocationSnapshot, now: Date): AllocationDataFile {
  const measured = snapshot.metered;
  const anyCharge = snapshot.lines.some((l) => l.actualMicros > 0);
  const inFlightKnown = snapshot.inFlightKnown === true;
  return {
    sections: {
      summary: [
        {
          generatedAt: now.toISOString(),
          asOf: new Date(snapshot.asOfMs).toISOString(),
          windowHours: round(snapshot.windowMs / 3_600_000, 1),
          metered: snapshot.metered,
          unmeteredReason: snapshot.unmeteredReason,
          unmeteredSince: snapshot.unmeteredSinceMs == null ? null : new Date(snapshot.unmeteredSinceMs).toISOString(),
          concurrencyCap: snapshot.concurrencyCap,
          inFlightTotal: inFlightTotal(snapshot),
          overheadUsd: measured ? usd(snapshot.overhead.totalMicros) : null,
          overheadSharePct: overheadSharePct(snapshot),
        },
      ],
      lines: snapshot.lines.map((l) => {
        const hasExpected = measured && l.expectedMicros !== 0;
        return {
          line: l.line,
          lifecycle: l.lifecycle,
          active: l.active,
          paused: l.paused ?? null,
          setSharePct: l.setShare,
          actualSharePct: measured && anyCharge ? percent(l.actualShare) : null,
          expectedUsd: measured ? usd(l.expectedMicros) : null,
          actualUsd: measured ? usd(l.actualMicros) : null,
          deficitUsd: hasExpected ? usd(l.deficitMicros) : null,
          normalizedDeficitPct: hasExpected ? percent(l.normalizedDeficit) : null,
          inFlight: inFlightKnown ? l.inFlight : null,
          slotWaitP50Sec: l.slotWaitP50Ms === null ? null : round(l.slotWaitP50Ms / 1000, 1),
          slotWaitP95Sec: l.slotWaitP95Ms === null ? null : round(l.slotWaitP95Ms / 1000, 1),
        };
      }),
      overhead: Object.entries(snapshot.overhead.byReason).map(([reason, micros]) => ({ reason, usd: measured ? usd(micros) : null })),
    },
    meta: [
      { label: "Input", value: "GET /api/allocation" },
      { label: "Collected at", value: now.toISOString() },
    ],
  };
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/allocation-artifact.ts build [--out <data.json>]",
  "  npx tsx scripts/allocation-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/allocation-artifact.ts notify [--summary <one line>]",
].join("\n");

/** The live read `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface AllocationDeps {
  /** The parsed JSON body of GET /api/allocation; throws ArtifactSourceError when the service cannot answer with a 200. */
  readAllocation: () => Promise<unknown>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
  now: () => Date;
  config: () => ArtifactConfig;
}

export const liveDeps: AllocationDeps = {
  readAllocation: async () => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/api/allocation`, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      throw new ArtifactSourceError("artifact-source-read-failed", `GET ${BASE}/api/allocation unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status !== 200) throw new ArtifactSourceError("artifact-source-read-failed", `GET ${BASE}/api/allocation answered ${res.status}`);
    try {
      return await res.json();
    } catch (err) {
      throw new ArtifactSourceError("schema-validation-failed", `GET ${BASE}/api/allocation body is not JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
  now: () => new Date(),
  config: () => readArtifactConfig(ALLOCATION_ARTIFACT_CONFIG),
};

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: AllocationDeps = liveDeps): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = deps.config();
    const parsed = AllocationSnapshotSchema.safeParse(await deps.readAllocation());
    if (!parsed.success) {
      throw new ArtifactSourceError("schema-validation-failed", `GET /api/allocation body failed AllocationSnapshotSchema: ${parsed.error.message}`);
    }
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-allocation-")), ALLOCATION_DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(buildAllocationDataset(parsed.data, deps.now()), null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile, summary: summaryLine(parsed.data) };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return artifactDatasetPatch(values["blob-url"], deps.now(), { dataFileName: ALLOCATION_DATA_FILE_NAME, updatedBy: "/hydra-digest" });
  }
  if (mode === "notify") {
    const cfg = deps.config();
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
