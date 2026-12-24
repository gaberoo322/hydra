/**
 * Verifier Core — the paths that classify as T4, the deepest Modification
 * Tier (ADR-0001 / ADR-0004 / ADR-0015).
 *
 * The Verifier Core is mostly the files that define and enforce the
 * verification machinery itself: the CI workflows, the deploy workflow,
 * the T4 deep-QA gate, the tier classifier, the tier-classify CLI wrapper,
 * and this protected-paths list. A change to one of these alters how every
 * other change is verified. The operator-set allocation file is the exception:
 * it is listed for authority rather than verification (see its entry below).
 * Every entry carries the deepest verification (T4) and auto-merges once it
 * passes Deep-QA (ADR-0015); only an exhausted Deep-QA remediation loop
 * reaches the operator.
 *
 * Renumbering note (ADR-0015 / issue #737): the tiers were renumbered to
 * the monotonic ladder T1 (shallowest) → T4 (deepest). The Verifier Core
 * is the deepest tier (T4), replacing the former non-monotonic "Tier 0".
 * The term "Untouchable Core" was retired in favour of "Verifier Core".
 * The membership shrank from 11 entries to the 5 self-referential files;
 * the six former members (`src/grounding.ts`, `src/cost/`, the three
 * watchdog scripts, `scripts/deploy.sh`) now classify as T3. ADR-0020
 * (#847) later added a 6th self-referential file — the deep-qa-gate
 * workflow — bringing the list to 6. The operator-set usage allocation file
 * is the 7th entry: it verifies nothing, but is listed for authority: a
 * change to a share needs the deepest verification (Deep-QA PASS), though it
 * is still auto-mergeable and not operator-only.
 *
 * Matching rules (deliberately dumb and auditable — no globs):
 *   - Exact match: `path === entry`
 *   - Directory prefix: `path === entry + "/<...>"` when `entry` ends in `/`
 *
 * Adding/removing entries from `VERIFIER_CORE_PATHS` is itself a T4
 * change (this file is in the list), so any modification requires the
 * deepest verification (Deep-QA PASS).
 *
 * Source: ADR-0001 (gate extraction) + ADR-0004 (tiers) + ADR-0015
 * (verification depth; T1–T4 monotonic ladder; Verifier Core rename).
 */

/**
 * Canonical Verifier Core path list — the 7 files that
 * classify as T4 (the deepest tier). Order is illustrative; matching is
 * exact/prefix.
 */
export const VERIFIER_CORE_PATHS: readonly string[] = Object.freeze([
  // CI/CD workflows — the gate that gates the gate, and the deploy
  // workflow it triggers.
  ".github/workflows/ci.yml",
  ".github/workflows/deploy.yml",

  // The T4 deep-QA gate (ADR-0020, issue #847): the required check that
  // verifies the SHA-bound Deep-QA PASS marker before a Verifier-Core PR may
  // merge. Its `issue_comment`-triggered arm runs from the default branch
  // (base-ref-protected for free), but its `pull_request`-triggered arm runs
  // the PR-head copy — so it must be Verifier Core (T4) to prevent a PR from
  // neutering its own gate logic on its head.
  ".github/workflows/deep-qa-gate.yml",

  // CLI wrapper for the tier classifier. Bypassing the wrapper bypasses
  // the gate, so it's part of the Verifier Core itself.
  "scripts/tier-classify.ts",

  // The protected-paths list and its classifier — the verification
  // machinery that protects itself. Self-referential by design (the fix
  // from issue #243): the classifier must classify itself as the deepest
  // tier so it can't be edited without the deepest verification (Deep-QA PASS).
  "src/tier-classifier.ts",
  "src/untouchable.ts",

  // Operator-set usage shares (allocation). Listed for authority, not
  // verification: it verifies nothing, but T4 means a change to a share needs
  // a Deep-QA PASS (still auto-mergeable, not operator-only).
  // Keep this a literal: this file stays import-free because
  // scripts/ci/live-gate.sh extracts it from the base ref on its own.
  "config/fleet/allocation.yaml",
]);

/**
 * Returns true if `path` is in the Verifier Core (the T4 deepest tier).
 *
 * Path matching is intentionally simple:
 *   1. Normalize leading "./" away.
 *   2. Exact match against any entry.
 *   3. If an entry ends with "/", prefix match (treat entry as a directory).
 *
 * The six former-Tier-0 paths (`src/grounding.ts`, `src/cost/`, the three
 * watchdog scripts, `scripts/deploy.sh`) are no longer in the Verifier
 * Core — they classify as T3 (QA PASS -> auto-merge) per ADR-0015.
 */
export function isVerifierCore(path: string): boolean {
  if (!path) return false;
  const normalized = path.replace(/^\.\//, "");
  for (const entry of VERIFIER_CORE_PATHS) {
    if (entry.endsWith("/")) {
      if (normalized === entry.slice(0, -1) || normalized.startsWith(entry)) {
        return true;
      }
    } else if (normalized === entry) {
      return true;
    }
  }
  return false;
}

/** First matched entry, for diagnostic messages. Returns null if not T4. */
export function matchVerifierCore(path: string): string | null {
  if (!path) return null;
  const normalized = path.replace(/^\.\//, "");
  for (const entry of VERIFIER_CORE_PATHS) {
    if (entry.endsWith("/")) {
      if (normalized === entry.slice(0, -1) || normalized.startsWith(entry)) {
        return entry;
      }
    } else if (normalized === entry) {
      return entry;
    }
  }
  return null;
}
