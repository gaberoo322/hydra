/**
 * Target risk-surface resolver for the gate/script call sites (epic #3014,
 * ADR-0026, issue #3018; Target-id seam ADR-0048 Decision 7, issue #6059).
 *
 * # What this is (and what it replaced)
 *
 * ADR-0026 makes `classifyRisk(paths, surface, appSubdir)`
 * (`src/target/risk-critical.ts`) take the risk surface as an ARGUMENT sourced
 * from the target's `.hydra/manifest.json` (`riskCritical.surface` +
 * `verify.appSubdir`). Each gate/script site sources its surface here, at
 * runtime, from the manifest that ships in the target repo.
 *
 * # Read-fresh, fail-closed (ADR-0026 decisions 6 + 7)
 *
 * `loadRiskSurface(target?)` calls the leaf `loadManifest` (which reads
 * `<root>/.hydra/manifest.json` fresh on every call, never throws, and fails
 * CLOSED on a missing/malformed manifest). This resolver preserves that
 * contract: it NEVER throws and returns a discriminated result object, so a gate
 * that cannot resolve its surface fails loudly with an operator-facing error
 * rather than silently classifying every path as "safe" (which would disable the
 * keystone risk gate — exactly the silent-bypass ADR-0026 decision 7 forbids).
 *
 * # Root resolution — the one seam (ADR-0048 Decision 7)
 *
 * Every Target-id -> manifest-root resolution and every "current Target" CLI
 * rule lives in THIS module (`resolveManifestRoot`, `resolveCliTarget`,
 * `parseTargetFlags`); no caller re-implements the precedence, the lifecycle
 * refusals or the single-active rule. There is NO ambient default: with no
 * root, no `TARGET_MANIFEST_ROOT` and no id, resolution fails
 * closed. A synced-gate invocation inside a Target worktree passes
 * `TARGET_MANIFEST_ROOT` (the worktree root — the PARENT of the `web/` appDir).
 */
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { loadManifest } from "../../src/target/manifest.ts";
import type { RiskSurface } from "../../src/target/risk-critical.ts";
import { lookupTarget, resolveCurrentTarget, type ResolvedTarget } from "../../src/target-registry.ts";

/**
 * The resolved risk surface + app subdir for a target, sourced from its manifest.
 * A discriminated result object — never a thrown exception. Callers pass
 * `.surface` + `.appSubdir` straight into `classifyRisk`.
 */
export type ResolveRiskSurfaceResult =
  | { ok: true; surface: RiskSurface; appSubdir: string }
  | { ok: false; errors: string[] };

/** Which Target (or root) a read is for. Every field is optional; empty means "nothing named". */
export type TargetSelector = {
  targetId?: string;
  root?: string;
  allowOnboarding?: boolean;
};

export type TargetSeamFailureCode =
  | "no-target"
  | "unknown-target"
  | "retired-target"
  | "onboarding-target"
  | "no-active-target"
  | "ambiguous-active-target"
  | "registry-unreadable"
  | "registry-unparseable"
  | "registry-invalid";

export type TargetSeamFailure = { ok: false; code: TargetSeamFailureCode; errors: string[] };

export type ResolveManifestRootResult =
  | { ok: true; root: string; target: ResolvedTarget | null }
  | TargetSeamFailure;

export type ResolveCliTargetResult =
  | { ok: true; selector: TargetSelector; workspace: string }
  | TargetSeamFailure;

/** Resolve a named id, applying the lifecycle refusals. Never throws. */
function selectTarget(
  targetId: string,
  allowOnboarding: boolean,
): { ok: true; target: ResolvedTarget } | TargetSeamFailure {
  const found = lookupTarget(targetId);
  if (found.ok === false) return found;
  if (found.target.lifecycle === "onboarding" && !allowOnboarding) {
    return {
      ok: false,
      code: "onboarding-target",
      errors: [`Target '${targetId}' is onboarding; pass --allow-onboarding to resolve it`],
    };
  }
  return { ok: true, target: found.target };
}

/**
 * Resolve the manifest root directory for a gate/script invocation. Never throws.
 *
 * A named `targetId` is validated first (unknown / retired / onboarding refuse).
 * Then, in order: explicit `root`, `TARGET_MANIFEST_ROOT` (an empty value is
 * unset), the id's registry workspace, else `{ ok:false, code:"no-target" }`.
 */
export function resolveManifestRoot(sel: TargetSelector = {}): ResolveManifestRootResult {
  let target: ResolvedTarget | null = null;
  if (sel.targetId !== undefined) {
    const picked = selectTarget(sel.targetId, sel.allowOnboarding === true);
    if (picked.ok === false) return picked;
    target = picked.target;
  }
  if (sel.root !== undefined && sel.root.trim()) return { ok: true, root: sel.root, target };
  const fromEnv = readEnvManifestRoot();
  if (fromEnv) return { ok: true, root: fromEnv, target };
  if (target) return { ok: true, root: target.workspace, target };
  return {
    ok: false,
    code: "no-target",
    errors: ["no Target named: pass a Target id or a manifest root (no ambient workspace is read)"],
  };
}

/**
 * The CLI "manual run" rule (ADR-0048 D7). With an id, apply the lifecycle
 * refusals. Without one, the registry's single `active` Target; several active
 * abort listing every id, and zero active or an unloadable registry abort with the
 * registry's own code.
 */
export function resolveCliTarget(
  opts: { targetId?: string; allowOnboarding?: boolean; acceptEnvRoot?: boolean } = {},
): ResolveCliTargetResult {
  if (opts.targetId !== undefined) {
    const picked = selectTarget(opts.targetId, opts.allowOnboarding === true);
    if (picked.ok === false) return picked;
    const selector: TargetSelector = { targetId: opts.targetId };
    if (opts.allowOnboarding) selector.allowOnboarding = true;
    return { ok: true, selector, workspace: picked.target.workspace };
  }
  const current = resolveCurrentTarget();
  if (current.ok === true) {
    return { ok: true, selector: { targetId: current.target.id }, workspace: current.target.workspace };
  }
  // An explicit manifest root names the Target on its own, so it satisfies the gate without the registry.
  // Only the gate CLIs opt in: a surface read for judgement (guard, reviewer-commit) must not come from the env root (INV-7).
  const envRoot = opts.acceptEnvRoot === true ? readEnvManifestRoot() : undefined;
  if (envRoot) return { ok: true, selector: { root: envRoot }, workspace: envRoot };
  return current;
}

/** `TARGET_MANIFEST_ROOT` trimmed; an empty or whitespace value is unset (`undefined`). The one read of the variable. */
export function readEnvManifestRoot(): string | undefined {
  const v = process.env.TARGET_MANIFEST_ROOT?.trim();
  return v ? v : undefined;
}

/** Absolute path with symlinks followed when the path exists, else plain `resolve`. Never throws. */
function canonicalPath(p: string): string {
  const abs = resolve(p);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    // intentional: an unreadable path compares by its resolved form (a refusal, never a pass)
    return abs;
  }
}

/**
 * For a gate that accepts `TARGET_MANIFEST_ROOT` beside a named Target: refuse an env root that is not
 * that Target's registry workspace. {@link resolveManifestRoot} lets the env root beat the id, so a
 * root left over from another Target would read that Target's risk surface and skip a risk-critical
 * change. Returns the error line naming both, or `null` when the env root is unset or is that workspace
 * (symlinks and `..`/trailing-slash spellings compared canonically). Never throws.
 */
export function envRootMismatchError(targetId: string, workspace: string): string | null {
  const envRoot = readEnvManifestRoot();
  if (!envRoot) return null;
  if (canonicalPath(envRoot) === canonicalPath(workspace)) return null;
  return `TARGET_MANIFEST_ROOT '${envRoot}' is not Target '${targetId}' workspace '${workspace}'; unset it or point it at that workspace`;
}

/**
 * The selector for an in-process caller that means "the current Target" (the
 * single active one) and has no CLI flags to parse. An unresolvable current
 * Target (none or several active) yields the empty selector, which fails closed. Owned
 * by #6066 / #6062, which replace each call with an explicit id.
 */
export function currentTargetSelector(): TargetSelector {
  const cli = resolveCliTarget();
  return cli.ok ? cli.selector : {};
}

/**
 * Parse `--target <id>` / `--target=<id>` and `--allow-onboarding`. `targetId`
 * is `undefined` when absent and `null` when present without a value (a usage
 * error the caller fails closed on).
 */
export function parseTargetFlags(argv: readonly string[]): {
  targetId: string | null | undefined;
  allowOnboarding: boolean;
} {
  const allowOnboarding = argv.includes("--allow-onboarding");
  const eq = argv.find((a) => a.startsWith("--target="));
  if (eq !== undefined) {
    const value = eq.slice("--target=".length);
    return { targetId: value.trim() === "" ? null : value, allowOnboarding };
  }
  const at = argv.indexOf("--target");
  if (at === -1) return { targetId: undefined, allowOnboarding };
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    return { targetId: null, allowOnboarding };
  }
  return { targetId: value, allowOnboarding };
}

/** Drop `--target <id>` / `--target=<id>` / `--allow-onboarding` so the rest are positional (the one stripper for {@link parseTargetFlags}'s grammar). */
export function stripTargetFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--allow-onboarding" || a.startsWith("--target=")) continue;
    if (a === "--target") {
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Load the target's risk surface + app subdir from `<root>/.hydra/manifest.json`.
 *
 * Never throws. On success returns `{ ok:true, surface, appSubdir }`; on any
 * resolution or manifest failure returns `{ ok:false, errors }` so the caller
 * fails the gate loudly instead of silently degrading to an all-safe
 * classification.
 *
 * @param target a root directory string, or a {@link TargetSelector}; omitted
 *   means nothing is named, so only `TARGET_MANIFEST_ROOT` can resolve a root.
 */
export function loadRiskSurface(target: string | TargetSelector = {}): ResolveRiskSurfaceResult {
  const sel: TargetSelector = typeof target === "string" ? { root: target } : target;
  const resolved = resolveManifestRoot(sel);
  if (resolved.ok === false) return { ok: false, errors: resolved.errors };
  const result = loadManifest(resolved.root);
  if (!result.ok) {
    // `loadManifest` already logged each `[target-manifest]`-prefixed error.
    return { ok: false, errors: (result as { ok: false; errors: string[] }).errors };
  }
  return {
    ok: true,
    surface: result.manifest.riskCritical.surface,
    appSubdir: result.manifest.verify.appSubdir,
  };
}
