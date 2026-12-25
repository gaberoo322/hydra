#!/usr/bin/env -S npx tsx
/**
 * scripts/target/mutation-check.ts — Money-critical mutation gate for the
 * Target (hydra-betting) repo (issue #1057, parent epic #1052 — "Selectively
 * converge the Target SDLC with the Orchestrator's build-quality machinery").
 *
 * The Orchestrator already runs a diff-scoped mutation gate over its own
 * src tree (the sibling CI gate, NOT touched here). This is the Target
 * analogue, but with two deliberate differences that the epic calls out:
 *
 *   1. **Diff-scoped to money-critical paths only.** Instead of mutating the
 *      whole changed source set, this gate mutates ONLY the changed files that
 *      `classifyTargetRisk()` (src/target/money-critical.ts) flags as
 *      money-critical — provider integrations, execution, staking, bet-math.
 *      A green-but-empty test suite over those paths costs real money; a
 *      green-but-empty suite over UI/docs/config does not. Safe-path PRs skip
 *      mutation ENTIRELY so the single hydra-server-betting runner stays fast.
 *
 *   2. **A single kill-floor — explicitly NOT a tier ladder.** The Target risk
 *      model is a two-level boolean (money-critical vs. safe), mirroring
 *      money-critical.ts's "explicitly NOT a tier ladder" note. There is one
 *      floor; either the changed money-critical files clear it or the build
 *      fails. There is no T1/T2/T3 band selection here.
 *
 * Reuses the pure runner `runMutationTests()` from src/mutation.ts — only the
 * money-critical filtering and the single-floor orchestration are written here.
 * The runner itself stays threshold-agnostic and repo-agnostic.
 *
 * Flag: `--target <id>` names the Target (default: the single active one); `--allow-onboarding` admits an onboarding one.
 *
 * Inputs (env):
 *   TARGET_MANIFEST_ROOT          — manifest root; beside a resolved Target id it must be that
 *                                   Target's registry workspace, else the gate exits 1.
 *   CHANGED_FILES                 — whitespace-separated (newline- and/or
 *                                   space-separated) list of files in the PR
 *                                   diff, repo-relative to the Target repo.
 *                                   The CI path supplies newline-separated
 *                                   `git diff --name-only $(git merge-base
 *                                   origin/main HEAD)...HEAD` output, but an
 *                                   agent / manual invocation that builds the
 *                                   value by hand naturally writes it
 *                                   space-separated — BOTH are accepted
 *                                   (issue #3803; see `parseChangedFiles`).
 *   TARGET_MUTATION_KILL_FLOOR    — operator override of the kill-rate floor
 *                                   (integer percent). The floor's home is the
 *                                   Target Manifest's riskCritical.mutationKillFloor.
 *                                   There is no default: a manifest that omits it
 *                                   is invalid and the gate exits 1.
 *   TARGET_PROJECT_DIR            — absolute path to the Target repo checkout
 *                                   to mutate (default: cwd). The runner reuses
 *                                   it to read source + run the test command.
 *   MUTATION_TIME_BUDGET_MS       — overall time budget (default 540_000 = 9m,
 *                                   leaving 60s buffer under a 10m CI timeout).
 *   MUTATION_MAX_MUTANTS          — optional cap on candidate mutants.
 *   PR_BODY                       — PR body; a "[quick-fix]" tag writes a
 *                                   neutral status and exits 0 (mirrors the
 *                                   Orchestrator gate's quick-fix exemption).
 *
 * Quick-fix bypass: if PR_BODY contains "[quick-fix]" the gate writes a
 * "neutral" status and exits 0.
 *
 * No-signal status (issue #1132, mirroring the Orchestrator #1120 fix): when
 * the changed money-critical files yield zero TESTABLE mutants (all generated
 * mutants skipped/uncompilable, or none generated) the gate no longer
 * fabricates `killRate=100`/`pass`. It emits `status:"warn"` with a null
 * `killRate` and a reason distinguishing "no mutants generated" from "all
 * generated mutants skipped". The warn is non-blocking (exit 0) — it only
 * surfaces the no-signal gap in the step-summary JSON without hard-blocking.
 *
 * The divergence from the Orchestrator gate: the Target risk model is a
 * two-level boolean (money-critical vs. safe), explicitly NOT a tier ladder.
 * There is no T1/T2 `neutral` analogue here, so `classifyNoSignal(report)` is
 * called with NO tier and ALWAYS warns — every file that reaches the no-signal
 * branch is already money-critical (safe-path PRs short-circuit to
 * `status:"skipped"` at the `inspectable.length === 0` guard BEFORE the runner
 * ever runs). Money-handling code with zero fault-detection signal is exactly
 * the gap a warn must surface. Issue #4346 deliberately keeps this tier-less
 * `classifyNoSignal` gate-local: the tier ladder is a genuine Orchestrator-only
 * policy divergence, not drift to deduplicate (only the tier-independent
 * input-parse/classify helpers were lifted into the shared leaf
 * `src/mutation-gate-inputs.ts`, which both gates import).
 *
 * Per-mutant scoped test command (issue #1821): instead of running the FULL
 * vitest suite once per mutant (the prior `testCommand: "npm test"`, which
 * stalled dispatches into multi-minute waits and produced false-failed reaps),
 * the gate derives a focused `vitest related --run` command from the
 * money-critical files under mutation (`buildScopedTestCommand`). Each mutant
 * re-runs only the specs that import the mutated file, not the whole repo.
 *
 * Timed-out gate is a distinct non-pass (issue #1821): when the runner exhausts
 * its time budget the gate no longer computes a pass/fail from the partial
 * mutant sample (which made a timed-out run indistinguishable from a complete
 * one — the `mutation-gate-times-out-but-passes` friction). `classifyTimedOut`
 * emits a distinct `status:"warn"` carrying the partial kill rate for context;
 * the warn is non-blocking (exit 0) but never masquerades as a pass.
 *
 * Exit codes:
 *   0 — pass (or skipped / neutral / warn no-signal / warn timed-out — non-blocking)
 *   2 — mutation gate failed (block merge)
 *   1 — usage / unexpected error / fail-closed refusal (unresolved Target, foreign manifest root)
 */

import {
  runMutationTests,
  shouldSkipMutation,
  type MutationTestReport,
} from "../../src/mutation.ts";
import { classifyRisk, type RiskSurface } from "../../src/target/risk-critical.ts";
import { loadManifest } from "../../src/target/manifest.ts";
import { envRootMismatchError, parseTargetFlags, resolveCliTarget, resolveManifestRoot } from "./target-risk-surface.ts";
import {
  classifyTimedOut,
  isQuickFix,
  parseIntEnv,
  readChangedFiles,
} from "../../src/mutation-gate-inputs.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

const DEFAULT_TIME_BUDGET_MS = 540_000;

/**
 * The Target's kill floor: a valid `TARGET_MUTATION_KILL_FLOOR` env value (the
 * operator override) wins, else the manifest's `riskCritical.mutationKillFloor`.
 * Reads that one env var, no IO. The manifest schema refuses an omitted floor and
 * {@link manifestKillFloorError} an invalid one before either reaches here.
 */
export function resolveTargetKillFloor(manifestFloor: number): number {
  return parseIntEnv("TARGET_MUTATION_KILL_FLOOR", manifestFloor);
}

/**
 * Why a manifest kill floor is unusable, or null when it is a valid integer
 * percent. A fraction (0.6) would wave any diff through the gate, so the gate
 * refuses it fail-closed here rather than widening the manifest schema.
 */
export function manifestKillFloorError(floor: number): string | null {
  return Number.isInteger(floor) && floor >= 0 && floor <= 100
    ? null
    : `riskCritical.mutationKillFloor: ${floor} is not an integer percent in 0..100`;
}

/**
 * Filter a list of changed Target paths down to the files this gate should
 * actually mutate (issue #1057).
 *
 * The contract is: keep only files that `classifyRisk()` flags as
 * risk-critical against the manifest-sourced `surface`/`appSubdir`, then drop
 * anything `shouldSkipMutation()` excludes (co-located tests, `.d.ts`, etc.) so a
 * risk-critical test file or declaration never becomes a mutation target. Order
 * and de-duplication follow `classifyRisk`'s matched-path contract (input order,
 * de-duplicated). The caller sources `surface`/`appSubdir` from
 * `.hydra/manifest.json` via `resolveManifestRoot` + `loadManifest` (issue
 * #3018) — no hardcoded betting const.
 *
 * hydra-betting roots its source tree at `web/`, so a real diff path is
 * `web/src/lib/providers/...`. `classifyTargetRisk().matchedPaths` deliberately
 * returns the ORIGINAL input strings verbatim (a `web/`-prefixed audit trail
 * consumed by `target-design-concept.ts`), but `runMutationTests` joins each
 * returned path against `projectDir` — which is already `.../web` — so a
 * `web/`-prefixed path resolves to `.../web/web/src/...`, ENOENT (silently
 * caught), zero mutants, and a false no-signal `warn` that bypasses the
 * money-critical kill-floor (issue #1649). We strip a single leading `web/`
 * here — AFTER matching, BEFORE returning to the runner — so the runner receives
 * `projectDir`-relative paths. The strip is exactly-once (non-global `^web/`,
 * optionally behind a leading `./`) and idempotent on bare `src/...` inputs,
 * mirroring `classifyTargetRisk`'s own `normalize()` `web/`-stripping.
 *
 * Pure — no filesystem, no git, no env. Test it by passing arbitrary string
 * lists. Mirrors `filterMutationCandidates` in the Orchestrator gate but routes
 * on the money-critical classifier instead of a `src/**\/*.ts` allowlist.
 */
export function filterMoneyCriticalCandidates(
  changedFiles: string[],
  surface: RiskSurface,
  appSubdir: string,
): string[] {
  const trimmed = changedFiles
    .map((f) => (typeof f === "string" ? f.trim() : ""))
    .filter((f) => f.length > 0);
  const { matchedPaths } = classifyRisk(trimmed, surface, appSubdir);
  return matchedPaths
    .filter((f) => !shouldSkipMutation(f))
    // Strip a single leading `web/` (optionally behind `./`) so the path is
    // projectDir-relative for `runMutationTests` (issue #1649). Non-global + `^`
    // anchor = exactly once; a bare `src/...` path has no `web/` prefix and is
    // unaffected (idempotent). A lone `./` with no `web/` is left intact so the
    // strip stays a pure de-doubling, not a general normalizer.
    .map((f) => f.replace(/^(?:\.\/)?web\//, ""));
}

/**
 * Build the per-mutant test command, scoped to the money-critical files under
 * mutation (issue #1821).
 *
 * The pre-#1821 gate ran the FULL vitest suite (`testCommand: "npm test"`) once
 * per mutant. On a money-critical diff touching 2+ files the per-mutant
 * full-suite run is slow enough that the build agent stalls in a multi-minute
 * wait loop on the gate — the recurrence-18× friction cluster
 * (`target-mutation-per-mutant-npm-test-timeout` / `mutation-gate-npm-test-budget-cap`)
 * that produced false-failed reaps (e.g. cycle `aab08248a62331a52` reaped
 * `failed` while the same anchor's work merged as PR #127).
 *
 * `vitest related` runs ONLY the test files that (transitively) import the given
 * source files, so each mutant re-runs the suite affected by the mutated file
 * instead of every spec in the repo. `--run` forces a single non-watch pass
 * (mutation runs must terminate); `--passWithNoTests` keeps a mutant whose file
 * has no importing test from spuriously failing the runner's child process with
 * a non-zero "no test files found" exit — that file's lack of coverage already
 * surfaces as a SURVIVED mutant (the desired signal), not a runner error.
 *
 * The runner (`runMutationTests`) splits the command on whitespace and feeds it
 * through `/bin/sh -c` in the Target's `web/` appDir, so each file path is
 * appended as its own argv token. The files passed here are already
 * `projectDir`-relative (`filterMoneyCriticalCandidates` stripped the leading
 * `web/`), which is exactly what `vitest related` expects relative to the vitest
 * root (the `web/` appDir).
 *
 * Empty input → fall back to the full `npm test` suite. The caller guards
 * `inspectable.length === 0` BEFORE the runner, so this branch is defensive: a
 * scoped command with no file arguments would run the whole suite anyway, so the
 * explicit `npm test` fallback is clearer and preserves the prior behaviour.
 *
 * Pure — no env, no IO, no git. Test it by passing arbitrary file lists.
 */
export function buildScopedTestCommand(inspectableFiles: string[]): string {
  const files = inspectableFiles
    .map((f) => (typeof f === "string" ? f.trim() : ""))
    .filter((f) => f.length > 0);
  if (files.length === 0) return "npm test";
  return `npx vitest related --run --passWithNoTests ${files.join(" ")}`;
}

/**
 * Result of the no-signal classification (issue #1132, mirroring #1120).
 *
 * `status` is always `"warn"` on the Target gate — unlike the Orchestrator's
 * tier-aware helper (which emits `neutral` on T1/T2), every file reaching the
 * Target no-signal branch is already money-critical (safe paths short-circuit
 * to `status:"skipped"` before the runner). Money-handling code that produced
 * ZERO fault-detection signal is exactly the gap a `warn` must surface, so
 * there is no `neutral` sub-case here.
 *
 * `killRate` is always `null` — the no-signal branch must NOT synthesise a 100%
 * kill rate (the root cause of the silent merge-gate bypass #1120 fixed).
 * `warn` is non-blocking (the caller keeps exit 0); it only flags the gap in
 * the step-summary JSON.
 */
export type NoSignalClassification = {
  status: "warn";
  reason: string;
  killRate: null;
};

/**
 * Classify a mutation report that produced no testable signal (issue #1132).
 *
 * "No testable signal" means `testable === totalMutants - skipped === 0`: every
 * generated mutant was skipped (uncompilable), or no mutants were generated at
 * all. The pre-#1132 Target gate collapsed this into a synthetic
 * `killRate = 100` → `status:"neutral"` (gate passes by default), silently
 * rubber-stamping a money-critical diff with zero fault-detection. This helper
 * is the pure, unit-testable seam that derives the correct no-signal status
 * instead.
 *
 * Returns `null` when there IS testable signal (`testable > 0`) — the caller
 * then runs the normal kill-rate comparison. Only the `testable === 0` case
 * yields a classification.
 *
 * Tier-less policy — THE deliberate divergence from the Orchestrator helper,
 * kept gate-local on purpose in issue #4346 (the input-parse helpers and
 * classifyTimedOut moved to the shared src/mutation-gate-inputs.ts; this one
 * did not, because the policies genuinely differ): the Target risk model is a
 * two-level boolean (money-critical vs. safe), explicitly NOT a tier ladder,
 * so there is no `tier` parameter and no `neutral`/T1-T2 branch. Every file
 * reaching this branch is money-critical, so the result is ALWAYS
 * `status:"warn"` (non-blocking; the caller keeps exit 0).
 *
 * Sub-case reasons:
 *   - `candidatesGenerated === 0` → "no mutants generated" (comment-only /
 *     trivial diff — the generator emitted nothing).
 *   - otherwise (`totalMutants > 0 && skipped === totalMutants`) → "all
 *     generated mutants were skipped" (every candidate was uncompilable).
 *
 * Pure — no env, no IO, no git. Test it by passing arbitrary reports.
 */
export function classifyNoSignal(
  report: MutationTestReport,
): NoSignalClassification | null {
  const testable = report.totalMutants - report.skipped;
  if (testable > 0) return null;

  const reason =
    report.candidatesGenerated === 0
      ? "no mutants generated (diff is comment-only or trivial) — no fault-detection signal"
      : "all generated mutants were skipped (uncompilable) — no fault-detection signal";

  return { status: "warn", reason, killRate: null };
}

async function main(): Promise<number> {
  const prBody = process.env.PR_BODY ?? "";
  const changed = readChangedFiles();

  if (changed.length === 0) {
    process.stdout.write(
      JSON.stringify({ status: "skipped", reason: "no changed files" }) + "\n",
    );
    process.stderr.write("target-mutation-gate: skipped — no changed files in diff\n");
    return 0;
  }

  if (isQuickFix(prBody)) {
    process.stdout.write(
      JSON.stringify({
        status: "neutral",
        reason: "[quick-fix] PR — mutation gate skipped",
        changed: changed.length,
      }) + "\n",
    );
    process.stderr.write("target-mutation-gate: [quick-fix] tag detected — gate skipped.\n");
    return 0;
  }

  // Issue #3018: source the risk surface from the target's
  // `.hydra/manifest.json` (via resolveManifestRoot + loadManifest, below)
  // instead of a hardcoded const.
  // Fail LOUD, fail CLOSED (ADR-0026 decision 7): a missing/malformed manifest
  // aborts the gate with an operator-facing error rather than silently
  // classifying every path as "safe" (which would skip mutation on a
  // money-critical diff — the exact silent-bypass the risk gate must never
  // allow). The runner runs in the Target worktree; the playbook sets TARGET_MANIFEST_ROOT
  // to the Target's registry workspace, and any other root beside a resolved Target id is refused (exit 1).
  const targetFlags = parseTargetFlags(process.argv.slice(2));
  const cliTarget =
    targetFlags.targetId === null
      ? ({ ok: false, code: "no-target", errors: ["--target needs an id"] } as const)
      : resolveCliTarget({ targetId: targetFlags.targetId, allowOnboarding: targetFlags.allowOnboarding, acceptEnvRoot: true });
  if (cliTarget.ok === false) {
    const errors = (cliTarget as { ok: false; errors: string[] }).errors;
    process.stdout.write(
      JSON.stringify({ status: "error", reason: "target unresolved", errors }) + "\n",
    );
    process.stderr.write(`target-mutation-gate: cannot resolve the Target (fail-closed): ${errors.join("; ")}\n`);
    return 1;
  }
  // A named Target never reads another Target's manifest through the env root (fail closed, not skipped).
  // Keyed on the resolved selector, so the no-flag single-active-Target path is guarded too.
  const resolvedId = cliTarget.selector.targetId;
  const mismatch = resolvedId === undefined ? null : envRootMismatchError(resolvedId, cliTarget.workspace);
  if (mismatch !== null) {
    process.stdout.write(
      JSON.stringify({ status: "error", reason: "manifest root names another Target", errors: [mismatch] }) + "\n",
    );
    process.stderr.write(`target-mutation-gate: ${mismatch} (fail-closed)\n`);
    return 1;
  }
  // One manifest read per run (surface, appSubdir and kill floor share it).
  const rootResult = resolveManifestRoot(cliTarget.selector);
  const manifestResult = rootResult.ok ? loadManifest(rootResult.root) : null;
  if (rootResult.ok === false || manifestResult === null || manifestResult.ok === false) {
    // `strict:false` in the base tsconfig disables the discriminated-union
    // narrowing, so read `errors` through the error-variant cast.
    const errors =
      rootResult.ok === false
        ? (rootResult as { ok: false; errors: string[] }).errors
        : (manifestResult as { ok: false; errors: string[] }).errors;
    process.stdout.write(
      JSON.stringify({
        status: "error",
        reason: "risk surface unavailable — manifest missing or invalid",
        errors,
      }) + "\n",
    );
    process.stderr.write(
      `TARGET MUTATION GATE ERROR: cannot resolve the risk surface from ` +
        `.hydra/manifest.json (fail-closed):\n  ${errors.join("\n  ")}\n`,
    );
    return 1;
  }
  const manifest = manifestResult.manifest;
  const floorError = manifestKillFloorError(manifest.riskCritical.mutationKillFloor);
  if (floorError !== null) {
    process.stdout.write(
      JSON.stringify({ status: "error", reason: "invalid manifest kill floor", errors: [floorError] }) + "\n",
    );
    process.stderr.write(`TARGET MUTATION GATE ERROR: ${floorError} (fail-closed)\n`);
    return 1;
  }
  const surfaceResult = { surface: manifest.riskCritical.surface, appSubdir: manifest.verify.appSubdir };

  // Issue #1057: diff-scope to money-critical paths only. A PR that touches no
  // money-critical surface (UI / docs / config — the "safe" half of the Target
  // risk boolean) collapses to an empty list and SKIPS mutation entirely. This
  // keeps the single hydra-server-betting runner fast for the common safe-path
  // change instead of paying the ~9-minute mutation cost on every PR.
  const inspectable = filterMoneyCriticalCandidates(
    changed,
    surfaceResult.surface,
    surfaceResult.appSubdir,
  );
  if (inspectable.length === 0) {
    process.stdout.write(
      JSON.stringify({
        status: "skipped",
        reason: "no money-critical files changed",
        changed: changed.length,
        inspectable: 0,
      }) + "\n",
    );
    process.stderr.write(
      `target-mutation-gate: skipped — no money-critical files changed ` +
      `(${changed.length} safe-path file(s) in diff)\n`,
    );
    return 0;
  }

  // Issue #1057: a single floor — explicitly NOT a tier ladder. Either the
  // changed money-critical files clear this bar or the build fails.
  const killFloor = resolveTargetKillFloor(manifest.riskCritical.mutationKillFloor);
  const timeBudgetMs = parseIntEnv("MUTATION_TIME_BUDGET_MS", DEFAULT_TIME_BUDGET_MS);
  const maxMutantsRaw = process.env.MUTATION_MAX_MUTANTS;
  const maxMutants = maxMutantsRaw ? parseInt(maxMutantsRaw, 10) : undefined;
  const projectDir = process.env.TARGET_PROJECT_DIR || process.cwd();

  // Issue #1821: scope the per-mutant test command to the money-critical files
  // under mutation instead of the full vitest suite. `vitest related` re-runs
  // only the specs that import the mutated files, so a 2+-file money-critical
  // diff no longer pays a full-suite run per mutant (the recurrence-18× gate
  // stall that produced false-failed reaps). Pure-helper derived so the
  // command shape is unit-testable without spawning a runner.
  const testCommand = buildScopedTestCommand(inspectable);

  process.stderr.write(
    `target-mutation-gate: ${inspectable.length} money-critical file(s), ` +
    `floor=${killFloor}%, budget=${timeBudgetMs}ms, projectDir=${projectDir}, ` +
    `testCommand="${testCommand}"\n`,
  );

  const report = await runMutationTests(projectDir, inspectable, {
    timeBudgetMs,
    testCommand,
    maxMutants,
  });

  const testable = report.totalMutants - report.skipped;

  // Timed-out case (issue #1821): the runner exhausted its time budget before
  // evaluating every mutant. The pre-#1821 gate computed a kill rate from the
  // partial sample and emitted pass/fail, so a timed-out run was
  // indistinguishable from a complete one (the `mutation-gate-times-out-but-
  // passes` friction — agents could not tell whether a timed-out gate was a
  // failure). Classify via the pure `classifyTimedOut` seam: it emits a DISTINCT
  // `warn` (NOT a pass, NOT compared against the floor) carrying the partial
  // kill rate for context. Checked BEFORE the no-signal branch so a timeout is
  // surfaced with its own actionable reason rather than masked as a generic
  // no-signal warn. The warn is non-blocking (exit 0): a slow gate must not
  // hard-block an otherwise-good money-critical diff, but it must stop
  // masquerading as a pass.
  const timedOut = classifyTimedOut(report);
  if (timedOut) {
    process.stdout.write(
      JSON.stringify({
        status: timedOut.status,
        reason: timedOut.reason,
        timedOut: true,
        killRate: timedOut.killRate,
        killFloor,
        killed: report.killed,
        survived: report.survived,
        testable,
        totalMutants: report.totalMutants,
        skipped: report.skipped,
        candidatesGenerated: report.candidatesGenerated,
        durationMs: report.durationMs,
        inspectable: inspectable.length,
      }) + "\n",
    );
    process.stderr.write(
      `target-mutation-gate: ${timedOut.reason} — status=${timedOut.status}.\n`,
    );
    return 0;
  }

  // No-signal case (issue #1132, mirroring #1120): the changed money-critical
  // files produced ZERO testable mutants — the gate cannot conclude. The
  // pre-#1132 code fabricated `killRate = 100` here and emitted `neutral`
  // (passes by default), which let a money-critical diff clear the floor with
  // no fault-detection signal at all (the same silent merge-gate bypass #1120
  // fixed on the Orchestrator). Instead, classify via the pure
  // `classifyNoSignal` seam: it ALWAYS emits `warn` (distinctly NOT a pass, and
  // NO synthetic killRate — `killRate` is null), because every file reaching
  // this branch is money-critical. There is no `neutral`/T1-T2 analogue on the
  // Target — the risk model is a two-level boolean, not a tier ladder. The warn
  // is non-blocking (exit 0); it only surfaces the gap in the step-summary
  // JSON. Only a below-floor kill rate (below) blocks merge.
  const noSignal = classifyNoSignal(report);
  if (noSignal) {
    process.stdout.write(
      JSON.stringify({
        status: noSignal.status,
        reason: noSignal.reason,
        killRate: noSignal.killRate,
        candidatesGenerated: report.candidatesGenerated,
        totalMutants: report.totalMutants,
        skipped: report.skipped,
        inspectable: inspectable.length,
      }) + "\n",
    );
    process.stderr.write(
      `target-mutation-gate: ${noSignal.reason} — status=${noSignal.status} (non-blocking).\n`,
    );
    return 0;
  }

  const killRate = Math.round((report.killed / testable) * 100);

  const summary = {
    status: killRate < killFloor ? "fail" : "pass",
    killRate,
    killFloor,
    killed: report.killed,
    survived: report.survived,
    testable,
    totalMutants: report.totalMutants,
    skipped: report.skipped,
    candidatesGenerated: report.candidatesGenerated,
    timedOut: report.timedOut,
    durationMs: report.durationMs,
    moneyCriticalFiles: inspectable,
    survivors: report.survivors.slice(0, 10).map((s) => ({
      file: s.mutation.file,
      line: s.mutation.line,
      type: s.mutation.type,
    })),
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");

  if (killRate < killFloor) {
    process.stderr.write(
      `TARGET MUTATION GATE FAILED: kill rate ${killRate}% < ${killFloor}% floor ` +
      `(${report.killed} killed / ${report.survived} survived / ${testable} testable) ` +
      `on money-critical paths.\n` +
      `Tests do not cover the changed money-handling behavior. Top survivors:\n`,
    );
    for (const s of report.survivors.slice(0, 5)) {
      process.stderr.write(`  - ${s.mutation.file}:${s.mutation.line} [${s.mutation.type}]\n`);
    }
    return 2;
  }

  process.stderr.write(
    `target-mutation-gate passed: ${killRate}% kill rate (${report.killed}/${testable}) ` +
    `on money-critical paths.\n`,
  );
  return 0;
}

if (isEntrypoint(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`Unexpected error: ${err?.message ?? err}\n${err?.stack ?? ""}\n`);
    process.exit(1);
  });
}
