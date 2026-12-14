/**
 * Transcript Store — the single Seam over Claude Code's on-disk session
 * transcript layout (issue #951).
 *
 * The harness writes each Claude Code session to a line-delimited JSONL file:
 *
 *   <root>/<encoded-projectDir>/<sessionId>.jsonl
 *
 * where `<root>` is `~/.claude/projects` (relocatable via the
 * `HYDRA_CLAUDE_PROJECTS_ROOT` env override — the documented test/relocation
 * seam), `<encoded-projectDir>` replaces every non-`[A-Za-z0-9]` char in the
 * absolute project cwd with `-` (e.g. `/home/gabe/hydra` → `-home-gabe-hydra`),
 * and `<sessionId>` is a harness-assigned UUID. Resumed sessions can append a
 * second shard one level deeper (`<root>/<projectDir>/<sessionId>/subagents/*.jsonl`).
 *
 * This is a single piece of external-harness knowledge that was previously
 * re-derived in `src/cost/usage-tracker.ts` and `src/api/dispatches.ts` with
 * DIVERGENT implementations — most notably the root resolution: the usage
 * tracker honored `HYDRA_CLAUDE_PROJECTS_ROOT`, the dispatches transcript-read
 * endpoint hard-coded `~/.claude/projects` and silently ignored the override.
 * Relocate the root and the two readers would disagree — a latent bug. This
 * Module makes that divergence impossible by construction: there is one root
 * resolver, one project-dir encoder, one path-traversal confinement guard, one
 * session-id ↔ path resolver, and one JSONL file iterator. Every reader is a
 * caller of this Interface.
 *
 * Scope boundary: this Module owns *locating and streaming* transcripts — where
 * they live and how to read the files. It does NOT interpret line contents: the
 * cost-domain `parseUsageLine` / token-breakdown semantics stay in
 * `src/cost/usage-tracker.ts`, and the conversation-record projection
 * (`parseTranscript` / `projectMessage`) lives in its sibling **Transcript
 * Projection** Seam (`src/transcript-projection.ts`, issue #987). The Store
 * hands back file paths and raw lines; callers interpret them.
 *
 * READ-ONLY — every function here only resolves paths or reads/lists files;
 * none mutates the transcript tree (grounding.ts discipline).
 *
 * Sibling boundary Seams: **Redis Adapters** (`src/redis/*`, storage),
 * **Schemas** (`src/schemas/*`, HTTP input), the **GitHub CLI Adapter**
 * (`src/github/*`, `gh`/`git`) and the **Host-Probe Adapter**
 * (`src/host-probe/*`, `df`/`free`/`systemctl`). The Transcript Store is the
 * filesystem-transcript boundary in that family.
 */
import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { logger } from "./logger.ts";

/**
 * The transcript root — the single source of truth for the
 * `HYDRA_CLAUDE_PROJECTS_ROOT` override. Defaults to `~/.claude/projects`.
 *
 * Every reader resolves the root here, so a relocated transcript tree is
 * followed identically by all of them — the env-override divergence that
 * motivated this Seam (issue #951) is impossible by construction.
 */
export function projectsRoot(): string {
  return process.env.HYDRA_CLAUDE_PROJECTS_ROOT || join(homedir(), ".claude", "projects");
}

/**
 * Encode an absolute project dir into the harness's directory name: every char
 * that isn't `[A-Za-z0-9]` becomes `-` (e.g. `/home/gabe/hydra` →
 * `-home-gabe-hydra`). Mirrors the harness's own encoding.
 */
export function encodeProjectDir(projectDir: string): string {
  return projectDir.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Derive a transcript's `sessionId` from its file path. The Claude Code layout
 * names each transcript `<sessionId>.jsonl`, so the filename stem is the
 * sessionId (and the join key into the subagent-dispatch registry).
 */
export function sessionIdFromPath(filePath: string): string {
  return basename(filePath, ".jsonl");
}

/**
 * A `sessionId` is the JSONL filename stem — a harness-assigned UUID. We only
 * ever compose a filesystem path from a validated session id, never from raw
 * client input, so this is the first path-traversal guard: anything that isn't
 * a UUID-shaped token is rejected before it touches the filesystem.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidShaped(value: string): boolean {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/**
 * Assert a resolved path stays within `root`. Returns the resolved path on
 * success, or `null` if it escapes — defence in depth on top of the UUID
 * check. This is the one authoritative path-traversal confinement guard; every
 * candidate transcript path passes through it before a read.
 */
export function confineToRoot(root: string, candidate: string): string | null {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  if (
    resolvedCandidate === resolvedRoot ||
    resolvedCandidate.startsWith(resolvedRoot + sep)
  ) {
    return resolvedCandidate;
  }
  return null;
}

/**
 * Injectable filesystem seam for {@link resolveTranscriptPath}, so tests can
 * pin resolution without standing up a real `~/.claude/projects` tree. `root`
 * defaults to {@link projectsRoot}; `statExists` / `listProjectDirs` default to
 * real `fs` reads.
 */
export interface ResolveDeps {
  root?: string;
  stat?: (p: string) => Promise<boolean>;
  listProjectDirs?: (root: string) => Promise<string[]>;
}

/**
 * Resolve the on-disk JSONL path for a session, or `null` if not found.
 *
 * Strategy:
 *   1. If `projectDir` is known, try `<root>/<encode(projectDir)>/<id>.jsonl`
 *      directly (one stat, no scan).
 *   2. Otherwise (or if step 1 misses), scan one level of project directories
 *      for `<id>.jsonl`.
 *
 * All candidate paths are confined to the transcript root via
 * {@link confineToRoot}. READ-ONLY — only `stat`/`readdir`, never a write.
 * A non-UUID-shaped `sessionId` is rejected up front (`null`).
 */
export async function resolveTranscriptPath(
  sessionId: string,
  projectDir: string | undefined,
  deps: ResolveDeps = {},
): Promise<string | null> {
  if (!isUuidShaped(sessionId)) return null;
  const root = deps.root ?? projectsRoot();
  const id = sessionId.trim();

  const statExists =
    deps.stat ??
    (async (p: string) => {
      try {
        await stat(p);
        return true;
      } catch {
        /* intentional: missing file is the normal not-available path */
        return false;
      }
    });

  // Step 1 — deterministic path from a known projectDir.
  if (projectDir) {
    const direct = confineToRoot(
      root,
      join(root, encodeProjectDir(projectDir), `${id}.jsonl`),
    );
    if (direct && (await statExists(direct))) return direct;
  }

  // Step 2 — scan the project dirs for the session file.
  const listDirs =
    deps.listProjectDirs ??
    (async (r: string) => {
      try {
        const entries = await readdir(r, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (err) {
        console.error(`[transcript-store] failed to list transcript root ${r}:`, err);
        return [];
      }
    });

  const dirs = await listDirs(root);
  for (const dir of dirs) {
    const candidate = confineToRoot(root, join(root, dir, `${id}.jsonl`));
    if (candidate && (await statExists(candidate))) return candidate;
  }
  return null;
}

/**
 * The ONE written copy of the tolerant harness-agent-id rule (8 to 40 lowercase
 * hex). Every TypeScript regex for an agent id is built from this source; the
 * shell hook and `reap.py` keep their own copy in their own language and are
 * pinned to this string by a drift test (STD-DESIGN-NO-REIMPLEMENT, #6039).
 */
export const AGENT_ID_HEX_PATTERN_SOURCE = "[0-9a-f]{8,40}";

/** An Agent-tool child's `agent_id` is a lowercase hex hash (#4965). */
const AGENT_ID_RE = new RegExp(`^${AGENT_ID_HEX_PATTERN_SOURCE}$`);
const LABELLED_AGENT_ID_RE = new RegExp(`^a[a-z]+-(${AGENT_ID_HEX_PATTERN_SOURCE})$`);
const BARE_HARNESS_BRANCH_RE = new RegExp(`^worktree-agent-${AGENT_ID_HEX_PATTERN_SOURCE}$`);
// Right boundary: a 41+ hex run yields no token rather than a truncated join key.
const EMBEDDED_AGENT_TOKEN_RE = new RegExp(`agent-${AGENT_ID_HEX_PATTERN_SOURCE}(?![0-9a-f])`);

export function isAgentIdShaped(value: string): boolean {
  return typeof value === "string" && AGENT_ID_RE.test(value);
}

/** The hex of a labelled variant (`acompact-<hex>` gives `<hex>`), else null. */
export function parseLabelledAgentIdHex(value: string): string | null {
  const m = LABELLED_AGENT_ID_RE.exec(value);
  return m ? m[1] : null;
}

/** True for a whole-string bare `worktree-agent-<hex>` Agent-tool branch. */
export function isBareHarnessBranch(value: string): boolean {
  return BARE_HARNESS_BRANCH_RE.test(value);
}

/** The first `agent-<hex>` token embedded in a branch name, else null. */
export function findEmbeddedAgentToken(branch: string): string | null {
  const m = EMBEDDED_AGENT_TOKEN_RE.exec(branch);
  return m ? m[0] : null;
}

/**
 * Harness agent ids are exactly 17 lowercase hex chars. The registry-less disk
 * fallback (#5325) is the only gate on transcript content for a public route,
 * so it demands the real length (a 32-bit guess space is too weak).
 */
const HARNESS_AGENT_ID_RE = /^[0-9a-f]{17}$/;

export function isHarnessAgentId(value: string): boolean {
  return typeof value === "string" && HARNESS_AGENT_ID_RE.test(value);
}

/**
 * Resolve the on-disk JSONL for an Agent-tool child (#4965):
 * `<root>/<projectDir>/<parentSessionId>/subagents/agent-<agentId>.jsonl`.
 *
 * The child's own cwd is a worktree, so its encoded cwd is NOT the transcript's
 * project dir — scan the project dirs instead. `parentSessionId` must be
 * UUID-shaped and `agentId` hex; every candidate passes `confineToRoot`.
 * Returns null when not found or either id is malformed.
 */
export async function resolveSubagentTranscriptPath(
  parentSessionId: string,
  agentId: string,
  deps: ResolveDeps = {},
): Promise<string | null> {
  if (!isUuidShaped(parentSessionId) || !isAgentIdShaped(agentId)) return null;
  const root = deps.root ?? projectsRoot();
  const parent = parentSessionId.trim();

  const statExists =
    deps.stat ??
    (async (p: string) => {
      try {
        await stat(p);
        return true;
      } catch {
        /* intentional: missing file is the normal not-available path */
        return false;
      }
    });
  const listDirs =
    deps.listProjectDirs ??
    (async (r: string) => {
      try {
        const entries = await readdir(r, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (err) {
        console.error(`[transcript-store] failed to list transcript root ${r}:`, err);
        return [];
      }
    });

  for (const dir of await listDirs(root)) {
    const candidate = confineToRoot(
      root,
      join(root, dir, parent, "subagents", `agent-${agentId}.jsonl`),
    );
    if (candidate && (await statExists(candidate))) return candidate;
  }
  return null;
}

/**
 * Short-TTL cache for {@link findSubagentTranscriptPathByAgentId} (#5325): the
 * route is public + unauthenticated, so repeated probes (hits AND misses) must
 * not each cost a full tree scan. Bounded by entry count.
 */
const AGENT_SCAN_CACHE_TTL_MS = 30_000;
const AGENT_SCAN_MISS_TTL_MS = 5_000;
const AGENT_SCAN_CACHE_MAX = 256;
const AGENT_SCAN_MAX_CONCURRENT = 2;
const AGENT_SCAN_WAITERS_MAX = 32;
/** Positive (hit) entries. Misses live in their own map so a flood of misses can never evict hits. */
const agentScanCache = new Map<string, { path: string | null; at: number; ttl: number }>();
const agentScanMissCache = new Map<string, { path: string | null; at: number; ttl: number }>();
/** Single-flight: concurrent probes for the same key share one scan. */
const agentScanInflight = new Map<string, Promise<string | null>>();
let agentScansRunning = 0;
const agentScanWaiters: Array<() => void> = [];

/** Returns false (load shed) when the waiter queue is full; never enqueues then. */
async function acquireAgentScanSlot(): Promise<boolean> {
  if (agentScansRunning < AGENT_SCAN_MAX_CONCURRENT) {
    agentScansRunning++;
    return true;
  }
  if (agentScanWaiters.length >= AGENT_SCAN_WAITERS_MAX) return false;
  await new Promise<void>((resolve) => agentScanWaiters.push(resolve));
  return true;
}

function setBounded(
  m: Map<string, { path: string | null; at: number; ttl: number }>,
  key: string,
  v: { path: string | null; at: number; ttl: number },
): void {
  m.delete(key); // re-set moves the key to the newest slot
  if (m.size >= AGENT_SCAN_CACHE_MAX) {
    const oldest = m.keys().next().value;
    if (oldest !== undefined) m.delete(oldest);
  }
  m.set(key, v);
}

function releaseAgentScanSlot(): void {
  const next = agentScanWaiters.shift();
  if (next) next(); // slot handed over; running count unchanged
  else agentScansRunning--;
}

/** Test seam: drop the agentId scan cache. */
export function resetAgentScanCache(): void {
  agentScanCache.clear();
  agentScanMissCache.clear();
  agentScanWaiters.length = 0;
  agentScansRunning = 0;
  agentScanInflight.clear();
}

/**
 * Locate an Agent-tool child's JSONL by its bare `agentId` alone (issue #5325).
 *
 * The registry row that carries `parentSessionId` is DELETEd by reap on
 * completion (#5142), so a completed dispatch's transcript can no longer be
 * resolved through {@link resolveSubagentTranscriptPath}. The agent hash is
 * unique, so scan two levels — `<root>/<projectDir>/<sessionDir>/subagents/
 * agent-<agentId>.jsonl` — and return the first hit. Bounded by directory
 * count, not file count. Only exactly-17-lowercase-hex ids (isHarnessAgentId) are
 * accepted: a UUID would expose top-level operator sessions.
 *
 * READ-ONLY, never throws; an unreadable directory at either level is skipped.
 */
export async function findSubagentTranscriptPathByAgentId(
  agentId: string,
  deps: ResolveDeps = {},
): Promise<string | null> {
  if (!isHarnessAgentId(agentId)) return null;
  const root = deps.root ?? projectsRoot();
  const cacheKey = `${root}\0${agentId}`;
  const nowMs = Date.now();
  const hit = agentScanCache.get(cacheKey) ?? agentScanMissCache.get(cacheKey);
  if (hit && nowMs - hit.at < hit.ttl) return hit.path;
  const pending = agentScanInflight.get(cacheKey);
  if (pending) return pending;
  const run = (async () => {
    let acquired = false;
    try {
      acquired = await acquireAgentScanSlot();
      if (!acquired) return null; // shed load, uncached
      const flags = { errored: false };
      let result: string | null = null;
      try {
        result = await scanForAgentId(root, agentId, deps, flags);
      } catch (err) {
        logger.warn({ err }, "[transcript-store] agent scan threw");
        flags.errored = true;
      }
      // A miss caused by a listing/stat error is NOT cached: a transient
      // failure must not turn a real transcript into a sticky 404.
      if (result === null && flags.errored) return null;
      if (result === null) {
        setBounded(agentScanMissCache, cacheKey, { path: null, at: Date.now(), ttl: AGENT_SCAN_MISS_TTL_MS });
      } else {
        setBounded(agentScanCache, cacheKey, { path: result, at: Date.now(), ttl: AGENT_SCAN_CACHE_TTL_MS });
      }
      return result;
    } finally {
      if (acquired) releaseAgentScanSlot();
      if (agentScanInflight.get(cacheKey) === run) agentScanInflight.delete(cacheKey);
    }
  })();
  agentScanInflight.set(cacheKey, run);
  return run;
}

async function scanForAgentId(
  root: string,
  agentId: string,
  deps: ResolveDeps,
  flags: { errored: boolean },
): Promise<string | null> {
  const rawStat =
    deps.stat ??
    (async (p: string) => {
      try {
        await stat(p);
        return true;
      } catch {
        /* intentional: missing file is the normal not-found path */
        return false;
      }
    });
  const statExists = async (p: string): Promise<boolean> => {
    try {
      return await rawStat(p);
    } catch (err) {
      logger.warn({ err, path: p }, "[transcript-store] stat threw");
      flags.errored = true;
      return false;
    }
  };
  const listDirs =
    deps.listProjectDirs ??
    (async (r: string) => {
      try {
        const entries = await readdir(r, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
      } catch (err) {
        logger.warn({ err, dir: r }, "[transcript-store] failed to list transcript dir");
        flags.errored = true;
        return [];
      }
    });
  const safeList = async (r: string): Promise<string[]> => {
    try {
      return await listDirs(r);
    } catch (err) {
      logger.warn({ err, dir: r }, "[transcript-store] listProjectDirs threw");
      flags.errored = true;
      return [];
    }
  };

  for (const projectDir of await safeList(root)) {
    const projectPath = confineToRoot(root, join(root, projectDir));
    if (!projectPath) continue;
    for (const sessionDir of await safeList(projectPath)) {
      const candidate = confineToRoot(
        root,
        join(projectPath, sessionDir, "subagents", `agent-${agentId}.jsonl`),
      );
      if (candidate && (await statExists(candidate))) return candidate;
    }
  }
  return null;
}

/**
 * Walk the projects tree under `root` and return every `.jsonl` file. Walks
 * arbitrarily deep — two levels is enough for today's layout
 * (`<root>/<projectDir>/*.jsonl` and
 * `<root>/<projectDir>/<sessionId>/subagents/*.jsonl`), but a deeper walk lets
 * the format evolve without callers caring.
 *
 * A missing or unreadable directory is silently skipped (the homedir layout is
 * operator-controlled; a missing `~/.claude/projects` must not crash a reader
 * on first boot). `root` defaults to {@link projectsRoot}.
 */
export async function listTranscriptFiles(root: string = projectsRoot()): Promise<string[]> {
  const out: string[] = [];
  await walk(root, out);
  return out;
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    /* intentional: a missing/unreadable transcript dir is skipped, not fatal —
       the operator-controlled ~/.claude/projects may not exist on first boot */
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}
