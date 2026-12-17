import { z } from "zod";
import { MIN_COMPARABLES } from "./lenses.ts";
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

/** A labelled multiplicand of a derived yield: a measure with its own citation. */
const yieldFactor = measure.extend({ label: z.string() });

/** A named existing product with its cited size. */
const reachComparable = measure.extend({ name: z.string() });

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
    comparables: z.array(reachComparable).default([]),
  }),
  yield: z.object({
    lens: z.literal("yield"),
    evidence: evidenceList,
    yieldPerUnit: measure.nullable(),
    factors: z.array(yieldFactor).default([]),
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
      /** Existing products that already charge money or disclose revenue. Too few drops the item, not the proposal. */
      comparables: z.array(z.string()).default([]),
    }),
  ),
});

/** The JSON-schema text embedded in a prompt, from the same source as the validator. */
export function jsonSchemaFor(schema: z.ZodType): string {
  return JSON.stringify(z.toJSONSchema(schema));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

/** A proposed item the parser dropped, with how many distinct comparables it named. */
interface DroppedProposal {
  name: string;
  comparables: number;
}

interface ParsedProposal {
  prospects: Prospect[];
  /** Items naming fewer than MIN_COMPARABLES existing paid comparables, in proposal order. */
  dropped: DroppedProposal[];
}

/** Distinct non-blank names in first-seen order: a blank or a repeat grounds nothing. */
function distinctNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (name === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * Validate a proposal and keep only its grounded items: one that names fewer than MIN_COMPARABLES
 * existing paid comparables is dropped and reported, and the other items are kept.
 */
export function parseProposal(raw: unknown): ParseResult<ParsedProposal> {
  const r = PROPOSAL_SCHEMA.safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  const prospects: Prospect[] = [];
  const dropped: DroppedProposal[] = [];
  for (const item of r.data.prospects) {
    const comparables = distinctNames(item.comparables);
    if (comparables.length < MIN_COMPARABLES) dropped.push({ name: item.name, comparables: comparables.length });
    else prospects.push({ ...item, comparables });
  }
  return { ok: true, value: { prospects, dropped } };
}

/** Validate the researcher's JSON for `lens`. A response for any other lens is a mismatch. */
export function parseLensEvidence(lens: Lens, raw: unknown): ParseResult<LensEvidence> {
  const r = LENS_SCHEMAS[lens].safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  return { ok: true, value: r.data as LensEvidence };
}
