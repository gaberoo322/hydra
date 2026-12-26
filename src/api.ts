import express from "express";
import * as Sentry from "@sentry/node";
import { resolve } from "node:path";

import { createCyclesRouter } from "./api/cycles.ts";
import { createHealthRouter } from "./api/health.ts";
import { createRecommendationsRouter } from "./api/recommendations.ts";
import { createDesignConceptsRouter } from "./api/design-concepts.ts";
import { createSchedulerRouter } from "./api/scheduler.ts";
import { createMaintenanceRouter } from "./api/maintenance.ts";
import { createMetricsRouter } from "./api/metrics.ts";
import { createMetricsCostRouter } from "./api/metrics-cost.ts";
import { createMetricsTokensRouter } from "./api/metrics-tokens.ts";
import { createTierRouter } from "./api/tier.ts";
import { createOperatorChannelRouter } from "./api/operator-channel.ts";
import { createArchitectureRouter } from "./api/architecture.ts";
import { createOutcomesRouter } from "./api/outcomes.ts";
import { createAttributionRouter } from "./api/attribution.ts";
import { createHoldbackRouter } from "./api/holdback.ts";
import { createGoalsRouter } from "./api/goals.ts";
import { createEventsRouter } from "./api/events.ts";
import { createConfigRouter } from "./api/config.ts";
import { createAlertsRouter } from "./api/alerts.ts";
import { createReflectionsRouter } from "./api/reflections.ts";
import { createMergeLockRouter } from "./api/merge-lock.ts";
import { createLearningRouter } from "./api/learning.ts";
import { createPatternMemoryRouter } from "./api/pattern-memory.ts";
import { createAutopilotLifecycleRouter } from "./api/autopilot-lifecycle.ts";
import { createAutopilotRunsRouter } from "./api/autopilot-runs.ts";
import { createAutopilotLogRouter } from "./api/autopilot-log.ts";
import { createAutopilotControlRouter } from "./api/autopilot-control.ts";
import { createScoutRouter } from "./api/scout.ts";
import { createUsageRouter } from "./api/usage.ts";
import { createAutopilotIdleRouter } from "./api/autopilot-idle.ts";
import { createAutopilotBoardRouter } from "./api/autopilot-board.ts";
import { createAutopilotSlotEventsRouter } from "./api/autopilot-slot-events.ts";
import { createAutopilotClassStatsRouter } from "./api/class-stats.ts";
import { createAutopilotClassStateRouter } from "./api/class-state.ts";
import { createTaxonomyRouter } from "./api/taxonomy.ts";
import { createTodayPageRouter } from "./api/today-page.ts";
import { createAttentionRouter } from "./api/attention.ts";
import { createNowPageRouter } from "./api/now-page.ts";
import { createNowRecommendationsRouter } from "./api/now-recommendations.ts";
import { createOutcomesPageRouter } from "./api/outcomes-page.ts";
import { createExplorePageRouter } from "./api/explore-page.ts";
import { createDispatchesRouter } from "./api/dispatches.ts";
import { createBuilderHealthRouter } from "./api/builder-health.ts";
import { createReviewRetroRouter } from "./api/review-retro.ts";
import { createVersionsRouter } from "./api/versions.ts";
import { createTargetsRouter } from "./api/targets.ts";
import { createOperatorActionsRouter } from "./api/operator-actions.ts";
import { createOtelRouter, otelKeyGuard } from "./api/otel.ts";
import { createAllocationRouter } from "./api/allocation.ts";
import type { EventBus } from "./event-bus.ts";

const HYDRA_ROOT = process.env.HYDRA_ROOT || resolve(process.env.HOME, "hydra");

// `eventBus` is the concrete in-process bus (src/event-bus.ts), constructed in
// src/index.ts. It structurally satisfies every router seam in
// src/event-bus-seams.ts (PingableBus / PublishableBus / EventReaderBus),
// so the typed mount points below need no cast. The routers that never touch
// the bus (research, cycles, alerts, tier, digest, operational, …) take no
// parameter.
// Parses HYDRA_CORS_ALLOWED_ORIGINS (comma-separated, exact-match origins)
// into a list. Empty/unset -> empty allowlist (issue #4047). Exported for
// direct unit coverage of the parsing rule (whitespace, blank entries).
function parseAllowedOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function createApi(eventBus: EventBus) {
  const app = express();
  // OTLP trace export batches (up to 512 spans) exceed the 100kb default
  // (issue #5177). Path-scoped and mounted BEFORE the global parser:
  // body-parser skips an already-parsed body, so no other route's limit changes.
  // The key guard runs first so unauthenticated callers never get a body parsed.
  app.use("/api/otel", otelKeyGuard, express.json({ limit: "4mb" }));
  // POST /api/tier carries a whole PR's changed-path list (issue #6248), well
  // past the 100kb default for a very large PR; same path-scoped precedent.
  app.use("/api/tier", express.json({ limit: "1mb" }));
  app.use(express.json());

  // CORS — exact-match allowlist (issue #4047, split from #4000). The
  // production dashboard is served same-origin (dashboard/dist under this
  // same Express app) and local dev proxies through Vite, so neither
  // legitimate caller ever consults CORS — the default allowlist is
  // therefore empty. Reflecting any Origin back (the prior behavior) is
  // equivalent to `*` while also defeating the `*`-plus-credentials browser
  // guard, and this API is public + unauthenticated (ADR-0005 tracks the
  // Cloudflare Access fix separately in #4000; that fixes the tunnel, not
  // localhost). Only an EXACT match against HYDRA_CORS_ALLOWED_ORIGINS
  // (comma-separated) gets the header echoed back; anything else — including
  // a subdomain/suffix near-miss — gets no Access-Control-Allow-Origin at
  // all (never `null`, never `*`).
  const allowedOrigins = parseAllowedOrigins(process.env.HYDRA_CORS_ALLOWED_ORIGINS);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // All API routes go on a Router, mounted at "/api".
  const api = express.Router();
  app.use("/api", api);

  // Mount domain sub-routers
  api.use(createCyclesRouter());
  // The grounding read surface (GET /grounding/latest, issue #3190) was
  // retired under ADR-0024 §3 (issue #4638): zero callers.
  api.use(createHealthRouter(eventBus));
  // Operator-action-items surface (issue #1322) — extracted out of the health
  // router; mounts prefix-less so /api/recommendations stays byte-identical.
  api.use(createRecommendationsRouter());
  api.use(createDesignConceptsRouter());
  api.use(createSchedulerRouter(eventBus));
  // Maintenance — hourly housekeeping endpoint (issue #723, scheduler fold PR-3/4).
  api.use(createMaintenanceRouter(eventBus));
  api.use(createMetricsRouter());
  // Cost-accounting read seam (issue #3495) — split out of the metrics read
  // router; mounts prefix-less at the same /api base so the five cost reads
  // (GET /metrics/cost, /metrics/cost-by-class, /metrics/cost-per-merged-pr,
  // /metrics/cost-efficiency, /metrics/cost-by-outcome) resolve byte-identically.
  api.use(createMetricsCostRouter());
  // Token-recording write seam (issue #3322) — split out of the metrics read
  // router; mounts prefix-less at the same /api base so POST /metrics/tokens
  // resolves byte-identically.
  api.use(createMetricsTokensRouter());
  api.use(createArchitectureRouter(eventBus));
  // Routes split out of misc.ts per issue #268 — each owns one domain.
  api.use(createGoalsRouter());
  api.use(createEventsRouter(eventBus));
  api.use(createConfigRouter());
  api.use(createAlertsRouter());
  api.use(createReflectionsRouter());
  api.use(createMergeLockRouter());
  api.use(createLearningRouter());
  // Issue #3006 split the learning router by concern: the read-side
  // pattern-memory diagnostics moved into createPatternMemoryRouter. The
  // plan-time knowledge fetch (GET /api/learning/knowledge) went to the
  // Knowledge-Base router, which was removed with OpenViking — src/api.ts
  // stays a thin mount point.
  api.use(createPatternMemoryRouter());
  // Autopilot HTTP surface — split by domain concern (#2034) into four focused
  // sub-routers, each a thin adapter over its own domain Module: lifecycle
  // WRITES (run/turn/cycle), run-projection READS, log/journal serving, and
  // operator control flags. The HTTP URL surface is unchanged.
  api.use(createAutopilotLifecycleRouter());
  api.use(createAutopilotRunsRouter());
  api.use(createAutopilotLogRouter());
  api.use(createAutopilotControlRouter(eventBus));
  api.use(createScoutRouter());
  api.use(createUsageRouter(eventBus));
  // Idle-diagnostics (issue #889, now-console-2) — *why* the Pace Gate isn't
  // launching a run right now: the data behind an IDLE verdict on the Console.
  api.use(createAutopilotIdleRouter());
  // Board-state projection (issue #934) — the orchestrator issue-board counts
  // + stale lists the autopilot Phase-1 collector consumes, served on top of
  // the GitHub-Read seam so the Turn Snapshot stops re-spelling the repo handle,
  // the --json field set, and the label vocabulary in bash.
  api.use(createAutopilotBoardRouter());
  // Slot-events plain-XREAD read surface (issue #4510) — the Turn Snapshot's
  // collect_slot_events reads this instead of shelling `docker exec
  // hydra-redis-1 redis-cli XREAD` through a hand-rolled Python regex parser.
  // Plain XREAD (never XREADGROUP): no consumer-group state, so it cannot
  // collide with the now-pixel bridge's own group on the same stream.
  api.use(createAutopilotSlotEventsRouter(eventBus));
  // Per-class yield scoreboard + shadow-mode dampener (issue #2943) — the
  // class-appropriate yield metric + the cadence multiplier decide.py WOULD
  // apply in a future live mode. Read-only; the Turn Snapshot injects it into
  // state.class_stats and decide.py logs the shadow verdict (actuates nothing).
  api.use(createAutopilotClassStatsRouter());
  // Class-state panel backend (issue #4635, ADR-0034 §9.2) — per-class
  // last-fired + cooldown remaining + latest verdict/freshness + slot
  // occupant + starved/dead, with a header of the global gates. Read-only;
  // every failed source degrades to null/'unknown' named in header.degraded
  // so the surface is always truthful about what it does not know.
  api.use(createAutopilotClassStateRouter());
  // Dispatch-class taxonomy (issue #2524) — the autopilot class alphabet
  // (pipeline slots, signal classes, per-signal cooldowns) served read-only on
  // top of the typed `src/taxonomy/classes.ts` views so the dashboard fetches
  // the alphabet instead of hard-coding three diverging copies of it.
  api.use(createTaxonomyRouter());
  // Subagent-dispatch capture (issue #692) — SessionStart hook write surface.
  api.use(createDispatchesRouter());
  // Builder-Health Scorecard (issue #732) — orchestrator self-improvement
  // made observable: the builder-side counterpart to the Outcomes surface.
  api.use(createBuilderHealthRouter());
  // Review-findings retro signal (issue #5271) — Redis-only `review_retro_due`.
  api.use(createReviewRetroRouter());
  // Dashboard pages (PRD #615). After the slice-6 atomic swap (#621) the
  // routes are mounted at their final names; the historical `/api/v2/*`
  // incremental-delivery prefix is gone.
  api.use(createTodayPageRouter());
  // Attention feed (issue #4007, ADR-0034 §4) — the Today page's
  // threshold-crossing "what needs me" surface. Sibling top-level router,
  // deliberately not widened into today-page.ts.
  api.use(createAttentionRouter());
  // Now page — slice 3 (issue #618).
  api.use(createNowPageRouter());
  // Now page recommendation write-path — extracted from now-page (#1323).
  api.use(createNowRecommendationsRouter());
  // Slice 4 (issue #619) — Outcomes page: 4 weekly-trend endpoints.
  api.use(createOutcomesPageRouter());
  // Explore tabbed hub — slice 5 (issue #620).
  api.use(createExplorePageRouter());
  // Domain homes for the orphan-operational routes that lived in the retired
  // src/api/misc.ts (issue #2183): tier classification next to
  // src/tier-classifier.ts. The former digest triggers (/digest/send,
  // /digest/heartbeat) were replaced by the Operator Channel's single
  // send-brief-now route (ADR-0045 Decision 7, issue #5047). The emergency-stop
  // `POST /kill` (src/api/operational.ts) and `POST /research/start`
  // (src/api/research.ts) were retired under ADR-0024 §3 (issue #4638) — the
  // kill file stopped nothing; the emergency brake is the real stop.
  api.use(createTierRouter());
  api.use(createOperatorChannelRouter());
  // /api/checklist sub-router retired in slice 6 of the dashboard
  // simplification (issue #621). Only the deleted Checklist page consumed it.
  api.use(createOutcomesRouter());
  // Attribution view (issue #2631, epic #2628) — read-only GET /api/attribution
  // surfacing per-metric ranked producer-class marginal effects β_c from the
  // #2630 estimator over the #2629 ledger. No eventBus: the view emits nothing.
  api.use(createAttributionRouter());
  // Outcome Holdback producer (issue #786, ADR-0004 step 4) — the post-merge
  // regression-check write surface that finally feeds digest.ts's orphaned
  // holdback.* consumer. Needs eventBus to emit on hydra:notifications.
  api.use(createHoldbackRouter(eventBus));
  // Versions read surface (issue #3680, epic #3676) — joins the deploy-stamped
  // semver tags (#3677) with the per-PR .changelog/ fragments (#3678) into
  // per-repository release notes for the #3681 dashboard panel. Pure read, no
  // eventBus, no query schema.
  api.use(createVersionsRouter());
  // Targets directory (issue #6076, ADR-0048 Decision 6) — the read-only
  // registry projection the dashboard selector and PR-link resolver use.
  api.use(createTargetsRouter());
  // Operator-action registry read surface (issue #4620, ADR-0034 §8.2, epic
  // #4619 slice 1) — the typed recommended+alternatives per attention-feed
  // admission line. Pure read of the import-validated registry; no eventBus.
  api.use(createOperatorActionsRouter());
  // OTLP logs ingest (issue #6058, epic #6055) — per-request usage ledger
  // from Claude Code api_request log events. Fail-closed on
  // HYDRA_OTEL_INGEST_KEY.
  api.use(createOtelRouter());
  // Allocation (issue #6065, epic #6055, ADR-0048 Decisions 5-6) — the one deficit
  // object and the per-turn active-line write route. No eventBus.
  api.use(createAllocationRouter());

  // Sentry error handler — must be after all routes, before other error handlers
  Sentry.setupExpressErrorHandler(app);

  // Serve dashboard — static files first, then SPA fallback for client routes
  const DASHBOARD_DIR = resolve(HYDRA_ROOT, "dashboard", "dist");
  const DASHBOARD_INDEX = resolve(DASHBOARD_DIR, "index.html");
  app.use(express.static(DASHBOARD_DIR));

  // SPA fallback — only for browser navigation (Accept: text/html), not API calls.
  app.use((req, res, next) => {
    const accept = req.headers.accept || "";
    if (req.method === "GET" && accept.includes("text/html")) {
      res.sendFile(DASHBOARD_INDEX, (err) => {
        if (err) res.status(404).send("Dashboard not built. Run: cd dashboard && npm run build");
      });
    } else {
      next();
    }
  });

  return app;
}

export { createApi, parseAllowedOrigins };
