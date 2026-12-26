/**
 * scripts/ops-collect-logic.ts — pure collectors behind the operator
 * diagnostics CLI (`scripts/ops-collect.ts`). The operator playbooks
 * call the CLI instead of parsing JSON inline.
 *
 * Every collector is pure over already-fetched raw data and never throws: it
 * returns one {@link CollectorResult}. I/O (HTTP, Redis, gh, systemctl,
 * journalctl, git, fs) lives in the CLI shell, which feeds raw values in here.
 */
import {
  DEFAULT_REDIS_BACKUP_DIR,
  DEFAULT_REDIS_BACKUP_STALE_HOURS,
  decideRedisBackup,
} from "../src/watchdog/redis-backup.ts";
import type { UnmeteredReason } from "../src/schemas/allocation-query.ts";
import { countsAsMerge } from "../src/metrics/merge-predicate.ts";
import { computeRollingMergeRateFromTrend } from "../src/metrics/stats-projection.ts";

/** A failed or skipped collector. `skipped` marks "not applicable here", not an error. */
export interface CollectorFailure {
  ok: false;
  code: string;
  reason: string;
  skipped?: true;
}

export type CollectorResult<T> = { ok: true; data: T } | CollectorFailure;

/** A collector that ran and failed. */
export function fail(code: string, reason: string): CollectorFailure {
  return { ok: false, code, reason };
}

/** A collector that does not apply (unresolved Target, missing Target capability). */
export function skip(code: string, reason: string): CollectorFailure {
  return { ok: false, skipped: true, code, reason };
}

/** Days a module may sit wire-or-retire before it counts as past grace. */
export const WIRING_GRACE_DAYS = 45;
/** Soft SLO: days past grace a wire-or-retire module may wait for a verdict. */
export const WIRING_SLO_DAYS = 30;
/** Hours after which the newest Redis backup is stale. */
export const REDIS_BACKUP_STALE_HOURS = DEFAULT_REDIS_BACKUP_STALE_HOURS;
/** Directory the Redis backup timer writes into. */
export const REDIS_BACKUP_DIR = DEFAULT_REDIS_BACKUP_DIR;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function objects(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v.map(obj).filter((x) => x !== null) as Array<Record<string, unknown>>) : [];
}

// ---------------------------------------------------------------------------
// Target
// ---------------------------------------------------------------------------

export interface TargetSummary {
  resolved: boolean;
  name: string | null;
  note: string;
}

/** Summarise the Target identity facts; unresolved when name or workspace is empty. */
export function summariseTarget(facts: unknown): TargetSummary {
  const f = obj(facts);
  const name = str(f?.name);
  const workspace = str(f?.workspace);
  if (!name || !workspace) {
    return { resolved: false, name: name || null, note: "Target unresolved (config/target.json name or workspace missing)" };
  }
  const manifest = obj(f?.manifest);
  const manifestNote = manifest?.ok === false ? `; manifest invalid: ${strings(manifest.errors).join("; ")}` : "";
  return {
    resolved: true,
    name,
    note: `name=${name} ws=${workspace} service=${str(f?.serviceName) || "<unresolved>"}${manifestNote}`,
  };
}

/** Workspace and app directory of resolved Target facts; null when the facts carry no workspace. */
export function targetPaths(facts: unknown): { workspace: string; appDir: string } | null {
  const f = obj(facts);
  const workspace = f ? str(f.workspace) : "";
  if (!f || !workspace) return null;
  const manifest = obj(f.manifest);
  const sub = manifest && manifest.ok === true ? str(manifest.appSubdir) : "";
  return { workspace, appDir: sub ? `${workspace.replace(/\/+$/, "")}/${sub}` : workspace };
}

// ---------------------------------------------------------------------------
// cycles
// ---------------------------------------------------------------------------

export interface CycleSummary {
  cycles: number;
  merged: number;
  failed: number;
  abandoned: number;
  mergeRatePct: number;
  fixes: number;
  features: number;
  avgDurationSec: number | null;
  medianDurationSec: number | null;
  maxDurationSec: number | null;
  avgCostUsd: number | null;
  totalCostUsd: number | null;
  testsFirst: number;
  testsLast: number;
  testsDelta: number;
  anchors: Record<string, number>;
  repeatedTasks: Array<{ title: string; count: number }>;
  recent: Array<{ status: "merged" | "failed" | "abandoned" | "completed"; title: string }>;
  coverage: { recordedClasses: string[]; classesNotRecorded: string[] } | null;
}

const FIX_ANCHORS = new Set(["prior-failure", "failing-test"]);

/** Summarise a `/api/metrics` response (newest cycle first in `trend`). */
export function collectCycles(raw: unknown): CollectorResult<CycleSummary> {
  const body = obj(raw);
  if (!body) return fail("bad-input", "metrics response is not an object");
  const rawTrend = Array.isArray(body.trend) ? body.trend : Array.isArray(body.metrics) ? body.metrics : null;
  if (rawTrend === null) return fail("bad-input", "metrics response has no trend array");
  const trend = objects(rawTrend);
  if (trend.length === 0) return fail("no-data", "no cycle metrics recorded");

  const count = (key: string) => trend.filter((m) => num(m[key]) > 0).length;
  const durations = trend
    .map((m) => num(m.totalDurationMs))
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
  const costs = trend.map((m) => num(m.costUsd)).filter((c) => c > 0);
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const anchors: Record<string, number> = {};
  const titles = new Map<string, number>();
  for (const m of trend) {
    const a = str(m.anchorType) || "unknown";
    anchors[a] = (anchors[a] ?? 0) + 1;
    const t = str(m.taskTitle);
    if (t) titles.set(t, (titles.get(t) ?? 0) + 1);
  }
  // The merged-task counter is also written for every completed dispatch, so merges are
  // counted by the one shared predicate, never by a raw counter test.
  const mergedRows = trend.filter(countsAsMerge);
  const merged = mergedRows.length;
  const fixes = mergedRows.filter((m) => FIX_ANCHORS.has(str(m.anchorType))).length;
  const testsLast = num(trend[0].testsAfter);
  const testsFirst = num(trend[trend.length - 1].testsAfter);
  const cov = obj(body.coverage);
  return {
    ok: true,
    data: {
      cycles: trend.length,
      merged,
      failed: count("tasksFailed"),
      abandoned: count("tasksAbandoned"),
      // Non-empty trend, so the shared rolling rate is a number.
      mergeRatePct: computeRollingMergeRateFromTrend(trend) ?? 0,
      fixes,
      features: merged - fixes,
      avgDurationSec: durations.length
        ? Math.floor(durations.reduce((a, b) => a + b, 0) / durations.length / 1000)
        : null,
      medianDurationSec: durations.length ? Math.floor(durations[Math.floor(durations.length / 2)] / 1000) : null,
      maxDurationSec: durations.length ? Math.floor(durations[durations.length - 1] / 1000) : null,
      avgCostUsd: costs.length ? Math.round((totalCost / costs.length) * 100) / 100 : null,
      totalCostUsd: costs.length ? Math.round(totalCost * 100) / 100 : null,
      testsFirst,
      testsLast,
      testsDelta: testsLast - testsFirst,
      anchors,
      repeatedTasks: [...titles].filter(([, c]) => c > 1).map(([title, c]) => ({ title, count: c })),
      recent: trend.slice(0, 5).map((m) => ({
        status: countsAsMerge(m)
          ? "merged"
          : num(m.tasksFailed) > 0
            ? "failed"
            : num(m.tasksAbandoned) > 0
              ? "abandoned"
              : "completed",
        title: (str(m.taskTitle) || "?").slice(0, 80),
      })),
      coverage: cov
        ? { recordedClasses: strings(cov.recordedClasses), classesNotRecorded: strings(cov.classesNotRecorded) }
        : null,
    },
  };
}

// ---------------------------------------------------------------------------
// memory
// ---------------------------------------------------------------------------

export interface MemorySummary {
  agent: string;
  patterns: number;
  totalHits: number;
  bytes: number;
  lastSeen: string | null;
  topCategories: Array<{ category: string; hits: number }>;
}

/** Summarise one agent's consolidated `:patterns` JSON string (null = key absent). */
export function collectAgentMemory(agent: string, raw: string | null): CollectorResult<MemorySummary> {
  if (raw === null || raw === "") {
    return { ok: true, data: { agent, patterns: 0, totalHits: 0, bytes: 0, lastSeen: null, topCategories: [] } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    /* intentional: error is returned as the collector result, not swallowed */
    return fail("parse-error", `${agent}: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) return fail("parse-error", `${agent}: patterns value is not an array`);
  const rows = objects(parsed);
  const cats = new Map<string, number>();
  let lastSeen = "";
  for (const p of rows) {
    const c = str(p.category) || "?";
    cats.set(c, (cats.get(c) ?? 0) + num(p.hitCount));
    if (str(p.lastSeen) > lastSeen) lastSeen = str(p.lastSeen);
  }
  return {
    ok: true,
    data: {
      agent,
      patterns: parsed.length,
      totalHits: rows.reduce((s, p) => s + num(p.hitCount), 0),
      bytes: raw.length,
      lastSeen: lastSeen || null,
      topCategories: [...cats]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([category, hits]) => ({ category, hits })),
    },
  };
}

/** One agent's raw read: the `:patterns` string (null = key absent) or the read error. */
export type AgentMemoryRead = { agent: string; raw: string | null } | { agent: string; error: string };

export interface MemoryReport {
  agents: MemorySummary[];
  failed: Array<{ agent: string; code: string; reason: string }>;
}

/**
 * Summarise every learning agent's memory as ONE result: ok while at least one
 * agent was read, a single failure when none could be.
 */
export function collectMemory(reads: AgentMemoryRead[]): CollectorResult<MemoryReport> {
  if (reads.length === 0) return fail("no-agents", "the class taxonomy names no learning agent");
  const report: MemoryReport = { agents: [], failed: [] };
  for (const r of reads) {
    if ("error" in r) {
      report.failed.push({ agent: r.agent, code: "redis-error", reason: r.error });
      continue;
    }
    const one = collectAgentMemory(r.agent, r.raw);
    if (one.ok === false) report.failed.push({ agent: r.agent, code: one.code, reason: one.reason });
    else report.agents.push(one.data);
  }
  if (report.agents.length === 0) {
    return fail("memory-unavailable", report.failed.map((f) => `${f.agent}: ${f.reason}`).join("; "));
  }
  return { ok: true, data: report };
}

/** Distinct non-null `learningAgent` values of a classes.json document. */
export function learningAgents(classesDoc: unknown): string[] {
  const out = new Set<string>();
  for (const r of objects(obj(classesDoc)?.classes)) {
    const a = str(r.learningAgent);
    if (a) out.add(a);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------
// board
// ---------------------------------------------------------------------------

export interface BoardSummary {
  open: number;
  /** True when the read hit its row limit, so counts are a floor. */
  truncated: boolean;
  byLabel: Record<string, number>;
  /** Up to three issues per label, in read order. */
  samples: Record<string, Array<{ number: number; title: string }>>;
}

/** Count open issues per label. `limit` is the row limit the read was made with. */
export function collectBoard(raw: unknown, limit?: number): CollectorResult<BoardSummary> {
  if (!Array.isArray(raw)) return fail("bad-input", "issue list is not an array");
  const byLabel: Record<string, number> = {};
  const samples: BoardSummary["samples"] = {};
  for (const issue of objects(raw)) {
    if (!Array.isArray(issue.labels)) continue;
    for (const l of issue.labels) {
      const name = typeof l === "string" ? l : str(obj(l)?.name);
      if (!name) continue;
      byLabel[name] = (byLabel[name] ?? 0) + 1;
      const list = (samples[name] ??= []);
      if (list.length < 3 && issue.number !== undefined) {
        list.push({ number: num(issue.number), title: str(issue.title).slice(0, 80) });
      }
    }
  }
  return {
    ok: true,
    data: { open: raw.length, truncated: limit !== undefined && raw.length >= limit, byLabel, samples },
  };
}

// ---------------------------------------------------------------------------
// scheduler
// ---------------------------------------------------------------------------

export interface SchedulerSummary {
  running: boolean;
  cyclesRun: number;
  consecutiveErrors: number;
}

/** Summarise `/api/scheduler/status`. */
export function collectScheduler(raw: unknown): CollectorResult<SchedulerSummary> {
  const s = obj(raw);
  if (!s) return fail("bad-input", "scheduler status is not an object");
  return {
    ok: true,
    data: { running: s.running === true, cyclesRun: num(s.cyclesRun), consecutiveErrors: num(s.consecutiveErrors) },
  };
}

// ---------------------------------------------------------------------------
// alerts
// ---------------------------------------------------------------------------

export interface AlertsSummary {
  scanned: number;
  active: number;
  bySeverity: Record<string, number>;
  recent: Array<{ severity: string; timestamp: string; type: string; message: string }>;
}

/** Summarise `/api/alerts`: undismissed alerts by severity, ten most recent. */
export function collectAlerts(raw: unknown): CollectorResult<AlertsSummary> {
  const list = Array.isArray(raw) ? raw : obj(raw)?.alerts;
  if (!Array.isArray(list)) return fail("bad-input", "alerts response has no alerts array");
  const active = objects(list).filter((a) => a.dismissed !== true);
  const bySeverity: Record<string, number> = {};
  for (const a of active) {
    const sev = str(a.severity) || "unknown";
    bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
  }
  return {
    ok: true,
    data: {
      scanned: list.length,
      active: active.length,
      bySeverity,
      recent: active.slice(0, 10).map((a) => ({
        severity: str(a.severity) || "unknown",
        timestamp: str(a.timestamp),
        type: str(a.type),
        message: str(a.message).slice(0, 120),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// redis-server
// ---------------------------------------------------------------------------

export interface RedisServerSummary {
  usedMemoryBytes: number | null;
  usedMemoryHuman: string | null;
  maxMemoryHuman: string | null;
  keys: number | null;
}

/** Summarise a Redis `INFO memory` text and a DBSIZE reply. */
export function collectRedisServer(info: unknown, dbsize: unknown): CollectorResult<RedisServerSummary> {
  if (typeof info !== "string") return fail("bad-input", "INFO memory reply is not text");
  const field = (name: string): string | null => {
    const m = info.match(new RegExp(`^${name}:(.*)$`, "m"));
    return m ? m[1].trim() : null;
  };
  const used = field("used_memory");
  if (used === null) return fail("bad-input", "INFO memory reply has no used_memory field");
  const keys = Number(dbsize);
  return {
    ok: true,
    data: {
      usedMemoryBytes: Number.isFinite(Number(used)) ? Number(used) : null,
      usedMemoryHuman: field("used_memory_human"),
      maxMemoryHuman: field("maxmemory_human"),
      keys: dbsize !== null && dbsize !== undefined && Number.isFinite(keys) ? keys : null,
    },
  };
}

// ---------------------------------------------------------------------------
// timers
// ---------------------------------------------------------------------------

/** One live timer as the Host-Probe Adapter reports it (epoch microseconds, 0 = none). */
export interface LiveTimer {
  unit: string;
  last: number;
  next: number;
}

export interface TimerRow {
  unit: string;
  /** `systemctl is-enabled` state word; null when it could not be read. */
  enabled: string | null;
  loaded: boolean;
  last: string | null;
  next: string | null;
}

export interface TimersSummary {
  repo: TimerRow[];
  findings: string[];
  target:
    | { status: "skipped"; reason: string }
    | { status: "none"; pattern: string }
    | { status: "ok"; pattern: string; timers: TimerRow[] };
  liveReadError: string | null;
}

/** Repo-owned timer units: every `*.timer` file name of `scripts/systemd/`. */
export function repoTimerUnits(fileNames: string[]): string[] {
  return fileNames.filter((f) => f.endsWith(".timer")).sort();
}

/** Glob the Target's timers are discovered by: units named after its slug. */
export function targetTimerPattern(targetName: string): string {
  return `${targetName}-*.timer`;
}

function usToIso(us: number): string | null {
  return us > 0 ? new Date(us / 1000).toISOString() : null;
}

export interface TimersInput {
  /** File names found in `scripts/systemd/`. */
  systemdFiles: string[];
  /** `is-enabled` state per repo timer unit; null when the probe failed. */
  enabledStates: Record<string, string | null>;
  /** Live timers, or the probe failure code. */
  live: LiveTimer[] | { error: string };
  /** Resolved Target name; null when the Target is unresolved. */
  targetName: string | null;
}

/**
 * Join the repo-owned timer set (the `scripts/systemd/*.timer` glob) and the
 * resolved Target's timers against the live systemd state. Every entry of
 * `findings` is a defect: a repo timer that is not enabled, or enabled and
 * never fired, and/or enabled with no next run (both are reported). A timer
 * whose is-enabled probe was lost has `enabled: null` and yields no finding.
 */
export function collectTimers(input: TimersInput): CollectorResult<TimersSummary> {
  const units = repoTimerUnits(input.systemdFiles);
  if (units.length === 0) return fail("no-timers", "scripts/systemd holds no *.timer file");
  const liveError = Array.isArray(input.live) ? null : input.live.error;
  const live = Array.isArray(input.live) ? input.live : [];
  if (liveError !== null && units.every((u) => (input.enabledStates[u] ?? null) === null)) {
    return fail("host-probe-failed", `systemd unreadable (${liveError})`);
  }
  const byUnit = new Map(live.map((t) => [t.unit, t] as const));
  const row = (unit: string, enabled: string | null): TimerRow => {
    const t = byUnit.get(unit);
    return { unit, enabled, loaded: t !== undefined, last: t ? usToIso(t.last) : null, next: t ? usToIso(t.next) : null };
  };
  const repo = units.map((u) => row(u, input.enabledStates[u] ?? null));
  const findings: string[] = [];
  for (const r of repo) {
    // A lost is-enabled probe (null) is unknown state, never a finding.
    if (r.enabled === null) continue;
    if (r.enabled !== "enabled") {
      findings.push(`TIMER NOT ENABLED: ${r.unit} (${r.enabled})`);
      continue;
    }
    if (liveError !== null) continue;
    if (r.last === null) findings.push(`TIMER NEVER FIRED: ${r.unit}`);
    if (r.next === null) findings.push(`TIMER NOT SCHEDULED: ${r.unit}`);
  }
  let target: TimersSummary["target"];
  if (!input.targetName) {
    target = { status: "skipped", reason: "Target unresolved" };
  } else {
    const prefix = `${input.targetName}-`;
    const mine = live.filter((t) => t.unit.startsWith(prefix) && t.unit.endsWith(".timer"));
    const pattern = targetTimerPattern(input.targetName);
    target = mine.length
      ? { status: "ok", pattern, timers: mine.map((t) => row(t.unit, null)).sort((a, b) => a.unit.localeCompare(b.unit)) }
      : { status: "none", pattern };
  }
  return { ok: true, data: { repo, findings, target, liveReadError: liveError } };
}

// ---------------------------------------------------------------------------
// redis-backup
// ---------------------------------------------------------------------------

export interface RedisBackupSummary {
  dir: string;
  newest: string | null;
  ageHours: number | null;
  staleAfterHours: number;
  stale: boolean;
}

const BACKUP_NAME = /^hydra-redis-.*\.rdb\.gz$/;

/** Age of the newest Redis backup; a missing backup counts as stale. */
export function collectRedisBackup(
  files: Array<{ name: string; mtimeMs: number }>,
  nowMs: number,
): CollectorResult<RedisBackupSummary> {
  const dumps = files.filter((f) => BACKUP_NAME.test(f.name)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const base = { dir: REDIS_BACKUP_DIR, staleAfterHours: REDIS_BACKUP_STALE_HOURS };
  if (dumps.length === 0) return { ok: true, data: { ...base, newest: null, ageHours: null, stale: true } };
  // Same verdict as the freshness watchdog: stale at or past the threshold.
  const verdict = decideRedisBackup(
    { name: dumps[0].name, mtimeS: Math.floor(dumps[0].mtimeMs / 1000) },
    Math.floor(nowMs / 1000),
    REDIS_BACKUP_STALE_HOURS,
  );
  return {
    ok: true,
    data: { ...base, newest: dumps[0].name, ageHours: Math.floor(verdict.ageS / 3600), stale: verdict.stale },
  };
}

// ---------------------------------------------------------------------------
// journal-errors
// ---------------------------------------------------------------------------

export interface JournalErrorsSummary {
  unit: string;
  windowHours: number;
  matched: number;
  lines: string[];
  truncated: boolean;
  timedOut: boolean;
}

const ERROR_LINE = /error|fail|reject|crash|fatal/i;
/**
 * A pino JSON line's numeric level: the journal prefix (`node[1]: `) is
 * skipped, the rest from the first `{` must parse as a JSON object whose
 * `level` is a number. Anything else (plain text quoting JSON, malformed
 * JSON, a string level) is not a pino line and returns null.
 */
function pinoLevel(line: string): number | null {
  const start = line.indexOf("{");
  if (start < 0) return null;
  try {
    const parsed: unknown = JSON.parse(line.slice(start));
    const level = obj(parsed)?.level;
    return typeof level === "number" ? level : null;
  } catch {
    // intentional: not JSON, so the line is plain text and is judged by its words
    return null;
  }
}
/** pino's `error` level; `fatal` is 60. Lower levels are never error lines. */
const PINO_ERROR_LEVEL = 50;
/**
 * Zero counters (`0 failed`, `0 errors`) read as error words but report none.
 * Lowercase plural/past forms only, so `0 Error: boom` is still an error.
 */
const ZERO_COUNT = /\b0 (?:failed|failures|errors|rejected)\b/g;

/**
 * Whether one journal line is an error. A pino JSON line is judged by its
 * level alone, so an info line whose fields mention `cyclesFailed` is not an
 * error; a plain-text line is judged by its words, minus zero counters.
 */
function isErrorLine(line: string): boolean {
  if (line.includes("DeprecationWarning")) return false;
  const level = pinoLevel(line);
  if (level !== null) return level >= PINO_ERROR_LEVEL;
  return ERROR_LINE.test(line.replace(ZERO_COUNT, ""));
}

/** The last ten error lines of a journal slice (see {@link isErrorLine}). */
export function collectJournalErrors(
  slice: { text: string; truncated?: boolean; timedOut?: boolean },
  unit: string,
  windowHours: number,
): CollectorResult<JournalErrorsSummary> {
  if (typeof slice?.text !== "string") return fail("bad-input", "journal slice has no text");
  const hits = slice.text
    .split("\n")
    .filter(isErrorLine);
  return {
    ok: true,
    data: {
      unit,
      windowHours,
      matched: hits.length,
      lines: hits.slice(-10).map((l) => l.slice(0, 300)),
      truncated: slice.truncated === true,
      timedOut: slice.timedOut === true,
    },
  };
}

// ---------------------------------------------------------------------------
// target-git
// ---------------------------------------------------------------------------

export interface TargetGitSummary {
  windowHours: number;
  dirtyFiles: number;
  dirtySample: string[];
  commits: number;
  commitSample: string[];
}

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "");
}

/** Summarise `git status --short` and `git log --oneline --since` of the Target checkout. */
export function collectTargetGit(statusOut: string, logOut: string, windowHours: number): CollectorResult<TargetGitSummary> {
  const dirty = lines(statusOut);
  const commits = lines(logOut);
  return {
    ok: true,
    data: {
      windowHours,
      dirtyFiles: dirty.length,
      dirtySample: dirty.slice(0, 10),
      commits: commits.length,
      commitSample: commits.slice(0, 10),
    },
  };
}

// ---------------------------------------------------------------------------
// kill-chain
// ---------------------------------------------------------------------------

export interface LedgerRow {
  path: string;
  status: string;
  lastTouched: string;
}

const LEDGER_ROW = /^\|\s*`([^`]+)`\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*$/;

/** Parse the wiring ledger's table rows (path, status, reason, last-touched). */
export function parseLedger(text: string): LedgerRow[] {
  const rows: LedgerRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(LEDGER_ROW);
    if (m) rows.push({ path: m[1].trim(), status: m[2].trim(), lastTouched: m[4].trim() });
  }
  return rows;
}

/**
 * Days a module has sat past the grace window, or null when its last-touched
 * date is not a valid `YYYY-MM-DD` (age unknown, so never flagged).
 */
export function daysPastGrace(lastTouched: string, nowMs: number): number | null {
  const m = lastTouched.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const touched = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(touched).toISOString().slice(0, 10) !== lastTouched) return null;
  const now = new Date(nowMs);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((today - touched) / DAY_MS) - WIRING_GRACE_DAYS;
}

export interface KillChainSummary {
  /** `FLAG` when a wire-or-retire module is past the soft SLO; else `quiet`. */
  verdict: "quiet" | "FLAG";
  ledger: {
    modules: number;
    wireOrRetire: number;
    awaitingWiring: number;
    protectedProvider: number;
    oldestPastGrace: { daysPastGrace: number; path: string } | null;
    breachCount: number;
    breaches: Array<{ daysPastGrace: number; path: string }>;
  } | null;
  ledgerNote: string | null;
  baseline: {
    unusedExports: number | null;
    unreachableProductionFiles: number | null;
    testOnlyModules: number | null;
    orphanModules: number | null;
  } | null;
  baselineNote: string | null;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Summarise the Target's committed wiring ledger and dead-code baseline. A
 * null text means the Target does not carry that file; the matching section is
 * null with a note. The caller skips the collector when both are absent.
 */
export function collectKillChain(
  ledgerText: string | null,
  baselineText: string | null,
  nowMs: number,
): CollectorResult<KillChainSummary> {
  const out: KillChainSummary = {
    verdict: "quiet",
    ledger: null,
    ledgerNote: ledgerText === null ? "ledger absent" : null,
    baseline: null,
    baselineNote: baselineText === null ? "baseline absent" : null,
  };
  if (baselineText !== null) {
    try {
      const b = obj(JSON.parse(baselineText)) ?? {};
      out.baseline = {
        unusedExports: finiteOrNull(b.unusedExports),
        unreachableProductionFiles: finiteOrNull(b.unreachableProductionFiles),
        testOnlyModules: finiteOrNull(b.testOnlyModules),
        orphanModules: finiteOrNull(b.orphanModules),
      };
    } catch (err) {
      /* intentional: an unparseable baseline is reported in the note, the ledger still renders */
      out.baselineNote = `baseline unparseable: ${(err as Error).message}`;
    }
  }
  if (ledgerText !== null) {
    const rows = parseLedger(ledgerText);
    const wor = rows.filter((r) => r.status === "wire-or-retire");
    const ages = wor
      .map((r) => ({ daysPastGrace: daysPastGrace(r.lastTouched, nowMs), path: r.path }))
      .filter((a): a is { daysPastGrace: number; path: string } => a.daysPastGrace !== null)
      .sort((a, b) => b.daysPastGrace - a.daysPastGrace);
    const breaches = ages.filter((a) => a.daysPastGrace > WIRING_SLO_DAYS);
    out.ledger = {
      modules: rows.length,
      wireOrRetire: wor.length,
      awaitingWiring: rows.filter((r) => r.status === "awaiting-wiring").length,
      protectedProvider: rows.filter((r) => r.status === "protected-provider").length,
      oldestPastGrace: ages[0] ?? null,
      breachCount: breaches.length,
      breaches: breaches.slice(0, 5),
    };
    if (breaches.length > 0) out.verdict = "FLAG";
  }
  return { ok: true, data: out };
}

// ---------------------------------------------------------------------------
// reframe-saves
// ---------------------------------------------------------------------------

export interface ReframeSavesSummary {
  windowHours: number;
  count: number;
  /** Reframe-save events with no usable timestamp; excluded from `count`. */
  undateable: number;
  scanned: number;
  sample: Array<{ timestamp: string; anchorRef: string; reason: string }>;
}

const REFRAME_SAVE_TYPE = "target:reframe-save";

/**
 * Count `target:reframe-save` events of a notifications read inside the window.
 * Windows on the envelope's ISO `timestamp`; an event without a parseable one
 * is excluded and counted as undateable.
 */
export function collectReframeSaves(raw: unknown, nowMs: number, windowHours: number): CollectorResult<ReframeSavesSummary> {
  if (!Array.isArray(raw)) return fail("bad-input", "notifications read is not an array");
  const sinceMs = nowMs - windowHours * HOUR_MS;
  const saves: Array<Record<string, unknown>> = [];
  let undateable = 0;
  for (const e of objects(raw)) {
    if (e.type !== REFRAME_SAVE_TYPE) continue;
    const ms = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    if (!Number.isFinite(ms)) undateable += 1;
    else if (ms >= sinceMs) saves.push(e);
  }
  return {
    ok: true,
    data: {
      windowHours,
      count: saves.length,
      undateable,
      scanned: raw.length,
      sample: saves.slice(0, 5).map((e) => {
        const p = obj(e.payload) ?? {};
        return { timestamp: str(e.timestamp), anchorRef: str(p.anchorRef), reason: str(p.reason).slice(0, 120) };
      }),
    },
  };
}

// ---------------------------------------------------------------------------
// cost-by-class
// ---------------------------------------------------------------------------

export interface CostByClassSummary {
  date: string;
  window: unknown;
  source: string;
  totalTokens: number;
  classes: Array<{ class: string; tokens: number; sharePct: number; topSkills: string[] }>;
}

/** Summarise `/api/metrics/cost-by-class`, classes ranked by tokens. */
export function collectCostByClass(raw: unknown): CollectorResult<CostByClassSummary> {
  const body = obj(raw);
  const byClass = obj(body?.byClass);
  if (!body || !byClass) return fail("bad-input", "cost-by-class response has no byClass object");
  const classes = Object.entries(byClass)
    .map(([name, v]) => {
      const c = obj(v) ?? {};
      return {
        class: name,
        tokens: num(c.tokens),
        sharePct: Math.round(num(c.fraction) * 1000) / 10,
        topSkills: objects(c.skills)
          .sort((a, b) => num(b.tokens) - num(a.tokens))
          .slice(0, 3)
          .map((s) => str(s.skill)),
      };
    })
    .sort((a, b) => b.tokens - a.tokens);
  return {
    ok: true,
    data: {
      date: str(body.date),
      window: body.window ?? null,
      source: str(body.source) || "unknown",
      totalTokens: num(body.totalTokens),
      classes,
    },
  };
}

// ---------------------------------------------------------------------------
// today
// ---------------------------------------------------------------------------

export interface TodaySummary {
  windowHours: number;
  mergeCount: number;
  runCount: number;
  costSpent: unknown;
  headroom: unknown;
  issuesOpened: number;
  /** Issues closed in the window; null when the board read failed. */
  issuesClosed: number | null;
  issuesClosedNote: string | null;
  merges: Array<{ prNumber: number; title: string; tier: string; classLabel: string; mergedAt: string }>;
  /** True when the merges read failed: `merges: []` then means "could not read", not "none". */
  mergesUnavailable: boolean;
  /** True when the read hit its request limit and the oldest fetched merge is still inside the window. */
  mergesTruncated: boolean;
  /** Why the merge list is not the whole story; null for a complete read. */
  mergesNote: string | null;
}

/** What the caller learned about issues closed in the window. */
export type ClosedIssuesRead = { count: number; truncated: boolean } | { error: string };

/** What the caller learned about the merged PRs: the fetched items and the limit asked for, or the failure code. */
export type MergesRead = { items: unknown[]; limit: number } | { error: string };

/**
 * Summarise `/api/today/summary` plus the merges of `/api/today/merges` that
 * fall inside the window, and the closed-issue count of the same window.
 */
export function collectToday(
  summaryRaw: unknown,
  mergesRead: MergesRead,
  closed: ClosedIssuesRead,
  nowMs: number,
  windowHours: number,
): CollectorResult<TodaySummary> {
  const s = obj(summaryRaw);
  if (!s) return fail("bad-input", "today summary is not an object");
  const sinceMs = nowMs - windowHours * HOUR_MS;
  const fetched = "error" in mergesRead ? [] : objects(mergesRead.items);
  const merges = fetched
    .filter((m) => {
      const ms = Date.parse(str(m.mergedAt));
      return Number.isFinite(ms) && ms >= sinceMs;
    })
    .map((m) => ({
      prNumber: num(m.prNumber),
      title: str(m.title).slice(0, 100),
      tier: str(m.tier),
      classLabel: str(m.classLabel),
      mergedAt: str(m.mergedAt),
    }));
  const mergesUnavailable = "error" in mergesRead;
  // Truncated: the read hit its limit AND even its oldest merge is inside the window, so older in-window merges may be missing.
  const stamps = fetched.map((m) => Date.parse(str(m.mergedAt))).filter(Number.isFinite);
  const mergesTruncated =
    !("error" in mergesRead) && mergesRead.items.length >= mergesRead.limit && stamps.length > 0 && Math.min(...stamps) >= sinceMs;
  const mergesNote = "error" in mergesRead
    ? `merges read failed (${mergesRead.error})`
    : mergesTruncated
      ? "merge list is a floor (read limit hit inside the window)"
      : null;
  return {
    ok: true,
    data: {
      windowHours,
      mergeCount: num(s.mergeCount),
      runCount: num(s.runCount),
      costSpent: s.costSpent ?? null,
      headroom: s.headroom ?? null,
      issuesOpened: num(s.issuesOpened),
      issuesClosed: "error" in closed ? null : closed.count,
      issuesClosedNote: "error" in closed ? `closed-issue read failed (${closed.error})` : closed.truncated ? "closed count is a floor (read limit hit)" : null,
      merges,
      mergesUnavailable,
      mergesTruncated,
      mergesNote,
    },
  };
}

// ---------------------------------------------------------------------------
// architecture
// ---------------------------------------------------------------------------

export interface ArchitectureSummary {
  scannedAt: string;
  moduleCount: number;
  edgeCount: number;
  tangled: Array<{ id: string; group: string; fanIn: number; fanOut: number; fanTotal: number; cycleSize: number }>;
}

/** Summarise `/api/architecture`: graph size and the ten most-tangled modules. */
export function collectArchitecture(raw: unknown): CollectorResult<ArchitectureSummary> {
  const body = obj(raw);
  if (!body || !Array.isArray(body.tangledModules)) {
    return fail("bad-input", "architecture response has no tangledModules array");
  }
  return {
    ok: true,
    data: {
      scannedAt: str(body.scannedAt),
      moduleCount: num(body.moduleCount),
      edgeCount: num(body.edgeCount),
      tangled: objects(body.tangledModules)
        .slice(0, 10)
        .map((m) => ({
          id: str(m.id),
          group: str(m.group),
          fanIn: num(m.fanIn),
          fanOut: num(m.fanOut),
          fanTotal: num(m.fanTotal),
          cycleSize: num(m.cycleSize),
        })),
    },
  };
}

// ---------------------------------------------------------------------------
// attention, parked
// ---------------------------------------------------------------------------

/** Rows the attention collector keeps; `total` counts the ones past it. */
export const ATTENTION_ITEM_CAP = 40;

interface RunnableAction {
  label: string;
  command: string;
}

/** The recommended action when it has a command, else the first alternative that has one. */
function runnableAction(raw: unknown): RunnableAction | null {
  const entry = obj(raw);
  const found = [obj(entry?.recommended), ...objects(entry?.alternatives)].find((a) => str(a?.command));
  return found ? { label: str(found.label), command: str(found.command) } : null;
}

export interface AttentionSummary {
  total: number;
  /** True when `items` stops at {@link ATTENTION_ITEM_CAP}. */
  truncated: boolean;
  /** In the feed's own order: bucket rank, then age. Not an impact ranking. */
  items: Array<{
    bucket: string;
    key: string;
    title: string;
    url: string | null;
    since: string | null;
    why: string;
    /** What the row waits on (its blocker, or the stop's evidence); null when the feed gives none. */
    detail: string | null;
    /** The single causes behind an aggregate row; empty for every other row. */
    causes: Array<{ line: string; detail: string; action: RunnableAction | null }>;
    /** First action runnable outside the dashboard; null when the entry has none. */
    action: RunnableAction | null;
  }>;
  /** Buckets whose sources failed: their emptiness proves nothing. */
  unreadable: Array<{ bucket: string; errors: string[] }>;
}

/** Summarise `/api/attention/feed`. */
export function collectAttention(raw: unknown): CollectorResult<AttentionSummary> {
  const feed = obj(raw);
  if (!feed || !Array.isArray(feed.items) || !Array.isArray(feed.buckets)) {
    return fail("bad-input", "attention feed carries no items or buckets list");
  }
  const items = objects(feed.items);
  return {
    ok: true,
    data: {
      total: items.length,
      truncated: items.length > ATTENTION_ITEM_CAP,
      items: items.slice(0, ATTENTION_ITEM_CAP).map((item) => ({
        bucket: str(item.bucket),
        key: str(item.key),
        title: str(item.title),
        url: str(item.url) || null,
        since: str(item.crossedAt) || null,
        why: str(item.thresholdLabel),
        detail: str(item.detail) || null,
        causes: objects(item.subLines).map((c) => ({ line: str(c.line), detail: str(c.detail), action: runnableAction(c.action) })),
        action: runnableAction(item.action),
      })),
      unreadable: objects(feed.buckets)
        .filter((b) => b.sourcesOk !== true)
        .map((b) => ({ bucket: str(b.bucket), errors: strings(b.sourceErrors) })),
    },
  };
}

export interface ParkedSummary {
  count: number;
  capReached: boolean;
  /** Every row of the lane, oldest first. */
  items: Array<{ number: number; title: string; url: string; createdAt: string }>;
}

/** Summarise `/api/autopilot/hitl-grill`; a lane whose source failed is a failure, never an empty lane. */
export function collectParked(raw: unknown): CollectorResult<ParkedSummary> {
  const lane = obj(raw);
  if (!lane || !Array.isArray(lane.items)) return fail("bad-input", "parked lane carries no items list");
  if (lane.sourcesOk !== true) return fail("source-failed", "the parked lane could not be read from GitHub");
  const items = objects(lane.items)
    .sort((a, b) => str(a.createdAt).localeCompare(str(b.createdAt)))
    .map((i) => ({ number: num(i.number), title: str(i.title), url: str(i.url), createdAt: str(i.createdAt) }));
  return { ok: true, data: { count: items.length, capReached: lane.capReached === true, items } };
}

// ---------------------------------------------------------------------------
// allocation, outcomes, target-boards
// ---------------------------------------------------------------------------

const INVALID_ALLOCATION: UnmeteredReason = "allocation-invalid";
const UNREADABLE_REGISTRY: UnmeteredReason = "registry-unreadable";

export interface AllocationSummary {
  metered: boolean;
  unmeteredReason: string | null;
  windowHours: number | null;
  lines: Array<{
    line: string;
    /** Null when the Target Registry was unreadable. */
    active: boolean | null;
    /** Null when the pause read failed. */
    paused: boolean | null;
    setSharePct: number | null;
    /** Null while usage is unmetered: unknown, not zero. */
    actualSharePct: number | null;
  }>;
}

/** Summarise `/api/allocation`: each line's configured share against the share it used. */
export function collectAllocation(raw: unknown): CollectorResult<AllocationSummary> {
  const a = obj(raw);
  if (!a || !Array.isArray(a.lines)) return fail("bad-input", "allocation response carries no lines list");
  const unmeteredReason = str(a.unmeteredReason) || null;
  if (unmeteredReason === INVALID_ALLOCATION) return fail(unmeteredReason, "the allocation file is invalid, so no line is known");
  const metered = a.metered === true;
  const windowMs = finiteOrNull(a.windowMs);
  return {
    ok: true,
    data: {
      metered,
      unmeteredReason,
      windowHours: windowMs === null ? null : Math.round(windowMs / HOUR_MS),
      lines: objects(a.lines).map((l) => {
        const actual = metered ? finiteOrNull(l.actualShare) : null;
        return {
          line: str(l.line),
          active: unmeteredReason === UNREADABLE_REGISTRY ? null : l.active === true,
          paused: l.paused === null ? null : l.paused === true,
          setSharePct: finiteOrNull(l.setShare),
          actualSharePct: actual === null ? null : Math.round(actual * 100),
        };
      }),
    },
  };
}

export interface OutcomesSummary {
  declared: number;
  met: number;
  unmet: number;
  /** Outcomes with no reading: neither met nor unmet. */
  unmeasured: number;
  outcomes: Array<{
    name: string;
    kind: string;
    direction: string;
    baseline: number | null;
    target: number | null;
    /** Declared measurement noise: a miss by less than this is a near miss. */
    noiseEpsilon: number | null;
    current: number | null;
    ts: string | null;
    status: "met" | "unmet" | "unmeasured";
  }>;
}

/** Summarise `/api/outcomes`: each declared outcome against its target. */
export function collectOutcomes(raw: unknown): CollectorResult<OutcomesSummary> {
  const body = obj(raw);
  if (!body || !Array.isArray(body.outcomes)) return fail("bad-input", "outcomes response carries no outcomes list");
  const outcomes = objects(body.outcomes).map((o) => {
    const direction = str(o.direction);
    const target = finiteOrNull(o.target);
    const current = finiteOrNull(o.current);
    const reached = current !== null && target !== null && (direction === "down" ? current <= target : current >= target);
    const status: OutcomesSummary["outcomes"][number]["status"] =
      current === null || target === null ? "unmeasured" : reached ? "met" : "unmet";
    return { name: str(o.name), kind: str(o.kind), direction, baseline: finiteOrNull(o.baseline), target, noiseEpsilon: finiteOrNull(o.noise_epsilon), current, ts: str(o.ts) || null, status };
  });
  const count = (status: string) => outcomes.filter((o) => o.status === status).length;
  return {
    ok: true,
    data: { declared: outcomes.length, met: count("met"), unmet: count("unmet"), unmeasured: count("unmeasured"), outcomes },
  };
}

/** A registry row of `/api/targets`. */
export interface TargetRef {
  id: string;
  repo: string;
  lifecycle: string;
}

/** The Targets of `/api/targets`; a degraded registry is a failure, never an empty fleet. */
export function parseTargets(raw: unknown): CollectorResult<TargetRef[]> {
  const body = obj(raw);
  if (!body || !Array.isArray(body.targets)) return fail("bad-input", "targets response carries no targets list");
  if (body.ok !== true) return fail(str(body.code) || "registry-degraded", "the Target Registry could not be read");
  return { ok: true, data: objects(body.targets).map((t) => ({ id: str(t.id), repo: str(t.repo), lifecycle: str(t.lifecycle) })) };
}

/** One active Target's open-issue read. */
export type TargetBoardRead = { target: TargetRef } & ({ rows: unknown[] } | { error: string });

export interface TargetBoardsSummary {
  boards: Array<{ id: string; repo: string } & BoardSummary>;
  failed: Array<{ id: string; repo: string; code: string }>;
  /** Registered Targets that are not active; their boards are not read. */
  inactive: Array<{ id: string; lifecycle: string }>;
}

/** Label counts per active Target. Fails as a whole only when every read failed. */
export function collectTargetBoards(reads: TargetBoardRead[], inactive: TargetRef[], limit: number): CollectorResult<TargetBoardsSummary> {
  const boards: TargetBoardsSummary["boards"] = [];
  const failed: TargetBoardsSummary["failed"] = [];
  for (const read of reads) {
    const { id, repo } = read.target;
    const board = "error" in read ? fail(read.error, "open-issue read failed") : collectBoard(read.rows, limit);
    if (board.ok === true) boards.push({ id, repo, ...board.data });
    else failed.push({ id, repo, code: board.code });
  }
  if (reads.length > 0 && boards.length === 0) {
    return fail("target-boards-unavailable", failed.map((f) => `${f.id}: ${f.code}`).join("; "));
  }
  return { ok: true, data: { boards, failed, inactive: inactive.map((t) => ({ id: t.id, lifecycle: t.lifecycle })) } };
}

// ---------------------------------------------------------------------------
// text rendering
// ---------------------------------------------------------------------------

/** The data type each collector with a `--text` renderer produces. */
interface TextData {
  cycles: CycleSummary;
  board: BoardSummary;
  memory: MemoryReport;
  alerts: AlertsSummary;
  "redis-server": RedisServerSummary;
  timers: TimersSummary;
  "redis-backup": RedisBackupSummary;
  "journal-errors": JournalErrorsSummary;
  "target-git": TargetGitSummary;
  "kill-chain": KillChainSummary;
  "reframe-saves": ReframeSavesSummary;
}

const orNA = (v: string | number | null | undefined, unit = ""): string => (v === null || v === undefined ? "n/a" : `${v}${unit}`);

/** Per-collector `--text` renderers; a collector without one prints its data as JSON. */
const TEXT: { [K in keyof TextData]: (data: TextData[K]) => string } = {
  cycles: (d) => {
    const signed = d.testsDelta > 0 ? `+${d.testsDelta}` : String(d.testsDelta);
    const head = `${d.cycles} cycles, ${d.merged} merged (${d.mergeRatePct}%), ${d.failed} failed, ${d.abandoned} abandoned | ${d.fixes} fixes, ${d.features} features | duration avg=${orNA(d.avgDurationSec, "s")} median=${orNA(d.medianDurationSec, "s")} max=${orNA(d.maxDurationSec, "s")} | cost avg=${orNA(d.avgCostUsd)} total=${orNA(d.totalCostUsd)} USD | tests ${d.testsFirst}->${d.testsLast} (${signed})`;
    const anchors = Object.entries(d.anchors).map(([k, n]) => `${k}=${n}`).join(" ");
    return [
      head,
      ...(anchors ? [`  anchors: ${anchors}`] : []),
      ...d.repeatedTasks.map((t) => `  repeated x${t.count}: ${t.title}`),
      ...d.recent.map((r) => `  recent ${r.status}: ${r.title}`),
      ...(d.coverage && d.coverage.classesNotRecorded.length ? [`  classes not recorded: ${d.coverage.classesNotRecorded.join(", ")}`] : []),
    ].join("\n");
  },
  board: (d) => {
    const labels = Object.entries(d.byLabel).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return [
      `${d.truncated ? "at least " : ""}${d.open} open issues, ${labels.length} labels${d.truncated ? " (read limit hit, counts are a floor)" : ""}`,
      ...labels.map(([label, n]) => {
        const nums = (d.samples[label] ?? []).map((s) => `#${s.number} ${s.title.replace(/\s+/g, " ").trim()}`.trim()).join("; ");
        return `  ${label}: ${n}${nums ? ` (${nums})` : ""}`;
      }),
    ].join("\n");
  },
  memory: (d) =>
    [
      `${d.agents.length} agents read, ${d.failed.length} failed | ${d.agents.reduce((n, a) => n + a.patterns, 0)} patterns`,
      ...d.agents.map(
        (a) =>
          `  ${a.agent}: patterns=${a.patterns} hits=${a.totalHits} bytes=${a.bytes} lastSeen=${orNA(a.lastSeen)} top=${a.topCategories.map((c) => `${c.category}(${c.hits})`).join(",") || "n/a"}`,
      ),
      ...d.failed.map((f) => `  FAILED ${f.agent}: ${f.code} (${f.reason})`),
    ].join("\n"),
  alerts: (d) =>
    d.active === 0
      ? `no active alerts (${d.scanned} scanned)`
      : [`${d.active} active ${JSON.stringify(d.bySeverity)}`, ...d.recent.map((a) => `  [${a.severity}] ${a.timestamp.slice(0, 16)} ${a.message}`)].join("\n"),
  "redis-server": (d) =>
    `used_memory=${d.usedMemoryHuman ?? "?"} maxmemory=${d.maxMemoryHuman ?? "?"} keys=${d.keys ?? "?"}`,
  timers: (d: TimersSummary) => {
    const head = d.findings.length ? d.findings.join("; ") : `${d.repo.length} repo timers enabled and scheduled`;
    const live = d.liveReadError ? ` | live state unreadable (${d.liveReadError})` : "";
    const t = d.target;
    const target =
      t.status === "skipped"
        ? `target timers: skipped (${t.reason})`
        : t.status === "none"
          ? `target timers: none installed matching ${t.pattern}`
          : `target timers: ${t.timers.length} matching ${t.pattern}`;
    const rows = [...d.repo, ...(t.status === "ok" ? t.timers : [])].map(
      (r) => `  ${r.unit}: enabled=${r.enabled ?? "unknown"} last=${r.last ?? "never"} next=${r.next ?? "none"}`,
    );
    return [`${head}${live} | ${target}`, ...rows].join("\n");
  },
  "redis-backup": (d) =>
    d.newest === null
      ? `NONE FOUND under ${d.dir} (a finding)`
      : `newest=${d.newest} age=${d.ageHours}h ${d.stale ? `STALE (past ${d.staleAfterHours}h)` : `fresh (stale past ${d.staleAfterHours}h)`}`,
  "journal-errors": (d) =>
    [
      `${d.matched} error line(s) in ${d.unit} over ${d.windowHours}h${d.truncated ? " (journal truncated)" : ""}${d.timedOut ? " (journal read timed out)" : ""}`,
      ...d.lines.map((l) => `  ${l}`),
    ].join("\n"),
  "target-git": (d) =>
    [
      `${d.dirtyFiles} dirty file(s), ${d.commits} commit(s) in ${d.windowHours}h`,
      ...d.dirtySample.map((l) => `  dirty ${l}`),
      ...d.commitSample.map((l) => `  ${l}`),
    ].join("\n"),
  "kill-chain": (d) => {
    const l = d.ledger;
    const head =
      d.verdict === "FLAG"
        ? `FLAG — ${l.breachCount} wire-or-retire module(s) >${WIRING_SLO_DAYS}d past grace without a verdict`
        : `quiet (${l ? `no wire-or-retire module >${WIRING_SLO_DAYS}d past grace` : d.ledgerNote})`;
    const ledger = l
      ? `  ledger: ${l.modules} modules | wire-or-retire=${l.wireOrRetire} awaiting-wiring=${l.awaitingWiring} protected-provider=${l.protectedProvider} | oldest past grace: ${l.oldestPastGrace ? `${l.oldestPastGrace.daysPastGrace}d (${l.oldestPastGrace.path})` : "n/a"}`
      : `  ledger: n/a (${d.ledgerNote})`;
    const b = d.baseline;
    const baseline = b
      ? `  deadcode-baseline: unusedExports=${b.unusedExports ?? "?"} unreachableProductionFiles=${b.unreachableProductionFiles ?? "?"} testOnlyModules=${b.testOnlyModules ?? "?"} orphanModules=${b.orphanModules ?? "?"}`
      : `  deadcode-baseline: n/a (${d.baselineNote})`;
    return [head, ...(l ? l.breaches.map((x) => `  ${x.daysPastGrace}d past grace — ${x.path}`) : []), ledger, baseline].join("\n");
  },
  "reframe-saves": (d) =>
    [
      `${d.count} in ${d.windowHours}h (${d.undateable} undateable excluded, ${d.scanned} events scanned)`,
      ...d.sample.map((s) => `  ${s.timestamp.slice(0, 16)} ${s.anchorRef} — ${s.reason}`),
    ].join("\n"),
};

/**
 * Render one collector result as text: a `name: ...` line, plus indented detail
 * lines for the collectors that carry rows.
 */
export function renderText(name: string, result: CollectorResult<unknown>): string {
  if (result.ok === false) {
    return `${name}: ${result.skipped ? "skipped" : result.code} (${result.reason})`;
  }
  const render = Object.hasOwn(TEXT, name) ? (TEXT[name as keyof TextData] as (data: unknown) => string) : undefined;
  return `${name}: ${render ? render(result.data) : JSON.stringify(result.data)}`;
}

/** Render the Target identity line that leads `--text` output. */
export function renderTargetText(target: TargetSummary): string {
  return `target: ${target.resolved ? target.note : `<unresolved> — ${target.note}`}`;
}
