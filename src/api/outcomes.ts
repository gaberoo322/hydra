/**
 * Outcomes API (issue #241).
 *
 * GET /api/outcomes — returns the parsed outcomes contract plus the current
 * value (and timestamp) for each declared outcome via the source adapters.
 *
 * The stuckness detector and its `/api/outcomes/stuckness` companion route
 * were retired in ADR-0010 — the recorder had no production caller, so the
 * route reported all-zero state regardless of actual outcome movement.
 */

import { Router } from "express";
import { loadOutcomes, getOutcomeValue, type Outcome } from "../outcomes.ts";
import { logger } from "../logger.ts";

interface OutcomeRow {
  name: string;
  kind: string;
  direction: string;
  source: string;
  baseline: number;
  target: number;
  noise_epsilon: number;
  /** `include | exclude` — an excluded outcome is display-only (#4413). */
  holdback: string;
  current: number | null;
  ts: string | null;
}

function rowFor(outcome: Outcome, reading: { value: number; ts: string } | null): OutcomeRow {
  return {
    name: outcome.name,
    kind: outcome.kind,
    direction: outcome.direction,
    source: outcome.source,
    baseline: outcome.baseline,
    target: outcome.target,
    noise_epsilon: outcome.noise_epsilon,
    holdback: outcome.holdback,
    current: reading?.value ?? null,
    ts: reading?.ts ?? null,
  };
}

/**
 * @param outcomesFile  Optional explicit path (used by tests). When omitted,
 *                      defaults to the active Target's `.hydra/direction/outcomes.yaml`,
 *                      resolved through the Target Registry at call-time.
 */
export function createOutcomesRouter(outcomesFile?: string) {
  const router = Router();

  // GET /outcomes — list declared outcomes + their current values.
  //
  // Not an isolateAggregator route: both the result-object failure branch and
  // the catch return a specialized { outcomes: [], errors: [...] } envelope,
  // not the seam's { error } shape.
  router.get("/outcomes", async (_req, res) => {
    try {
      const result = await loadOutcomes(outcomesFile);
      if (result.ok === false) {
        return res.status(500).json({ outcomes: [], errors: (result as { ok: false; errors: string[] }).errors });
      }

      const outcomes = (result as { ok: true; outcomes: Outcome[] }).outcomes;
      const rows: OutcomeRow[] = await Promise.all(
        outcomes.map(async (o) => rowFor(o, await getOutcomeValue(o))),
      );

      // Issue #4634 (design-concept a7e7fedb INV-3): additive top-level
      // `generatedAt` — the ADR-0034 §5 as-of the /builder DeclaredOutcomes
      // panel's trust seam reads. No existing field renamed or re-typed.
      res.json({ outcomes: rows, generatedAt: new Date().toISOString() });
    } catch (err: any) {
      // Defensive — loader/adapter both don't throw, but Express demands
      // a final guard so we never hand a 500 with no body to the dashboard.
      logger.error({ routeLabel: "api/outcomes", err }, "[outcomes-api] unexpected error");
      res.status(500).json({ outcomes: [], errors: [err?.message || String(err)] });
    }
  });

  return router;
}
