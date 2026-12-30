/**
 * scripts/allocation-artifact.ts — the data side of the Allocation page.
 *
 * Follows scripts/digest-artifact.ts: this script turns `GET /api/allocation`
 * into the one data file the page reads, and the page's address and dataset id
 * live in config/orchestrator/allocation-artifact/artifact.json.
 *
 *   build [--out <data.json>]
 *     Reads the allocation object, writes the data file (to a fresh temp
 *     directory unless --out names one), and prints {artifactUrl, datasetId,
 *     dataFile} as JSON. A failed read leaves the page's sections empty and
 *     says so in `meta`; it never fails the build.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset document once
 *     the data file is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel
 *     notice and prints the channel's result as JSON.
 *
 * Every value in the data file is copied from the allocation object; the only
 * derived fields are percentages (a share times 100), seconds from
 * milliseconds, and the overhead in dollars.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { InvalidArgumentError } from "../src/errors.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import type { AllocationSnapshot } from "../src/schemas/allocation-query.ts";
import { DIGEST_NOTICE_KIND, datasetPatch, readConfig, type DigestArtifactConfig } from "./digest-artifact.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ALLOCATION_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "allocation-artifact", "artifact.json");

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const ALLOCATION_DATA_FILE_NAME = "hydra-allocation-data.json";

const BASE = process.env.HYDRA_API_URL ?? "http://localhost:4000";
const MICROS_PER_USD = 1_000_000;

export interface AllocationDataFile {
  sections: {
    summary: [Record<string, string | number | boolean | null>];
    lines: Array<{
      line: string;
      lifecycle: string;
      active: boolean;
      paused: boolean | null;
      allocationPct: number;
      actualPct: number;
      deficitPct: number;
      inFlight: number;
      slotWaitP50Sec: number | null;
      slotWaitP95Sec: number | null;
    }>;
  };
  meta: Array<{ label: string; value: string }>;
}

const pct = (share: number): number => Math.round(share * 1000) / 10;
const seconds = (ms: number | null): number | null => (ms === null ? null : Math.round(ms / 100) / 10);

/** Build the Allocation page's data file from one allocation read (null when the read failed). Pure. */
export function buildAllocationDataset(snapshot: AllocationSnapshot | null, readError: string | null, now: Date): AllocationDataFile {
  const meta = [
    { label: "Input", value: "GET /api/allocation" },
    { label: "Collected at", value: now.toISOString() },
  ];
  if (!snapshot) {
    return {
      sections: {
        summary: [{ generatedAt: now.toISOString(), metered: null, unmeteredReason: null, windowDays: null, concurrencyCap: null, overheadUsd: null }],
        lines: [],
      },
      meta: [...meta, { label: "Read failed", value: readError ?? "unknown" }],
    };
  }
  return {
    sections: {
      summary: [
        {
          generatedAt: now.toISOString(),
          metered: snapshot.metered,
          unmeteredReason: snapshot.unmeteredReason,
          windowDays: Math.round(snapshot.windowMs / 86_400_000),
          concurrencyCap: snapshot.concurrencyCap,
          overheadUsd: Math.round((snapshot.overhead.totalMicros / MICROS_PER_USD) * 100) / 100,
        },
      ],
      lines: snapshot.lines.map((l) => ({
        line: l.line,
        lifecycle: l.lifecycle ?? "orchestrator",
        active: l.active,
        paused: l.paused ?? null,
        allocationPct: l.setShare,
        actualPct: pct(l.actualShare),
        deficitPct: pct(l.normalizedDeficit),
        inFlight: l.inFlight,
        slotWaitP50Sec: seconds(l.slotWaitP50Ms),
        slotWaitP95Sec: seconds(l.slotWaitP95Ms),
      })),
    },
    meta,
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
  readAllocation: () => Promise<{ snapshot: AllocationSnapshot | null; error: string | null }>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
  now: () => Date;
  readConfig: () => DigestArtifactConfig;
}

function readFailed(error: string): { snapshot: null; error: string } {
  process.stderr.write(`allocation-artifact: GET /api/allocation failed (${error}); page data left empty\n`);
  return { snapshot: null, error };
}

export const liveDeps: AllocationDeps = {
  readAllocation: async () => {
    try {
      const res = await fetch(`${BASE}/api/allocation`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return readFailed(`HTTP ${res.status}`);
      return { snapshot: (await res.json()) as AllocationSnapshot, error: null };
    } catch (err) {
      return readFailed(err instanceof Error ? err.message : String(err));
    }
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
  now: () => new Date(),
  readConfig: () => readConfig(ALLOCATION_ARTIFACT_CONFIG),
};

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: AllocationDeps = liveDeps): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { out: { type: "string" }, "blob-url": { type: "string" }, summary: { type: "string" } },
  });
  if (mode === "build") {
    const cfg = deps.readConfig();
    const { snapshot, error } = await deps.readAllocation();
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-allocation-")), ALLOCATION_DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(buildAllocationDataset(snapshot, error, deps.now()), null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    const patch = datasetPatch(values["blob-url"], deps.now());
    return { ...patch, source: { ...(patch.source as object), name: ALLOCATION_DATA_FILE_NAME } };
  }
  if (mode === "notify") {
    const cfg = deps.readConfig();
    const payload: Record<string, unknown> = { name: "Hydra allocation", url: cfg.artifactUrl };
    if (values.summary) payload.summary = values.summary;
    return { kind: DIGEST_NOTICE_KIND, result: await deps.notify(DIGEST_NOTICE_KIND, payload) };
  }
  throw new InvalidArgumentError(`unknown mode ${JSON.stringify(mode ?? "")}\n${USAGE}`);
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
    .finally(() => closeRedisConnections());
}
