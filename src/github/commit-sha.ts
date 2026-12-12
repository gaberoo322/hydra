/**
 * The single home of the git commit-SHA shape rule. Pure leaf: no imports.
 *
 * Two strictness levels, both case-insensitive, whole-string anchored and
 * non-normalising (no trim, no lowercasing):
 *   - `isFullCommitSha`: exactly 40 hex characters (pinning sites: a merge
 *     or a reviewer-fixed claim names one exact commit).
 *   - `isAbbreviatedCommitSha`: 7 to 40 hex characters (display and parse
 *     sites: trailers, version reads, drift compares).
 */

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const ABBREVIATED_COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/** True iff `s` is exactly 40 hex characters. */
export function isFullCommitSha(s: string): boolean {
  return FULL_COMMIT_SHA_RE.test(s);
}

/** True iff `s` is 7 to 40 hex characters. */
export function isAbbreviatedCommitSha(s: string): boolean {
  return ABBREVIATED_COMMIT_SHA_RE.test(s);
}
