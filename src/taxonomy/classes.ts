/**
 * Dispatch-Class Taxonomy — the typed TS view over the single machine-readable
 * class table at `scripts/autopilot/classes.json` (epic #1669, slice #1670).
 *
 * `decide.py` (the brain, ADR-0012) derives its `PIPELINE_SLOTS` /
 * `SIGNAL_CLASSES` / `SIGNAL_COOLDOWNS` tuples from the SAME file at import
 * time, so the Python and TS views can never drift: there is exactly one
 * alphabet. This module re-exports that alphabet as typed rows + per-class
 * lookups so every hand-maintained TS projection (slice #1671 folds
 * `skillToCostClass` in `src/cost/cost-by-class.ts`,
 * `agentForSkill`/`VALID_SKILLS` in `src/pattern-memory/subagent-capture.ts`,
 * and the hand-mirrored scout cooldown in `src/scout/calendar-walk.ts`;
 * slice #1672 replaces the fictional hand-listed class-label plane that
 * lived in `src/github/issues.ts` with the derived provenance vocabulary
 * below)
 * becomes a column read — adding a class then forces an explicit decision on
 * every projection instead of a silent fallthrough to `other`/`unclassified`.
 *
 * # Fail-loud contract
 *
 * The table is loaded ONCE at module import. A missing/malformed file or a
 * row violating the column contract throws `InvariantViolationError`
 * (`code: "invariant-violation"`) — mirroring decide.py's `TaxonomyError`
 * hard-fail. There is DELIBERATELY no fallback row set: a silent fallback
 * would resurrect the four-file taxonomy drift this table exists to kill.
 * (This is a boundary/invariant guard, not merge/grounding/verification
 * code, so throwing is the documented convention — CLAUDE.md.)
 *
 * The raw parser is exported as {@link parseClassTaxonomy} (pure: JSON text
 * in, validated rows out) so tests can pin the failure modes without
 * touching the real file.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { InvariantViolationError } from "../errors.ts";

// ---------------------------------------------------------------------------
// Row shape
// ---------------------------------------------------------------------------

/** `pipeline` = slot semantics (≤1 in flight); `signal` = cooldown-gated. */
type DispatchClassKind = "pipeline" | "signal";

/** Which side of the system the class works on; `health` alone is `both`. */
type DispatchClassScope = "orch" | "target" | "both";

/** Which pattern-memory agent the class's lessons train (null = neither). */
type LearningAgent = "planner" | "executor";

/**
 * The ADR-0030 lifecycle stage a CLASS row may occupy (issue #4592). The two
 * skill-only values `operator-interactive` and `brain` are deliberately NOT
 * members: they exist only on docs/generated/skills.json rows (derived), and
 * rejecting them here is what makes "exactly one brain" enforceable — a class
 * row can never claim the brain stage.
 */
export type DispatchClassStage =
  | "plan"
  | "spec"
  | "tickets"
  | "implement"
  | "review"
  | "pre-plan-producer"
  | "ops"
  | "target";

/**
 * The full ten-value stage enum — the eight class stages plus the two
 * skill-only values. This is the closed set for skills.json rows (#4592).
 */
export type SkillStage = DispatchClassStage | "operator-interactive" | "brain";

/**
 * The dispatch tier a class's playbook dispatch reads at dispatch time
 * (issue #1093 keeps the model lever in the playbook; decide.py NEVER
 * consumes this column). `inherit` means the dispatch omits the `model`
 * kwarg and the subagent inherits the parent session's model.
 */
export type DispatchClassModel = "fable" | "sonnet" | "haiku" | "opus" | "inherit";

/** One row of the Dispatch-Class Taxonomy. Nullable columns are always
 * present (explicit `null`, never absent) so a projection miss is loud. */
export interface DispatchClassRow {
  /** The class name decide.py dispatches on, e.g. `dev_orch`. */
  readonly name: string;
  readonly kind: DispatchClassKind;
  /** The Claude Code skill the class dispatches, e.g. `hydra-dev`. */
  readonly skill: string;
  /** The ADR-0030 lifecycle stage (see {@link DispatchClassStage}). */
  readonly stage: DispatchClassStage;
  /** Documentation-only dispatch tier (see {@link DispatchClassModel}). */
  readonly model: DispatchClassModel;
  /**
   * OPTIONAL ticket-type → skill routing (issue #4592; today only
   * `wayfinder_orch` carries it). Deliberately snake_case everywhere —
   * classes.json, this interface, docs/generated/classes.json and the
   * playbook — mirroring the `prompt_args.ticket_type` signal it keys on
   * (the operator-ratified #4545 finding-5 spelling; an explicit exception
   * to the camelCase of costClass/learningAgent). When present, one of its
   * values must equal the row's `skill` so the default stays reachable.
   */
  readonly skill_by_ticket_type?: Readonly<Record<string, string>>;
  /** Cost-attribution bucket (`src/cost/cost-by-class.ts` CostClass). */
  readonly costClass: string;
  readonly learningAgent: LearningAgent | null;
  /** Signal classes: seconds (≥0). Pipeline slots: null (no class cooldown). */
  readonly cooldownSeconds: number | null;
  readonly scope: DispatchClassScope;
  /** GitHub label the class's filing skill stamps; null = files nothing. */
  readonly provenanceLabel: string | null;
  /**
   * Completion obligations of the row's DEFAULT `skill` (issue #5473). Per-SKILL
   * facts: reap.py resolves them by the skill that ran, and rows sharing a
   * skill must agree. `cycleRecord` = the skill's completions write a
   * cycle-record; `worktreeGc` = reap fires the worktree sweep;
   * `reflectionDeposit` = the skill runs the planning-time reflection deposit.
   */
  readonly cycleRecord: boolean;
  readonly worktreeGc: boolean;
  readonly reflectionDeposit: boolean;
  /**
   * Allocation overhead (ADR-0048 D5/D6): the class's usage is charged to no
   * allocation line and the global concurrency cap never holds or counts it.
   * The one home of the overhead class list (`allocationOverheadClasses`).
   */
  readonly allocationOverhead: boolean;
  /** Free-form design rationale (formerly inline comments in decide.py). */
  readonly notes?: string;
}

// ---------------------------------------------------------------------------
// Parser (pure — exported for tests)
// ---------------------------------------------------------------------------

const REQUIRED_COLUMNS = [
  "name",
  "kind",
  "skill",
  "stage",
  "model",
  "costClass",
  "learningAgent",
  "cooldownSeconds",
  "scope",
  "provenanceLabel",
  "cycleRecord",
  "worktreeGc",
  "reflectionDeposit",
  "allocationOverhead",
] as const;

/** The three boolean completion-obligation columns (issue #5473). */
const OBLIGATION_COLUMNS = ["cycleRecord", "worktreeGc", "reflectionDeposit"] as const;

const KINDS: readonly string[] = ["pipeline", "signal"];
const SCOPES: readonly string[] = ["orch", "target", "both"];
const LEARNING_AGENTS: readonly string[] = ["planner", "executor"];

/**
 * The eight stage values a CLASS row may carry (#4592). Exported so the
 * decide.py-parity test can text-scan `_TAXONOMY_STAGES` and assert the two
 * parsers' enum lists cannot drift.
 */
export const CLASS_STAGES: readonly DispatchClassStage[] = Object.freeze([
  "plan",
  "spec",
  "tickets",
  "implement",
  "review",
  "pre-plan-producer",
  "ops",
  "target",
]);

/** The two skill-only stage values (#4592) — see {@link SkillStage}. */
export const SKILL_ONLY_STAGES: readonly ("operator-interactive" | "brain")[] =
  Object.freeze(["operator-interactive", "brain"]);

/** The full ten-value closed set for skills.json rows (#4592). */
export const SKILL_STAGES: readonly SkillStage[] = Object.freeze([
  ...CLASS_STAGES,
  ...SKILL_ONLY_STAGES,
]);

/**
 * The five closed `model` values (#4592). Exported for the same
 * decide.py-parity text-scan as {@link CLASS_STAGES}.
 */
export const DISPATCH_CLASS_MODELS: readonly DispatchClassModel[] =
  Object.freeze(["fable", "sonnet", "haiku", "opus", "inherit"]);

function fail(reason: string): never {
  throw new InvariantViolationError(
    `dispatch-class taxonomy (scripts/autopilot/classes.json): ${reason} — ` +
      "no fallback row set exists (epic #1669 / issue #1670)",
  );
}

/**
 * Parse + validate the classes.json text. Pure: never reads the filesystem.
 * Throws `InvariantViolationError` on any contract violation — identical
 * rules to decide.py's `_load_class_taxonomy`.
 */
export function parseClassTaxonomy(jsonText: string): readonly DispatchClassRow[] {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    fail(`malformed JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    !Array.isArray((raw as { classes?: unknown }).classes)
  ) {
    fail('top level must be an object with a "classes" list');
  }
  const rows = (raw as { classes: unknown[] }).classes;
  if (rows.length === 0) fail('"classes" list is empty');

  const seen = new Set<string>();
  const out: DispatchClassRow[] = [];
  for (const [i, rowRaw] of rows.entries()) {
    if (typeof rowRaw !== "object" || rowRaw === null || Array.isArray(rowRaw)) {
      fail(`row ${i} is not an object`);
    }
    const row = rowRaw as Record<string, unknown>;
    const missing = REQUIRED_COLUMNS.filter((c) => !(c in row));
    if (missing.length > 0) {
      fail(
        `row ${i} (${String(row.name ?? "?")}) lacks required column(s): ` +
          missing.join(", "),
      );
    }
    const name = row.name;
    if (typeof name !== "string" || name === "") {
      fail(`row ${i}: name must be a non-empty string`);
    }
    if (seen.has(name)) fail(`duplicate class name: ${name}`);
    seen.add(name);
    if (typeof row.kind !== "string" || !KINDS.includes(row.kind)) {
      fail(`${name}: kind must be one of ${KINDS.join("|")}`);
    }
    if (typeof row.skill !== "string" || row.skill === "") {
      fail(`${name}: skill must be a non-empty string`);
    }
    if (
      typeof row.stage !== "string" ||
      !(CLASS_STAGES as readonly string[]).includes(row.stage)
    ) {
      fail(
        `${name}: stage must be one of ${CLASS_STAGES.join("|")} — the skill-only ` +
          `values ${SKILL_ONLY_STAGES.join("|")} are rejected on class rows (#4592), ` +
          `got ${JSON.stringify(row.stage)}`,
      );
    }
    if (
      typeof row.model !== "string" ||
      !(DISPATCH_CLASS_MODELS as readonly string[]).includes(row.model)
    ) {
      fail(
        `${name}: model must be one of ${DISPATCH_CLASS_MODELS.join("|")} ` +
          `(non-nullable; inherit means the dispatch omits the model kwarg), ` +
          `got ${JSON.stringify(row.model)}`,
      );
    }
    if ("skill_by_ticket_type" in row && row.skill_by_ticket_type !== undefined) {
      const mapping = row.skill_by_ticket_type;
      if (
        typeof mapping !== "object" ||
        mapping === null ||
        Array.isArray(mapping) ||
        Object.keys(mapping).length === 0
      ) {
        fail(
          `${name}: skill_by_ticket_type must be a non-empty object mapping ` +
            "ticket-type strings to skill names",
        );
      }
      let defaultReachable = false;
      for (const [ticketType, skillName] of Object.entries(mapping)) {
        if (ticketType === "") {
          fail(`${name}: skill_by_ticket_type keys must be non-empty strings`);
        }
        if (typeof skillName !== "string" || skillName === "") {
          fail(
            `${name}: skill_by_ticket_type["${ticketType}"] must be a non-empty skill name`,
          );
        }
        if (skillName === row.skill) defaultReachable = true;
      }
      if (!defaultReachable) {
        fail(
          `${name}: one skill_by_ticket_type value must equal the row's skill ` +
            `"${row.skill}" (the default stays reachable)`,
        );
      }
    }
    if (typeof row.costClass !== "string" || row.costClass === "") {
      fail(`${name}: costClass must be a non-empty string`);
    }
    if (
      row.learningAgent !== null &&
      (typeof row.learningAgent !== "string" ||
        !LEARNING_AGENTS.includes(row.learningAgent))
    ) {
      fail(`${name}: learningAgent must be null or ${LEARNING_AGENTS.join("|")}`);
    }
    if (typeof row.scope !== "string" || !SCOPES.includes(row.scope)) {
      fail(`${name}: scope must be one of ${SCOPES.join("|")}`);
    }
    if (
      row.provenanceLabel !== null &&
      (typeof row.provenanceLabel !== "string" || row.provenanceLabel === "")
    ) {
      fail(`${name}: provenanceLabel must be null or a non-empty string`);
    }
    for (const col of OBLIGATION_COLUMNS) {
      if (typeof row[col] !== "boolean") {
        fail(`${name}: ${col} must be a boolean`);
      }
    }
    if (typeof row.allocationOverhead !== "boolean") {
      fail(`${name}: allocationOverhead must be a boolean`);
    }
    const cooldown = row.cooldownSeconds;
    if (row.kind === "signal") {
      if (typeof cooldown !== "number" || !Number.isInteger(cooldown) || cooldown < 0) {
        fail(`${name}: signal rows need a non-negative integer cooldownSeconds`);
      }
    } else if (cooldown !== null) {
      fail(`${name}: pipeline rows must carry cooldownSeconds: null`);
    }
    out.push({
      name,
      kind: row.kind as DispatchClassKind,
      skill: row.skill,
      stage: row.stage as DispatchClassStage,
      model: row.model as DispatchClassModel,
      ...(row.skill_by_ticket_type !== undefined
        ? {
            skill_by_ticket_type: Object.fromEntries(
              Object.entries(row.skill_by_ticket_type as Record<string, string>),
            ) as Readonly<Record<string, string>>,
          }
        : {}),
      costClass: row.costClass,
      learningAgent: row.learningAgent as LearningAgent | null,
      cooldownSeconds: cooldown as number | null,
      scope: row.scope as DispatchClassScope,
      provenanceLabel: row.provenanceLabel as string | null,
      cycleRecord: row.cycleRecord as boolean,
      worktreeGc: row.worktreeGc as boolean,
      reflectionDeposit: row.reflectionDeposit as boolean,
      allocationOverhead: row.allocationOverhead as boolean,
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
    });
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// The loaded table + per-class lookups
// ---------------------------------------------------------------------------

const TAXONOMY_PATH = resolve(
  import.meta.dirname,
  "../../scripts/autopilot/classes.json",
);

function loadClassTaxonomy(): readonly DispatchClassRow[] {
  let text: string;
  try {
    text = readFileSync(TAXONOMY_PATH, "utf-8");
  } catch (err) {
    fail(
      `cannot read ${TAXONOMY_PATH} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return parseClassTaxonomy(text);
}

/** Every dispatch class, in dispatch order (file order — pipeline rows
 * first, then signal rows, matching decide.py's derived tuple order). */
export const DISPATCH_CLASSES: readonly DispatchClassRow[] = loadClassTaxonomy();

/** Pipeline-slot names, in slot order — mirrors decide.py `PIPELINE_SLOTS`. */
export const PIPELINE_SLOT_NAMES: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => r.kind === "pipeline").map((r) => r.name),
);

/** Signal-class names, in order — mirrors decide.py `SIGNAL_CLASSES`. */
export const SIGNAL_CLASS_NAMES: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => r.kind === "signal").map((r) => r.name),
);

/** Signal-class cooldowns (s) — mirrors decide.py `SIGNAL_COOLDOWNS`. */
export const SIGNAL_CLASS_COOLDOWNS: Readonly<Record<string, number>> =
  Object.freeze(
    Object.fromEntries(
      DISPATCH_CLASSES.filter((r) => r.kind === "signal").map((r) => [
        r.name,
        r.cooldownSeconds as number,
      ]),
    ),
  );

// ---------------------------------------------------------------------------
// Cycle-record coverage (issue #4392)
// ---------------------------------------------------------------------------

/**
 * Cycle-record coverage comes from the `cycleRecord` taxonomy column (issue
 * #5473; formerly a hand-kept skill-set mirror of reap.py's gate).
 * reap.py resolves the same column by the skill that ran, so everything
 * downstream of the cycle-record write — metrics trend rows,
 * `stats.anchorDistribution`, the durable dispatch-outcome records (#2942) the
 * retro `crossRunTrend` folds — is structurally blind to every class whose row
 * has `cycleRecord: false`, and a consumer reading those views as class
 * liveness sees "dark" where the truth is "not in this ledger" (issue #4392:
 * three false "producers dark" alarms, #3752 lineage).
 */

/**
 * Dispatch classes whose completions DO write a cycle-record — the partition
 * complement of {@link CLASSES_WITHOUT_CYCLE_RECORD}. DERIVED from the same
 * the `cycleRecord` column, never
 * hand-listed, so the two lists partition {@link DISPATCH_CLASSES} by
 * construction (issue #4392 design-concept INV-3: no class can ever land in
 * neither list when classes.json grows).
 */
export const CLASSES_WITH_CYCLE_RECORD: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => r.cycleRecord).map(
    (r) => r.name,
  ),
);

/**
 * Dispatch classes that structurally never appear in a cycle-derived ledger —
 * their completions are reaped, but reap.py's `cycleRecord` gate fires
 * no cycle-record for their skill, so no metrics-trend row, `anchorDistribution`
 * bucket, or dispatch-outcome record can carry them. DERIVED, never
 * hand-listed: the {@link DISPATCH_CLASSES} rows with `cycleRecord: false`, in file (dispatch) order. Emitted as
 * `coverage.classesNotRecorded` by `GET /api/metrics` and the retro bundle's
 * `crossRunTrend.coverage` so a consumer reads "these classes are not in this
 * ledger" instead of a confident 0. Class liveness itself comes from
 * `GET /api/autopilot/runs` (`turns[].actions[]`), never from cycle-derived
 * distributions.
 */
export const CLASSES_WITHOUT_CYCLE_RECORD: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => !r.cycleRecord).map(
    (r) => r.name,
  ),
);

/**
 * Allocation overhead classes (ADR-0048 D5/D6) — DERIVED from the
 * `allocationOverhead` column, never hand-listed. Their usage is charged to no
 * allocation line and the global concurrency cap never holds or counts them.
 */
export const ALLOCATION_OVERHEAD_CLASS_NAMES: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => r.allocationOverhead).map((r) => r.name),
);

// ---------------------------------------------------------------------------
// PR-producing classes (issue #4856)
// ---------------------------------------------------------------------------

/**
 * The skills whose dispatch is EXPECTED to open a PR as its terminal artifact —
 * the code-writing classes (issue #4856 design-concept INV-8). This is the
 * retro drill filter's notion of "a dispatch that should have landed code":
 * only a PR-producing dispatch can *short-circuit* (finish suspiciously fast
 * without a merge), so only these classes carry the short-circuit drill
 * signal. A non-PR class finishing in 90 seconds (`qa_orch`, `health`) is
 * normal, not a red flag.
 *
 * A strict subset of the `cycleRecord` skills, pinned by a test
 * (`test/retro-bundle.test.mts`): the short-circuit signal
 * reads the dispatch-outcome ledger's `durationMs`, which only
 * `cycleRecord` completions write — so adding a PR-producing skill
 * without a cycle record would make the predicate structurally blind to it.
 * Deliberately NOT sourced from reap.py: this labels read-side drill semantics
 * (which dispatches can short-circuit), not a write-side gate.
 */
export const PR_PRODUCING_SKILLS: ReadonlySet<string> = new Set([
  "hydra-dev",
  "hydra-target-build",
]);

/**
 * Dispatch classes whose dispatches are expected to open a PR — DERIVED from
 * the taxonomy join (rows whose `skill` is in {@link PR_PRODUCING_SKILLS}),
 * never hand-listed, in file (dispatch) order (issue #4856 INV-8). Today this
 * is `dev_orch` and `dev_target`.
 */
export const CLASSES_PRODUCING_PRS: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => PR_PRODUCING_SKILLS.has(r.skill)).map(
    (r) => r.name,
  ),
);

const BY_NAME: ReadonlyMap<string, DispatchClassRow> = new Map(
  DISPATCH_CLASSES.map((r) => [r.name, r]),
);

const BY_SKILL: ReadonlyMap<string, DispatchClassRow> = new Map(
  DISPATCH_CLASSES.map((r) => [r.skill, r]),
);

/** Look up a class row by class name (`dev_orch`, …). Undefined = unknown. */
export function classByName(name: string): DispatchClassRow | undefined {
  return BY_NAME.get(name);
}

/** Look up a class row by the skill it dispatches (`hydra-dev`, …). */
export function classBySkill(skill: string): DispatchClassRow | undefined {
  return BY_SKILL.get(skill);
}

/**
 * Does `cycleId` look like a bare dispatch-class NAME or SKILL name (issue
 * #3739 defect a)? A real dispatch cycleId is ALWAYS harness-stamped
 * (`worktree-agent-<8hex>-t<N>-<class>…`), so a cycleId that IS itself a known
 * class name (`dev_orch`) or skill name (`hydra-target-build`) is a
 * FIELD-SHIFTED id — the real dispatch id landed in the wrong field (a
 * positional swap at a cycle-record POSTer), and the status is lost with it.
 *
 * The write boundary ({@link putDispatchOutcome}) calls this to REJECT such a
 * record rather than silently storing it, so the malformed shape can never
 * enter the per-run outcome index — fixing it at the boundary lets BOTH
 * consumers (run attribution via `getDispatchOutcomesForRun`, and the
 * anchor-type classifier) benefit, the lesson from #3583 (fixing one consumer
 * did not fix the other).
 *
 * Case-insensitive (class/skill names are stored lowercase); a genuine
 * harness-stamped cycleId never equals a class/skill name even when lowercased,
 * so this cannot false-reject a real dispatch id. PURE.
 */
export function cycleIdIsClassOrSkillName(
  cycleId: string | null | undefined,
): boolean {
  if (!cycleId) return false;
  const token = cycleId.trim().toLowerCase();
  return BY_NAME.has(token) || BY_SKILL.has(token);
}

/**
 * The trailing `_orch` / `_target` class token an autopilot `cycleId` ends with
 * (e.g. `worktree-agent-<uuid>-t8-dev_orch` → `dev_orch`). The third class
 * lookup alongside {@link classByName} / {@link classBySkill}: it names a class
 * by the cycleId format the dispatch harness stamps.
 */
const CYCLE_ID_CLASS_SUFFIX = /([a-z0-9]+_(?:orch|target))\s*$/i;

/**
 * Derive the producer class from a dispatch `cycleId`. Autopilot cycle ids end
 * with the signal class token (e.g. `worktree-agent-<uuid>-t8-dev_orch` →
 * `dev_orch`). We take the trailing `_orch` / `_target` token; anything we can't
 * parse maps to `"unknown"` so a merge is still counted (never dropped). PURE.
 *
 * The complement of {@link classByName} / {@link classBySkill}: this is the
 * "cycleId → class name" lookup, keeping all three ways to name a Dispatch Class
 * in the Taxonomy Module (issue #2920). Callers that want the full row can pass
 * the result to `classByName`.
 */
export function producerClassFromCycleId(cycleId: string | null | undefined): string {
  if (!cycleId) return "unknown";
  const m = cycleId.match(CYCLE_ID_CLASS_SUFFIX);
  return m ? m[1].toLowerCase() : "unknown";
}

/**
 * The full structured parse of a dispatch cycleId (issue #2942). The dispatch
 * harness stamps `worktree-agent-<8-hex-run-prefix>-t<turnN>-<class>` (e.g.
 * runId `277e4476-…` at turn 4 dispatching dev_orch →
 * `worktree-agent-277e4476-t4-dev_orch`), so the cycleId itself carries the
 * dispatch-attribution triple the cycle-record POST body never did.
 */
export interface ParsedDispatchCycleId {
  /** First 8 hex chars of the DISPATCHING run's run_id, lowercased. */
  runIdPrefix: string;
  /** Autopilot turn number the dispatch was made on. */
  turn: number;
  /** Dispatch class name (`dev_orch`, `dev_target`, ...), lowercased. */
  className: string;
}

/**
 * Fully-anchored form of the dispatch cycleId. Stricter than
 * {@link CYCLE_ID_CLASS_SUFFIX} (which suffix-matches for the class token
 * alone): here the whole id must match so runIdPrefix/turn are trustworthy.
 * The class token allows interior underscores (`wire_or_retire_target`),
 * which the suffix regex's `[a-z0-9]+` deliberately under-matches.
 *
 * Issue #3739 defect (b): an OPTIONAL trailing modifier suffix
 * (`(?:-[a-z0-9_-]+)?`) is accepted AFTER the class token — e.g.
 * `worktree-agent-a1c24124-t5-dev_orch-remediate` (a remediation/retry
 * re-dispatch) or `…-dev_orch-3170` (an issue-number tail). The run prefix,
 * turn and class are all unambiguously present in their fenced positions, so a
 * remediation/retry dispatch IS a real dispatch that belongs to its run's
 * outcome index. This brings the run-attribution parser into agreement with the
 * anchor-type classifier (`inferAnchorTypeFromCycleId` in `anchor-type.ts`),
 * whose fence already accepted a trailing suffix via `resolveClassToken`
 * (issues #3390/#3403) — the lesson from #3583: fixing ONE consumer's parser
 * did not fix the OTHER, so the two parsers over the same cycleId must agree.
 * The class CAPTURE group `m[3]` excludes the suffix (it is a separate
 * non-capturing group), so `className` stays the bare class token.
 */
const DISPATCH_CYCLE_ID =
  /^worktree-agent-([0-9a-f]{8})-t(\d+)-([a-z][a-z0-9_]*_(?:orch|target))(?:-[a-z0-9_-]+)?$/i;

/**
 * Parse a dispatch `cycleId` into its `{runIdPrefix, turn, className}` triple,
 * or `null` when the id is not harness-stamped (e.g. the bare-UUID qa_orch
 * relay cycleIds, legacy codex ids). PURE — no IO, no clock.
 *
 * The fourth cycleId lookup alongside {@link classByName} /
 * {@link classBySkill} / {@link producerClassFromCycleId}, keeping all
 * cycleId-to-class naming in the Taxonomy Module (issue #2920 precedent).
 * Callers that want the full class row pass `className` to `classByName`.
 * A `null` parse is the dark-tolerant arm (issue #2942): the caller records
 * null attribution fields rather than dropping or fabricating a record.
 */
export function parseDispatchCycleId(
  cycleId: string | null | undefined,
): ParsedDispatchCycleId | null {
  if (!cycleId) return null;
  const m = cycleId.trim().match(DISPATCH_CYCLE_ID);
  if (!m) return null;
  return {
    runIdPrefix: m[1].toLowerCase(),
    turn: Number(m[2]),
    className: m[3].toLowerCase(),
  };
}

// ---------------------------------------------------------------------------
// Provenance labels (slice #1672)
// ---------------------------------------------------------------------------

/**
 * The **provenance labels** the filing skills actually stamp on issues —
 * derived from the non-null `provenanceLabel` column rows, in file order.
 * "Provenance" = *which filing pipeline produced this issue*, NOT *which
 * autopilot class will handle it*: the repo's label inventory carries none of
 * the class names (`dev_orch`, …), so classifying issues by class labels was
 * fiction (#1672 deleted that plane from `src/github/issues.ts`).
 */
export const PROVENANCE_LABELS: readonly string[] = Object.freeze(
  DISPATCH_CLASSES.filter((r) => r.provenanceLabel !== null).map(
    (r) => r.provenanceLabel as string,
  ),
);

/**
 * Filing labels with NO owning dispatch class. Sentry incident filing stamps
 * `sentry` but no taxonomy row owns it — and a fake classes.json row would
 * pollute decide.py's `PIPELINE_SLOTS`/`SIGNAL_CLASSES` derivations, so the
 * residual list lives here as a constant instead (the honest shape). This is
 * the ONLY place provenance vocabulary may be hand-listed.
 */
export const RESIDUAL_PROVENANCE_LABELS: readonly string[] = Object.freeze([
  "sentry",
]);

const PROVENANCE_SET: ReadonlySet<string> = new Set([
  ...PROVENANCE_LABELS,
  ...RESIDUAL_PROVENANCE_LABELS,
]);

/**
 * Return the first provenance label on an issue/PR's labels, or `null` when
 * none match. Pure function over a labels array — no IO, never throws.
 * Case-sensitive (the `gh` payload preserves labels as stored). Consumers
 * that want a bucket name instead of `null` fold the null arm themselves
 * (e.g. backlog-flow's `"unclassified"` residual bucket).
 */
export function provenanceFromLabels(labels: readonly string[]): string | null {
  for (const label of labels) {
    if (typeof label === "string" && PROVENANCE_SET.has(label)) return label;
  }
  return null;
}
