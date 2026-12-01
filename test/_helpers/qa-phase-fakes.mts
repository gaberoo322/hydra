/**
 * Typed fakes for the QA plumbing port's `phase` (#5790): ONE home for the canned
 * engine results the route/preflight/packet tests feed `PlumbingPorts.phase`.
 *
 * Every builder returns the engine's own result type (`QaPhaseResult<P>`), so a
 * misnamed field or an out-of-union literal in a fake is a `tsc` error rather
 * than a silent shape drift. No cast on a phase RESULT belongs in a test.
 */

import type { PlumbingPorts } from "../../scripts/qa/_lib.ts";
import type { QaPhaseResult } from "../../src/qa/phases.ts";
import type { QaVerdictPhase } from "../../src/schemas/qa-verdict-cli.ts";

// Derived from the engine's result map, so test files need no src/qa import of their own.
type FoldResult = QaPhaseResult<"fold">;
export type FinalVerdict = FoldResult["verdict"]["verdict"];
export type QaSeverity = FoldResult["counts"]["maxSeverity"];
export type FoldedFinding = FoldResult["fold"]["blocking"][number];

/** One canned answer per phase; each is checked against that phase's real result type. */
export type PhaseMap = { [P in QaVerdictPhase]?: (input: unknown) => QaPhaseResult<P> };

/** A `PlumbingPorts["phase"]` dispatching on `map`; an unmapped phase throws `unexpected phase <p>`. */
export function fakePhase(map: PhaseMap): PlumbingPorts["phase"] {
  return async (phase, input) => {
    const f = map[phase];
    if (f === undefined) throw new Error(`unexpected phase ${phase}`);
    return f(input);
  };
}

/** A full folded-finding row. */
export function foldedFinding(over: Partial<FoldedFinding> = {}): FoldedFinding {
  return {
    severity: "medium",
    axis: "standards",
    location: "docs/guide.md:3",
    finding: "f",
    fix: "x",
    reviewers: ["reviewer-A-standards"],
    reviewerGroups: ["A"],
    ...over,
  };
}

export interface CannedFoldOptions {
  verdict: FinalVerdict;
  reviewVerdict?: "PASS" | "FAIL";
  blockers?: number;
  maxSeverity?: QaSeverity;
  worst?: string;
  blocking?: FoldedFinding[];
}

/** The full `fold` phase result with the route-template-only literals (REPORT / REASON / CHECKS). */
export function cannedFold(o: CannedFoldOptions): QaPhaseResult<"fold"> {
  const blockers = o.blockers ?? 0;
  const maxSeverity = o.maxSeverity ?? "none";
  return {
    fold: {
      reviewVerdict: o.reviewVerdict ?? "PASS",
      mode: "severity-gated",
      blocking: o.blocking ?? [],
      followUps: [],
      blockers,
      maxSeverity,
      worstFinding: o.worst ?? "",
      reason: "",
    },
    counts: { blockers, maxSeverity },
    report: "REPORT",
    verdict: {
      verdict: o.verdict,
      reason: "REASON",
      checks: [],
      summary: { total: 0, passed: 0, failed: 0, pending: 0, requiredPending: 0, requiredFailed: 0 },
    },
    ciSummary: "CHECKS",
    degraded: [],
  };
}

/** A reviewer-commit decision; the default is the stage-off `none`. */
export function reviewerCommitDecision(over: Partial<QaPhaseResult<"reviewer-commit">> = {}): QaPhaseResult<"reviewer-commit"> {
  return {
    action: "none",
    reason: "stage-off",
    detail: "off",
    blockingPaths: [],
    followUpPaths: [],
    bodyFix: false,
    blockingTestPaths: [],
    followUpTestPaths: [],
    degraded: [],
    ...over,
  };
}

export function trailerResult(trailer: string, over: Partial<QaPhaseResult<"trailer">> = {}): QaPhaseResult<"trailer"> {
  return { trailer, round: 1, degraded: [], ...over };
}

export function roundActionResult(over: Partial<QaPhaseResult<"round-action">> = {}): QaPhaseResult<"round-action"> {
  return { passMarker: null, failMarker: null, degraded: [], ...over };
}

/** A `prior-context` result carrying a re-review context. */
export function priorContextResult(o: { priorFindings: string; baseSha: string | null }): QaPhaseResult<"prior-context"> {
  return {
    history: [],
    prior: null,
    priorFindings: o.priorFindings,
    context: { includeFindings: true, includeDiff: o.baseSha !== null, baseSha: o.baseSha, reason: "r" },
    degraded: [],
  };
}
