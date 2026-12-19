/**
 * Autopilot operator-control-flag routes — emergency-brake, pause, class pause.
 *
 *   GET/POST /autopilot/emergency-brake — operator-only merge brake (#744)
 *   GET/POST /autopilot/paused          — operator-only durable pause (#988)
 *   GET/POST /autopilot/class-pause/:class — operator-only pause of one class (#5936);
 *                                           `?target=<id>` scopes it to one Target (#6067)
 *   GET/POST /autopilot/target-pause/:targetId — operator-only pause of one Target (#6067)
 *
 * Split out of the combined `autopilot.ts` router (#2034). These flags are
 * the stable, operator-only control surface; they touch their own Redis
 * accessors (`src/redis/emergency-brake.ts`, `src/redis/autopilot-pause.ts`,
 * `src/redis/autopilot-class-pause.ts`)
 * directly — distinct from the lifecycle domain Module — and POST /paused emits
 * a best-effort notification on the event bus.
 *
 * This router IS the sole write path for every flag here. The autopilot
 * (decide.py / the Turn Snapshot / pace-gate.sh) only READS them; there is no
 * engage/disengage *action type*, so the autopilot has no structural way to set
 * or clear any of them.
 */

import { Router } from "express";
import { STREAMS } from "../event-bus-stream-keys.ts";
import {
  EmergencyBrakeBodySchema,
  AutopilotPauseBodySchema,
  ClassPauseBodySchema,
  ClassPauseTargetQuerySchema,
  TargetPauseBodySchema,
  TargetPauseIdSchema,
  isPausableClass,
  PAUSABLE_CLASSES,
} from "../autopilot/control-schemas.ts";
import { lookupTarget } from "../target-registry.ts";
import {
  getEmergencyBrake,
  setEmergencyBrake,
  clearEmergencyBrake,
} from "../redis/emergency-brake.ts";
import {
  getAutopilotPaused,
  setAutopilotPaused,
  clearAutopilotPaused,
} from "../redis/autopilot-pause.ts";
import {
  getClassPause,
  setClassPause,
  clearClassPause,
} from "../redis/autopilot-class-pause.ts";
import { getTargetPause, setTargetPause, clearTargetPause } from "../redis/target-pause.ts";
import type { PublishableBus } from "../event-bus-seams.ts";
import { logger } from "../logger.ts";
import { isolateAggregator } from "./route-helpers.ts";

/**
 * @param eventBus - optional; when provided, pause/resume emit a
 *   `hydra:notifications` event (issue #988 AC#5). The router stays usable
 *   without it (tests construct it bare) — a missing bus degrades to a no-op
 *   publish, never a throw.
 */
export function createAutopilotControlRouter(eventBus?: PublishableBus) {
  const router = Router();

  // Best-effort bus publish — never throws into a route handler. AC#5 wants a
  // pause/resume event, but the flag write is the source of truth; a publish
  // failure (or absent bus in a test) must not fail the operator's POST.
  async function publishPauseEvent(type: string, payload: unknown): Promise<void> {
    if (!eventBus || typeof eventBus.publish !== "function") return;
    try {
      await eventBus.publish(STREAMS.NOTIFICATIONS, {
        type,
        source: "autopilot-pause",
        payload,
      });
    } catch (err: any) {
      logger.error({ type, err }, "[autopilot] pause event publish failed");
    }
  }

  // -------------------------------------------------------------------------
  // Emergency brake (issue #744) — the operator-only emergency brake.
  //
  // Pulling the brake pauses ALL auto-merge regardless of tier/depth and routes
  // open PRs to /hydra-review; releasing it resumes ADR-0015 depth-gated merge.
  // -------------------------------------------------------------------------

  // GET /autopilot/emergency-brake — read current brake state.
  router.get("/autopilot/emergency-brake", async (_req, res) =>
    // Issue #909 / ADR-0027 eighth sweep: the 500 envelope + pino `err`-field
    // log live in the isolateAggregator seam (route-helpers.ts) once.
    isolateAggregator(res, "autopilot/emergency-brake", () => getEmergencyBrake()),
  );

  // POST /autopilot/emergency-brake — engage/disengage. Operator-only.
  router.post("/autopilot/emergency-brake", async (req, res) => {
    const parsed = EmergencyBrakeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: parsed.error.issues });
    }
    return isolateAggregator(res, "autopilot/emergency-brake", async () => {
      if (parsed.data.engaged) {
        return setEmergencyBrake(parsed.data.engagedBy ?? "operator");
      }
      await clearEmergencyBrake();
      return { engaged: false };
    });
  });

  // -------------------------------------------------------------------------
  // Autopilot pause (issue #988) — the operator-only durable autopilot pause.
  //
  // Setting it pauses launch+dispatch with a DRAIN (in-flight subagents finish
  // their atomic unit); clearing it resumes. INDEPENDENT of the emergency-brake
  // (merge-only) — the two flags compose.
  // -------------------------------------------------------------------------

  // GET /autopilot/paused — read current pause state.
  router.get("/autopilot/paused", async (_req, res) =>
    isolateAggregator(res, "autopilot/paused", () => getAutopilotPaused()),
  );

  // POST /autopilot/paused — pause/resume. Operator-only.
  router.post("/autopilot/paused", async (req, res) => {
    const parsed = AutopilotPauseBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: parsed.error.issues });
    }
    return isolateAggregator(res, "autopilot/paused", async () => {
      if (parsed.data.paused) {
        const state = await setAutopilotPaused();
        await publishPauseEvent("autopilot-paused", { paused: true, since: state.since });
        return state;
      }
      await clearAutopilotPaused();
      await publishPauseEvent("autopilot-resumed", { paused: false });
      return { paused: false };
    });
  });

  // -------------------------------------------------------------------------
  // Class pause (issue #5936) — stops NEW dispatches of one class; in-flight
  // subagents and their open PRs are left as they are.
  // -------------------------------------------------------------------------

  const notPausable = { code: "class-not-pausable", pausable: PAUSABLE_CLASSES };

  // GET /autopilot/class-pause/:class — read one class's pause state.
  router.get("/autopilot/class-pause/:class", async (req, res) => {
    const cls = String(req.params.class);
    if (!isPausableClass(cls)) return res.status(400).json(notPausable);
    const query = ClassPauseTargetQuerySchema.safeParse(req.query ?? {});
    if (!query.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: query.error.issues });
    }
    return isolateAggregator(res, "autopilot/class-pause", () => getClassPause(cls, query.data.target));
  });

  // POST /autopilot/class-pause/:class — pause/resume one class. Operator-only.
  router.post("/autopilot/class-pause/:class", async (req, res) => {
    const cls = String(req.params.class);
    if (!isPausableClass(cls)) return res.status(400).json(notPausable);
    const parsed = ClassPauseBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: parsed.error.issues });
    }
    const query = ClassPauseTargetQuerySchema.safeParse(req.query ?? {});
    if (!query.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: query.error.issues });
    }
    const targetId = query.data.target;
    return isolateAggregator(res, "autopilot/class-pause", async () => {
      if (parsed.data.paused) return setClassPause(cls, parsed.data.reason, targetId);
      await clearClassPause(cls, targetId);
      return { paused: false };
    });
  });

  // -------------------------------------------------------------------------
  // Target pause (issue #6067, ADR-0048 D1) — stops NEW dispatches for ONE
  // Target (a drain: its in-flight subagents finish); every other Target and
  // the orchestrator classes keep running. The autopilot never writes it.
  // -------------------------------------------------------------------------

  // GET /autopilot/target-pause/:targetId — read one Target's pause state.
  router.get("/autopilot/target-pause/:targetId", async (req, res) => {
    const id = TargetPauseIdSchema.safeParse(String(req.params.targetId));
    if (!id.success) return res.status(400).json({ code: "schema-validation-failed", issues: id.error.issues });
    return isolateAggregator(res, "autopilot/target-pause", () => getTargetPause(id.data));
  });

  // POST /autopilot/target-pause/:targetId — pause/resume one Target. Operator-only.
  // Pausing needs a non-retired registry entry; clearing is accepted for any
  // well-formed id so a pause can always be lifted.
  router.post("/autopilot/target-pause/:targetId", async (req, res) => {
    const id = TargetPauseIdSchema.safeParse(String(req.params.targetId));
    if (!id.success) return res.status(400).json({ code: "schema-validation-failed", issues: id.error.issues });
    const parsed = TargetPauseBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ code: "schema-validation-failed", issues: parsed.error.issues });
    }
    if (parsed.data.paused) {
      const known = lookupTarget(id.data);
      if (known.ok === false) return res.status(400).json({ code: known.code, errors: known.errors });
    }
    return isolateAggregator(res, "autopilot/target-pause", async () => {
      if (parsed.data.paused) return setTargetPause(id.data, parsed.data.reason);
      await clearTargetPause(id.data);
      return { paused: false };
    });
  });

  return router;
}
