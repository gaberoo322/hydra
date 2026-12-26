import { z } from "zod";
import { EDGE_SOURCES, INSTRUMENT_CLASSES } from "./types.ts";
import type { LensEvidence, Prospect, ResearchedLens, TradingProfile } from "./types.ts";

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
  access: z.object({
    lens: z.literal("access"),
    evidence: evidenceList,
    dependsOnTosOrLegalViolation: z.boolean(),
    venueAccessRestricted: z.boolean(),
    noTradingApi: z.boolean(),
    minAccountUsd: measure.nullable(),
  }),
  edge: z.object({
    lens: z.literal("edge"),
    evidence: evidenceList,
    mechanism: z.string().nullable(),
    grossEdge: measure.nullable(),
    roundTripCost: measure.nullable(),
  }),
  testability: z.object({
    lens: z.literal("testability"),
    evidence: evidenceList,
    dispersion: measure.nullable(),
    tradesPerDay: measure.nullable(),
    historyTrades: measure.nullable(),
    llmDerivedSignal: z.boolean(),
    historyRecordedLive: z.boolean(),
    experiment: experiment.nullable(),
  }),
  economics: z.object({
    lens: z.literal("economics"),
    evidence: evidenceList,
    fixedMonthlyCostUsd: measure.nullable(),
  }),
} as const satisfies Record<ResearchedLens, z.ZodType>;

const nonBlank = z.string().refine((s) => s.trim() !== "", { message: "must not be blank" });

/** The one trading-profile schema: the proposal parser and the `--assess` flags both validate through it. */
export const TRADING_PROFILE_SCHEMA = z.object({
  edgeSource: z.enum(EDGE_SOURCES),
  instrumentClass: z.enum(INSTRUMENT_CLASSES),
  venue: nonBlank,
  holdingPeriod: nonBlank,
  requiredData: nonBlank,
});

const PROPOSED_ITEM_SCHEMA = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  profile: TRADING_PROFILE_SCHEMA,
});

/** The proposal as the prompt states it. Parsing goes item by item (see `parseProposal`). */
export const PROPOSAL_SCHEMA = z.object({ prospects: z.array(PROPOSED_ITEM_SCHEMA) });

const PROPOSAL_ENVELOPE = z.object({ prospects: z.array(z.unknown()) });

/** The JSON-schema text embedded in a prompt, from the same source as the validator. */
export function jsonSchemaFor(schema: z.ZodType): string {
  return JSON.stringify(z.toJSONSchema(schema));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

/** The dotted field names a failed parse names, deduplicated, in issue order. */
function failingFields(error: z.ZodError): string[] {
  return [...new Set(error.issues.map((i) => i.path.join(".") || "(item)"))];
}

/** Validate a trading profile (the `--assess` flags). A failure names each missing or invalid field. */
export function parseTradingProfile(raw: unknown): { ok: true; value: TradingProfile } | { ok: false; fields: string[] } {
  const r = TRADING_PROFILE_SCHEMA.safeParse(raw);
  if (r.success) return { ok: true, value: r.data };
  return { ok: false, fields: failingFields(r.error) };
}

/** A proposed item the parser dropped, with the fields that were missing or invalid. */
interface DroppedProposal {
  name: string;
  fields: string[];
}

interface ParsedProposal {
  prospects: Prospect[];
  /** Items with an incomplete or out-of-list profile, in proposal order. */
  dropped: DroppedProposal[];
}

function itemName(raw: unknown, index: number): string {
  const name = (raw as { name?: unknown } | null)?.name;
  return typeof name === "string" && name.trim() !== "" ? name : `item ${index + 1}`;
}

/**
 * Validate a proposal item by item: an item whose profile is incomplete or outside a closed list is
 * dropped and reported with its failing fields, and the other items are kept.
 */
export function parseProposal(raw: unknown): ParseResult<ParsedProposal> {
  const envelope = PROPOSAL_ENVELOPE.safeParse(raw);
  if (envelope.success === false) return { ok: false, detail: envelope.error.message.slice(0, 300) };
  const prospects: Prospect[] = [];
  const dropped: DroppedProposal[] = [];
  envelope.data.prospects.forEach((item, i) => {
    const r = PROPOSED_ITEM_SCHEMA.safeParse(item);
    if (r.success) prospects.push(r.data);
    else dropped.push({ name: itemName(item, i), fields: failingFields(r.error) });
  });
  return { ok: true, value: { prospects, dropped } };
}

/** Validate the researcher's JSON for `lens`. A response for any other lens is a mismatch. */
export function parseLensEvidence(lens: ResearchedLens, raw: unknown): ParseResult<LensEvidence> {
  const r = LENS_SCHEMAS[lens].safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  return { ok: true, value: r.data as LensEvidence };
}
