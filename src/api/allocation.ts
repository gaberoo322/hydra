/**
 * Allocation routes (issue #6065, epic #6055, ADR-0048 Decisions 5 and 6).
 *
 *   GET  /api/allocation        the one allocation object (HTTP 200 in every degraded case)
 *   POST /api/allocation/turns  record the lines active this turn (and its slot-wait samples); the server stamps the turn time
 *
 * Neither route computes anything: the object is `readAllocation`'s
 * (`src/allocation/snapshot.ts`), the Turn Snapshot carries the same body.
 */
import { Router } from "express";
import { readAllocation, type AllocationDeps } from "../allocation/snapshot.ts";
import { recordActiveLines, recordSlotWaits } from "../redis/allocation.ts";
import { ActiveLinesBodySchema } from "../schemas/allocation-query.ts";
import { isolateAggregator, schemaValidationError } from "./route-helpers.ts";

export interface AllocationRouterDeps {
  /** Clock source for the turn stamp (default `Date.now`). */
  now?: () => number;
  /** Reader override (default: the wired Redis/file reader). */
  read?: () => ReturnType<typeof readAllocation>;
  deps?: AllocationDeps;
}

export function createAllocationRouter(options: AllocationRouterDeps = {}) {
  const router = Router();
  const now = options.now ?? (() => Date.now());
  const read = options.read ?? (() => readAllocation(options.deps));

  router.get("/allocation", async (_req, res) => isolateAggregator(res, "api/allocation", read));

  router.post("/allocation/turns", async (req, res) => {
    const parsed = ActiveLinesBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(schemaValidationError(parsed.error));
    const turnMs = now();
    return isolateAggregator(res, "api/allocation/turns", async () => {
      const outcome = await recordActiveLines({ turnMs, lines: parsed.data.activeLines });
      // A deduped turn already stored its samples; storing them again would only no-op, so skip the write.
      const slotWaits = parsed.data.slotWaits ?? [];
      if (outcome === "recorded" && slotWaits.length > 0) await recordSlotWaits(turnMs, slotWaits);
      return { ok: true, turnMs, lines: parsed.data.activeLines, slotWaits: slotWaits.length, outcome };
    });
  });

  return router;
}
