/**
 * Operator-control-flag POST body schemas — the stable, operator-only toggle
 * surface for the autopilot control router (`src/api/autopilot-control.ts`).
 *
 * Split out of `src/autopilot/schemas.ts` (issue #3410): that file co-located
 * two orthogonal schema families with different consumers, strictness modes,
 * and volatility axes. The *lifecycle write schemas* there are loose objects on
 * a volatile dispatch protocol (they grow with every dispatch evolution); these
 * *control schemas* are strict objects on a stable toggle surface consumed only
 * by `autopilot-control.ts`. Co-locating each family with its sole consumer's
 * domain keeps the volatile lifecycle protocol and the stable control-flag
 * definitions in separate diffs.
 *
 * These are NEW-endpoint schemas, so they follow `src/schemas/queue.ts`'s
 * strict pattern: an unknown field is a caller bug we want surfaced, not
 * silently ignored (the opposite of the loose lifecycle schemas' by-design
 * unknown-field tolerance).
 */
import { z } from "zod";
import { TargetIdSchema } from "../schemas/target-registry.ts";

// ---------------------------------------------------------------------------
// Emergency brake — POST /api/autopilot/emergency-brake (issue #744)
// ---------------------------------------------------------------------------

/**
 * Operator-only emergency-brake toggle body. NEW endpoint, so strict
 * (per the "For NEW endpoints, follow queue.ts's strict pattern" note):
 * an unknown field is a caller bug we want surfaced, not silently ignored.
 *
 *   engaged: true  => pull the brake (pause all auto-merge, route open PRs to
 *                     /hydra-review).
 *   engaged: false => release the brake (resume ADR-0015 depth-gated merge).
 *
 * `engagedBy` is an optional operator-attribution string recorded for the
 * incident audit trail (defaults server-side to "operator").
 */
export const EmergencyBrakeBodySchema = z
  .strictObject({
    engaged: z.boolean({ message: "engaged must be a boolean" }),
    engagedBy: z.string().trim().min(1).optional(),
  });

// ---------------------------------------------------------------------------
// Autopilot pause — POST /api/autopilot/paused (issue #988)
// ---------------------------------------------------------------------------

/**
 * Operator-only autopilot-pause toggle body. NEW endpoint, so strict (per the
 * "For NEW endpoints, follow queue.ts's strict pattern" note): an unknown field
 * is a caller bug we want surfaced, not silently ignored.
 *
 *   paused: true  => pause autopilot (launcher skips, brain drains — no new
 *                    dispatches; in-flight subagents are untouched).
 *   paused: false => resume autopilot.
 *
 * No attribution field (unlike the emergency-brake's `engagedBy`): the pause
 * blob is `{paused, since}` only, by design (issue #988).
 */
export const AutopilotPauseBodySchema = z
  .strictObject({
    paused: z.boolean({ message: "paused must be a boolean" }),
  });

// ---------------------------------------------------------------------------
// Class pause — GET/POST /api/autopilot/class-pause/:class (issue #5936)
// ---------------------------------------------------------------------------

/**
 * The closed set of dispatch classes an operator can pause. A class enters this
 * list only together with its own enforcement in decide.py, so the route can
 * never accept a pause that nothing enforces.
 */
export const PAUSABLE_CLASSES = ["experiment_target"] as const;

export type PausableClass = (typeof PAUSABLE_CLASSES)[number];

/** True when `cls` is a class the operator pause route accepts. */
export function isPausableClass(cls: string): cls is PausableClass {
  return (PAUSABLE_CLASSES as readonly string[]).includes(cls);
}

const CLASS_PAUSE_REASON_MAX = 500;

/**
 * Operator-only class-pause toggle body (strict). A pause needs a reason; a
 * resume takes no other field.
 */
export const ClassPauseBodySchema = z.discriminatedUnion(
  "paused",
  [
    z.strictObject({
      paused: z.literal(true),
      reason: z.string().trim().min(1, "reason is required to pause").max(CLASS_PAUSE_REASON_MAX),
    }),
    z.strictObject({ paused: z.literal(false) }),
  ],
  { message: "paused must be a boolean" },
);

/** A paused class's record: why, and since when (epoch ms; 0 when the stored record is unreadable). */
export const ClassPauseRecordSchema = z.strictObject({
  paused: z.literal(true),
  reason: z.string().min(1),
  since: z.number().int().nonnegative(),
});

/** What GET answers — also what the Turn Snapshot collector parses the read with. */
export const ClassPauseStateSchema = z.discriminatedUnion("paused", [
  ClassPauseRecordSchema,
  z.strictObject({ paused: z.literal(false) }),
]);

export type ClassPauseRecord = z.infer<typeof ClassPauseRecordSchema>;
export type ClassPauseState = z.infer<typeof ClassPauseStateSchema>;

// ---------------------------------------------------------------------------
// Target pause — GET/POST /api/autopilot/target-pause/:targetId (issue #6067)
// ---------------------------------------------------------------------------

/**
 * Operator-only Target-pause toggle body (strict): the class pause's shape, so
 * one record schema and one body schema describe both flags.
 */
export const TargetPauseBodySchema = ClassPauseBodySchema;

/** A well-formed Target id (the registry slug grammar), the only thing a pause key is built from. */
export const TargetPauseIdSchema = TargetIdSchema;

/** The optional `?target=<id>` of the class-pause route: absent = the class-wide key. */
export const ClassPauseTargetQuerySchema = z.strictObject({ target: TargetIdSchema.optional() });
