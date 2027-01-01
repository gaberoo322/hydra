/**
 * scripts/digest-artifact.ts — the data side of the Hydra Daily Digest page.
 *
 * `/hydra-digest` collects with `scripts/ops-collect.ts`; this module turns that
 * output into the one data file the digest artifact page reads. It has no CLI:
 * it exports the page's `ArtifactPageDef` (registered in
 * `scripts/lib/artifact-page-registry.ts`) and `scripts/artifact-page.ts` builds,
 * patches and notifies it like every page.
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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCH_BOARD_LABELS } from "../src/board-labels.ts";
import { gitExec } from "../src/github/git.ts";
import { isGhFailure } from "../src/github/exec.ts";
import { DEFAULT_GITHUB_REPO } from "../src/github/repo-handle.ts";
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
import type { ArtifactBuildOptions, ArtifactPageBuild, ArtifactPageDef } from "./lib/artifact-page.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DIGEST_ARTIFACT_CONFIG = join(REPO_ROOT, "config", "orchestrator", "digest-artifact", "artifact.json");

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

/** The live reads `build` makes; tests pass fakes. */
export interface BuildDeps {
  collect: (windowHours: number, count: number) => Promise<OpsCollectOutput>;
  gitLog: (windowHours: number) => Promise<string>;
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
};

/** Collect over the window and shape the data file. The summary is null: the digest's notice carries the agent-written Headline. */
export async function buildDigestPage(opts: ArtifactBuildOptions, deps: BuildDeps = liveDeps): Promise<ArtifactPageBuild> {
  const [collect, gitLog] = await Promise.all([deps.collect(opts.windowHours, opts.count), deps.gitLog(opts.windowHours)]);
  return { data: buildDigestDataset(collect, gitLog, readFileSync(fileURLToPath(import.meta.url), "utf8")), summary: null };
}

export const DIGEST_PAGE: ArtifactPageDef = {
  id: "digest",
  script: "scripts/digest-artifact.ts",
  configPath: DIGEST_ARTIFACT_CONFIG,
  dataFileName: DATA_FILE_NAME,
  noticeName: "Hydra digest",
  refreshedBy: "/hydra-digest",
  build: (opts) => buildDigestPage(opts),
};
