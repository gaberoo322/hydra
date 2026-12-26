/**
 * Metrics file publisher (issues #315, #4477).
 *
 * Writes numeric metric files that the `file` adapter of the Target Outcomes
 * loader (`src/outcomes.ts`) reads. The one producer here samples the Target's
 * `GET /api/outcomes` — see "Target outcomes publisher" below. Best-effort:
 * failures are logged but never thrown — this is observability, not
 * critical-path, and the outcomes adapter itself treats missing/unreadable
 * files as "no signal".
 *
 * CLAUDE.md conventions:
 *   - Zero new dependencies; node:fs only.
 *   - Never throws.
 *   - All catches log with `[metrics-publisher]` prefix.
 */

import { randomBytes } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";

import { logger } from "../logger.ts";
import { loadOutcomes } from "../outcomes.ts";
import type { LoadOutcomesResult } from "../outcomes-types.ts";
import { getTargetWebUrl } from "../target-config.ts";
import { listActiveTargets, lookupTarget } from "../target-registry.ts";

const HYDRA_ROOT = process.env.HYDRA_ROOT || resolve(process.env.HOME || "", "hydra");

/**
 * Resolve a metric path against HYDRA_ROOT when relative.
 */
function resolveMetricPath(p: string): string {
  return isAbsolute(p) ? p : resolve(HYDRA_ROOT, p);
}

/**
 * Write a numeric metric value to disk, creating parent directories as
 * needed. Best-effort; logs and returns false on failure.
 *
 * Takes the value as input so it can be tested without sampling the Target;
 * the composing publisher below does the fetch.
 */
export async function writeMetricFile(value: number, filePath: string): Promise<boolean> {
  if (!Number.isFinite(value)) {
    logger.error(
      { value, filePath },
      "[metrics-publisher] refusing to write non-finite value",
    );
    return false;
  }
  const resolved = resolveMetricPath(filePath);
  // Issue #4477: atomic write — temp file in the SAME directory (so the rename
  // is a same-filesystem atomic replace), then rename onto the target. A reader
  // (the outcomes file adapter) sees either the old value or the new one, never
  // a torn file.
  const tmpPath = join(
    dirname(resolved),
    `.${basename(resolved)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await mkdir(dirname(resolved), { recursive: true });
    // Outcomes file adapter does Number(raw.trim()); a single line + newline
    // is the simplest format and matches the example in the issue body ("0.18").
    // Cap precision to 6dp.
    const serialized = `${Number(value.toFixed(6))}\n`;
    await writeFile(tmpPath, serialized, "utf-8");
    await rename(tmpPath, resolved);
    return true;
  } catch (err: any) {
    logger.error({ path: resolved, err }, "[metrics-publisher] failed to write metric file");
    try {
      await unlink(tmpPath);
    } catch {
      /* intentional: best-effort temp cleanup — the temp file often never existed */
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Target outcomes publisher (issue #4477)
// ---------------------------------------------------------------------------
//
// Bridges the Target's `GET /api/outcomes` endpoint to the `file` adapter of
// the Outcomes loader. The Target's outcomes.yaml declares `source: file`
// outcomes whose `query` is a relative `metrics/...` path; this publisher
// samples the Target and writes each declared value to that path under
// HYDRA_ROOT so the loader and Tier-2 Outcome Holdback can read it.
//
// The file set is DERIVED from the loaded outcomes.yaml — never from the
// response and never from a hardcoded list — so the Target controls values
// only, never orchestrator filesystem paths.

/** Default per-fetch timeout: a slow Target must never wedge housekeeping. */
const DEFAULT_TARGET_OUTCOMES_TIMEOUT_MS = 10_000;

/** Whole-sample failure reasons — nothing is written for any of these. */
type TargetOutcomesFailureReason =
  | "outcomes-load-failed"
  | "fetch-failed"
  | "non-200"
  | "malformed-response";

export type TargetOutcomesPublishResult =
  | {
      ok: true;
      /** Number of candidate outcomes (0 => no fetch was made). */
      candidates: number;
      /** Whether an HTTP request was made. */
      fetched: boolean;
      /** Outcome names whose value was written. */
      written: string[];
      /** Outcome names whose value was `null` (nothing written). */
      nulls: string[];
      /** Candidate outcome names absent from the response (nothing written). */
      missing: string[];
      /** Names present with a non-number / non-finite value, or whose write failed. */
      invalid: string[];
    }
  | {
      ok: false;
      reason: TargetOutcomesFailureReason;
      /** Human-readable detail for the log line. */
      detail: string;
      /** URL sampled (empty when the failure preceded the fetch). */
      url: string;
    };

export interface TargetOutcomesPublishDeps {
  /**
   * The Target this sample is for. Names the Target whose `outcomes.yaml` and
   * registry `webUrl` the defaults read; omitted means the single active Target.
   */
  targetId?: string;
  /** Outcomes loader. Defaults to `loadOutcomes()` for `targetId`. */
  loadOutcomes?: () => Promise<LoadOutcomesResult>;
  /** Base URL of the Target web service. Defaults to `targetId`'s registry `webUrl`, else `getTargetWebUrl()`. */
  baseUrl?: string;
  /**
   * Metric file paths already written earlier in the same publish pass, mapped to
   * the Target id that wrote them. A candidate whose path is claimed is not
   * written (reported `invalid`); each successful write claims its path.
   */
  claimedPaths?: Map<string, string>;
  /** Fetch implementation. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Per-fetch timeout in ms. Defaults to 10s. */
  timeoutMs?: number;
  /**
   * Root that relative `query` paths resolve against. Defaults to HYDRA_ROOT —
   * the same resolution `src/outcomes.ts` applies, so writer and file adapter
   * agree on location.
   */
  root?: string;
}

/**
 * Is `query` a path the Target publisher may write? True only for a relative
 * path that, after POSIX normalisation, starts with `metrics/` and contains no
 * `..` segment. Pure; exported for unit tests.
 */
export function isTargetMetricCandidateQuery(query: string): boolean {
  if (typeof query !== "string" || query.length === 0) return false;
  if (isAbsolute(query) || posix.isAbsolute(query)) return false;
  if (query.split("\\").join("/").split("/").includes("..")) return false;
  const normalized = posix.normalize(query);
  if (normalized.split("/").includes("..")) return false;
  if (!normalized.startsWith("metrics/")) return false;
  return true;
}

/**
 * Log-and-return for EVERY whole-sample failure path of the Target outcomes
 * publisher (issue #4499): one module-private fault site so no failure return
 * can be silent and none can drift in log shape. `detail` mirrors the returned
 * result's `detail` so the log line and the result always agree; `err` is the
 * caught object so pino's default err serializer preserves `err.code`
 * (ADR-0027).
 */
function failSample(
  reason: TargetOutcomesFailureReason,
  detail: string,
  url: string,
  err?: unknown,
  targetId?: string,
): { ok: false; reason: TargetOutcomesFailureReason; detail: string; url: string } {
  logger.error(
    { reason, url, detail, err, targetId },
    `[metrics-publisher] target outcomes sample failed (${reason})`,
  );
  return { ok: false, reason, detail, url };
}

/** `targetId`'s registry `webUrl` ("" when it declares none or is not an active entry); the single-Target read when no id. */
function targetWebUrl(targetId: string | undefined): string {
  if (targetId === undefined) return getTargetWebUrl();
  const found = lookupTarget(targetId);
  return found.ok ? (found.target.webUrl ?? "") : "";
}

/**
 * Sample the Target's `/api/outcomes` and publish each declared `file`
 * outcome's value to its `query` path. Never throws.
 *
 * - Zero candidates => returns immediately, no HTTP request.
 * - Whole-sample failure (load not ok, fetch throws/timeout, non-2xx,
 *   unparseable or non-object body) => writes NOTHING, `{ ok: false, reason }`.
 * - Per outcome: finite number => written atomically; `null` => nothing written
 *   (prior file untouched); absent => `missing`; anything else => `invalid`.
 *
 * Logging split (issue #4499): the publisher is stateless and logs one
 * error line per failed call at the fault site; the housekeeping chore that
 * calls it owns the streak-gated summary/recovery lines and is NOT modified.
 */
export async function publishTargetOutcomeMetrics(
  deps: TargetOutcomesPublishDeps = {},
): Promise<TargetOutcomesPublishResult> {
  const targetId = deps.targetId;
  const load = deps.loadOutcomes ?? (() => loadOutcomes(undefined, targetId));
  const root = deps.root ?? HYDRA_ROOT;
  const fail = (reason: TargetOutcomesFailureReason, detail: string, url: string, err?: unknown) =>
    failSample(reason, detail, url, err, targetId);

  let loaded: LoadOutcomesResult;
  try {
    loaded = await load();
  } catch (err: any) {
    /* intentional: fail() logs at the fault site and returns the failure result */
    return fail("outcomes-load-failed", err?.message || String(err), "", err);
  }
  if (loaded.ok === false) {
    const errors = (loaded as { ok: false; errors: string[] }).errors;
    return fail("outcomes-load-failed", errors.join("; "), "");
  }

  const candidates = loaded.outcomes.filter(
    (o) => o.source === "file" && isTargetMetricCandidateQuery(o.query),
  );
  if (candidates.length === 0) {
    return { ok: true, candidates: 0, fetched: false, written: [], nulls: [], missing: [], invalid: [] };
  }

  let url = "";
  let body: unknown;
  try {
    const baseUrl = deps.baseUrl ?? targetWebUrl(targetId);
    const fetchImpl = deps.fetchImpl ?? fetch;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TARGET_OUTCOMES_TIMEOUT_MS;
    url = `${baseUrl.replace(/\/+$/, "")}/api/outcomes`;

    let response: Response;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err: any) {
      /* intentional: fail() logs at the fault site and returns the failure result */
      return fail("fetch-failed", err?.message || String(err), url, err);
    }
    if (!response.ok) {
      return fail("non-200", `HTTP ${response.status}`, url);
    }
    try {
      body = JSON.parse(await response.text());
    } catch (err: any) {
      /* intentional: fail() logs at the fault site and returns the failure result */
      return fail(
        "malformed-response",
        `unparseable JSON: ${err?.message || String(err)}`,
        url,
        err,
      );
    }
  } catch (err: any) {
    /* intentional: fail() logs at the fault site and returns the failure result */
    return fail("fetch-failed", err?.message || String(err), url, err);
  }

  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    const shape = Array.isArray(body) ? "array" : body === null ? "null" : typeof body;
    return fail(
      "malformed-response",
      `expected a flat JSON object keyed by outcome name, got ${shape}`,
      url,
    );
  }

  const map = body as Record<string, unknown>;
  const written: string[] = [];
  const nulls: string[] = [];
  const missing: string[] = [];
  const invalid: string[] = [];

  for (const outcome of candidates) {
    if (!Object.prototype.hasOwnProperty.call(map, outcome.name)) {
      missing.push(outcome.name);
      continue;
    }
    const value = map[outcome.name];
    if (value === null) {
      nulls.push(outcome.name);
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      logger.warn(
        { outcome: outcome.name, value, url },
        "[metrics-publisher] target outcome value is not a finite number — not written",
      );
      invalid.push(outcome.name);
      continue;
    }
    const metricPath = resolve(root, posix.normalize(outcome.query));
    const claimedBy = deps.claimedPaths?.get(metricPath);
    if (claimedBy !== undefined) {
      logger.warn(
        { outcome: outcome.name, path: metricPath, targetId, claimedBy },
        "[metrics-publisher] metric path already written for an earlier Target in this pass — not overwritten",
      );
      invalid.push(outcome.name);
      continue;
    }
    const ok = await writeMetricFile(value, metricPath);
    if (ok) {
      written.push(outcome.name);
      if (targetId !== undefined) deps.claimedPaths?.set(metricPath, targetId);
    } else invalid.push(outcome.name);
  }

  return { ok: true, candidates: candidates.length, fetched: true, written, nulls, missing, invalid };
}

/** One Target's outcome of a fleet publish pass. */
export interface TargetOutcomesFleetEntry {
  targetId: string;
  result: TargetOutcomesPublishResult;
}

export type TargetOutcomesFleetResult =
  | { ok: true; targets: TargetOutcomesFleetEntry[] }
  | { ok: false; reason: "registry-unloadable"; detail: string };

export interface TargetOutcomesFleetDeps {
  /** Per-Target sampler. Defaults to {@link publishTargetOutcomeMetrics}. */
  publishTarget?: (deps: TargetOutcomesPublishDeps) => Promise<TargetOutcomesPublishResult>;
  /** Active Target ids in registry order. Defaults to the Target Registry's active entries. */
  listTargetIds?: () => { ok: true; ids: string[] } | { ok: false; detail: string };
  /** Passed through to every per-Target sample (tests). */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  root?: string;
}

function listActiveTargetIds(): { ok: true; ids: string[] } | { ok: false; detail: string } {
  const listed = listActiveTargets();
  if (listed.ok === false) return { ok: false, detail: `${listed.code}: ${listed.errors.join("; ")}` };
  return { ok: true, ids: listed.targets.map((t) => t.id) };
}

/**
 * Sample every active Target once: each Target's own `outcomes.yaml` against its
 * own registry `webUrl`. One Target's whole-sample failure writes nothing for it
 * and never stops or alters another Target's sample. A metric path an earlier
 * Target (registry order) wrote this pass is not written again for a later one.
 * Never throws.
 */
export async function publishAllTargetOutcomeMetrics(
  deps: TargetOutcomesFleetDeps = {},
): Promise<TargetOutcomesFleetResult> {
  const publishTarget = deps.publishTarget ?? publishTargetOutcomeMetrics;
  const listed = (deps.listTargetIds ?? listActiveTargetIds)();
  if (listed.ok === false) {
    logger.error({ detail: listed.detail }, "[metrics-publisher] Target registry did not load — no Target sampled");
    return { ok: false, reason: "registry-unloadable", detail: listed.detail };
  }
  const claimedPaths = new Map<string, string>();
  const targets: TargetOutcomesFleetEntry[] = [];
  for (const targetId of listed.ids) {
    let result: TargetOutcomesPublishResult;
    try {
      result = await publishTarget({
        targetId,
        claimedPaths,
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
        root: deps.root,
      });
    } catch (err: any) {
      /* intentional: failSample logs at the fault site and returns the failure result */
      result = failSample("fetch-failed", err?.message || String(err), "", err, targetId);
    }
    targets.push({ targetId, result });
  }
  return { ok: true, targets };
}
