// Canonical `QA-Override:` line grammar (issue #4738, moved here by #6189).
//
// The single owner of the recorded-operator-override line. Pure (no fs /
// network / Redis) and imports nothing from scripts/ — `src/` readers and
// `scripts/ci/qa-catch-rate.ts` (which re-exports it) both import from here.

import { isAbbreviatedCommitSha } from "../github/commit-sha.ts";

/** Literal prefix of the override line. */
export const QA_OVERRIDE_PREFIX = "QA-Override:";

/**
 * `QA-Override: pr=<N> sha=<head12> reason=<text>` — anchored per line, field
 * order fixed. `sha=` is the PR head the override was granted against (the
 * renderer writes 12 hex chars; the parser accepts 7–40 like the verdict
 * trailer). `reason=` runs to the end of the line and must be non-empty.
 */
const QA_OVERRIDE_LINE_RE =
  /^QA-Override:[ \t]+pr=(\d+)[ \t]+sha=([0-9a-fA-F]+)[ \t]+reason=([^\r\n]*?)[ \t]*\r?$/gm;

export interface QaOverride {
  pr: number;
  /** Lower-cased head SHA prefix the override was granted against. */
  sha: string;
  reason: string;
}

/**
 * Render the one override line. Returns null — never throws — when the input
 * cannot form a well-formed line (pr < 1, head SHA shorter than 12 hex chars,
 * or a reason that is blank once newlines/whitespace are collapsed).
 */
export function renderQaOverrideLine(input: {
  pr: number;
  headSha: string;
  reason: string;
}): string | null {
  const pr = Number(input.pr);
  const sha = String(input.headSha ?? "").trim().toLowerCase();
  const reason = String(input.reason ?? "").replace(/\s+/g, " ").trim();
  if (!Number.isInteger(pr) || pr < 1) return null;
  if (sha.length < 12 || !isAbbreviatedCommitSha(sha)) return null;
  if (reason.length === 0) return null;
  return `${QA_OVERRIDE_PREFIX} pr=${pr} sha=${sha.slice(0, 12)} reason=${reason}`;
}

/** Every well-formed `QA-Override:` line in a body, in order. */
export function parseQaOverrides(body: string | null | undefined): QaOverride[] {
  if (typeof body !== "string" || !body.includes(QA_OVERRIDE_PREFIX)) return [];
  const out: QaOverride[] = [];
  for (const m of body.matchAll(QA_OVERRIDE_LINE_RE)) {
    const pr = Number.parseInt(m[1] as string, 10);
    const reason = (m[3] as string).trim();
    if (pr < 1 || reason.length === 0 || !isAbbreviatedCommitSha(m[2] as string)) continue;
    out.push({ pr, sha: (m[2] as string).toLowerCase(), reason });
  }
  return out;
}
