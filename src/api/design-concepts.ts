/**
 * Design-concept API sub-router (Phase A of #437).
 *
 * Mounted by `src/api.ts`. Endpoints:
 *
 *   GET  /api/design-concepts                       — list (query: scope, limit,
 *                                                     offset, status, view — #4633)
 *   GET  /api/design-concepts/:anchorRef/approve-preconditions
 *                                                   — server-evaluated approve
 *                                                     checklist (#4633)
 *   GET  /api/design-concepts/:anchorRef            — fetch one
 *   POST /api/design-concepts                       — create / overwrite (idempotent on anchorRef)
 *   POST /api/design-concepts/:anchorRef/approve    — mark approved, record approvedBy
 *
 * Phase B audit (issue #464):
 *
 *   GET  /api/design-concepts/exempt-log            — list audit entries (query: limit)
 *   POST /api/design-concepts/exempt-log            — append audit entry (called by GH workflow)
 *
 * Phase A intentionally does NOT mount any gate-side enforcement —
 * `dev_orch` dispatch wiring is Phase B (`scripts/autopilot/decide.py`).
 * This sub-router only exposes the persistence layer + a `gateCheck`
 * read-through so callers can preview gate verdicts ahead of the wire-up.
 */

import { Router, type Request, type Response } from "express";

// Persistence + green-light symbols come from the persistence module; the pure
// gate predicate + domain scope type come from the zero-Redis gate leaf
// (issue #3039 re-extracted them from `design-concept.ts`). Both remain
// re-exported by `design-concept.ts`, so this split is optional — the API layer
// points at the leaf directly to document that the gate check needs no
// persistence dependency. The exempt-log audit type + its parse guard
// (`ExemptLogEntry` / `isExemptLogEntry`) were relocated from this route file
// to their persistence-domain home in `design-concept.ts` (issue #3226).
import {
  saveDesignConcept,
  getDesignConcept,
  pruneDesignConceptIndex,
  approveDesignConcept,
  resolveDesignConceptForQa,
  computeGreenLight,
  isExemptLogEntry,
  type ExemptLogEntry,
  // Exempt-log + daily-snapshot + index-size persistence ops now flow through
  // the domain module (issue #3280) — this route no longer reaches past the
  // domain boundary into `../redis/design-concept.ts`. `design-concept.ts` is
  // now the single import surface for the whole design-concept domain.
  appendExemptLogEntry,
  readRecentExemptLogEntries,
  readDailySnapshots,
  getDesignConceptIndexSize,
  // Issue #4633 — the paginated list + summary projection.
  listLiveDesignConcepts,
  pageConcepts,
  toDesignConceptSummary,
  type DesignConcept,
} from "../design-concept.ts";
import {
  gateCheck,
  contentGateCheck,
  type DesignConceptScope,
} from "../design-concept-gate.ts";
// Body schemas + the read-route query schemas (`ExemptLogQuerySchema` /
// `DesignConceptListQuerySchema`) and their limit constants now all live in the
// DC schemas module (issue #3226) — the route layer is pure HTTP wiring.
import {
  DesignConceptInputSchema,
  DesignConceptApproveBodySchema,
  ExemptLogEntryInputSchema,
  ExemptLogQuerySchema,
  DesignConceptListQuerySchema,
  EXEMPT_LOG_DEFAULT_LIMIT,
} from "../schemas/design-concept.ts";
import { RepoQuerySchema } from "../schemas/common.ts";
import { aggregatorRouteNoQuery } from "./route-helpers.ts";
import { logger } from "../logger.ts";
// Issue #4633 — the approve-preconditions read: the registry's grill-handoff
// approve action is the ONE text source (resolveAction resolves its
// `{number}` template), and the issue-comment read rides the GitHub CLI
// Adapter seam (never a raw child_process).
import { resolveAction } from "../attention.ts";
import { REGISTRY } from "../operator-actions/registry.ts";
import { ghJson } from "../github/gh.ts";
import { resolveGithubRepo } from "../github/issues.ts";
import { resolveCurrentTarget } from "../target-registry.ts";

// ---------------------------------------------------------------------------
// Green-light criterion (issue #736)
// ---------------------------------------------------------------------------
//
// `computeGreenLight` + its policy constants (`GREEN_LIGHT_WINDOW_DAYS`,
// `GREEN_LIGHT_REQUIRED_DAYS`) and the `GreenLightMetrics` type were extracted
// to their domain home `src/design-concept.ts` (issue #1875) so the pure
// function is directly unit-testable and the policy thresholds are importable
// without HTTP overhead. The `GET /design-concepts/snapshots` handler below
// imports `computeGreenLight` from there — the wire behaviour is unchanged.

// ---------------------------------------------------------------------------
// Approve-preconditions (issue #4633, ADR-0034 §8.2/§9.4)
// ---------------------------------------------------------------------------

/** One issue comment as the approve-preconditions read consumes it. */
export type IssueComment = { body: string; createdAt?: string };

/** Injected issue-comment reader — a result object, never a throw. */
export type ReadIssueComments = (
  repo: string,
  number: number,
) => Promise<{ ok: true; comments: IssueComment[] } | { ok: false; error: string }>;

/**
 * Optional seams for {@link createDesignConceptsRouter}. Every field defaults
 * to the production implementation, so `createDesignConceptsRouter()` (the
 * `src/api.ts` mount) is unchanged; tests inject to stay off live gh/Redis.
 */
export type DesignConceptsRouterDeps = {
  /** Issue-comment read for the handoff-hash precondition (default: gh). */
  readIssueComments?: ReadIssueComments;
  /** Every live artifact, newest-first (default: the Redis index). */
  listLiveConcepts?: () => Promise<DesignConcept[]>;
  /** Index prune run before a list read (default: `pruneDesignConceptIndex`). */
  pruneIndex?: () => Promise<unknown>;
  /** Single-artifact read (default: `getDesignConcept`). */
  getConcept?: (repo: string, anchorRef: string) => Promise<DesignConcept | null>;
  /** Clock (default: `Date.now`). */
  now?: () => number;
  /**
   * The registry's approve preconditions (default: the `control:` approve
   * registry entry's). Injected so a test can reorder them or add a check with
   * no evaluator and prove verdicts pair by check id (#5450).
   */
  approvePreconditions?: () => ReadonlyArray<string | { text: string; check: string }>;
};

/** The registry slot whose `alternatives[1]` IS the in-dashboard approve. */
const APPROVE_KEY = "waiting-on-you:ready-for-human";
const APPROVE_VARIANT = "grill-handoff";
/**
 * The typed twin of that approve action (issue #5163): the /work control's
 * registry entry. Its `{text, check}` preconditions are the ONE source of each
 * line's `label` and `check` id on the wire; a registry lockstep test pins its
 * texts to the feed variant's prose lines so the two cannot drift.
 */
const APPROVE_CONTROL_KEY = "control:work/design-concept-approve";

/** Per-issue memo window for the gh comment read (bounds gh under a 60 s poll). */
const COMMENTS_MEMO_MS = 60_000;

/** Default comment reader — `gh issue view N --json comments` via the seam. */
const defaultReadIssueComments: ReadIssueComments = async (repo, number) => {
  const res = await ghJson<{ comments?: Array<{ body?: unknown; createdAt?: unknown }> }>([
    "issue",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "comments",
  ]);
  if (res.ok === false) return { ok: false, error: res.code };
  const raw = Array.isArray(res.data?.comments) ? res.data.comments : [];
  return {
    ok: true,
    comments: raw.map((c) => ({
      body: typeof c?.body === "string" ? c.body : "",
      createdAt: typeof c?.createdAt === "string" ? c.createdAt : undefined,
    })),
  };
};

const HANDOFF_HEADING = /^##\s+hydra-grill handoff\s*$/m;
const HANDOFF_HASH_LINE = /^\s*-\s*artifactHash:\s*`?([0-9a-fA-F]+)`?\s*$/m;

/**
 * The LAST `## hydra-grill handoff` comment's `- artifactHash:` value.
 * `found:false` = no handoff comment at all; `hash:null` = a handoff comment
 * without a parseable hash line. Comments arrive oldest-first from gh.
 */
function lastHandoffHash(comments: IssueComment[]): { found: boolean; hash: string | null } {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i].body ?? "";
    if (!HANDOFF_HEADING.test(body)) continue;
    const m = body.match(HANDOFF_HASH_LINE);
    return { found: true, hash: m ? m[1].toLowerCase() : null };
  }
  return { found: false, hash: null };
}

/** `issue-736` / `736` / `#736` → 736; anything else → null. */
function issueNumberOf(anchorRef: string): number | null {
  const m = /^(?:issue-|#)?(\d+)$/.exec(anchorRef.trim());
  return m ? Number(m[1]) : null;
}

/**
 * Resolve the optional `?repo=` (ADR-0048 Decision 9, #6057) of a request: the
 * validated `owner/name` handle, else the Orchestrator repo — the backward-
 * compatible default lives HERE at the HTTP edge, never below it. A malformed
 * value answers 400 `schema-validation-failed` and returns null.
 */
function repoOfRequest(req: Request, res: Response): string | null {
  const parsed = RepoQuerySchema.safeParse(req.query ?? {});
  if (!parsed.success) {
    res.status(400).json({ code: "schema-validation-failed", issues: parsed.error.issues });
    return null;
  }
  return parsed.data.repo ?? resolveGithubRepo();
}

/**
 * The repo a target-scope artifact belongs to: the single active Target's. Answers
 * 400 with the registry's own code, and returns null, when there is not exactly one.
 */
function currentTargetRepo(res: Response): string | null {
  const current = resolveCurrentTarget();
  if (current.ok === false) {
    res.status(400).json({ code: current.code, errors: current.errors });
    return null;
  }
  return current.target.repo;
}

export function createDesignConceptsRouter(deps: DesignConceptsRouterDeps = {}) {
  const router = Router();
  const readIssueComments = deps.readIssueComments ?? defaultReadIssueComments;
  const listLiveConcepts = deps.listLiveConcepts ?? listLiveDesignConcepts;
  const pruneIndex = deps.pruneIndex ?? pruneDesignConceptIndex;
  const getConcept = deps.getConcept ?? getDesignConcept;
  const now = deps.now ?? Date.now;
  const approvePreconditions =
    deps.approvePreconditions ??
    (() =>
      REGISTRY.find((e) => e.key === APPROVE_CONTROL_KEY && e.variant === undefined)?.recommended
        .preconditions ?? []);
  // In-process, per-router memo of SUCCESSFUL comment reads (a failure is
  // retried on the next poll rather than pinned for a minute).
  const commentsMemo = new Map<string, { at: number; comments: IssueComment[] }>();

  // ---------------------------------------------------------------------------
  // Exempt-log endpoints (issue #464). Declared BEFORE the
  // `/:anchorRef` routes so the literal "exempt-log" path is not
  // captured as an anchorRef param.
  // ---------------------------------------------------------------------------

  /**
   * GET /api/design-concepts/snapshots (issue #628; metric revised in #736)
   *
   * Returns the daily-snapshot HASH as `{ snapshots: [{date, count}, ...],
   * consecutiveGreenDays, greenDaysInWindow, windowDays, requiredGreenDays,
   * indexSizeNow, greenLightReady }`. Snapshots newest-first.
   *
   * `count` is now the per-day *production count* (concepts created that
   * day), not the index `ZCARD` — see issue #736. The green-light
   * criterion that gates Phase C of #437 is **idle-tolerant**: at least
   * `GREEN_LIGHT_REQUIRED_DAYS` of the last `GREEN_LIGHT_WINDOW_DAYS`
   * snapshot days produced a concept. A legitimately-quiet orch day (no
   * pending anchor to grill) is therefore neutral, not streak-breaking.
   * `consecutiveGreenDays` is retained for visibility but no longer gates.
   */
  //
  // Issue #1863: never-throw-500 isolation via the aggregatorRouteNoQuery seam
  // (route-helpers.ts, #909). No query to parse.
  router.get(
    "/design-concepts/snapshots",
    aggregatorRouteNoQuery("api/design-concepts/snapshots", async () => {
      const snapshots = await readDailySnapshots();
      const indexSizeNow = await getDesignConceptIndexSize();
      const metrics = computeGreenLight(snapshots);
      return {
        snapshots,
        ...metrics,
        indexSizeNow,
        // Issue #4634 (design-concept a7e7fedb INV-3): additive as-of for the
        // /builder DesignConceptGreenLight panel's trust seam (ADR-0034 §5).
        generatedAt: new Date().toISOString(),
      };
    }),
  );

  //
  // Issue #1863: never-throw-500 isolation via the aggregatorRouteNoQuery seam
  // (route-helpers.ts, #909). `limit` keeps its soft-parse (default-on-garbage,
  // no 400) inside `produce`.
  router.get(
    "/design-concepts/exempt-log",
    aggregatorRouteNoQuery("api/design-concepts/exempt-log", async (req) => {
      // ADR-0022: read `limit` through the Schemas seam. Default-on-garbage to
      // EXEMPT_LOG_DEFAULT_LIMIT, clamped to EXEMPT_LOG_MAX_LIMIT.
      const limit = ExemptLogQuerySchema.safeParse(req.query).data?.limit ?? EXEMPT_LOG_DEFAULT_LIMIT;

      const rawEntries = await readRecentExemptLogEntries(limit);
      const items: ExemptLogEntry[] = [];
      for (const raw of rawEntries) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (isExemptLogEntry(parsed)) {
            items.push(parsed);
          } else {
            // Surface schema drift without dropping the rest of the log.
            logger.error(
              { raw },
              "[api/design-concepts] exempt-log entry rejected — bad shape",
            );
          }
        } catch (parseErr) {
          logger.error(
            { raw, err: parseErr },
            "[api/design-concepts] exempt-log entry parse failed",
          );
        }
      }
      return { items, count: items.length };
    }),
  );

  router.post("/design-concepts/exempt-log", async (req, res) => {
    try {
      // Zod boundary parse (ADR-0011, slice 1). Replaces the hand-rolled
      // `typeof body.pr === "number"` / falsy-string checks with a
      // structured 400 that downstream clients can pattern-match on.
      const parsed = ExemptLogEntryInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          code: "schema-validation-failed",
          issues: parsed.error.issues,
        });
        return;
      }
      const body = parsed.data;

      // Truncate each reason — the audit log doesn't need full paragraphs.
      // This is a transformation, not a validation, so it stays in the
      // handler rather than the schema.
      const gate_fail_reasons = body.gate_fail_reasons.map((r) =>
        r.length > 500 ? `${r.slice(0, 497)}...` : r,
      );

      const ts = typeof body.ts === "number" ? body.ts : Date.now();

      const entry: ExemptLogEntry = {
        pr: body.pr,
        applier: body.applier,
        ts,
        anchorRef: body.anchorRef,
        gate_fail_reasons,
      };

      // LPUSH so reads return newest-first.
      await appendExemptLogEntry(JSON.stringify(entry));
      res.status(201).json(entry);
    } catch (err: any) {
      logger.error({ err }, "[api/design-concepts] exempt-log write failed");
      res
        .status(500)
        .json({ error: err?.message ?? "exempt-log write failed" });
    }
  });

  //
  // Issue #1863: never-throw-500 isolation via aggregatorRouteNoQuery (#909).
  // `scope`/`limit` keep their soft-parse (collapse-to-default, no 400) inside
  // `produce`.
  router.get(
    "/design-concepts",
    aggregatorRouteNoQuery("api/design-concepts", async (req) => {
      // ADR-0022: read `scope` + `limit` through the Schemas seam. `scope`
      // collapses any non-enum value to undefined; `limit` defaults to 50.
      const parsedQuery = DesignConceptListQuerySchema.safeParse(req.query);
      const scope: DesignConceptScope | undefined = parsedQuery.data?.scope;
      const limit = parsedQuery.data?.limit ?? 50;
      // Issue #4633 (INV-2): offset/status/view through the same schema; a
      // no-param call parses to offset 0 / no status / view "full", so the
      // `items` + `count` it returns are the pre-#4633 list (INV-1) and the
      // new envelope fields are additive.
      const offset = parsedQuery.data?.offset ?? 0;
      const status = parsedQuery.data?.status;
      const view = parsedQuery.data?.view ?? "full";

      // Keep the index consistent on the list route. The prune used to be an
      // implicit side-effect of `listDesignConcepts`; issue #3605 split it out
      // into the explicit `pruneDesignConceptIndex` write, so the read path is
      // now side-effect-free and the "prune-then-list" behavior lives here at
      // the call site where it is visible.
      await pruneIndex();
      // Read every live artifact (TTL-bounded), filter, THEN slice — exact
      // `total` / `nextOffset` (#4633 rejected an index-level offset).
      const page = pageConcepts(await listLiveConcepts(), { scope, status, limit, offset });
      const nowMs = now();
      const items =
        view === "summary"
          ? page.items.map((dc) => toDesignConceptSummary(dc, nowMs))
          : page.items;
      return {
        items,
        count: items.length,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        nextOffset: page.nextOffset,
        generatedAt: new Date(nowMs).toISOString(),
      };
    }),
  );

  /**
   * GET /api/design-concepts/:anchorRef/approve-preconditions (issue #4633
   * INV-4) — the server-evaluated checklist the /work approve control gates
   * on. Always 200:
   *
   *   { anchorRef, preconditions:[{label, check, ok, detail}], allOk,
   *     artifactHash, handoffHash, action, commentsReadAt, generatedAt }
   *
   * `preconditions[i].label` and `.check` come from the typed preconditions
   * of the registry's `control:work/design-concept-approve` entry (issue
   * #5163), pinned in lockstep to the grill-handoff approve action's prose
   * lines (ADR-0034 §8.2 — the CLI and the UI cannot drift).
   * `commentsReadAt` is the ISO time of the gh comment read the hash line
   * judged (the memo entry's time on a hit — up to 60 s older than
   * `generatedAt`; null when no comments were read). `action` is that action with `{number}` resolved (null when the
   * anchor is not an issue anchor), so the page renders label + consequence
   * from the registry, never page prose. (1) the artifact exists, (2) its
   * status is 'draft', (3) the LAST `## hydra-grill handoff` comment on the
   * issue carries `- artifactHash:` equal to the stored hash. A gh or Redis
   * failure turns its line ✗ with the reason — never a 500. This is a UI
   * gate only: POST .../approve stays unconditional (INV-7).
   *
   * Declared BEFORE the bare `/:anchorRef` route.
   */
  router.get("/design-concepts/:anchorRef/approve-preconditions", async (req, res) => {
    const anchorRef = req.params.anchorRef;
    const number = issueNumberOf(anchorRef);
    const keyRepo = repoOfRequest(req, res);
    if (keyRepo === null) return;

    // (1)+(2) — the stored artifact.
    let dc: DesignConcept | null = null;
    let readError: string | null = null;
    try {
      dc = await getConcept(keyRepo, anchorRef);
    } catch (err: any) {
      readError = err?.message ?? String(err);
      logger.error({ anchorRef, err }, "[api/design-concepts] approve-preconditions: artifact read failed");
    }

    const repo = dc?.scope === "target" ? currentTargetRepo(res) : resolveGithubRepo();
    if (repo === null) return;
    const controlPreconditions = approvePreconditions();
    const resolved =
      number === null
        ? null
        : resolveAction(APPROVE_KEY, APPROVE_VARIANT, { repo, number, kind: "issue" });
    const action = resolved?.alternatives[1] ?? null;

    // (3) — the handoff hash, read only when there is a stored hash to match.
    let handoffHash: string | null = null;
    // The ISO time of the gh read the hash line judged (#5163 INV-2): the memo
    // entry's `at` on a hit (NOT now), the fresh read's time otherwise, null
    // whenever no comments were read.
    let commentsReadAt: string | null = null;
    let hashLine: { ok: boolean; detail: string };
    if (!dc) {
      hashLine = { ok: false, detail: "no stored artifact to compare a handoff hash against" };
    } else if (number === null) {
      hashLine = { ok: false, detail: `anchorRef "${anchorRef}" is not an issue anchor — no issue to read a handoff comment from` };
    } else {
      const memoKey = `${repo}#${number}`;
      const memo = commentsMemo.get(memoKey);
      let comments: IssueComment[] | null = null;
      let ghError: string | null = null;
      if (memo && now() - memo.at < COMMENTS_MEMO_MS) {
        comments = memo.comments;
        commentsReadAt = new Date(memo.at).toISOString();
      } else {
        try {
          const read = await readIssueComments(repo, number);
          if (read.ok === true) {
            comments = read.comments;
            const readAt = now();
            commentsMemo.set(memoKey, { at: readAt, comments });
            commentsReadAt = new Date(readAt).toISOString();
          } else {
            ghError = read.error;
          }
        } catch (err: any) {
          ghError = err?.message ?? String(err);
        }
        if (ghError !== null) {
          logger.error(
            { anchorRef, repo, number, error: ghError },
            "[api/design-concepts] approve-preconditions: issue comment read failed",
          );
        }
      }
      if (comments === null) {
        hashLine = { ok: false, detail: `could not read issue #${number} comments: ${ghError}` };
      } else {
        const handoff = lastHandoffHash(comments);
        handoffHash = handoff.hash;
        const stored = dc.artifactHash.toLowerCase();
        if (!handoff.found) {
          hashLine = { ok: false, detail: `no \`## hydra-grill handoff\` comment on issue #${number}` };
        } else if (handoff.hash === null) {
          hashLine = { ok: false, detail: "the latest handoff comment carries no `- artifactHash:` line" };
        } else if (handoff.hash !== stored) {
          hashLine = {
            ok: false,
            detail: `handoff hash ${handoff.hash.slice(0, 8)} ≠ stored ${stored.slice(0, 8)}`,
          };
        } else {
          hashLine = { ok: true, detail: `handoff hash ${stored.slice(0, 8)} matches the stored artifact` };
        }
      }
    }

    // Evaluated verdicts keyed by CONTROL_CHECKS id (#5450): the registry's
    // precondition order is incidental, so each verdict is looked up by the
    // precondition's `check`, never by array position.
    const lines: Record<string, { ok: boolean; detail: string }> = {
      "dc-artifact-stored": dc
        ? { ok: true, detail: `artifact ${dc.anchorRef} is in Redis` }
        : {
            ok: false,
            detail:
              readError !== null
                ? `artifact read failed: ${readError}`
                : `no artifact for ${anchorRef} — expired (7-day TTL) or never produced; re-run /hydra-grill`,
          },
      "dc-status-draft": dc
        ? dc.status === "draft"
          ? { ok: true, detail: "status is 'draft'" }
          : { ok: false, detail: `status is '${dc.status}'` }
        : { ok: false, detail: "no artifact to read a status from" },
      "dc-handoff-hash-matches": hashLine,
    };
    const preconditions = controlPreconditions.map((p) => {
      const check = typeof p === "string" ? null : p.check;
      const line = check !== null && Object.hasOwn(lines, check) ? lines[check] : undefined;
      return {
        label: typeof p === "string" ? p : p.text,
        check,
        ok: line?.ok ?? false,
        detail: line?.detail ?? "no evaluator for this precondition",
      };
    });
    const evaluatedIds = Object.keys(lines);
    const allOk =
      action !== null &&
      preconditions.length === evaluatedIds.length &&
      evaluatedIds.every((id) => preconditions.some((p) => p.check === id)) &&
      preconditions.every((p) => p.ok);

    res.json({
      anchorRef,
      preconditions,
      allOk,
      artifactHash: dc?.artifactHash ?? null,
      handoffHash,
      action,
      commentsReadAt,
      generatedAt: new Date(now()).toISOString(),
    });
  });

  /**
   * GET /api/design-concepts/:anchorRef/resolve — QA-time retrievability probe
   * (issue #1450).
   *
   * The single retrieval path the hydra-qa verdict flow consumes. Returns the
   * resolution discriminated on `found`:
   *
   *   200 { found:true,  handle, concept:{...flat artifact..., gate} }
   *   404 { found:false, handle, reason }
   *
   * `handle` is ALWAYS present (the stable canonical Redis key + API path the
   * artifact lives under for the anchor's lifetime), so a 404 tells QA exactly
   * WHERE the artifact was looked for and carries a loud, structured `reason`.
   * QA logs that reason rather than silently falling back to
   * `recordAnchorReflection` — the gap #1450 closes.
   *
   * NOTE the `.concept` envelope here is intentional and scoped to THIS route
   * only: the discriminated result needs `found`/`handle`/`reason` at the top
   * level, so the artifact fields nest under `.concept`. The bare
   * `/:anchorRef` route below keeps its FLAT ADR-0008 shape unchanged.
   *
   * Declared BEFORE the bare `/:anchorRef` route so the literal `resolve`
   * sub-path is matched here and never captured as an anchorRef.
   */
  router.get("/design-concepts/:anchorRef/resolve", async (req, res) => {
    try {
      const keyRepo = repoOfRequest(req, res);
      if (keyRepo === null) return;
      const resolution = await resolveDesignConceptForQa(keyRepo, req.params.anchorRef);
      if (resolution.found && resolution.concept) {
        const gate = gateCheck(resolution.concept, Date.now());
        res.json({
          found: true,
          handle: resolution.handle,
          concept: { ...resolution.concept, gate },
        });
        return;
      }
      // Miss — loud server-side log; a missing artifact at QA time is a real
      // gap, not noise. The handle names exactly where we looked.
      logger.error(
        { handle: resolution.handle, reason: resolution.reason },
        "[api/design-concepts] QA resolve MISS",
      );
      res.status(404).json({
        found: false,
        handle: resolution.handle,
        reason: resolution.reason,
      });
    } catch (err: any) {
      logger.error({ err }, "[api/design-concepts] QA resolve failed");
      res.status(500).json({ error: err?.message ?? "resolve failed" });
    }
  });

  /**
   * GET /api/design-concepts/:anchorRef — fetch one artifact.
   *
   * RESPONSE SHAPE IS FLAT (ADR-0008 — authoritative). The body spreads the
   * stored artifact's top-level fields (`anchorRef`, `scope`, `invariants`,
   * `qaTrace`, `modulesTouched`, `glossaryTerms`, `rejectedAlternatives`,
   * `prototypes`, `status`, `approvedBy`, `artifactHash`, `createdAt`, ...)
   * plus a single `gate` sub-object (`gateCheck(dc, now)`) and — additively,
   * issue #4035 — a `contentGate` sub-object (`contentGateCheck(dc, now)`:
   * ADR-0008 rules 1-6 only, the pre-approval half). There is NO
   * `.concept` envelope — consumers read the artifact fields at the TOP
   * level (e.g. `.invariants`, NOT `.concept.invariants`) and the gate verdict
   * at `.gate`. Probing for a `.concept` field returns `undefined`; do not add
   * one — it would break `test/api-design-concepts-schema.test.mts` and every
   * existing consumer (decide.py, hydra-qa's Spec axis, grill-artifact.sh).
   */
  router.get("/design-concepts/:anchorRef", async (req, res) => {
    try {
      const keyRepo = repoOfRequest(req, res);
      if (keyRepo === null) return;
      const dc = await getDesignConcept(keyRepo, req.params.anchorRef);
      if (!dc) {
        res
          .status(404)
          .json({ error: `design-concept "${req.params.anchorRef}" not found` });
        return;
      }
      const gate = gateCheck(dc, Date.now());
      const contentGate = contentGateCheck(dc, Date.now());
      res.json({ ...dc, gate, contentGate });
    } catch (err: any) {
      logger.error({ err }, "[api/design-concepts] get failed");
      res.status(500).json({ error: err?.message ?? "get failed" });
    }
  });

  router.post("/design-concepts", async (req, res) => {
    try {
      // Zod boundary parse (ADR-0011, slice 1). The schema enforces both
      // anchorRef (non-empty string) and scope (orch | target), so the
      // hand-rolled prose 400s are gone.
      const parsed = DesignConceptInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          code: "schema-validation-failed",
          issues: parsed.error.issues,
        });
        return;
      }
      const body = parsed.data;

      // The repo qualifier follows the artifact's scope (the same mapping the
      // approve-preconditions route uses for its gh repo).
      const keyRepo = body.scope === "target" ? currentTargetRepo(res) : resolveGithubRepo();
      if (keyRepo === null) return;
      const dc = await saveDesignConcept(keyRepo, {
        anchorRef: body.anchorRef,
        scope: body.scope,
        glossaryTerms: body.glossaryTerms ?? [],
        glossaryGaps: body.glossaryGaps ?? [],
        modulesTouched: body.modulesTouched ?? [],
        invariants: body.invariants ?? [],
        rejectedAlternatives: body.rejectedAlternatives ?? [],
        qaTrace: body.qaTrace ?? [],
        prototypes: body.prototypes ?? [],
        status: body.status,
        approvedBy: body.approvedBy,
      });
      res.status(201).json(dc);
    } catch (err: any) {
      logger.error({ err }, "[api/design-concepts] create failed");
      res.status(500).json({ error: err?.message ?? "create failed" });
    }
  });

  router.post("/design-concepts/:anchorRef/approve", async (req, res) => {
    try {
      // Zod boundary parse (ADR-0011, slice 1). `by` is optional on the
      // wire — when omitted it defaults to "auto-gate" (preserving the
      // pre-migration behaviour). When supplied, the schema enforces the
      // "auto-gate" | "operator:<name>" union.
      const parsed = DesignConceptApproveBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          code: "schema-validation-failed",
          issues: parsed.error.issues,
        });
        return;
      }
      const by = parsed.data.by ?? "auto-gate";
      // `repo` rides the body or the query (body wins); absent = the Orchestrator.
      const keyRepo = parsed.data.repo ?? repoOfRequest(req, res);
      if (keyRepo === null) return;

      const dc = await approveDesignConcept(keyRepo, req.params.anchorRef, by);
      const gate = gateCheck(dc, Date.now());
      res.json({ ...dc, gate });
    } catch (err: any) {
      const msg = err?.message ?? "approve failed";
      // Discriminate on the typed `err.code` (NotFoundError →
      // "not-found"), not a message-prefix match (#756 / #2350). Falls
      // back to the legacy prefix only for an untyped throw.
      if (
        err?.code === "not-found" ||
        msg.startsWith("approveDesignConcept: no artifact")
      ) {
        res.status(404).json({ error: msg });
        return;
      }
      logger.error({ err }, "[api/design-concepts] approve failed");
      res.status(500).json({ error: msg });
    }
  });

  return router;
}
