import { Router } from "express";
import { classifyChange } from "../tier-classifier.ts";
import { TierBodySchema, TierQuerySchema } from "../schemas/tier.ts";
import { schemaValidationError } from "./route-helpers.ts";

/**
 * Tier-classification HTTP surface (issue #2183).
 *
 * `GET /tier?files=a,b,c` is the HTTP wrapper for `classifyChange()` from
 * `src/tier-classifier.ts` — the same domain. It was previously an "orphan
 * operational" route in `src/api/misc.ts`; issue #2183 moved it next to its
 * domain so a caller adding a new tier-classification endpoint has a natural
 * landing place, and so the query schema lives in `src/schemas/tier.ts` like
 * every other API boundary contract.
 *
 * The HTTP path is unchanged (`/tier`); only the owning Module moved.
 */
export function createTierRouter() {
  const router = Router();

  // GET /tier?files=a,b,c — Modification tier classification (issue #243,
  // ADR-0004 work-order step 3). Used by autopilot/dashboard to know
  // which merge policy applies to a proposed change.
  router.get("/tier", (req, res) => {
    // ADR-0022: read `files` through the Schemas seam. Required-present (string
    // or array) but may be empty; the route owns its bespoke 400 on absence,
    // built on schemaValidationError so the code:"schema-validation-failed"
    // contract holds (issue #4563).
    const parsed = TierQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        ...schemaValidationError(parsed.error),
        error: "Missing query parameter 'files' (comma-separated)",
      });
    }
    const raw = parsed.data.files;
    const list = Array.isArray(raw) ? raw.flatMap(s => String(s).split(",")) : String(raw).split(",");
    const files = list.map(s => s.trim()).filter(s => s.length > 0);
    const result = classifyChange(files);
    res.json(result);
  });

  // POST /tier {files:[...]} — the same classification as the GET form, with the
  // path list in the body so a PR touching hundreds of files is not rejected by
  // the request-header limit (issue #6248). Read-only: no Redis, no event.
  router.post("/tier", (req, res) => {
    const parsed = TierBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json(schemaValidationError(parsed.error));
    }
    res.json(classifyChange(parsed.data.files));
  });

  return router;
}
