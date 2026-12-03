/**
 * The Target's loop-status document, version 1 (issue #5829, ADR-0013).
 *
 * `GET <getTargetWebUrl()>/api/experiment-loop/status` is the ONE read the
 * `experiment_target` pipeline slot branches on. The Target owns every budget
 * rule and reports only the outcome: whether the loop is paused, which steps are
 * next (`nextSteps`), and which escalations need the operator (`escalations`).
 * The Orchestrator never re-derives a budget number from it; `runbook` is passed
 * to the dispatched skill and never interpreted here.
 *
 * Fail closed: a body this schema rejects, or a `version` other than 1, reads as
 * "no loop" (see src/autopilot/turn-snapshot/target-experiment.ts).
 */

import { z } from "zod";

/** The only status-document version the Orchestrator understands. */
export const EXPERIMENT_STATUS_VERSION = 1;

/**
 * The ONE escalation-key grammar: non-empty, no whitespace, no `-->`. A key
 * rides inside an HTML-comment marker on its escalation issue, so a key outside
 * this grammar would never parse back and every reconcile would file it again.
 * This schema, the marker writer and the marker parser
 * (src/autopilot/turn-snapshot/target-experiment.ts) all build on it.
 */
export const ESCALATION_KEY_PATTERN = String.raw`(?:(?!-->)\S)+`;

export const EscalationKeySchema = z.string().regex(new RegExp(`^${ESCALATION_KEY_PATTERN}$`));

const NextStepSchema = z.object({ ref: z.string().min(1), summary: z.string() }).passthrough();

const EscalationSchema = z
  .object({
    key: EscalationKeySchema,
    title: z.string().min(1),
    summary: z.string(),
    url: z.string().nullable(),
  })
  .passthrough();

export const ExperimentStatusSchema = z
  .object({
    version: z.literal(EXPERIMENT_STATUS_VERSION),
    paused: z.boolean(),
    nextSteps: z.array(NextStepSchema),
    escalations: z.array(EscalationSchema),
    runbook: z.string().min(1),
  })
  .passthrough();

export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;
