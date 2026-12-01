/**
 * turn-snapshot/pr-gate-inputs.ts - the pure input side of the PR Gate
 * collector (issue #5750): PR-row helpers, the #4812 UNKNOWN re-poll reducer,
 * the three `GhJsonRead` parsers, the env-window grammar and the pr-refs
 * injection vocabulary. Imports nothing from the rest of the pr-gate family;
 * `pr-gate-classify.ts`, `pr-gate-recheck.ts` and `pr-gate.ts` build on it.
 */

import { parseRequiredStatusContexts } from "../../github/prs.ts";
import { closedIssues, referencedIssues, type PrRefRow } from "../../github/pr-refs.ts";
import { DEGRADE, type Classified, type DegradeReason } from "./collector.ts";
import type { NoPrResumeRow } from "./dev-resume.ts";
import { ghTimestampSeconds, type GhJsonRead } from "./github-port.ts";
import { asRow, isSet, jsonText, rowsOf, type Row } from "./json-values.ts";

// ---------------------------------------------------------------------------
// Reference predicates (src/github/pr-refs.ts), injectable so a test can model
// the predicate being unavailable — the bash's `pr-refs.py import FAILED`
// fail-closed arm (#4460 INV-5, #4807 INV-4).
// ---------------------------------------------------------------------------

export interface PrRefPredicates {
  referenced(rows: readonly PrRefRow[]): ReadonlySet<number>;
  branch(rows: readonly PrRefRow[]): ReadonlySet<number>;
  body(rows: readonly PrRefRow[]): ReadonlySet<number>;
  closing(rows: readonly PrRefRow[]): ReadonlySet<number>;
}

export const DEFAULT_PR_REF_PREDICATES: PrRefPredicates = {
  referenced: (rows) => referencedIssues(rows),
  branch: (rows) => referencedIssues(rows.map((r) => ({ headRefName: r.headRefName }))),
  body: (rows) => referencedIssues(rows.map((r) => ({ body: r.body }))),
  closing: (rows) => closedIssues(rows),
};

export type PrRefsAvailability =
  | { readonly ok: true; readonly predicates: PrRefPredicates }
  | { readonly ok: false; readonly error: string };

// Row helpers

/**
 * A PR's label names. Only non-empty STRING names are kept: every consumer
 * tests membership of a literal label, which a non-string name can never be.
 */
export function labelsOf(pr: Row): Set<string> {
  const out = new Set<string>();
  const labels = pr.labels;
  if (!Array.isArray(labels)) return out;
  for (const l of labels) {
    const name = asRow(l)?.name;
    if (typeof name === "string" && name !== "") out.add(name);
  }
  return out;
}

export function refRow(pr: Row): PrRefRow {
  return {
    headRefName: typeof pr.headRefName === "string" ? pr.headRefName : null,
    body: typeof pr.body === "string" ? pr.body : null,
  };
}

/** `pr.get(k) or ""` */
export function orEmpty(v: unknown): unknown {
  return isSet(v) ? v : "";
}

export const ascending = (a: number, b: number) => a - b;

// ---------------------------------------------------------------------------
// #4812 — the UNKNOWN mergeStateStatus re-poll reducer (pure)
// ---------------------------------------------------------------------------

/** Does the first payload hold >=1 UNKNOWN PR (the re-poll trigger)? */
export function hasUnknownMergeState(first: readonly unknown[]): boolean {
  return first.some((p) => asRow(p)?.mergeStateStatus === "UNKNOWN");
}

/** A Python dict key for a JSON value, or `null` when Python would raise `unhashable type`. */
function rowKey(v: unknown): string | null {
  if (v === undefined || v === null) return "None";
  if (typeof v === "boolean") return `n:${v ? 1 : 0}`;
  if (typeof v === "number") return `n:${v}`;
  if (typeof v === "string") return `s:${v}`;
  return null;
}

export type RepollResult =
  /** Re-poll merged: only mergeStateStatus changed, only for first-payload PRs. */
  | { readonly kind: "merged"; readonly rows: readonly unknown[]; readonly resolved: readonly string[]; readonly still: readonly string[] }
  /** Re-poll unusable (empty / unparseable / non-list): first payload kept. */
  | { readonly kind: "failed"; readonly rows: readonly unknown[]; readonly reason: DegradeReason; readonly unknown: readonly string[] }
  /** Re-poll payload broke the merge (a non-scalar PR number): first payload kept (INV-5). */
  | { readonly kind: "reducer-failed"; readonly rows: readonly unknown[] };

/**
 * Merge the re-poll into the first payload by PR number. Only
 * `mergeStateStatus` is overwritten, only for first-payload UNKNOWN PRs, and
 * only with a non-UNKNOWN value; re-poll-only PRs are ignored. Never blanks
 * the first payload.
 */
export function applyMergeStateRepoll(first: readonly unknown[], repoll: GhJsonRead): RepollResult {
  if (repoll.kind !== "ok" || !Array.isArray(repoll.data)) {
    const reason = repoll.kind === "empty" ? DEGRADE.EMPTY_PAYLOAD : repoll.kind === "unparseable" ? DEGRADE.UNPARSEABLE : DEGRADE.NOT_A_LIST;
    const unknown = first
      .map(asRow)
      .filter((p): p is Row => p !== null && p.mergeStateStatus === "UNKNOWN")
      .map((p) => jsonText(p.number));
    return { kind: "failed", rows: first, reason, unknown };
  }
  const fresh = new Map<string, unknown>();
  for (const p of rowsOf(repoll.data)) {
    if (!("number" in p)) continue;
    const key = rowKey(p.number);
    if (key === null) return { kind: "reducer-failed", rows: first };
    fresh.set(key, p.mergeStateStatus);
  }
  const resolved: string[] = [];
  const still: string[] = [];
  const rows: unknown[] = [];
  for (const raw of first) {
    const p = asRow(raw);
    if (p === null || p.mergeStateStatus !== "UNKNOWN") {
      rows.push(raw);
      continue;
    }
    const key = rowKey(p.number);
    if (key === null) return { kind: "reducer-failed", rows: first };
    const next = fresh.get(key);
    if (isSet(next) && next !== "UNKNOWN") {
      rows.push({ ...p, mergeStateStatus: next });
      resolved.push(`${jsonText(p.number)}=${jsonText(next)}`);
    } else {
      rows.push(raw);
      still.push(jsonText(p.number));
    }
  }
  return { kind: "merged", rows, resolved, still };
}

// ---------------------------------------------------------------------------
// Input parsers (pure) — the JSON-vs-empty discipline of #4130
// ---------------------------------------------------------------------------

/** Branch protection `.contexts` (post-jq): the shared parser's list; null -> healthy empty set; other JSON -> malformed (fail closed). */
export function readRequiredContexts(read: GhJsonRead): Classified<ReadonlySet<string>> {
  if (read.kind === "empty") return { ok: false, reason: DEGRADE.EMPTY_PAYLOAD };
  if (read.kind === "unparseable") return { ok: false, reason: DEGRADE.UNPARSEABLE };
  const contexts = parseRequiredStatusContexts({ contexts: read.data });
  if (contexts === null) return { ok: false, reason: DEGRADE.MALFORMED_PAYLOAD };
  return { ok: true, value: new Set(contexts) };
}

/** `[{"number": N}, …]` → the issue numbers. A non-iterable JSON value is a failed read (Python's TypeError). */
export function parseDevResumeIssues(read: GhJsonRead): Classified<ReadonlySet<number>> {
  if (read.kind === "empty") return { ok: false, reason: DEGRADE.EMPTY_PAYLOAD };
  if (read.kind === "unparseable") return { ok: false, reason: DEGRADE.UNPARSEABLE };
  const data = read.data;
  if (typeof data === "string" || (data !== null && typeof data === "object" && !Array.isArray(data))) {
    return { ok: true, value: new Set() };
  }
  if (!Array.isArray(data)) return { ok: false, reason: DEGRADE.NOT_ITERABLE };
  const out = new Set<number>();
  for (const row of rowsOf(data)) {
    const n = row.number;
    if (typeof n === "boolean") out.add(n ? 1 : 0);
    else if (typeof n === "number" && Number.isInteger(n)) out.add(n);
  }
  return { ok: true, value: out };
}

/**
 * The #4808 no-PR-pick rows off the SAME widened read (INV-3):
 * `[{"number": N, "labels": [{name}], "updatedAt": "..."}]` → the parsed
 * rows. A row's missing/unparseable `updatedAt` is a SKIPPED row (the pure
 * pick's rule), never a failed read; the same empty/unparseable/not-iterable
 * discipline as {@link parseDevResumeIssues}.
 */
export function parseNoPrResumeRows(read: GhJsonRead): Classified<readonly NoPrResumeRow[]> {
  if (read.kind === "empty") return { ok: false, reason: DEGRADE.EMPTY_PAYLOAD };
  if (read.kind === "unparseable") return { ok: false, reason: DEGRADE.UNPARSEABLE };
  const data = read.data;
  if (typeof data === "string" || (data !== null && typeof data === "object" && !Array.isArray(data))) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(data)) return { ok: false, reason: DEGRADE.NOT_ITERABLE };
  const out: NoPrResumeRow[] = [];
  for (const row of rowsOf(data)) {
    const n = row.number;
    if (typeof n !== "number" || !Number.isInteger(n)) continue;
    out.push({ number: n, labels: labelsOf(row), updatedAt: ghTimestampSeconds(row.updatedAt) });
  }
  return { ok: true, value: out };
}

/**
 * The env windows' accepted grammar: a decimal float literal (optional sign,
 * digits with single `_` separators, optional fraction and exponent), or
 * `inf` / `infinity` / `nan` in any case — the forms the windows have always
 * accepted (#4240, #4460, #4808).
 */
export const WINDOW_SECONDS_RE = /^[+-]?(?:(?:\d(?:_?\d)*)?\.?\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|\d(?:_?\d)*\.|inf(?:inity)?|nan)$/i;

/**
 * One `HYDRA_ORCH_*_SECONDS` window: unset/empty → `fallback` silently; a
 * {@link WINDOW_SECONDS_RE} literal (surrounding whitespace ignored) → its
 * value; anything else → `fallback` plus a `not-numeric` reason quoting the
 * raw text for the stderr note.
 */
export function windowSeconds(raw: string | undefined, fallback: number): { value: number; error: string | null } {
  if (raw === undefined || raw === "") return { value: fallback, error: null };
  const s = raw.trim();
  if (!WINDOW_SECONDS_RE.test(s)) return { value: fallback, error: `not-numeric: ${JSON.stringify(raw)}` };
  const lower = s.toLowerCase().replace(/^[+]/, "");
  if (/^-?inf(inity)?$/.test(lower)) return { value: lower.startsWith("-") ? -Infinity : Infinity, error: null };
  if (/^-?nan$/.test(lower)) return { value: Number.NaN, error: null };
  return { value: Number(s.replace(/_/g, "")), error: null };
}

/** A non-negative decimal (`[0-9.]` with at most one dot) — the bash `case` guard on the re-poll delay. */
export function isValidDelay(raw: string): boolean {
  return raw !== "" && /^[0-9.]+$/.test(raw) && (raw.match(/\./g)?.length ?? 0) <= 1;
}
