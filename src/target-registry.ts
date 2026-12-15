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

function resolveEntry(entry: TargetEntry): ResolvedTarget {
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

function loadUncached(path: string): LoadTargetRegistryResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err: any) {
    /* intentional: folded into the result's `errors`; target-config logs the one-time load warning */
    return { ok: false, code: "registry-unreadable", errors: [`cannot read ${path}: ${err?.message ?? err}`] };
  }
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

/** The single `active` Target, for a caller that names no id. Never throws. */
export function resolveCurrentTarget(path?: string): CurrentTargetResult {
  const loaded = loadTargetRegistry(path);
  if (loaded.ok === false) return loaded;
  const active = loaded.targets.filter((t) => t.lifecycle === "active");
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

/** Test-only: drop the memoized registry parses. */
export function __resetTargetRegistryForTests(): void {
  cache.clear();
}
