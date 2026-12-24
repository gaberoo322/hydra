/**
 * scripts/ci/qa-merge-guard.ts — the QA merge guard (issue #4737, decision #4736 option 2).
 *
 * One question, answered from QA's own record: "may this PR merge now?"
 *
 * Before this guard, auto-merge was armed on a QA PASS and nothing ever
 * disarmed it. In #4380 a PASS armed auto-merge, a fix was pushed, the
 * re-review FAILed, and GitHub merged the PR 4 seconds after the FAIL posted.
 * The autopilot's INV-007 (`qa_verdict == PASS`) never checked that the PASS
 * was for the head that was actually merging.
 *
 * The guard is bound to the PR's CURRENT head SHA:
 *
 *   allowed  ⇔  latest `QA-Verdict:` trailer (#4729) naming this PR is
 *               PASS / PASS-pending-CI AND its `sha=` matches the current head
 *               (`qaVerdictShaMatches` — `sha=unknown` never matches)
 *           OR  the PR is exempt (every changed path under `docs/research/`
 *               or `docs/adr/`) and its latest verdict is not a FAIL at head.
 *
 * The exemption is "exempt from the QA *requirement*" (#4736): an exempt PR
 * needs no verdict, but a QA FAIL recorded against its current head still
 * holds it — letting a merge through a FAIL at the reviewed head is exactly
 * the #4380 shape this guard exists to stop.
 *
 * Layout: `evaluateQaMergeGuard` is pure (no fs/network, never throws);
 * `runQaMergeGuard` composes it with an injectable fetcher; the CLI at the
 * bottom wires the fetcher to REST `gh api` (not `gh --json` GraphQL, whose
 * budget a live autopilot exhausts).
 *
 * CLI:
 *   node --experimental-strip-types scripts/ci/qa-merge-guard.ts --pr <N> [--repo owner/name]
 * Prints the result JSON on stdout. Exit 0 = allowed, 1 = denied, 2 = usage error.
 */

import { isEntrypoint } from "../lib/entrypoint.mjs";
import { resolveGithubRepo } from "../../src/github/repo-handle.ts";
import { ghExecSync, isGhFailure, isGhSyncFailure, type GhResult } from "../../src/github/exec.ts";
import {
  isFailVerdict,
  parseQaFixCommitTrailer,
  parseQaVerdictTrailers,
  qaVerdictShaMatches,
  type FinalVerdict,
  type QaVerdictTrailer,
} from "../../src/qa/verdict-trailer.ts";

/** Path prefixes whose changes are exempt from the QA requirement (#4736). */
export const QA_EXEMPT_PATH_PREFIXES: readonly string[] = [
  "docs/research/",
  "docs/adr/",
];

/** Machine-readable reason for a guard result. */
export type QaMergeGuardReason =
  /** Latest verdict is PASS/PASS-pending-CI for the current head. */
  | "verdict-at-head"
  /** Every changed path is exempt and no FAIL is recorded at the head. */
  | "exempt"
  /** No `QA-Verdict:` trailer names this PR. */
  | "not-reviewed"
  /** Latest verdict is a PASS for a different (or unknown) SHA. */
  | "stale-verdict"
  /** Latest verdict is FAIL / FAIL-pending-CI. */
  | "verdict-fail"
  /** The PR's head SHA or its QA record could not be read — fail closed. */
  | "fetch-failed"
  /**
   * The latest PASS names `qa-fixes=` or the PR carries a `QA-Fix:` commit,
   * and the `qa-fix-proof` check-run on the head is not `success` (#5266).
   */
  | "qa-fix-proof-not-green";

/** Latest `qa-fix-proof` check-run state on the head SHA (#5266). */
export type QaFixProofState = "success" | "failure" | "pending" | "absent";

export interface QaMergeGuardResult {
  allowed: boolean;
  reason: QaMergeGuardReason;
  /** Latest verdict literal naming this PR, or null when none. */
  verdict: FinalVerdict | null;
  /** That verdict's `sha=` field (possibly `unknown`), or null when none. */
  verdictSha: string | null;
  /** The PR's current head SHA as read ("" when unknown). */
  headSha: string;
  exempt: boolean;
  /**
   * True iff the latest verdict's `sha=` matches the head (`sha=unknown` and
   * a blank head never do). Independent of `exempt`. The one computation of
   * the sha-match the autopilot's decide.py reads (#5078).
   */
  verdictAtHead: boolean;
  /** Latest `qa-fix-proof` check-run state on the head ("absent" when none read). */
  qaFixProof: QaFixProofState;
  /** True iff any PR commit carries a `QA-Fix:` trailer. */
  qaFixCommitPresent: boolean;
}

export interface QaMergeGuardInput {
  pr: number;
  headSha: string;
  /** Repo-relative paths the PR changes. Empty ⇒ never exempt. */
  changedFiles: readonly string[];
  /**
   * The PR's comment + review bodies in CHRONOLOGICAL order (oldest first).
   * Trailers naming a different PR are ignored.
   */
  bodies: ReadonlyArray<string | null | undefined>;
  /** Latest `qa-fix-proof` check-run state on the head; default "absent". */
  qaFixProof?: QaFixProofState;
  /** Any PR commit carries a `QA-Fix:` trailer; default false. */
  qaFixCommitPresent?: boolean;
  /**
   * The PR's commits with whether each carries a parsed `QA-Fix:` trailer.
   * When supplied, every `qa-fixes=<sha>` the PASS names must be a PR commit
   * WITH the trailer (else an untrailered reviewer commit escapes the proof).
   * Undefined = not supplied (legacy callers); the CLI fetcher always supplies it.
   */
  prCommits?: ReadonlyArray<{ sha: string; qaFix: boolean }>;
}

/**
 * The proof machinery. A PR that edits any of these cannot lean on reviewer
 * commits: a `pull_request` run uses the PR's own workflow copy, so the
 * check-run would be self-attested.
 */
export const QA_FIX_PROOF_MACHINERY: readonly string[] = [
  ".github/workflows/qa-fix-proof.yml",
  "scripts/ci/qa-fix-proof.ts",
  "src/qa/fix-proof.ts",
  "src/qa/rollout-switches.ts",
];

/** True iff `path` lies under one of `QA_EXEMPT_PATH_PREFIXES`. */
export function isQaExemptPath(path: string): boolean {
  const p = String(path ?? "").trim().replace(/^\.\//, "");
  return QA_EXEMPT_PATH_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/**
 * True iff the change is non-empty and EVERY path is exempt. An empty list
 * (unknown diff) is never exempt — fail closed.
 */
export function isQaExemptChange(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every(isQaExemptPath);
}

/** The LAST well-formed trailer naming `pr` across `bodies`, or null. */
export function latestQaVerdictTrailer(
  bodies: ReadonlyArray<string | null | undefined>,
  pr: number,
): QaVerdictTrailer | null {
  let latest: QaVerdictTrailer | null = null;
  for (const body of bodies) {
    for (const t of parseQaVerdictTrailers(body)) {
      if (t.pr === pr) latest = t;
    }
  }
  return latest;
}

/** Pure decision. Never throws. */
export function evaluateQaMergeGuard(input: QaMergeGuardInput): QaMergeGuardResult {
  const headSha = String(input.headSha ?? "").trim().toLowerCase();
  const exempt = isQaExemptChange(input.changedFiles ?? []);
  const latest = latestQaVerdictTrailer(input.bodies ?? [], input.pr);
  const qaFixProof: QaFixProofState = input.qaFixProof ?? "absent";
  const qaFixCommitPresent = input.qaFixCommitPresent === true;
  const result = (allowed: boolean, reason: QaMergeGuardReason): QaMergeGuardResult => ({
    allowed,
    reason,
    qaFixProof,
    qaFixCommitPresent,
    verdict: latest?.verdict ?? null,
    verdictSha: latest?.sha ?? null,
    headSha,
    exempt,
    verdictAtHead: latest !== null && qaVerdictShaMatches(latest, headSha),
  });

  const decideBase = (): QaMergeGuardResult => {
    if (latest !== null && isFailVerdict(latest.verdict)) {
      // A FAIL at the current head holds even an exempt PR; a FAIL for an
      // older head still holds a non-exempt PR (no PASS has superseded it).
      const failAtHead = qaVerdictShaMatches(latest, headSha);
      return !exempt || failAtHead ? result(false, "verdict-fail") : result(true, "exempt");
    }
    if (exempt) return result(true, "exempt");
    if (latest === null) return result(false, "not-reviewed");
    if (qaVerdictShaMatches(latest, headSha)) return result(true, "verdict-at-head");
    return result(false, "stale-verdict");
  };

  const decision = decideBase();
  // Final hold (#5266): reviewer commits need a green qa-fix-proof. Only ever
  // narrows an allow to a deny — every earlier denial keeps its own reason.
  const named = latest?.qaFixes ?? [];
  const proofNeeded = named.length > 0 || qaFixCommitPresent;
  if (decision.allowed && proofNeeded) {
    if (qaFixProof !== "success") return result(false, "qa-fix-proof-not-green");
    // The proof machinery itself is under edit: its green is self-attested.
    const tampered = (input.changedFiles ?? []).some((f) =>
      QA_FIX_PROOF_MACHINERY.includes(String(f).trim().replace(/^\.\//, "")),
    );
    if (tampered) return result(false, "qa-fix-proof-not-green");
    // Every qa-fixes=<sha> must be a PR commit that carries a parsed QA-Fix trailer.
    if (input.prCommits !== undefined) {
      const trailered = input.prCommits.filter((c) => c.qaFix).map((c) => c.sha.toLowerCase());
      const unproven = named.some((n) => !trailered.some((sha) => sha.startsWith(n)));
      if (unproven) return result(false, "qa-fix-proof-not-green");
    }
  }
  return decision;
}

/** What the guard needs from GitHub for one PR. */
export interface QaMergeGuardFetched {
  headSha: string;
  changedFiles: string[];
  /** Comment + review bodies, each with its ISO timestamp (any order). */
  entries: Array<{ body: string | null; at: string | null }>;
  /** Latest `qa-fix-proof` check-run state on the head (#5266). */
  qaFixProof?: QaFixProofState;
  /** Any PR commit message carries a `QA-Fix:` trailer (#5266). */
  qaFixCommitPresent?: boolean;
  /** PR commits + QA-Fix trailer presence (#5266). */
  prCommits?: Array<{ sha: string; qaFix: boolean }>;
}

/** Fetcher seam — the CLI wires REST `gh api`; tests inject a fake. */
export type QaMergeGuardFetcher = (pr: number) => QaMergeGuardFetched | null;

/**
 * Fetch then evaluate. A fetcher returning null (or throwing) yields a
 * fail-closed `fetch-failed` denial — never an allow.
 */
export function runQaMergeGuard(
  pr: number,
  fetcher: QaMergeGuardFetcher,
): QaMergeGuardResult {
  let fetched: QaMergeGuardFetched | null = null;
  try {
    fetched = fetcher(pr);
  } catch (err) {
    console.error(`[qa-merge-guard] fetch for PR #${pr} threw:`, err);
    fetched = null;
  }
  if (fetched === null) {
    return {
      allowed: false,
      reason: "fetch-failed",
      verdict: null,
      verdictSha: null,
      headSha: "",
      exempt: false,
      verdictAtHead: false,
      qaFixProof: "absent",
      qaFixCommitPresent: false,
    };
  }
  // Chronological order; entries without a timestamp sort first (oldest).
  const ordered = [...fetched.entries].sort((a, b) =>
    String(a.at ?? "").localeCompare(String(b.at ?? "")),
  );
  return evaluateQaMergeGuard({
    pr,
    headSha: fetched.headSha,
    changedFiles: fetched.changedFiles,
    bodies: ordered.map((e) => e.body),
    qaFixProof: fetched.qaFixProof,
    qaFixCommitPresent: fetched.qaFixCommitPresent,
    prCommits: fetched.prCommits,
  });
}

// ---------------------------------------------------------------------------
// gh seam helpers — REST `gh api` only.
// ---------------------------------------------------------------------------

/** Result of {@link ghApiLines}: the parsed rows, or the seam's failure code. Never throws. */
export type GhApiLinesResult = GhResult<unknown[]>;

/** `gh api` returning newline-delimited JSON values (one per --jq output). */
export function ghApiLines(path: string, jq: string, paginate: boolean): GhApiLinesResult {
  const args = ["api", ...(paginate ? ["--paginate"] : []), path, "--jq", jq];
  const r = ghExecSync(args);
  if (isGhSyncFailure(r)) return { ok: false, code: r.code, stderr: r.stderr };
  try {
    const rows = r.data
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as unknown);
    return { ok: true, data: rows };
  } catch (err) {
    /* intentional: the parse error is carried in the returned failure's stderr; callers log it */
    return {
      ok: false,
      code: "gh-malformed-json",
      stderr: `gh api ${path} printed a non-JSON line: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * The production fetcher: REST `gh api` reads for `repo`. Exported so the
 * merge effector (`qa-merge.ts`) judges with the very fetcher the guard CLI
 * uses. Returns null (fail closed) when any read throws.
 */
export function createGhQaMergeGuardFetcher(repo: string): QaMergeGuardFetcher {
  return (n) => {
    const read = (path: string, jq: string, paginate: boolean): unknown[] | null => {
      const r = ghApiLines(path, jq, paginate);
      if (!isGhFailure(r)) return r.data;
      console.error(`[qa-merge-guard] gh api read failed for PR #${n} in ${repo} (${r.code}):`, r.stderr);
      return null;
    };
    const head = read(`repos/${repo}/pulls/${n}`, ".head.sha | tojson", false);
    if (head === null) return null;
    const files = read(`repos/${repo}/pulls/${n}/files?per_page=100`, ".[].filename | tojson", true);
    if (files === null) return null;
    const comments = read(
      `repos/${repo}/issues/${n}/comments?per_page=100`,
      ".[] | {body, at: .created_at} | tojson",
      true,
    );
    if (comments === null) return null;
    const reviews = read(
      `repos/${repo}/pulls/${n}/reviews?per_page=100`,
      ".[] | {body, at: .submitted_at} | tojson",
      true,
    );
    if (reviews === null) return null;
    const headSha = String(head[0] ?? "");
    const proofRows = read(
      `repos/${repo}/commits/${headSha}/check-runs?check_name=qa-fix-proof&per_page=100`,
      '[.check_runs[]] | sort_by(.started_at // .created_at // "") | if length == 0 then "absent" else (last | if .status != "completed" then "pending" elif .conclusion == "success" then "success" else "failure" end) end | tojson',
      false,
    );
    if (proofRows === null) return null;
    const commitMessages = read(
      `repos/${repo}/pulls/${n}/commits?per_page=100`,
      "(.[] | {sha, message: .commit.message}) | tojson",
      true,
    );
    if (commitMessages === null) return null;
    const prCommits = (commitMessages as Array<{ sha?: unknown; message?: unknown }>).map((c) => ({
      sha: String(c.sha ?? ""),
      qaFix: parseQaFixCommitTrailer(String(c.message ?? "")).present,
    }));
    return {
      headSha,
      qaFixProof: String(proofRows[0] ?? "absent") as QaFixProofState,
      qaFixCommitPresent: prCommits.some((c) => c.qaFix),
      prCommits,
      changedFiles: files.map((f) => String(f)),
      entries: [...comments, ...reviews] as QaMergeGuardFetched["entries"],
    };
  };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

if (isEntrypoint(import.meta.url)) {
  const parseArg = (flag: string, fallback: string): string => {
    const idx = process.argv.indexOf(flag);
    if (idx === -1 || idx === process.argv.length - 1) return fallback;
    return process.argv[idx + 1] as string;
  };

  const repo = parseArg("--repo", resolveGithubRepo());
  const pr = Number.parseInt(parseArg("--pr", ""), 10);
  if (!Number.isInteger(pr) || pr < 1) {
    console.error("usage: qa-merge-guard.ts --pr <N> [--repo owner/name]");
    process.exit(2);
  }

  const fetcher = createGhQaMergeGuardFetcher(repo);
  const result = runQaMergeGuard(pr, fetcher);
  console.log(JSON.stringify(result));
  process.exit(result.allowed ? 0 : 1);
}
