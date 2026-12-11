import { z } from "zod";
import type { Lens, LensEvidence, Prospect } from "./types.ts";

/**
 * zod contracts for the researcher's JSON. Pure data: the researcher supplies typed,
 * cited fields only, never a verdict. Unknown keys are stripped (zod default), so a
 * model that volunteers a `verdict` field cannot smuggle one past the core.
 */

const evidenceRecord = z.object({
  url: z.string(),
  retrievedAt: z.string(),
  quote: z.string(),
});

const measure = z.object({
  low: z.number(),
  high: z.number(),
  url: z.string(),
  retrievedAt: z.string(),
  quote: z.string(),
});

const evidenceList = z.array(evidenceRecord);

const experiment = z.object({
  hypothesis: z.string(),
  method: z.string(),
  costUsd: z.number(),
  durationDays: z.number(),
  successMetric: z.string(),
  killCriterion: z.string(),
});

export const LENS_SCHEMAS = {
  fragility: z.object({
    lens: z.literal("fragility"),
    evidence: evidenceList,
    dependsOnTosOrLegalViolation: z.boolean(),
    venueAccessRestricted: z.boolean(),
    singleChannel: z.boolean(),
  }),
  "hydra-fit": z.object({
    lens: z.literal("hydra-fit"),
    evidence: evidenceList,
    revenueApi: z.string().nullable(),
    operatorHoursPerWeek: measure.nullable(),
    buildCostPct: measure.nullable(),
  }),
  demand: z.object({
    lens: z.literal("demand"),
    evidence: evidenceList,
    demandSignal: measure.nullable(),
  }),
  reach: z.object({
    lens: z.literal("reach"),
    evidence: evidenceList,
    needsAudience: z.boolean(),
    incumbentsOwnResults: z.boolean(),
    aiAnswersAbsorbQuery: z.boolean(),
    reach: measure.nullable(),
  }),
  yield: z.object({
    lens: z.literal("yield"),
    evidence: evidenceList,
    yieldPerUnit: measure.nullable(),
    runCostFloor: measure.nullable(),
  }),
  "run-cost": z.object({
    lens: z.literal("run-cost"),
    evidence: evidenceList,
    runCost: measure.nullable(),
  }),
  "time-to-first-dollar": z.object({
    lens: z.literal("time-to-first-dollar"),
    evidence: evidenceList,
    days: measure.nullable(),
    experiment: experiment.nullable(),
  }),
} as const satisfies Record<Lens, z.ZodType>;

export const PROPOSAL_SCHEMA = z.object({
  prospects: z.array(
    z.object({
      name: z.string().min(1),
      revenueModel: z.string().min(1),
      description: z.string().optional(),
    }),
  ),
});

/** The JSON-schema text embedded in a prompt, from the same source as the validator. */
export function jsonSchemaFor(schema: z.ZodType): string {
  return JSON.stringify(z.toJSONSchema(schema));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

export function parseProposal(raw: unknown): ParseResult<Prospect[]> {
  const r = PROPOSAL_SCHEMA.safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  return { ok: true, value: r.data.prospects };
}

/** Validate the researcher's JSON for `lens`. A response for any other lens is a mismatch. */
export function parseLensEvidence(lens: Lens, raw: unknown): ParseResult<LensEvidence> {
  const r = LENS_SCHEMAS[lens].safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  return { ok: true, value: r.data as LensEvidence };
}
