// Health Wire-Projection Module (issue #2039)
//
// The data-OUT leg of the Health Snapshot pipeline, lifted out of
// `src/health/diagnostics.ts` so the data-IN pipeline (`parseProbes`:
// `ProbeInputs` → `HealthSnapshot`) is independently testable without importing
// the wire projection or its `HealthDeepResponse` type. `parseProbes` (data-in)
// and `projectHealthDeepResponse` (data-out) have opposite data-flow directions;
// #2039 splits them along that internal boundary, mirroring the prior
// `rules.ts` / `diagnostics.ts` (issue #1867) and
// `eligibility.ts` / `usage-tracker.ts` extractions.
//
// Seam discipline (issue #840/#1771): the canonical type vocabulary
// (`HealthSnapshot`, `ProbeInputs`, `ServiceProbe`, `HealthAssessment`,
// `HealthDiagnostic`) stays in exactly ONE module — `diagnostics.ts`,
// the pure parse seam. This module **type-imports** that vocabulary (erased at
// compile time, zero runtime coupling) and does NOT redeclare or fork any shape.
// The dependency direction stays acyclic: the parse module imports nothing from
// here; this module type-only-imports the parse module's vocabulary plus the
// `fmtUp` uptime humanizer from `rules.ts`. No new value-import edge is
// created back into the I/O layer (`src/api/`).
//
// The single value-consumer is `src/api/health.ts`, which imports
// `projectHealthDeepResponse` from here while continuing to import
// `parseProbes`/`assessHealth`/`parseRedisInfoSnapshot` from
// `diagnostics.ts`.
import { fmtUp } from "./rules.ts";
// Issue #3230: the type vocabulary now lives in the zero-logic leaf `types.ts`;
// this projection module type-imports it directly (erased at compile time, zero
// runtime coupling) instead of from the 551-line parse seam.
import type {
  HealthSnapshot,
  HealthAssessment,
  HealthDiagnostic,
  ServiceProbe,
} from "./types.ts";

// ---- projectHealthDeepResponse — the pure wire-projection ----------------
//
// Issue #1513: the third leg of the Snapshot pipeline, lifted out of the inline
// `res.json({...})` block in the `GET /health/deep` route handler. #840 already
// pulled the parse (`parseProbes`) and assessment (`assessHealth`) halves behind
// the pure seam; the wire projection was still inline and only reachable via
// Express supertest. This maps a HealthSnapshot + HealthAssessment (already
// typed) into the documented `/health/deep` wire envelope — byte-identically —
// so the field names and settled-index subscripts (`ovSearchTrend` not
// `ovSeachTrend`, settled[17] vs [18]) are unit-testable without standing up
// Redis/OpenViking.
//
// Issue #2039: relocated from diagnostics.ts to this dedicated
// wire-projection module, but otherwise unchanged — the body is moved verbatim.
//
// The handler keeps ONLY the I/O fan-out and the `activeCycle` derivation from
// settled[3] (a vestigial HTTP-layer concern, out of scope per #1513); the
// already-built `activeCycle` object and `checkedAt` ISO string are passed in.
//
// `settled` is taken ONLY for indices 17/18 (ovSearchTrend/knowledgeContext),
// which `parseProbes` stops short of (it ends at index 16, the brake). A rejected
// settle coalesces to null — surfaced as absent trend data, never a 500 — exactly
// as the inline #1440 lines did.

/** The wire shape of the `/health/deep` response envelope. */
export interface HealthDeepResponse {
  status: HealthAssessment["status"];
  summary: string;
  checkedAt: string;
  // Issue #2278: a top-level visibility flag — `true` when a soft-failing probe
  // is down. It does NOT change the HTTP status code (the route always answers
  // 200; `degraded` is the operator's at-a-glance "something is soft-down"
  // signal). Distinct from `status`, which is the rule-derived severity fold
  // (healthy/degraded/unhealthy/critical). Its only historical source — the
  // Tailnet Ollama VLM host liveness probe — was retired at the VLM cutover
  // (issue #3544), so the field is currently always `false`; it is retained on
  // the wire so a future soft-down probe can flip it without an envelope change.
  degraded: boolean;
  services: {
    orchestrator: { status: string; uptime: number; uptimeHuman: string; cycle: string };
    redis: {
      status: string;
      memoryHuman: string | null;
      connectedClients: number | null;
      uptimeSeconds: number | null;
    };
    scheduler: {
      status: string;
      intervalHuman: string | undefined;
      cyclesRun: number | undefined;
      cyclesMerged: number;
      cyclesFailed: number;
      mergeRate: number;
      consecutiveErrors: number;
      lastError: string | null | undefined;
      lastTickAt: string | null | undefined;
    };
  };
  activeCycle: unknown;
  // Issue #3459: pipeline.queueDepth + pipeline.backlogCounts removed — they were
  // always 0/empty after ADR-0031 retired the Redis backlog subsystem. A future
  // GitHub-board probe can add githubBoardCounts when that substrate is stable.
  pipeline: {
    recentMetrics: {
      cycleCount: number;
      mergeRate: number;
      failedRate: number;
      noTaskRate: number;
      revertRate: number;
      avgDurationMs: number;
      avgDurationHuman: string;
    };
    emergencyBrake: HealthSnapshot["emergencyBrake"];
  };
  infrastructure: {
    disk: HealthSnapshot["disk"];
    memory: HealthSnapshot["mem"];
    systemd: { orchestrator: string; watchdog: string; targetWeb: string; targetWebByTarget: Record<string, string> };
  };
  intelligence: {
    patterns: HealthSnapshot["patterns"];
    reflections: number;
    // Issue #2492: the reflection-deposit-health verdict over the recent
    // cycle-metrics window — the projection the (retired, #4638)
    // GET /api/learning/reflection-health served, surfaced here so an operator checking /api/health/deep (the
    // surface the #1912→#2450→#2467→#2492 re-files kept landing on) reads the
    // honest verdict (`all-none-empty-store` = expected, not a bug) inline rather
    // than re-discovering a flat `none` column and re-filing. ALWAYS present (a
    // pure read; `no-data` when the metrics probe rejected). Distinct from the
    // info-only deep-health diagnostic, which fires only on `served-but-bucketed-none`.
    reflectionHealth: HealthSnapshot["reflectionHealth"];
    // Issue #2805: the dark leading-outcome verdicts, ALSO surfaced here so an
    // operator checking /api/health/deep reads the producer identity + metric
    // file path (query) for each dark/stale/live leading outcome inline
    // (satisfying success-criterion 2 — the health-deep event carries the
    // producer identity). Distinct from the warning deep-health diagnostic, which
    // fires only when at least one outcome is dark; this always rides the envelope
    // (empty array when nothing was evaluated).
    darkOutcomes: HealthSnapshot["darkOutcomes"];
  };
  diagnostics: HealthDiagnostic[];
}

export function projectHealthDeepResponse(
  snapshot: HealthSnapshot,
  diagnostics: HealthDiagnostic[],
  status: HealthAssessment["status"],
  summary: string,
  activeCycle: unknown,
  checkedAt: string,
): HealthDeepResponse {
  // Issue #3459: queueDepth + blCounts removed from destructure (no longer on snapshot).
  const { health, sched, patterns, reflCount, reflectionHealth, darkOutcomes, redisInfo, emergencyBrake, disk, mem, recent } = snapshot;
  const { orchestrator: sysdOrch, watchdog: sysdWatch, targetWeb: sysdWeb, targetWebByTarget: sysdWebByTarget } = snapshot.sysd;

  return {
    status, summary, checkedAt,
    // Issue #2278/#3544: the Ollama VLM host probe that once drove this flag was
    // retired at the VLM cutover, so `degraded` is currently always `false`. The
    // field stays on the wire so a future soft-down probe can flip it without an
    // envelope change. Never a 5xx — the route still answers 200.
    degraded: false,
    services: {
      orchestrator: { status: health.status === "ok" ? "running" : health.status, uptime: health.uptime, uptimeHuman: fmtUp(health.uptime), cycle: health.cycle },
      redis: { status: health.redis ? "running" : "failed", memoryHuman: redisInfo?.memoryHuman || null, connectedClients: redisInfo?.connectedClients || null, uptimeSeconds: redisInfo?.uptimeSeconds || null },
      scheduler: { status: sched.running ? "running" : (sched.consecutiveErrors >= 5 ? "failed" : "idle"), intervalHuman: sched.intervalHuman, cyclesRun: sched.cyclesRun, cyclesMerged: sched.cyclesMerged || 0, cyclesFailed: sched.cyclesFailed || 0, mergeRate: sched.mergeRate || 0, consecutiveErrors: sched.consecutiveErrors, lastError: sched.lastError, lastTickAt: sched.lastTickAt },
      // The vikingdb / openviking / embed-backend wire fields were removed with
      // OpenViking — the `svcProbes` map that fed them held only OV services.
    },
    activeCycle,
    // Issue #744: emergency-brake state. (The `killSwitch` boolean went with
    // POST /kill and the `.kill` file — ADR-0024 §3, issue #4638.)
    // Issue #3459: queueDepth + backlogCounts removed from pipeline wire shape.
    // recentMetrics projects only the rate fields the wire contract has
    // always carried — the new raw counts (mergedN/noTaskN/revertN) on the
    // snapshot's `recent` are for rule guards, not the HTTP envelope.
    pipeline: { recentMetrics: { cycleCount: recent.cycleCount, mergeRate: recent.mergeRate, failedRate: recent.failedRate, noTaskRate: recent.noTaskRate, revertRate: recent.revertRate, avgDurationMs: recent.avgDurationMs, avgDurationHuman: recent.avgDurationHuman }, emergencyBrake },
    infrastructure: { disk, memory: mem, systemd: { orchestrator: sysdOrch, watchdog: sysdWatch, targetWeb: sysdWeb, targetWebByTarget: sysdWebByTarget } },
    // Issue #1440's three OV-quality fields (`ovSearch` live probe,
    // `ovSearchTrend` 24h rollup, `knowledgeContext` 7d availability) were
    // removed from the envelope with OpenViking.
    intelligence: { patterns, reflections: reflCount, reflectionHealth, darkOutcomes },
    diagnostics,
  };
}
