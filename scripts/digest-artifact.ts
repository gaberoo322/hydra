/**
 * scripts/digest-artifact.ts — the data side of the Hydra Daily Digest page.
 *
 * `/hydra-digest` collects with `scripts/ops-collect.ts`, then this script turns
 * that output into the one data file the digest artifact page reads, and the
 * dataset fields that point the page at a freshly uploaded copy of it.
 *
 *   build [--window-hours N] [--count N] [--out <data.json>]
 *     Runs the collectors the page reads (in-process, through ops-collect's
 *     `run`) and `git log --oneline` over the same window, writes the data file
 *     (to a fresh temp directory unless --out names one), and prints
 *     {artifactUrl, datasetId, dataFile} as JSON.
 *   patch --blob-url </_blob/<32 hex>>
 *     Prints the dataset fields to merge into the page's dataset document once
 *     the data file is uploaded, as JSON.
 *   notify [--summary <one line>]
 *     Sends the page's link to the operator's phone as an Operator Channel
 *     notice (ADR-0045 Decision 3) and prints the channel's result as JSON.
 *     Never fails on a delivery problem: the outcome is in the printed result.
 *
 * Every value in the data file is copied or reshaped from a collector field;
 * the only derived fields are `kind` (a title's conventional-commit prefix),
 * minute conversions of second durations, and recorded/not-recorded flags. A
 * collector that failed leaves its section empty and its summary fields null.
 *
 * The page itself lives in the artifact's store; its committed source is
 * config/orchestrator/digest-artifact/index.html, and the artifact's address
 * and dataset id are in config/orchestrator/digest-artifact/artifact.json.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ORCH_BOARD_LABELS } from "../src/board-labels.ts";
import { InvalidArgumentError } from "../src/errors.ts";
import { gitExec } from "../src/github/git.ts";
import { isGhFailure } from "../src/github/exec.ts";
import { DEFAULT_GITHUB_REPO } from "../src/github/repo-handle.ts";
import { OperatorChannel } from "../src/operator-channel/index.ts";
import { closeRedisConnections } from "../src/redis/connection.ts";
import type {
  AlertsSummary,
  BoardSummary,
  CollectorResult,
  CostByClassSummary,
  CycleSummary,
  SchedulerSummary,
  TargetGitSummary,
  TargetSummary,
  TodaySummary,
} from "./ops-collect-logic.ts";
import { run as runOpsCollect } from "./ops-collect.ts";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DIGEST_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "digest-artifact", "artifact.json");

/** The Operator Channel kind the digest's link is sent as (a notice row in its per-kind table). */
export const DIGEST_NOTICE_KIND = "artifact:ready";

/** File name the uploaded data file carries in the artifact's Sources panel. */
export const DATA_FILE_NAME = "hydra-digest-data.json";

/** Board lanes an issue moves through, left to right, in the page's lane diagram. */
export const FLOW_LANES = [
  ORCH_BOARD_LABELS.needs_triage,
  ORCH_BOARD_LABELS.ready_for_agent,
  ORCH_BOARD_LABELS.needs_dev_resume,
  ORCH_BOARD_LABELS.needs_qa,
  ORCH_BOARD_LABELS.qa_passed,
] as const;

/** Board lanes that hold issues waiting on the operator. */
export const WAITING_LANES = [ORCH_BOARD_LABELS.hitl_grill, ORCH_BOARD_LABELS.blocked, ORCH_BOARD_LABELS.needs_info] as const;

const BLOB_URL = /^\/_blob\/[0-9a-f]{32}$/;

/** The ops-collect collectors the data file reads. */
export const DIGEST_COLLECTORS = ["cycles", "cost-by-class", "scheduler", "board", "alerts", "today", "target-git"] as const;

/** The JSON document `scripts/ops-collect.ts` prints. */
export interface OpsCollectOutput {
  generatedAt: string;
  target: TargetSummary;
  collectors: {
    cycles?: CollectorResult<CycleSummary>;
    "cost-by-class"?: CollectorResult<CostByClassSummary>;
    scheduler?: CollectorResult<SchedulerSummary>;
    board?: CollectorResult<BoardSummary>;
    alerts?: CollectorResult<AlertsSummary>;
    today?: CollectorResult<TodaySummary>;
    "target-git"?: CollectorResult<TargetGitSummary>;
  };
}

export interface DigestDataFile {
  sections: {
    summary: [Record<string, string | number | null>];
    merges: Array<{ pr: number; issue: number | null; kind: string; title: string; mergedAt: string; url: string }>;
    lanes: Array<{ lane: string; count: number; stage: "flow" | "waiting" }>;
    attention: Array<{ number: number; lane: string; title: string; url: string }>;
    classes: Array<{ class: string; tokens: number; sharePct: number; topSkills: string }>;
    anchors: Array<{ anchor: string; cycles: number }>;
    retries: Array<{ issue: string; dispatches: number; url: string }>;
    target_commits: Array<{ sha: string; kind: string; subject: string }>;
    alerts: Array<{ severity: string; type: string; message: string; at: string }>;
  };
  meta: Array<{ label: string; value: string; type?: "code"; lang?: string }>;
}

function okData<T>(r: CollectorResult<T> | undefined): T | null {
  return r && r.ok ? r.data : null;
}

/** A title's conventional-commit prefix (`cleanup(src/x): …` → `cleanup`), or `other`. */
export function kindOf(title: string): string {
  const m = /^([a-z]+)[(:!]/.exec(title);
  return m ? m[1] : "other";
}

/**
 * Map each squash-merged PR number to the issue it closed, from `git log
 * --oneline` lines of the form `subject (#<issue>) (#<pr>)`.
 */
export function issueByPr(gitLog: string): Map<number, number> {
  const map = new Map<number, number>();
  for (const line of gitLog.split("\n")) {
    const refs = [...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
    if (refs.length >= 2) map.set(refs[refs.length - 1], refs[0]);
  }
  return map;
}

const minutes = (sec: number | null | undefined): number | null =>
  sec === null || sec === undefined ? null : Math.round((sec / 60) * 10) / 10;

/** Build the digest page's data file from one ops-collect run. Pure. */
export function buildDigestDataset(collect: OpsCollectOutput, gitLog: string, scriptText: string): DigestDataFile {
  const c = collect.collectors;
  const cyc = okData(c.cycles);
  const cost = okData(c["cost-by-class"]);
  const sched = okData(c.scheduler);
  const board = okData(c.board);
  const alerts = okData(c.alerts);
  const today = okData(c.today);
  const tgit = okData(c["target-git"]);
  const issues = issueByPr(gitLog);
  const issueUrl = (n: number | string) => `https://github.com/${DEFAULT_GITHUB_REPO}/issues/${n}`;

  const byLabel = board?.byLabel ?? {};
  const samples = board?.samples ?? {};

  return {
    sections: {
      summary: [
        {
          generatedAt: collect.generatedAt,
          windowHours: today?.windowHours ?? null,
          merges24h: today?.mergeCount ?? null,
          runs24h: today?.runCount ?? null,
          issuesOpened: today?.issuesOpened ?? null,
          issuesClosed: today?.issuesClosed ?? null,
          openIssues: board?.open ?? null,
          tokens24h: cost?.totalTokens ?? null,
          tokenSource: cost?.source ?? null,
          cyclesSampled: cyc?.cycles ?? null,
          cyclesMerged: cyc?.merged ?? null,
          cyclesFailed: cyc?.failed ?? null,
          cyclesAbandoned: cyc?.abandoned ?? null,
          mergeRatePct: cyc?.mergeRatePct ?? null,
          medianCycleMin: minutes(cyc?.medianDurationSec),
          longestCycleMin: minutes(cyc?.maxDurationSec),
          schedulerRunning: sched ? (sched.running ? "running" : "stopped") : null,
          schedulerErrors: sched?.consecutiveErrors ?? null,
          alertsActive: alerts?.active ?? null,
          targetName: collect.target?.name ?? null,
          targetCommits24h: tgit?.commits ?? null,
          testsRecorded: cyc ? (cyc.testsLast > 0 ? "yes" : "no") : null,
          costRecorded: cyc ? (cyc.totalCostUsd === null ? "no" : "yes") : null,
          classesNotRecorded: cyc?.coverage ? cyc.coverage.classesNotRecorded.length : null,
        },
      ],
      merges: (today?.merges ?? []).map((m) => ({
        pr: m.prNumber,
        issue: issues.get(m.prNumber) ?? null,
        kind: kindOf(m.title),
        title: m.title.replace(/\s*\(#\d+\)\s*$/, ""),
        mergedAt: m.mergedAt,
        url: `https://github.com/${DEFAULT_GITHUB_REPO}/pull/${m.prNumber}`,
      })),
      lanes: board
        ? [
            ...FLOW_LANES.map((lane) => ({ lane, count: byLabel[lane] ?? 0, stage: "flow" as const })),
            ...WAITING_LANES.map((lane) => ({ lane, count: byLabel[lane] ?? 0, stage: "waiting" as const })),
          ]
        : [],
      attention: WAITING_LANES.flatMap((lane) =>
        (samples[lane] ?? []).map((s) => ({ number: s.number, lane, title: s.title, url: issueUrl(s.number) })),
      ),
      classes: (cost?.classes ?? [])
        .filter((k) => k.tokens > 0)
        .map((k) => ({ class: k.class, tokens: k.tokens, sharePct: k.sharePct, topSkills: k.topSkills.join(", ") })),
      anchors: Object.entries(cyc?.anchors ?? {})
        .map(([anchor, cycles]) => ({ anchor, cycles }))
        .sort((a, b) => b.cycles - a.cycles),
      retries: (cyc?.repeatedTasks ?? [])
        .map((r) => ({ issue: r.title, dispatches: r.count, url: issueUrl(r.title.split("-").pop() ?? "") }))
        .sort((a, b) => b.dispatches - a.dispatches),
      target_commits: (tgit?.commitSample ?? []).map((line) => {
        const space = line.indexOf(" ");
        const subject = space < 0 ? "" : line.slice(space + 1);
        return { sha: space < 0 ? line : line.slice(0, space), kind: kindOf(subject), subject };
      }),
      alerts: (alerts?.recent ?? []).map((a) => ({ severity: a.severity, type: a.type, message: a.message, at: a.timestamp })),
    },
    meta: [
      { label: "scripts/digest-artifact.ts", value: scriptText, type: "code", lang: "typescript" },
      { label: "Input", value: "scripts/ops-collect.ts output and git log --oneline, as run by /hydra-digest" },
      { label: "Collected at", value: collect.generatedAt },
    ],
  };
}

/** The dataset fields that point the page at an uploaded data file. */
export function datasetPatch(blobUrl: string, now: Date): Record<string, unknown> {
  if (!BLOB_URL.test(blobUrl)) {
    throw new InvalidArgumentError(`--blob-url must look like /_blob/<32 hex characters>, got ${JSON.stringify(blobUrl)}`);
  }
  return {
    source: { kind: "file", url: blobUrl, name: DATA_FILE_NAME, format: "json" },
    updated: { at: now.toISOString(), by: "/hydra-digest" },
  };
}

export interface DigestArtifactConfig {
  artifactUrl: string;
  datasetId: string;
}

/** Read and check the digest artifact config. */
export function readConfig(path: string = DIGEST_ARTIFACT_CONFIG): DigestArtifactConfig {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const cfg = raw as Partial<DigestArtifactConfig>;
  if (typeof cfg.artifactUrl !== "string" || !cfg.artifactUrl.startsWith("https://claude.ai/")) {
    throw new InvalidArgumentError(`${path}: artifactUrl must be a https://claude.ai/ artifact link`);
  }
  if (typeof cfg.datasetId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cfg.datasetId)) {
    throw new InvalidArgumentError(`${path}: datasetId must be 1-64 letters, digits, _ or -`);
  }
  return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId };
}

const USAGE = [
  "Usage:",
  "  npx tsx scripts/digest-artifact.ts build [--window-hours N] [--count N] [--out <data.json>]",
  "  npx tsx scripts/digest-artifact.ts patch --blob-url </_blob/<id>>",
  "  npx tsx scripts/digest-artifact.ts notify [--summary <one line>]",
].join("\n");

/** The live reads `build` makes and the channel `notify` reports to; tests pass fakes. */
export interface BuildDeps {
  collect: (windowHours: number, count: number) => Promise<OpsCollectOutput>;
  gitLog: (windowHours: number) => Promise<string>;
  notify: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
}

export const liveDeps: BuildDeps = {
  collect: async (windowHours, count) => {
    const out = await runOpsCollect(["--collectors", DIGEST_COLLECTORS.join(","), "--window-hours", String(windowHours), "--count", String(count)]);
    return JSON.parse(out) as OpsCollectOutput;
  },
  gitLog: async (windowHours) => {
    const r = await gitExec(["log", "--oneline", `--since=${windowHours} hours ago`], { cwd: REPO_ROOT });
    if (!isGhFailure(r)) return r.data.stdout;
    process.stderr.write(`digest-artifact: git log failed (${r.code}); merges carry no issue refs\n`);
    return "";
  },
  notify: (kind, payload) => new OperatorChannel().report(kind, payload),
};

function positiveInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError(`${flag} must be a positive whole number, got ${JSON.stringify(raw)}`);
  return n;
}

/** Run one CLI mode and return what it prints. */
export async function main(argv: string[], deps: BuildDeps = liveDeps): Promise<Record<string, unknown>> {
  const [mode, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      "window-hours": { type: "string" },
      count: { type: "string" },
      out: { type: "string" },
      "blob-url": { type: "string" },
      summary: { type: "string" },
    },
  });
  if (mode === "build") {
    const cfg = readConfig();
    const windowHours = positiveInt(values["window-hours"], "--window-hours", 24);
    const count = positiveInt(values.count, "--count", 50);
    const [collect, gitLog] = await Promise.all([deps.collect(windowHours, count), deps.gitLog(windowHours)]);
    const dataFile = values.out ?? join(mkdtempSync(join(tmpdir(), "hydra-digest-")), DATA_FILE_NAME);
    writeFileSync(dataFile, JSON.stringify(buildDigestDataset(collect, gitLog, readFileSync(fileURLToPath(import.meta.url), "utf8")), null, 1));
    return { artifactUrl: cfg.artifactUrl, datasetId: cfg.datasetId, dataFile };
  }
  if (mode === "patch") {
    if (!values["blob-url"]) throw new InvalidArgumentError(`patch needs --blob-url\n${USAGE}`);
    return datasetPatch(values["blob-url"], new Date());
  }
  if (mode === "notify") {
    const cfg = readConfig();
    const payload: Record<string, unknown> = { name: "Hydra digest", url: cfg.artifactUrl };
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
