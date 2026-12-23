/**
 * Builder-Health Scorecard HTTP surface (issue #732).
 *
 * The builder-side counterpart to the Outcomes surface. Three routes:
 *
 *   GET  /api/builder-health                  — the full scorecard, including
 *                                               the per-signal per-realm
 *                                               `stagnation` panel + window
 *                                               context (ADR-0028, #3288)
 *   POST /api/builder-health/scope-violation  — CI scope-check gate increments
 *                                               the day-bucketed counter
 *   POST /api/builder-health/dispatch-pr      — manual/operator writer for the
 *                                               dispatch->PR link (the primary
 *                                               in-process writer is the
 *                                               merge-watch chore, issue #4405)
 *
 * The GET route delegates to the pure `getBuilderHealthScorecard` aggregator
 * (overridable via the `deps` factory parameter so tests can stub without
 * Redis or `gh`) and serializes the whole scorecard — so the `stagnation`
 * block is exposed without a per-field mapping here. The scope-violation POST
 * is that signal's only writer; the dispatch->PR link has TWO writers — this
 * manual POST and the in-process merge-completion watcher
 * (`src/scheduler/chores/holdback-merge-watch.ts`, issue #4405), which stamps
 * every landed orchestrator PR — while every GET-side metric is otherwise
 * composed read-only. Query + body validation flows
 * through `src/schemas/builder-health.ts`.
 *
 * Floor verdict contract (#4298, Vector 6 — "Green cycles ≠ working
 * orchestrator"): `selfImprovementShare.floorStatus` is the canonical
 * tri-state ("met" | "breached" | "unmeasured") and `floorMet` is its
 * boolean projection — `null`, never a vacuous `true`, when the non-idle
 * window is empty. An empty window means "no data to assess". The dashboard
 * tile no longer reads this field: it shows the orchestrator line's actual
 * vs set share from `GET /api/allocation` (ADR-0048 Decision 6). The endpoint
 * is a pass-through:
 * the verdict is computed once in `computeShare`
 * (`src/capacity-floor-classifier.ts`) and flows through
 * `getCapacitySnapshot` → the aggregator untouched.
 */

import { Router } from "express";

import {
  getBuilderHealthScorecard,
  type BuilderHealthDeps,
  type BuilderHealthScorecard,
} from "../aggregators/builder-health.ts";
import { incrScopeViolation } from "../redis/scope-violations.ts";
import { recordDispatchPr } from "../autopilot/dispatch-pr-link.ts";
import {
  BuilderHealthQuerySchema,
  ScopeViolationBodySchema,
  DispatchPrBodySchema,
} from "../schemas/builder-health.ts";
import { isolateAggregator } from "./route-helpers.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";

export interface BuilderHealthRouterDeps {
  /** Override the scorecard aggregator — tests stub the underlying sources. */
  getBuilderHealthScorecard?: (deps?: BuilderHealthDeps) => Promise<BuilderHealthScorecard>;
  /** Override the scope-violation counter writer. */
  incrScopeViolation?: (date: string, by?: number) => Promise<number>;
  /** Override the dispatch->PR link writer. */
  recordDispatchPr?: typeof recordDispatchPr;
}

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

export function createBuilderHealthRouter(deps: BuilderHealthRouterDeps = {}) {
  const router = Router();
  const scorecard = deps.getBuilderHealthScorecard ?? getBuilderHealthScorecard;
  const incrViolation = deps.incrScopeViolation ?? incrScopeViolation;
  const recordPr = deps.recordDispatchPr ?? recordDispatchPr;

  // GET /builder-health — the full scorecard.
  router.get("/builder-health", async (req, res) => {
    const parsed = BuilderHealthQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        code: "schema-validation-failed",
        issues: parsed.error.issues,
      });
    }
    // The aggregator never throws by contract; the isolateAggregator seam is
    // belt-and-braces (route-helpers.ts, #909) — the 500 envelope + pino
    // `err`-field log live there once (ADR-0027 eighth sweep).
    return isolateAggregator(res, "builder-health", () =>
      scorecard({
        prWindow: parsed.data.prWindow,
        windowDays: parsed.data.windowDays,
      }),
    );
  });

  // POST /builder-health/scope-violation — CI scope-check gate writer.
  router.post("/builder-health/scope-violation", async (req, res) => {
    const parsed = ScopeViolationBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        code: "schema-validation-failed",
        issues: parsed.error.issues,
      });
    }
    return isolateAggregator(res, "builder-health/scope-violation", async () => {
      const date = parsed.data.date ?? utcToday();
      const total = await incrViolation(date, parsed.data.count ?? 1);
      return { ok: true, date, total };
    });
  });

  // POST /builder-health/dispatch-pr — dispatch->PR link writer.
  router.post("/builder-health/dispatch-pr", async (req, res) => {
    const parsed = DispatchPrBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        code: "schema-validation-failed",
        issues: parsed.error.issues,
      });
    }
    // The Orchestrator default is applied HERE at the HTTP edge (ADR-0048 Decision 9).
    const { repo, ...linkBody } = parsed.data;
    const result = await recordPr(repo ?? resolveGithubRepo(), linkBody);
    if (!result.ok) {
      const status = result.code === "invalid" ? 400 : 500;
      return res.status(status).json({ error: result.detail, code: result.code });
    }
    res.json({ ok: true, prNumber: result.prNumber, openedAtMs: result.openedAtMs });
  });

  return router;
}
