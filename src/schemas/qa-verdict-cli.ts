/**
 * Input schemas for the qa-verdict CLI (`scripts/ci/qa-verdict.ts`, issue
 * #5080, qa-verdict-engine slice 3/4). One schema per engine phase; each is
 * the source of truth for both the parser and the inferred input type.
 *
 * Fact fields (`checks`, `priorBodies`, `headSha`, `changedPaths`,
 * `mergeStateStatus`) are all OPTIONAL: a supplied fact is used verbatim, an
 * absent one is fetched through the `QaVerdictFetchers` port (INV-6). Failure
 * envelope at the CLI boundary: `{code: "schema-validation-failed", issues}`.
 */

import { z } from "zod";
import { CHECK_CONCLUSIONS, CHECK_STATUSES, emptyConclusionToNull } from "../qa/admission.ts";
import { REVIEWER_COMMITS_VALUES } from "../qa/rollout-switches.ts";

const pr = z.number().int().positive();
const tier = z.number().int().nullable();
const bodies = z.array(z.string().nullable()).optional();
const checks = z.array(
  z.object({
    name: z.string(),
    status: z.enum(CHECK_STATUSES),
    // Preflight files may carry gh's "" for an undecided check (issue #5890).
    conclusion: z.preprocess(emptyConclusionToNull, z.enum(CHECK_CONCLUSIONS).nullable()),
    required: z.boolean(),
  }),
);
// Deliberately z.unknown() (QA round 2, PR #5244): foldReview owns validation
// of reviewer output and FAILS CLOSED (a malformed payload becomes a blocking
// high `reviewer-output-malformed` finding). A strict schema here would exit 2
// with no verdict, bypassing that fail-closed path (INV-8).
const reviewFindings = z.unknown().optional(); // absent => fold fails closed too
const finalVerdict = z.enum(["PASS", "FAIL", "PASS-pending-CI", "FAIL-pending-CI"]);

export const QA_VERDICT_PHASES = [
  "checks",
  "admission",
  "fanout",
  "prior-context",
  "fold",
  "trailer",
  "round-action",
  "reviewer-commit",
] as const;
export type QaVerdictPhase = (typeof QA_VERDICT_PHASES)[number];

/** Narrows a CLI string to a {@link QaVerdictPhase}. */
export function isQaVerdictPhase(value: string): value is QaVerdictPhase {
  return (QA_VERDICT_PHASES as readonly string[]).includes(value);
}

const QaVerdictCliSchemas = {
  checks: z.object({ pr }),
  admission: z.object({
    pr,
    tier,
    checks: checks.optional(),
    mergeStateStatus: z.string().optional(),
    changedPaths: z.array(z.string()).optional(),
  }),
  fanout: z.object({ pr, tier, changedPaths: z.array(z.string()).optional() }),
  "prior-context": z.object({
    pr,
    tier,
    headSha: z.string().optional(),
    priorBodies: bodies,
  }),
  fold: z.object({
    tier,
    findings: reviewFindings,
    spawnedReviewers: z.array(z.string()).nullable().optional(),
    checks,
    standardsSummary: z.string(),
    specSummary: z.string(),
    fanoutReason: z.string().optional(),
  }),
  trailer: z.object({
    pr,
    verdict: finalVerdict,
    headSha: z.string().optional(),
    blockers: z.number().int().nonnegative(),
    maxSeverity: z.enum(["high", "medium", "low", "none"]),
    priorBodies: bodies,
    qaFixes: z.array(z.string()).optional(),
  }),
  "reviewer-commit": z.object({
    pr,
    tier,
    blocking: z.array(z.object({ location: z.string() }).passthrough()),
    followUps: z.array(z.object({ location: z.string() }).passthrough()).optional(),
    changedPaths: z.array(z.string()).optional(),
    diff: z.string().optional(),
    prBody: z.string().optional(),
    /** The EFFECTIVE `reviewer-commits` stage, supplied by a caller that already read it at the fixed point (#5415). */
    stage: z.enum(REVIEWER_COMMITS_VALUES).optional(),
  }),
  "round-action": z.object({
    pr,
    tier,
    verdict: z.string(),
    reviewVerdict: z.enum(["PASS", "FAIL"]),
    headSha: z.string().optional(),
    priorBodies: bodies,
  }),
} as const satisfies Record<QaVerdictPhase, z.ZodType>;

export type QaVerdictCliInput<P extends QaVerdictPhase> = z.infer<(typeof QaVerdictCliSchemas)[P]>;

/** Outcome of {@link parseQaVerdictInput}; never throws (STD-VERIFY-NEVER-THROW). */
export type QaVerdictInputParse<P extends QaVerdictPhase> =
  | { ok: true; data: QaVerdictCliInput<P> }
  | { ok: false; code: "schema-validation-failed"; issues: z.core.$ZodIssue[] };

/**
 * The ONE place a phase input is validated: the CLI path and the in-process
 * path (`scripts/qa/_lib.ts` phaseRunner) both call it.
 */
export function parseQaVerdictInput<P extends QaVerdictPhase>(
  phase: P,
  raw: unknown,
): QaVerdictInputParse<P> {
  // The one cast of this change: under the repo's strict:false, zod 4 infers
  // `.nullable()` fields as optional, so a cast-free `{[K]: ZodType<Input<K>>}`
  // table does not typecheck (design concept prototype Q4).
  const schema = QaVerdictCliSchemas[phase] as unknown as z.ZodType<QaVerdictCliInput<P>>;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, code: "schema-validation-failed", issues: parsed.error.issues };
}
