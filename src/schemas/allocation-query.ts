/**
 * Schemas for the allocation surface (issue #6065, epic #6055, ADR-0048
 * Decisions 5 and 6): the `POST /api/allocation/turns` request body and the one
 * strict response object `GET /api/allocation` and the Turn Snapshot carry.
 *
 * The response schema is the only definition of the object's shape; the
 * inferred {@link AllocationSnapshot} is the only type for it.
 */
import { z } from "zod";
import { SLUG_PATTERN, TARGET_LIFECYCLES } from "./target-registry.ts";

/** Most line ids one turn's record may carry (the allocation file holds far fewer). */
export const ACTIVE_LINES_MAX = 64;

/** One closed slot-wait: how long a line's proposals were held back only by the global cap. */
export const SlotWaitSampleSchema = z
  .object({
    line: z.string().regex(SLUG_PATTERN, "line must be a lowercase slug"),
    waitMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export type SlotWaitSample = z.infer<typeof SlotWaitSampleSchema>;

/**
 * Body of `POST /api/allocation/turns`: the lines active this turn, deduped,
 * plus the slot-wait samples the turn closed (ADR-0048 D6; at most one per line).
 */
export const ActiveLinesBodySchema = z
  .object({
    activeLines: z
      .array(z.string().regex(SLUG_PATTERN, "line must be a lowercase slug"))
      .max(ACTIVE_LINES_MAX)
      .transform((lines) => [...new Set(lines)]),
    slotWaits: z.array(SlotWaitSampleSchema).max(ACTIVE_LINES_MAX).optional(),
  })
  .strict();

export type ActiveLinesBody = z.infer<typeof ActiveLinesBodySchema>;

export const UNMETERED_REASONS = ["ledger-empty", "ledger-unreadable", "allocation-invalid", "registry-unreadable", "ledger-stalled"] as const;
export type UnmeteredReason = (typeof UNMETERED_REASONS)[number];

const Micros = z.number().int().nonnegative();

export const AllocationLineStateSchema = z
  .object({
    line: z.string().regex(SLUG_PATTERN),
    /** The allocation file's percentage share (0 for a registry Target the file omits). */
    setShare: z.number().int().min(0).max(100),
    /** Registry lifecycle; null for the orchestrator line or when the registry is unreadable. */
    lifecycle: z.enum(TARGET_LIFECYCLES).nullable(),
    active: z.boolean(),
    expectedMicros: Micros,
    /** The line's full 7-day charge, settled plus in-flight. */
    actualMicros: Micros,
    actualShare: z.number().min(0).max(1),
    /** Positive means under-served. */
    deficitMicros: z.number().int(),
    normalizedDeficit: z.number(),
    /** Count of open dispatches charged to the line. */
    inFlight: z.number().int().nonnegative(),
    /** Slot-wait percentiles (nearest rank) over the 7-day window; null with no samples. */
    slotWaitP50Ms: z.number().int().nonnegative().nullable(),
    slotWaitP95Ms: z.number().int().nonnegative().nullable(),
    /**
     * The Target's operator pause (#6067), added by the assembler: null when the
     * read failed, absent on the orchestrator line, which has no pause of its own.
     */
    paused: z.boolean().nullable().optional(),
  })
  .strict();

export const AllocationSnapshotSchema = z
  .object({
    asOfMs: z.number().int().nonnegative(),
    windowMs: z.number().int().positive(),
    metered: z.boolean(),
    unmeteredReason: z.enum(UNMETERED_REASONS).nullable(),
    lastUsageMs: z.number().int().nonnegative().nullable(),
    /**
     * When the current unmetered episode was first observed by the heartbeat tick,
     * added by the assembler; null while metered, not yet observed, or unreadable.
     */
    unmeteredSinceMs: z.number().int().nonnegative().nullable().optional(),
    concurrencyCap: z.number().int().positive().nullable(),
    /**
     * False when a read behind `inFlight` failed, so its zeros are not a count;
     * added by the assembler. `inFlight` itself stays a number and fails open.
     */
    inFlightKnown: z.boolean().optional(),
    lines: z.array(AllocationLineStateSchema),
    overhead: z
      .object({
        totalMicros: Micros,
        byReason: z.record(z.string(), Micros),
        byTarget: z.record(z.string(), Micros),
      })
      .strict(),
    nonAnthropic: z.object({ micros: Micros, requests: z.number().int().nonnegative() }).strict(),
  })
  .strict();

export type AllocationSnapshot = z.infer<typeof AllocationSnapshotSchema>;
export type AllocationLineState = z.infer<typeof AllocationLineStateSchema>;
