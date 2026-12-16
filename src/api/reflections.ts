import { Router } from "express";
import { loadReflectionsForAnchor } from "../reflections/index.ts";
import { ReflectionsQuerySchema } from "../schemas/reflections.ts";
import { aggregatorRoute } from "./route-helpers.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";

/**
 * Reflections route.
 *
 * Extracted from api/misc.ts as part of issue #268. Reflections are the
 * episodic learning surface (`hydra:reflections:{anchor}`). The calibration
 * proxies (`GET /calibration/outcomes`, `POST /calibration/outcomes/sync`)
 * were retired under ADR-0024 §3 (issue #4638): zero callers.
 */
export function createReflectionsRouter() {
  const router = Router();

  // GET /reflections?anchor=&files= — per-anchor episodic reflections.
  //
  // Composes the SAME per-anchor + by-file reflection narrative that
  // `getContext()` assembles for a planner/dispatch prompt, by delegating the
  // two-axis composition to the reflections-domain coordinator
  // (`loadReflectionsForAnchor`, issue #2232). This is the LIVE injection path (issue
  // #841): the dispatch skills (`hydra-dev`, `hydra-target-build`) fetch this
  // at planning time — where they already call `GET /api/tier` — and weave
  // `formatted` into the implementation prompt, so a RETRY of a prior-failure
  // anchor demonstrably receives its own reflection narrative (the #193
  // retry-correctness invariant, now on a live path instead of the in-process
  // assembly path that used to carry it — retired with the codex control loop,
  // issue #1128).
  //
  // The narrative travels skill -> API at planning time and never through
  // `decide.py` (whose dispatch JSON stays `{anchor, score}`), keeping the L2
  // decision JSON lean.
  //
  // Optional `?files=<csv>` supplies scope files for the by-file fan-out
  // (issue #326) — anchors that touched the same file(s). When omitted, file
  // paths are extracted from the anchor reference.
  //
  // Issue #1454: `anchor` is now REQUIRED. The legacy no-anchor "mode 1"
  // returned the dead global reflection buffer (`getAllReflections`), which
  // was deleted with the buffer subsystem. An absent/blank `anchor` is a 400
  // schema-validation failure, not a fallback to the buffer.
  //
  // Response: { anchor, formatted, count, blocks: [{source, count}, ...] }
  // A miss (no prior reflections) returns `formatted: ""`, `count: 0` so the
  // skill can graceful-degrade to a no-op injection.
  //
  // Issue #1863: the validate-or-400 (`anchor` required, #1454) and the
  // never-throw-500 isolation are now folded into the `aggregatorRoute` seam
  // (route-helpers.ts, #909) — the `schema-validation-failed` envelope and the
  // 500 log string live there once, and this route shrinks to "this schema,
  // this aggregator, this body". Behaviour is identical: a bad/blank `anchor`
  // 400s via the schema, a thrown reflection read 500s with a `[api/reflections]`
  // log.
  router.get(
    "/reflections",
    aggregatorRoute(ReflectionsQuerySchema, "api/reflections", async (data) => {
      const anchor = data.anchor;
      const filesParam = data.files ?? "";
      const scopeFiles = filesParam
        ? filesParam.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      // The coordinator owns the two-axis composition (file extraction,
      // parallel per-anchor + by-file reads, content `\n\n`-join, count sum).
      // The per-axis blocks it surfaces feed the attributed `blocks` list.
      // The Orchestrator default is applied HERE at the HTTP edge (ADR-0048 Decision 9).
      const { combined, perAnchor, byFile } = await loadReflectionsForAnchor(
        data.repo ?? resolveGithubRepo(),
        anchor,
        { scopeFiles },
      );

      return {
        anchor,
        formatted: combined.content,
        count: combined.count,
        blocks: [
          { source: "per-anchor-reflections", count: perAnchor.count },
          { source: "by-file-reflections", count: byFile.count },
        ],
      };
    }),
  );

  return router;
}
