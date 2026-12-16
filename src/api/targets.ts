/**
 * Targets read surface (issue #6076, ADR-0048 Decision 6).
 *
 *   GET /api/targets → { ok, orchestratorRepo, currentTargetId, targets: [{ id, repo, lifecycle }] }
 *
 * The dashboard's one directory of Target identity: the Target selector lists
 * its `active` rows, and every PR/issue link resolves a record's repo through
 * it instead of a hardcoded repo literal.
 *
 * THIN BY DESIGN: an adapter over `loadTargetRegistry()`,
 * `resolveCurrentTarget()` and `resolveGithubRepo()`. It never re-reads
 * `targets.yaml` and never re-implements the single-active rule.
 *
 * NO ZOD SCHEMA, NO QUERY PARAMS, NO eventBus: an input-free GET that emits
 * nothing (the `src/api/versions.ts` precedent).
 *
 * WHITELIST PROJECTION: each row carries exactly `id`, `repo`, `lifecycle`.
 * `workspace`, `worktreeRoot`, `ciRunner` and `webUrl` are never served (host
 * paths on a public, unauthenticated API). Every entry is served, `retired`
 * included, because link resolution must keep working for a retired Target's
 * historical records; only the selector filters to `active`.
 *
 * NEVER-THROW: a registry failure answers HTTP 200
 * `{ ok: false, degraded: true, code, ... targets: [] }` plus one logged error
 * (the `src/api/taxonomy.ts` degraded-at-200 precedent). Callers discriminate
 * on `code`, never the message.
 */

import { Router } from "express";

import { logger } from "../logger.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";
import {
  loadTargetRegistry,
  resolveCurrentTarget,
  type TargetLifecycle,
} from "../target-registry.ts";

export interface TargetRow {
  id: string;
  repo: string;
  lifecycle: TargetLifecycle;
}

export interface TargetsResponse {
  ok: boolean;
  degraded?: true;
  /** Registry failure code, present only when `ok` is false. */
  code?: string;
  orchestratorRepo: string;
  /** The single active Target's id; null when the registry has zero or several. */
  currentTargetId: string | null;
  targets: TargetRow[];
}

/** Injectable registry seams (tests stub them; defaults are the live reader). */
export interface TargetsRouterDeps {
  loadRegistry?: typeof loadTargetRegistry;
  resolveCurrent?: typeof resolveCurrentTarget;
  orchestratorRepo?: () => string;
}

/** Pure projection of the registry into the wire body. Never throws. */
export function buildTargetsResponse(deps: TargetsRouterDeps = {}): TargetsResponse {
  const loadRegistry = deps.loadRegistry ?? loadTargetRegistry;
  const resolveCurrent = deps.resolveCurrent ?? resolveCurrentTarget;
  const orchestratorRepo = (deps.orchestratorRepo ?? resolveGithubRepo)();

  const loaded = loadRegistry();
  if (loaded.ok === false) {
    logger.error(
      { code: loaded.code, errors: loaded.errors },
      "[api/targets] registry unavailable — degraded empty directory",
    );
    return {
      ok: false,
      degraded: true,
      code: loaded.code,
      orchestratorRepo,
      currentTargetId: null,
      targets: [],
    };
  }
  const current = resolveCurrent();
  return {
    ok: true,
    orchestratorRepo,
    currentTargetId: current.ok === true ? current.target.id : null,
    targets: loaded.targets.map((t) => ({ id: t.id, repo: t.repo, lifecycle: t.lifecycle })),
  };
}

export function createTargetsRouter(deps: TargetsRouterDeps = {}) {
  const router = Router();
  router.get("/targets", (_req, res) => {
    try {
      return res.json(buildTargetsResponse(deps));
    } catch (err: any) {
      // Belt-and-braces: the registry readers never throw, but the route must not 500.
      logger.error({ err }, "[api/targets] projection threw — degraded empty directory");
      const body: TargetsResponse = {
        ok: false,
        degraded: true,
        code: "targets-projection-failed",
        orchestratorRepo: resolveGithubRepo(),
        currentTargetId: null,
        targets: [],
      };
      return res.json(body);
    }
  });
  return router;
}
