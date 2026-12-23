/**
 * Slot-key composition (ADR-0048 Decision 1, issue #6067). TS mirror of
 * `slot_key` in `scripts/autopilot/taxonomy.py`, which owns the format; a drift
 * test (test/decide-multi-target-slots.test.mts) pins the two separators equal.
 * `@` cannot occur in a class name or a Target id (SLUG_PATTERN,
 * src/schemas/target-registry.ts).
 */
export const SLOT_KEY_SEPARATOR = "@";

/** `<class>@<targetId>` for a named Target, the bare class otherwise. */
export function composeSlotKey(cls: string, targetId?: string | null): string {
  return targetId ? `${cls}${SLOT_KEY_SEPARATOR}${targetId}` : cls;
}
