/**
 * scripts/retro/record-emit.ts — the hydra-retro plumbing (ledger, emit,
 * recheck) in ONE tested CLI (issue #5739).
 *
 *   npx tsx scripts/retro/record-emit.ts issue --title T --body-file F --cue C --run-id R
 *   npx tsx scripts/retro/record-emit.ts pr --cue C --run-id R --ref N
 *   npx tsx scripts/retro/record-emit.ts recheck --entries-file F.json
 *   npx tsx scripts/retro/record-emit.ts ledger --cues-file F.json [--target ID]
 *   npx tsx scripts/retro/record-emit.ts issue ... --target ID [--quirk]
 *   npx tsx scripts/retro/record-emit.ts targets
 *   npx tsx scripts/retro/record-emit.ts promote --run-id R [--dry-run]
 *
 * Every filing on the Hydra repo (`issue` without `--quirk`, and `promote`)
 * first reads the open `hitl-grill` count and refuses while the lane is full
 * (`hitl-grill-lane-full`) or the count cannot be read
 * (`hitl-grill-count-unreadable`); a refusal files nothing and records no cue.
 *
 * `issue` is two effects in order: `fileWorkItem` (the lifecycle seam's create
 * plus first state), then `recordRetroSeen`. The record runs only when filing
 * answered ok, so a refused filing leaves the cue UNRECORDED and the next run
 * retries it. A created issue is reported, never deleted.
 *
 * Target sub-pass (ADR-0048 D8, issue #6075). `targets` lists the active registry
 * Targets. `issue --target ID` files a builder lesson on the Hydra repo carrying
 * `from-target:<ID>`; adding `--quirk` files a `needs-triage` issue on that
 * Target's own repo instead. Either way the cue is recorded as `target:<ID>:<cue>`
 * so each Target has its own seen cues, and `ledger --target ID` strips that
 * prefix back to the bare kebab cue the planner validates. `promote` runs the
 * cross-Target promotion check and is a dry run only when `--dry-run` is given.
 *
 * Every subcommand prints ONE JSON line. Exit 0 = ok, 1 = refused or a failed
 * effect, 2 = usage. Nothing throws past `main` (STD-VERIFY-NEVER-THROW).
 * This is plumbing for the plan the playbook already computes, not a planner.
 */

import { readFileSync } from "node:fs";
import { isEntrypoint } from "../lib/entrypoint.mjs";
import { fileWorkItem, type FileWorkItemInput, type FileWorkItemResult } from "../../src/lifecycle/index.ts";
import { closeRedisConnections } from "../../src/redis/connection.ts";
import {
  bumpRetroRecurrence,
  getFrictionCueTargetLedger,
  getRetroRecurrence,
  getRetroSeen,
  recordRetroSeen,
  type FrictionCueTargetHit,
  type RetroSeenEntry,
} from "../../src/redis/retro-seen.ts";
import { ghExec } from "../../src/github/gh.ts";
import { isGhFailure } from "../../src/github/exec.ts";
import { DEFAULT_GITHUB_REPO } from "../../src/github/repo-handle.ts";
import { isHitlGrillLaneFull, readHitlGrillOpenCount } from "../../src/autopilot/turn-snapshot/board-saturation.ts";
import { createTurnSnapshotGithub } from "../../src/autopilot/turn-snapshot/github-port.ts";
import { DEFAULT_GH_LIST_LIMIT } from "../autopilot/turn-snapshot.ts";
import { parseIssueNumber } from "../../src/lifecycle/file.ts";
import { TARGET_BOARD_LABELS } from "../../src/target-board-labels.ts";
import { listActiveTargets, lookupTarget } from "../../src/target-registry.ts";
import { ensureFromTargetLabel } from "../../src/pattern-memory/escalation.ts";
import { canonicalizeCue } from "../../src/pattern-memory/cue-policy.ts";
import { loadPatterns } from "../../src/pattern-memory/pattern-store.ts";
import { frictionStoreName } from "../../src/pattern-memory/friction-pattern.ts";
import { isTargetScopeSkill } from "../../src/pattern-memory/subagent-capture.ts";
import { DISPATCH_CLASSES } from "../../src/taxonomy/classes.ts";
import {
  planCrossTargetPromotion,
  promoteSeenCue,
  promotionBody,
  promotionTitle,
  type PromotionCandidate,
} from "../../src/pattern-memory/cross-target-promotion.ts";

export const RETRO_ACTOR = "hydra-retro";

export interface RecordEmitPorts {
  /** File one Work Item with its first state (the lifecycle seam). */
  fileWorkItem(input: FileWorkItemInput): Promise<FileWorkItemResult>;
  recordSeen(entry: RetroSeenEntry): Promise<void>;
  bumpRecurrence(cue: string): Promise<number>;
  getSeen(): Promise<Record<string, RetroSeenEntry>>;
  getRecurrence(): Promise<Record<string, number>>;
  /** Ensure `from-target:<id>` exists on the Hydra repo; returns the label name. */
  ensureFromTargetLabel(targetId: string): Promise<string>;
  /** The Target's registry repo (`owner/name`), or null when the id does not resolve. */
  targetRepo(targetId: string): string | null;
  /** The active registry Targets, or null when the registry cannot be read. */
  activeTargets(): { id: string; repo: string }[] | null;
  /** File a `needs-triage` issue on a Target's own repo; the issue number or an error code. */
  fileTargetIssue(repo: string, title: string, body: string): Promise<{ ok: true; issue: number } | { ok: false; code: string }>;
  /** The open `hitl-grill` issue count on the Hydra repo, or null when it cannot be read. */
  openHitlGrillCount(): Promise<number | null>;
  getTargetLedger(): Promise<FrictionCueTargetHit[]>;
  /** Up to a few example lines from a Target's friction stores for a canonical cue. */
  exampleLines(targetId: string, cue: string): Promise<string[]>;
  now(): string;
  readFile(path: string): string;
}

export interface RecordEmitOutcome {
  code: 0 | 1 | 2;
  result: Record<string, unknown>;
}

const usage = (message: string): RecordEmitOutcome => ({ code: 2, result: { ok: false, code: "usage", message } });
const failed = (code: string, extra: Record<string, unknown> = {}): RecordEmitOutcome => ({
  code: 1,
  result: { ok: false, ...extra, code },
});

/** Flags that take no value; present means "true". */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["dry-run", "quirk"]);

/** Returns null when a value flag has no value (absent or another `--flag` follows). */
function parseFlags(argv: readonly string[]): Record<string, string> | null {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    if (BOOLEAN_FLAGS.has(a.slice(2))) {
      flags[a.slice(2)] = "true";
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return null;
    flags[a.slice(2)] = value;
    i++;
  }
  return flags;
}

/**
 * Refuse a Hydra-repo filing while the `hitl-grill` lane is at its cap, or when
 * the count cannot be read (fail closed, like the cleanup producer). Null = clear to file.
 * `filedThisRun` adds this invocation's own filings: they land in `needs-triage`, so
 * the fresh read cannot see them yet.
 */
async function hitlGrillRefusal(ports: RecordEmitPorts, what: string, filedThisRun = 0): Promise<RecordEmitOutcome | null> {
  let open: number | null;
  try {
    open = await ports.openHitlGrillCount();
  } catch (err) {
    console.error("[retro-emit] hitl-grill count read threw:", err);
    open = null;
  }
  if (open === null) {
    console.error(`[retro-emit] hitl-grill count unreadable; ${what} not filed`);
    return failed("hitl-grill-count-unreadable");
  }
  if (isHitlGrillLaneFull(open + filedThisRun)) {
    console.error(`[retro-emit] hitl-grill lane full (${open} open); ${what} held back`);
    return failed("hitl-grill-lane-full", { open });
  }
  return null;
}

async function runIssue(flags: Record<string, string>, ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  const { title, "body-file": bodyFile, cue, "run-id": runId, target } = flags;
  if (!title || !bodyFile || !cue || !runId) return usage("issue requires --title, --body-file, --cue and --run-id");
  if (flags.quirk && !target) return usage("--quirk requires --target");
  const body = ports.readFile(bodyFile);

  let issue: number;
  if (target && flags.quirk) {
    // A Target quirk: its fix lands in the Target repo, so it is filed there.
    const repo = ports.targetRepo(target);
    if (repo === null) return failed("unknown-target", { target });
    const filedOnTarget = await ports.fileTargetIssue(repo, title, body);
    if (filedOnTarget.ok === false) {
      console.error(`[retro-emit] Target filing failed (${filedOnTarget.code}); cue ${cue} left unrecorded`);
      return failed(filedOnTarget.code);
    }
    issue = filedOnTarget.issue;
  } else {
    // A builder lesson (or an orchestrator finding): filed on the Hydra repo,
    // carrying `from-target:<id>` when it came from Target work.
    const refusal = await hitlGrillRefusal(ports, `cue ${cue}`);
    if (refusal) return refusal;
    let flagLabels: string[] | undefined;
    if (target) {
      if (ports.targetRepo(target) === null) return failed("unknown-target", { target });
      flagLabels = [await ports.ensureFromTargetLabel(target)];
    }
    const filed = await ports.fileWorkItem({ title, body, actor: RETRO_ACTOR, ...(flagLabels ? { flagLabels } : {}) });
    if (filed.ok === false) {
      console.error(`[retro-emit] filing failed at ${filed.stage} (${filed.code}); cue ${cue} left unrecorded`);
      if (filed.stage === "create") return failed(filed.code);
      if (filed.stage === "parse") return failed(filed.code, { stdout: filed.stdout });
      return failed(filed.code, { issue: filed.issue });
    }
    issue = filed.issue;
  }

  try {
    const seenCue = target ? targetSeenCue(target, cue) : cue;
    await ports.recordSeen({ cue: seenCue, decision: "issue", runId, ref: String(issue), at: ports.now() });
  } catch (err) {
    console.error(`[retro-emit] recordRetroSeen failed for #${issue}:`, err);
    return failed("record-failed", { issue });
  }
  return { code: 0, result: { ok: true, issue, cue } };
}

/** The key prefix shared by every Target-scoped seen cue and recurrence counter. */
const TARGET_SEEN_FAMILY = "target:";

/** The seen-list cue a Target sub-pass finding is recorded under. */
export function targetSeenCue(targetId: string, cue: string): string {
  return `${TARGET_SEEN_FAMILY}${targetId}:${cue}`;
}

async function runPr(flags: Record<string, string>, ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  const { cue, "run-id": runId, ref } = flags;
  if (!cue || !runId || !ref) return usage("pr requires --cue, --run-id and --ref");
  try {
    await ports.recordSeen({ cue, decision: "pr", runId, ref, at: ports.now() });
  } catch (err) {
    console.error(`[retro-emit] recordRetroSeen (pr) failed for ${cue}:`, err);
    return failed("record-failed");
  }
  return { code: 0, result: { ok: true, cue } };
}

function readJsonArray(ports: RecordEmitPorts, path: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(ports.readFile(path));
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    console.error(`[retro-emit] cannot read a JSON array from ${path}:`, err);
    return null;
  }
}

async function runRecheck(flags: Record<string, string>, ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  if (!flags["entries-file"]) return usage("recheck requires --entries-file");
  const entries = readJsonArray(ports, flags["entries-file"]);
  if (entries === null) return failed("entries-unreadable");
  let n = 0;
  for (const e of entries as RetroSeenEntry[]) {
    try {
      await ports.recordSeen({ ...e, at: ports.now() });
      n++;
    } catch (err) {
      console.error(`[retro-emit] recheck record failed for ${e.cue}:`, err);
      return failed("record-failed", { cue: e.cue, rechecked: n });
    }
  }
  return { code: 0, result: { ok: true, rechecked: n } };
}

/** True for a run-pass key: neither Target-scoped nor a promotion marker (`review:*` cues stay). */
function isRunPassKey(key: string): boolean {
  return !key.startsWith(TARGET_SEEN_FAMILY) && !key.startsWith(promoteSeenCue(""));
}

async function runLedger(flags: Record<string, string>, ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  if (!flags["cues-file"]) return usage("ledger requires --cues-file");
  const cues = readJsonArray(ports, flags["cues-file"]);
  if (cues === null) return failed("cues-unreadable");
  try {
    const target = flags.target;
    // A Target's recurrence lives under its own prefixed key, so it never moves the run pass's count.
    for (const c of cues as string[]) await ports.bumpRecurrence(target ? targetSeenCue(target, c) : c);
    const seen = await ports.getSeen();
    const recurrence = await ports.getRecurrence();
    if (target) {
      // This Target's own seen cues and counters, stripped back to the bare kebab cue.
      const prefix = targetSeenCue(target, "");
      const seenCues = Object.keys(seen)
        .filter((c) => c.startsWith(prefix))
        .map((c) => c.slice(prefix.length));
      const targetRecurrence = Object.fromEntries(
        Object.entries(recurrence)
          .filter(([c]) => c.startsWith(prefix))
          .map(([c, n]) => [c.slice(prefix.length), n]),
      );
      return { code: 0, result: { seenCues, recurrence: targetRecurrence } };
    }
    return {
      code: 0,
      result: {
        seenCues: Object.keys(seen).filter(isRunPassKey),
        recurrence: Object.fromEntries(Object.entries(recurrence).filter(([c]) => isRunPassKey(c))),
      },
    };
  } catch (err) {
    console.error("[retro-emit] ledger read/bump failed:", err);
    return failed("ledger-failed");
  }
}

function runTargets(ports: RecordEmitPorts): RecordEmitOutcome {
  const targets = ports.activeTargets();
  if (targets === null) return failed("registry-unreadable");
  return { code: 0, result: { ok: true, targets } };
}

/**
 * The cross-Target promotion check: plan from the ledger and the seen-list, then
 * (unless `--dry-run`) file one Hydra-repo issue per candidate and record its
 * `promote:<cue>` seen cue. A refused filing leaves the cue unrecorded so the
 * next run retries it.
 */
async function runPromote(flags: Record<string, string>, ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  const runId = flags["run-id"];
  if (!runId) return usage("promote requires --run-id");
  const dryRun = flags["dry-run"] === "true";
  let plan: ReturnType<typeof planCrossTargetPromotion>;
  try {
    const [ledger, seen] = await Promise.all([ports.getTargetLedger(), ports.getSeen()]);
    plan = planCrossTargetPromotion(ledger, new Set(Object.keys(seen)));
  } catch (err) {
    console.error("[retro-emit] promotion ledger read failed:", err);
    return failed("ledger-failed");
  }
  const summary = (c: PromotionCandidate) => ({ cue: c.cue, targets: c.targets });
  if (dryRun) {
    return {
      code: 0,
      result: { ok: true, dryRun: true, candidates: plan.candidates.map(summary), skipped: plan.skipped, promoted: [], failures: [], heldBack: [] },
    };
  }

  const promoted: { cue: string; issue: number }[] = [];
  const failures: { cue: string; code: string; issue?: number }[] = [];
  const heldBack: { cue: string }[] = [];
  let filedThisRun = 0;
  let refusal: RecordEmitOutcome | null = null;
  for (const candidate of plan.candidates) {
    if (refusal === null) refusal = await hitlGrillRefusal(ports, "promotion", filedThisRun);
    if (refusal) {
      heldBack.push({ cue: candidate.cue });
      continue;
    }
    const exampleCache = new Map<string, string[]>();
    for (const t of candidate.targets) exampleCache.set(t.targetId, await ports.exampleLines(t.targetId, candidate.cue));
    const evidence = {
      repoOf: (id: string) => ports.targetRepo(id),
      examplesOf: (id: string) => exampleCache.get(id) ?? [],
    };
    const flagLabels: string[] = [];
    for (const t of candidate.targets) flagLabels.push(await ports.ensureFromTargetLabel(t.targetId));
    const filed = await ports.fileWorkItem({
      title: promotionTitle(candidate),
      body: promotionBody(candidate, evidence),
      flagLabels,
      actor: RETRO_ACTOR,
    });
    if (filed.ok === false) {
      console.error(`[retro-emit] promotion filing failed at ${filed.stage} (${filed.code}); ${candidate.cue} left unrecorded`);
      failures.push({ cue: candidate.cue, code: filed.code, ...(filed.stage === "create" || filed.stage === "parse" ? {} : { issue: filed.issue }) });
      continue;
    }
    filedThisRun++;
    try {
      await ports.recordSeen({
        cue: promoteSeenCue(candidate.cue),
        decision: "issue",
        runId,
        ref: String(filed.issue),
        at: ports.now(),
      });
    } catch (err) {
      console.error(`[retro-emit] recordRetroSeen (promote) failed for #${filed.issue}:`, err);
      failures.push({ cue: candidate.cue, code: "record-failed", issue: filed.issue });
      continue;
    }
    promoted.push({ cue: candidate.cue, issue: filed.issue });
  }
  const result = {
    ok: failures.length === 0,
    dryRun: false,
    candidates: plan.candidates.map(summary),
    skipped: plan.skipped,
    promoted,
    failures,
    heldBack,
  };
  if (refusal) return { code: 1, result: { ...result, ok: false, ...refusal.result } };
  return { code: failures.length === 0 ? 0 : 1, result };
}

/** Decision function: argv + ports in, one outcome out. Never throws. */
export async function runRecordEmit(argv: readonly string[], ports: RecordEmitPorts): Promise<RecordEmitOutcome> {
  const [verb, ...rest] = argv;
  const flags = parseFlags(rest);
  if (flags === null) return usage("every --flag requires a value");
  try {
    if (verb === "issue") return await runIssue(flags, ports);
    if (verb === "pr") return await runPr(flags, ports);
    if (verb === "recheck") return await runRecheck(flags, ports);
    if (verb === "ledger") return await runLedger(flags, ports);
    if (verb === "targets") return runTargets(ports);
    if (verb === "promote") return await runPromote(flags, ports);
  } catch (err) {
    console.error("[retro-emit] unexpected failure:", err);
    return failed("crashed");
  }
  return usage("usage: issue | pr | recheck | ledger | targets | promote");
}

/** Example lines from every Target-scope skill's `<skill>@<id>` store whose canonical cue matches. */
async function exampleLines(targetId: string, cue: string): Promise<string[]> {
  const skills = [...new Set(DISPATCH_CLASSES.filter((r) => isTargetScopeSkill(r.skill)).map((r) => r.skill))];
  const lines: string[] = [];
  for (const skill of skills) {
    const patterns = await loadPatterns(frictionStoreName(skill, targetId), "friction");
    for (const p of patterns) {
      if (canonicalizeCue(p.category) !== cue) continue;
      for (const example of p.examples) if (example.trim()) lines.push(`${skill}: ${example.trim()}`);
    }
  }
  return lines;
}

function productionPorts(): RecordEmitPorts {
  return {
    fileWorkItem: (input) => fileWorkItem(input),
    recordSeen: recordRetroSeen,
    bumpRecurrence: (cue) => bumpRetroRecurrence(cue),
    getSeen: getRetroSeen,
    getRecurrence: getRetroRecurrence,
    ensureFromTargetLabel,
    targetRepo: (id) => {
      const found = lookupTarget(id);
      return found.ok ? found.target.repo : null;
    },
    activeTargets: () => {
      const active = listActiveTargets();
      if (active.ok === false) return null;
      return active.targets.map((t) => ({ id: t.id, repo: t.repo }));
    },
    fileTargetIssue: async (targetRepo, title, body) => {
      const res = await ghExec(["issue", "create", "--repo", targetRepo, "--label", TARGET_BOARD_LABELS.needs_triage, "--title", title, "--body", body]);
      if (isGhFailure(res)) return { ok: false, code: res.code };
      const issue = parseIssueNumber(res.data.stdout);
      return issue === null ? { ok: false, code: "gh-url-unparseable" } : { ok: true, issue };
    },
    openHitlGrillCount: () => readHitlGrillOpenCount(createTurnSnapshotGithub({ repo: DEFAULT_GITHUB_REPO }), DEFAULT_GH_LIST_LIMIT),
    getTargetLedger: getFrictionCueTargetLedger,
    exampleLines,
    now: () => new Date().toISOString(),
    readFile: (path) => readFileSync(path, "utf8"),
  };
}

/** CLI entry: one JSON line, exit 0/1/2, Redis closed before exit. */
export async function main(argv: readonly string[], makePorts: () => RecordEmitPorts = productionPorts): Promise<number> {
  let out: RecordEmitOutcome;
  try {
    out = await runRecordEmit(argv, makePorts());
  } catch (err) {
    console.error("[retro-emit] port construction or run crashed:", err);
    out = failed("crashed");
  }
  process.stdout.write(`${JSON.stringify(out.result)}\n`);
  closeRedisConnections();
  return out.code;
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.stdout.write("", () => process.exit(code)),
    (err) => {
      console.error("[retro-emit] crashed:", err);
      closeRedisConnections();
      process.exit(1);
    },
  );
}
