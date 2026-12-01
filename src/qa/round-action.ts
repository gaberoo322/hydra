/**
 * src/qa/round-action.ts — the round-action phase: the T4 deep-QA remediation loop + PASS marker (the T1-T3 round cap is the lifecycle seam's Cap Arm).
 *
 * Moved verbatim out of scripts/ci/qa-verdict.ts (issue #5079, qa-verdict-engine
 * slice 2/4; ADR-0038). Pure — no fs/network. The workflow-facing facade
 * scripts/ci/qa-verdict.ts re-exports the names its consumers import.
 */

import type { ReviewVerdict } from "./admission.ts";
import { DEEP_QA_FAIL_MARKER } from "../lifecycle/caps.ts";
import type { FinalVerdict } from "./verdict-trailer.ts";

/**
 * T4 Deep-QA Remediation Loop (issue #740, ADR-0015; #5662).
 *
 * T4 inherits the full T3 adversarial depth (the two-reviewer refutation
 * fan-out folded by `aggregateAdversarialReview`) and ADDS the
 * **Verifier-Core checklist**. Its FAIL routing is NOT decided here: every QA FAIL
 * exits through `qaBounce`, and the lifecycle seam's `deep-qa-fails` Cap Arm
 * (`src/lifecycle/caps.ts`) counts the `DEEP_QA_FAIL_MARKER` comments on the PR
 * since the latest `Hydra-Cap-Reset:` and escalates the second to
 * `ready-for-human` (`t4-deep-qa-exhausted`). This module only renders the two
 * markers (FAIL here, SHA-bound PASS below).
 */

/**
 * The machine-greppable marker every T4 deep-QA FAIL comment MUST contain on
 * its own line. The seam's `deep-qa-fails` arm counts occurrences of this
 * literal across the PR's comments. Single source: `src/lifecycle/caps.ts`.
 */
export { DEEP_QA_FAIL_MARKER };

/**
 * The base literal of the positive Deep-QA PASS marker (ADR-0020, issue #847).
 *
 * This is the SHA-bound proof that a T4 PR cleared the deep-QA branch — the
 * positive counterpart to `DEEP_QA_FAIL_MARKER`, on the same PR-as-ledger
 * surface #740 blessed (no new verdict literal, Redis key, or label). On a T4
 * PASS, `hydra-qa` posts a PR comment carrying the rendered marker line
 * `Verifier-Core deep-QA: PASS @ <head-sha>`; the `deep-qa-gate` required CI
 * check (`.github/workflows/deep-qa-gate.yml`) verifies a marker matching the
 * PR's CURRENT head SHA before a T4 PR may merge.
 *
 * Changing this string is a breaking change to BOTH the `hydra-qa` playbook
 * (which posts it via `renderDeepQaPassMarker`) and the gate (which greps it
 * via `hasFreshDeepQaPass`) — keep this constant the single source of truth.
 */
export const DEEP_QA_PASS_MARKER = "Verifier-Core deep-QA: PASS";

/**
 * Render the exact Deep-QA PASS marker line for a given head SHA.
 *
 * Produces `Verifier-Core deep-QA: PASS @ <head-sha>` — the literal line the
 * `hydra-qa` T4 PASS path posts (on its own line) and the line
 * `hasFreshDeepQaPass` greps for. Pure — no fs/network.
 *
 * @param headSha the PR's current head commit SHA (e.g. from
 *   `gh pr view --json headRefOid`). Trimmed; passed through verbatim
 *   otherwise so the marker is byte-for-byte reproducible by the gate.
 */
export function renderDeepQaPassMarker(headSha: string): string {
  return `${DEEP_QA_PASS_MARKER} @ ${headSha.trim()}`;
}

/**
 * True iff some comment carries a fresh Deep-QA PASS marker — one matching
 * THIS head SHA. The freshness check is what makes the proof SHA-bound
 * (ADR-0020 Decision 2): pushing new commits after a pass changes the head
 * SHA, so a marker for the old SHA no longer satisfies the gate and forces
 * re-QA. A blank/whitespace `headSha` never matches (defensive — an unknown
 * head SHA must never satisfy the gate). Pure — no fs/network.
 *
 * Matching is `String.includes` of the rendered marker line, mirroring how
 * the seam counts `DEEP_QA_FAIL_MARKER` — the marker is one line
 * inside a larger comment body, not the whole body.
 *
 * @param commentBodies the PR's comment bodies (order irrelevant).
 * @param headSha the PR's current head commit SHA the marker must match.
 */
export function hasFreshDeepQaPass(
  commentBodies: readonly string[],
  headSha: string,
): boolean {
  const trimmed = headSha.trim();
  if (trimmed.length === 0) return false;
  const marker = renderDeepQaPassMarker(trimmed);
  return commentBodies.some((body) => body.includes(marker));
}

// ---------------------------------------------------------------------------
// Convergent QA (issue #4735): the admission-skip marker.
//
// The round cap itself is a Cap Arm owned by the lifecycle seam (`qaBounce` parks
// the 3rd reviewed FAIL round, ADR-0047 D6); nothing in this module decides it.
// ---------------------------------------------------------------------------

/**
 * The marker text the step-6.6 admission-gate skip path puts in its
 * `REVIEW_REPORT` (issue #4758). Step 10's `CURRENT_REVIEWED` case greps this
 * literal so a CI-only skip round never counts toward the round cap. Both
 * sites are shell in the playbook, so no TS code reads this constant: it is the
 * single source the drift test pins those two playbook literals against.
 */
export const QA_ADMISSION_SKIP_MARKER = "Review skipped by the admission gate";

// ---------------------------------------------------------------------------
// Phase head (issue #5079, INV-3): the ONE composed entry the round-action
// step binds to. Only T4 has a decision here: the FAIL marker or the
// SHA-bound PASS marker. T1-T3 carry no deep-QA state. No new rule — every
// branch below is owned by the helpers it calls.
// ---------------------------------------------------------------------------

export interface DecideRoundInput {
  tier: number | null;
  /** The final verdict literal (PASS / FAIL / PASS-pending-CI / FAIL-pending-CI). */
  verdict: FinalVerdict | string;
  /** The folded review verdict (a T4 PASS needs both the verdict and the review to be non-FAIL). */
  reviewVerdict: ReviewVerdict;
  headSha: string;
}

export interface DecideRoundResult {
  /** The T4 `Verifier-Core deep-QA: PASS @ <sha>` line; set only on a T4 round that did not FAIL. */
  passMarker: string | null;
  /** `DEEP_QA_FAIL_MARKER` on a T4 FAIL round, else null (issue #5081). */
  failMarker: string | null;
}

export function decideRound(input: DecideRoundInput): DecideRoundResult {
  if (input.tier !== 4) return { passMarker: null, failMarker: null };
  // A T4 FAIL driven by CI alone (review PASS, a required check red) is still a deep-QA FAIL:
  // it carries the marker and never the PASS proof (QA round-1 finding on #5306).
  const fail = String(input.verdict).startsWith("FAIL") || input.reviewVerdict === "FAIL";
  // Only a T4 PASS carries the SHA-bound proof `hasFreshDeepQaPass` trusts.
  return fail
    ? { passMarker: null, failMarker: DEEP_QA_FAIL_MARKER }
    : { passMarker: renderDeepQaPassMarker(input.headSha), failMarker: null };
}
