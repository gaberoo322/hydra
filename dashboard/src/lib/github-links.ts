/**
 * dashboard/src/lib/github-links.ts — the ONE resolver from a record to the
 * GitHub repo its PR / issue numbers live in (issue #6076, ADR-0048
 * Decision 6).
 *
 * A PR or issue number is only meaningful against its OWN repo: linking a
 * Target PR at the Orchestrator repo silently points at an unrelated PR. The
 * dashboard therefore never hardcodes a repo for a Target record. It reads the
 * Target directory (`GET /api/targets`, via `hooks/useTargets.js`) and resolves
 * every record through {@link resolveRecordRepo}.
 *
 * Pure: no fetch, no React, so `test/github-links.test.mts` pins it (the
 * dashboard has no component-test runner). Components stay thin renderers; an
 * unresolved repo (`null`) renders the number as plain text, never a guessed
 * link.
 */

export type TargetLifecycleValue = "onboarding" | "active" | "retired";

export interface TargetDirectoryRow {
  id: string;
  repo: string;
  lifecycle: TargetLifecycleValue;
}

/** The usable half of the `GET /api/targets` body. */
export interface TargetDirectory {
  orchestratorRepo: string;
  currentTargetId: string | null;
  targets: TargetDirectoryRow[];
}

/** A record's repo identity: its dispatch scope plus, when stamped, its Target id. */
export interface RecordRef {
  scope: string | null | undefined;
  targetId?: string | null;
}

const REPO_HANDLE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isRepoHandle(value: unknown): value is string {
  return typeof value === "string" && REPO_HANDLE.test(value);
}

/**
 * Parse a `GET /api/targets` body into a {@link TargetDirectory}, or `null`
 * when the body is absent, `ok: false` / `degraded`, or malformed. `null` means
 * "directory unknown": every link then renders as plain text (ADR-0034 trust
 * contract), never a confident wrong link.
 */
export function parseTargetDirectory(body: unknown): TargetDirectory | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.ok !== true || b.degraded) return null;
  if (!isRepoHandle(b.orchestratorRepo)) return null;
  if (!Array.isArray(b.targets)) return null;
  const targets: TargetDirectoryRow[] = [];
  for (const row of b.targets) {
    const r = row as Record<string, unknown> | null;
    if (!r || typeof r.id !== "string" || !isRepoHandle(r.repo)) continue;
    if (r.lifecycle !== "onboarding" && r.lifecycle !== "active" && r.lifecycle !== "retired") continue;
    targets.push({ id: r.id, repo: r.repo, lifecycle: r.lifecycle });
  }
  return {
    orchestratorRepo: b.orchestratorRepo,
    currentTargetId: typeof b.currentTargetId === "string" ? b.currentTargetId : null,
    targets,
  };
}

/**
 * The `owner/name` repo a record's numbers live in, or `null` when it cannot be
 * resolved:
 *  - scope `orch` -> the Orchestrator repo;
 *  - scope `target` with a `targetId` -> that registry row's repo (any
 *    lifecycle, so a retired Target's history still links);
 *  - scope `target` without a `targetId` -> the row for `currentTargetId`;
 *  - anything else (`both`, an unknown scope or id, no current Target, a
 *    missing directory) -> `null`.
 */
export function resolveRecordRepo(
  ref: RecordRef,
  directory: TargetDirectory | null | undefined,
): string | null {
  if (!directory) return null;
  const scope = (ref.scope || "").trim();
  if (scope === "orch") return directory.orchestratorRepo || null;
  if (scope !== "target") return null;
  const id = ref.targetId || directory.currentTargetId;
  if (!id) return null;
  return directory.targets.find((t) => t.id === id)?.repo ?? null;
}

/** The Targets a board selector may offer: `active` only (retired/onboarding are never selectable). */
export function activeTargets(directory: TargetDirectory | null | undefined): TargetDirectoryRow[] {
  return directory ? directory.targets.filter((t) => t.lifecycle === "active") : [];
}

function positiveInt(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** `https://github.com/<repo>/pull/<n>`, or null without a repo or a positive number. */
export function githubPrUrl(repo: string | null | undefined, n: unknown): string | null {
  if (!repo || !positiveInt(Number(n))) return null;
  return `https://github.com/${repo}/pull/${Number(n)}`;
}

/** `https://github.com/<repo>/issues/<n>`, or null without a repo or a positive number. */
export function githubIssueUrl(repo: string | null | undefined, n: unknown): string | null {
  if (!repo || !positiveInt(Number(n))) return null;
  return `https://github.com/${repo}/issues/${Number(n)}`;
}

/**
 * The dedup key of a merged-PR reference. Two repos can share a PR number, so
 * the bare number is never the key (mirrors `repo#pr_number` in
 * `src/autopilot/run-projections.ts`).
 */
export function prKey(pr: { repo: string | null; number: number; scope?: string | null }): string {
  return `${pr.repo ?? `unresolved:${pr.scope ?? ""}`}#${pr.number}`;
}

/** A dispatch action's PR with the repo it resolves to (null = plain text). */
export interface ResolvedPr {
  scope: string | null;
  repo: string | null;
  number: number;
  url: string | null;
}

/**
 * The scope of a dispatch record, read from the Dispatch-Class Taxonomy's
 * per-class `scope` column (`scopeByClass`, served by
 * `GET /api/taxonomy/classes`) — never parsed from a `_target` / `_orch` class
 * suffix (STD-DESIGN-NO-REIMPLEMENT: `classes.json` owns that mapping).
 */
export function dispatchScope(
  action: { slot?: string | null; class?: string | null } | null | undefined,
  scopeByClass: Readonly<Record<string, string>> | null | undefined,
): string | null {
  const cls = action?.slot || action?.class;
  if (!cls || !scopeByClass) return null;
  return scopeByClass[cls] ?? null;
}

/** Resolve one dispatch action's PR to a {@link ResolvedPr}. */
export function resolveDispatchPr(
  action: { slot?: string | null; class?: string | null; targetId?: string | null } | null | undefined,
  prNumber: unknown,
  directory: TargetDirectory | null | undefined,
  scopeByClass: Readonly<Record<string, string>> | null | undefined,
): ResolvedPr | null {
  const n = Number(prNumber);
  if (!positiveInt(n)) return null;
  const scope = dispatchScope(action, scopeByClass);
  const repo = resolveRecordRepo({ scope, targetId: action?.targetId }, directory);
  return { scope, repo, number: n, url: githubPrUrl(repo, n) };
}
