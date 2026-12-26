/**
 * target-registry — reader for the Target Registry `config/fleet/targets.yaml`.
 *
 * The registry is the single source of Target identity. This module loads and
 * validates it and resolves each entry's absolute paths. Every function is
 * synchronous and NEVER throws: a missing file, bad YAML, a schema failure, an
 * unknown id or a retired id all come back as `{ ok: false, code, errors }`, and
 * callers discriminate on `code`, never on message text.
 *
 * Import rule: only `node:`, `src/config-yaml.ts` and
 * `src/schemas/target-registry.ts`. It never imports target-config, the logger,
 * Redis or `src/target/*`, so `src/target-config.ts` can import it without a
 * cycle. Loading is lazy: importing this module resolves nothing.
 *
 * The parsed registry is memoized per process (per path) and cleared by
 * {@link __resetTargetRegistryForTests}; a registry edit takes effect on service
 * restart, which deploy does.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parseConfigYaml } from "./config-yaml.ts";
import {
  TargetRegistrySchema,
  type TargetEntry,
  type TargetLifecycle,
} from "./schemas/target-registry.ts";

export { TARGET_LIFECYCLES, type TargetLifecycle } from "./schemas/target-registry.ts";

/** Directory name, under a Target workspace, that holds Target build worktrees. */
export const TARGET_WORKTREES_DIRNAME = ".worktrees";

/** Env var that overrides the registry file location (tests, operator drills). */
export const TARGET_REGISTRY_PATH_ENV = "HYDRA_TARGET_REGISTRY_PATH";

export type RegistryLoadFailureCode = "registry-unreadable" | "registry-unparseable" | "registry-invalid";
export type RegistryLookupFailureCode = "unknown-target" | "retired-target";
export type RegistryCurrentFailureCode = "no-active-target" | "ambiguous-active-target";

export interface RegistryFailure<C extends string> {
  ok: false;
  code: C;
  errors: string[];
}

/** A registry entry with absolute workspace and resolved worktree root. */
export interface ResolvedTarget {
  id: string;
  repo: string;
  /** Absolute workspace path (`~/` expanded). */
  workspace: string;
  baseBranch: string;
  /** Absolute worktree root; the explicit value, else `<workspace>/.worktrees/`. */
  worktreeRoot: string;
  webUrl?: string;
  ciRunner: string;
  lifecycle: TargetLifecycle;
}

export type LoadTargetRegistryResult =
  | { ok: true; targets: ResolvedTarget[] }
  | RegistryFailure<RegistryLoadFailureCode>;

export type LookupTargetResult =
  | { ok: true; target: ResolvedTarget }
  | RegistryFailure<RegistryLoadFailureCode | RegistryLookupFailureCode>;

export type CurrentTargetResult =
  | { ok: true; target: ResolvedTarget }
  | RegistryFailure<RegistryLoadFailureCode | RegistryCurrentFailureCode>;

/** The checked-in registry, resolved relative to this module (not cwd, not $HOME). */
function defaultRegistryPath(): string {
  return fileURLToPath(new URL("../config/fleet/targets.yaml", import.meta.url));
}

/** Registry location: `HYDRA_TARGET_REGISTRY_PATH` when non-empty, else the module-relative default. */
export function registryPath(): string {
  const fromEnv = process.env[TARGET_REGISTRY_PATH_ENV];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return defaultRegistryPath();
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? `${os.homedir()}/${p.slice(2)}` : p;
}

/** Resolve one validated entry (home expansion, default worktree root). The one home of that resolution. */
export function resolveEntry(entry: TargetEntry): ResolvedTarget {
  const workspace = expandHome(entry.workspace).replace(/\/+$/, "");
  const resolved: ResolvedTarget = {
    id: entry.id,
    repo: entry.repo,
    workspace,
    baseBranch: entry.baseBranch,
    worktreeRoot:
      entry.worktreeRoot !== undefined
        ? expandHome(entry.worktreeRoot)
        : `${workspace}/${TARGET_WORKTREES_DIRNAME}/`,
    ciRunner: entry.ciRunner,
    lifecycle: entry.lifecycle,
  };
  if (entry.webUrl !== undefined) resolved.webUrl = entry.webUrl;
  return resolved;
}

const cache = new Map<string, LoadTargetRegistryResult>();

/** Parse and validate registry text (no filesystem). The one parse path behind the file loader. Never throws. */
export function loadTargetRegistryFromText(raw: string): LoadTargetRegistryResult {
  const parsed = parseConfigYaml(raw, { topKey: "targets" });
  if (!parsed.ok) return { ok: false, code: "registry-unparseable", errors: parsed.errors };
  if (parsed.value.entries === undefined) {
    return { ok: false, code: "registry-invalid", errors: ["missing top-level 'targets:' key"] };
  }
  const checked = TargetRegistrySchema.safeParse(parsed.value.entries);
  if (!checked.success) {
    return {
      ok: false,
      code: "registry-invalid",
      errors: checked.error.issues.map((i) => `${i.path.join(".") || "targets"}: ${i.message}`),
    };
  }
  return { ok: true, targets: checked.data.map(resolveEntry) };
}

function loadUncached(path: string): LoadTargetRegistryResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err: any) {
    /* intentional: folded into the result's `errors`; the caller decides how to fail */
    return { ok: false, code: "registry-unreadable", errors: [`cannot read ${path}: ${err?.message ?? err}`] };
  }
  return loadTargetRegistryFromText(raw);
}

/** Load and validate the registry (memoized per path). Never throws. */
export function loadTargetRegistry(path: string = registryPath()): LoadTargetRegistryResult {
  const hit = cache.get(path);
  if (hit) return hit;
  const result = loadUncached(path);
  cache.set(path, result);
  return result;
}

/** Look up a Target by id; refuses unknown and `retired` ids. Never throws. */
export function lookupTarget(id: string, path?: string): LookupTargetResult {
  const loaded = loadTargetRegistry(path);
  if (loaded.ok === false) return loaded;
  const target = loaded.targets.find((t) => t.id === id);
  if (!target) return { ok: false, code: "unknown-target", errors: [`no Target '${id}' in the registry`] };
  if (target.lifecycle === "retired") {
    return { ok: false, code: "retired-target", errors: [`Target '${id}' is retired`] };
  }
  return { ok: true, target };
}

export type ListActiveTargetsResult =
  | { ok: true; targets: ResolvedTarget[] }
  | RegistryFailure<RegistryLoadFailureCode>;

/** The one home of the active-Target rule: `onboarding` and `retired` entries are not active. */
export function isActiveTarget(target: { lifecycle: string }): boolean {
  return target.lifecycle === "active";
}

/**
 * Every `active` Target ({@link isActiveTarget}), in registry-file order, or the
 * loader's failure unchanged. Never throws.
 */
export function listActiveTargets(path?: string): ListActiveTargetsResult {
  const loaded = loadTargetRegistry(path);
  if (loaded.ok === false) return loaded;
  return { ok: true, targets: loaded.targets.filter(isActiveTarget) };
}

/** The single `active` Target, for a caller that names no id. Never throws. */
export function resolveCurrentTarget(path?: string): CurrentTargetResult {
  const listed = listActiveTargets(path);
  if (listed.ok === false) return listed;
  const active = listed.targets;
  if (active.length === 0) {
    return { ok: false, code: "no-active-target", errors: ["the registry holds no active Target"] };
  }
  if (active.length > 1) {
    return {
      ok: false,
      code: "ambiguous-active-target",
      errors: [`several active Targets: ${active.map((t) => t.id).join(", ")}`],
    };
  }
  return { ok: true, target: active[0] };
}

/** One Target's host resources, exactly as {@link resolveEntry} resolved them. */
export interface TargetRoot {
  id: string;
  repo: string;
  workspace: string;
  worktreeRoot: string;
  baseBranch: string;
}

export type ListTargetRootsResult =
  | { ok: true; roots: TargetRoot[] }
  | RegistryFailure<RegistryLoadFailureCode>;

/**
 * The one source of Target host roots (ADR-0048 D2): every NON-retired entry
 * (onboarding included, it already holds host resources), in registry order, or
 * the loader's failure unchanged. Synchronous, never throws, never falls back
 * to env or target-config. `includeRetired` widens the list to every entry,
 * for path *recognition* (scope-check) as opposed to host-resource scans.
 */
export function listTargetRoots(
  path?: string,
  opts: { includeRetired?: boolean } = {},
): ListTargetRootsResult {
  const loaded = loadTargetRegistry(path);
  if (loaded.ok === false) return loaded;
  return {
    ok: true,
    roots: loaded.targets
      .filter((t) => opts.includeRetired === true || t.lifecycle !== "retired")
      .map((t) => ({
        id: t.id,
        repo: t.repo,
        workspace: t.workspace,
        worktreeRoot: t.worktreeRoot,
        baseBranch: t.baseBranch,
      })),
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure: does `path` belong to a Target repo rather than this orchestrator?
 * True when a path segment equals an entry's id, its repo name or its workspace
 * basename (optionally preceded by the repo owner segment). Boundary-anchored,
 * so an orchestrator file merely containing the name stays false. Single home
 * of the Target-path regex.
 */
export function isTargetRepoPath(path: string, roots: readonly TargetRoot[]): boolean {
  const p = path.replace(/^\.\//, "");
  for (const r of roots) {
    const owner = r.repo.includes("/") ? r.repo.slice(0, r.repo.indexOf("/")) : "";
    const names = new Set<string>([
      r.id,
      r.repo.slice(r.repo.lastIndexOf("/") + 1),
      r.workspace.slice(r.workspace.lastIndexOf("/") + 1),
    ]);
    const ownerPart = owner ? `(${escapeRegExp(owner)}\\/)?` : "";
    for (const name of names) {
      if (!name) continue;
      if (new RegExp(`(^|\\/)${ownerPart}${escapeRegExp(name)}(\\/|$)`).test(p)) return true;
    }
  }
  return false;
}

/** Test-only: drop the memoized registry parses. */
export function __resetTargetRegistryForTests(): void {
  cache.clear();
}
