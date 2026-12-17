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

/** The strict form of each list a researcher answer may get wrong without losing its other fields. */
const comparableList = z.array(reachComparable);
const factorList = z.array(yieldFactor);
const comparableNameList = z.array(z.string());

/**
 * A list the researcher may leave out, null or malform without voiding the rest of its answer:
 * anything but a well-formed list reads as a fresh empty list, for this field only. The discard is
 * never silent: `listWasDiscarded` detects it and the parsers report it to their caller.
 */
function tolerant<T>(strict: z.ZodType<T[]>) {
  // intentional: the parsers report every discarded list (`discardedLists`); the adapter records it
  return strict.catch(() => []);
}

/**
 * True when `raw` was supplied but is not a well-formed list, so the tolerant schema replaced it
 * with an empty one. An absent or null list is the researcher saying "none": nothing was discarded.
 */
function listWasDiscarded(strict: z.ZodType, raw: unknown): boolean {
  return raw !== undefined && raw !== null && strict.safeParse(raw).success === false;
}

/** The one tolerant list each Lens answer carries, if any, by field name. */
const LENS_LIST: Partial<Record<Lens, { field: string; strict: z.ZodType }>> = {
  reach: { field: "comparables", strict: comparableList },
  yield: { field: "factors", strict: factorList },
};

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
    comparables: tolerant(comparableList),
  }),
  yield: z.object({
    lens: z.literal("yield"),
    evidence: evidenceList,
    yieldPerUnit: measure.nullable(),
    factors: tolerant(factorList),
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
      /** Names of existing products that already charge money or disclose revenue. Too few drops the item, not the proposal. */
      comparableNames: tolerant(comparableNameList),
    }),
  ),
});

/** The JSON-schema text embedded in a prompt, from the same source as the validator. */
export function jsonSchemaFor(schema: z.ZodType): string {
  return JSON.stringify(z.toJSONSchema(schema));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

/** A proposed item the parser dropped, with how many distinct comparable names it gave. */
interface DroppedProposal {
  name: string;
  comparableCount: number;
}

interface ParsedProposal {
  prospects: Prospect[];
  /** Items giving fewer than MIN_COMPARABLES distinct comparable names, in proposal order. */
  dropped: DroppedProposal[];
  /** Names of the items whose supplied comparable-names list was malformed and so read as empty, in proposal order. */
  discardedLists: string[];
}

/** A parsed Lens answer, with the field name of each supplied list that was malformed and so read as empty. */
type ParsedLensEvidence = { ok: true; value: LensEvidence; discardedLists: string[] } | { ok: false; detail: string };

/** One field of a raw answer the schema has already accepted as an object. */
function rawField(raw: unknown, field: string): unknown {
  return (raw as Record<string, unknown>)[field];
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
 * Validate a proposal and keep only its grounded items: one that gives fewer than MIN_COMPARABLES
 * distinct comparable names is dropped and reported, and the other items are kept. An item whose
 * supplied list was malformed is also reported in `discardedLists`.
 */
export function parseProposal(raw: unknown): ParseResult<ParsedProposal> {
  const r = PROPOSAL_SCHEMA.safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  const rawItems = rawField(raw, "prospects") as unknown[];
  const prospects: Prospect[] = [];
  const dropped: DroppedProposal[] = [];
  const discardedLists: string[] = [];
  r.data.prospects.forEach((item, i) => {
    if (listWasDiscarded(comparableNameList, rawField(rawItems[i], "comparableNames"))) discardedLists.push(item.name);
    const comparableNames = distinctNames(item.comparableNames);
    if (comparableNames.length < MIN_COMPARABLES) {
      dropped.push({ name: item.name, comparableCount: comparableNames.length });
    } else prospects.push({ ...item, comparableNames });
  });
  return { ok: true, value: { prospects, dropped, discardedLists } };
}

/**
 * Validate the researcher's JSON for `lens`. A response for any other lens is a mismatch. A
 * supplied list that was malformed reads as empty and is named in `discardedLists`.
 */
export function parseLensEvidence(lens: Lens, raw: unknown): ParsedLensEvidence {
  const r = LENS_SCHEMAS[lens].safeParse(raw);
  if (r.success === false) return { ok: false, detail: r.error.message.slice(0, 300) };
  const list = LENS_LIST[lens];
  const discardedLists = list && listWasDiscarded(list.strict, rawField(raw, list.field)) ? [list.field] : [];
  return { ok: true, value: r.data as LensEvidence, discardedLists };
}
