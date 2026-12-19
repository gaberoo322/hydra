/** Zod schemas for the `/api/usage` HTTP surface (ADR-0022: HTTP input validates through `src/schemas/<domain>.ts`). */

import { z } from "zod";
import { booleanFlag } from "./common.ts";

/**
 * Query schema for `GET /api/usage/eligibility` (issue #5101, INV-9): the
 * launcher context `decideAdmission` needs and only the bash gate knows.
 * Lenient by ADR-0022 GET-read convention — absent or garbled values coerce
 * to `{mode:"timer", serviceActive:false, pidAlive:false}` and NEVER 400 (a
 * 400 here would fail-safe the Gate on a typo). The pre-existing `force`
 * param is simply not read on this route.
 */
export const EligibilityQuerySchema = z.object({
  mode: z.enum(["timer", "exec"]).catch("timer"),
  // `.catch(false)`: a repeated key (?pidAlive=1&pidAlive=1 -> array) fails
  // booleanFlag's string|boolean union; without the catch parse() throws and
  // the route 500s, contradicting the never-400 contract.
  serviceActive: booleanFlag().catch(false),
  pidAlive: booleanFlag().catch(false),
  // #5103: the launcher's own launch-model pair (the unit's env, which can
  // differ from the server's) and the nudge stamp's epoch-seconds. Garbled
  // values degrade to `undefined` -> the route applies the server default /
  // "no stamp"; never a 400.
  primaryModel: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().catch(undefined),
  fallbackModel: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().catch(undefined),
  nudgeLastAt: z.coerce.number().int().nonnegative().optional().catch(undefined),
});
