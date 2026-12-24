/**
 * Schema for the operator-set usage allocation `config/fleet/allocation.yaml`:
 * one percentage share per line (the orchestrator itself plus each Target that
 * holds a share) and the global concurrency cap.
 *
 * Per the Schemas seam this zod schema is the one source of truth for both the
 * validator and the inferred type. The file is parsed by the shared config-YAML
 * subset parser (`src/config-yaml.ts`); line names are list VALUES
 * (`- line: <target-id>`), never mapping keys, because the parser's key
 * grammar rejects hyphenated Target ids.
 *
 * Every object level is `.strict()`. Cross-entry rules (unique line, the
 * orchestrator line present at or above its minimum, shares summing to 100) live
 * on the top-level schema; consistency against the Target Registry lives in
 * `src/allocation.ts`.
 */
import { z } from "zod";
import { SLUG_PATTERN } from "./target-registry.ts";

/** The required line that funds Hydra's own self-improvement work. */
export const ORCHESTRATOR_LINE = "orchestrator";

/** Floor for the orchestrator line's share, in percent. */
export const ORCHESTRATOR_MIN_SHARE = 10;

/** The shares must sum to exactly this many percent. */
export const ALLOCATION_SHARE_TOTAL = 100;

/** One line's share may not exceed this many percent. */
export const ALLOCATION_SHARE_MAX = 100;

export const AllocationLineSchema = z
  .object({
    line: z.string().regex(SLUG_PATTERN, "line must be a lowercase slug"),
    share: z.number().int("share must be an integer").min(0).max(ALLOCATION_SHARE_MAX),
  })
  .strict();

export type AllocationLine = z.infer<typeof AllocationLineSchema>;

export const AllocationSchema = z
  .object({
    concurrencyCap: z.number().int("concurrencyCap must be an integer").positive(),
    lines: z.array(AllocationLineSchema),
  })
  .strict()
  .superRefine((allocation, ctx) => {
    const seen = new Set<string>();
    let total = 0;
    allocation.lines.forEach((entry, index) => {
      if (seen.has(entry.line)) {
        ctx.addIssue({ code: "custom", path: ["lines", index, "line"], message: `duplicate line '${entry.line}'` });
      }
      seen.add(entry.line);
      total += entry.share;
    });
    const orchestrator = allocation.lines.find((l) => l.line === ORCHESTRATOR_LINE);
    if (orchestrator === undefined) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: `the '${ORCHESTRATOR_LINE}' line is required` });
    } else if (orchestrator.share < ORCHESTRATOR_MIN_SHARE) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", allocation.lines.indexOf(orchestrator), "share"],
        message: `the '${ORCHESTRATOR_LINE}' share must be at least ${ORCHESTRATOR_MIN_SHARE}`,
      });
    }
    if (total !== ALLOCATION_SHARE_TOTAL) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: `shares must sum to ${ALLOCATION_SHARE_TOTAL}, got ${total}`,
      });
    }
  });

export type Allocation = z.infer<typeof AllocationSchema>;
