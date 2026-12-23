/**
 * Shared envelope for every generated feature inventory (issue #4589 — the
 * inventory-pipeline tracer bullet per the #4542 resolution and ADR-0034 §10).
 *
 * One envelope shape for every family file committed under docs/generated/:
 *
 *   { family, schemaVersion, generatedFrom, rows }
 *
 * - NO timestamp, NO commit SHA — a regenerated file on an unchanged tree is
 *   byte-identical (#4542 decision 2: a timestamp churns every regeneration;
 *   provenance is the deploy SHA the /docs page renders, not the artifact).
 * - `generatedFrom` holds GLOBS, not expanded file lists — stable across
 *   router additions, and the regeneration contract stays "you touched a file
 *   matching these".
 * - `serializeInventory` is the byte-exact committed form: two-space indented
 *   JSON + trailing newline. The drift test and the runner's `--check` both
 *   compare against it, so there is exactly one serialization truth.
 *
 * Stdlib-only (ADR-0005): this module imports nothing at all.
 */

/** Per-route lifecycle state (ADR-0024 §3, amended by #4587). */
export type Stability = "stable" | "experimental" | "deprecated";

/** One row of the routes family (docs/generated/routes.json). */
export interface RouteRow {
  /** Uppercase HTTP method, e.g. "GET". */
  method: string;
  /** Full path INCLUDING the /api prefix, e.g. "/api/agents/stream". */
  path: string;
  /** Lifecycle state; absent annotation = "stable". */
  stability: Stability;
  /** Text after the em-dash in a `@stability` annotation; null when stable. */
  stabilityNote: string | null;
  /** Repo-relative dashboard/src files that call this path (path-only match). */
  consumers: string[];
  /** The ONE dashboard page a route call-out deep-links to (ADR-0034 §9.4). */
  home: string;
  /** First-party src/ modules the router file imports, collapsed (finding 1). */
  areas: string[];
  /** Where the registration lives: the router file (path only, #5262). */
  source: SourceRef;
}

/** One row of the counts fold (inventories/counts.ts; computed, not committed — #5454). */
export interface CountRow {
  family: string;
  metric: string;
  value: number;
}

/** Corpus tier (#4544 decision 2, widened by #4596): which part of the /docs page a member belongs to. */
export type CorpusTier = "living" | "playbook" | "historical" | "adr" | "module-map";

/** One row of the corpus family (docs/generated/corpus.json, #4591). */
export interface CorpusRow {
  /** Repo-relative markdown path the dashboard build renders. */
  path: string;
  tier: CorpusTier;
  /** The /docs page route for this file — derived from `path` only. */
  route: string;
  /** First `# ` heading, else the file basename. */
  title: string;
}

/**
 * Where a row's truth lives: the repo-relative file (#5262, schemaVersion 2).
 *
 * `line` is an INTERNAL aid only (route-registration ordering, the schemas
 * nearest-preceding join, read-site dedup). It is never emitted:
 * {@link serializeInventory} strips it, so no committed docs/generated file
 * carries a line number. Line numbers shifted on unrelated edits and churned
 * the committed artifact (32 of the last 200 master commits regenerated for
 * line shifts alone).
 */
export interface SourceRef {
  path: string;
  /** Internal, 1-based; stripped on serialization. */
  line?: number;
}

/** One row of the classes family (docs/generated/classes.json, #4592): one dispatch-class table row. */
export interface ClassRow {
  /** 0-based file order in scripts/autopilot/classes.json (the stage-derivation order for skills). */
  order: number;
  name: string;
  kind: string;
  skill: string;
  stage: string;
  model: string;
  /** snake_case by design (#4545 finding-5 spelling) — null when the row omits the column. */
  skill_by_ticket_type: Record<string, string> | null;
  costClass: string;
  learningAgent: string | null;
  cooldownSeconds: number | null;
  scope: string;
  provenanceLabel: string | null;
  /** Completion obligations of the row's default skill (#5473). */
  cycleRecord: boolean;
  worktreeGc: boolean;
  reflectionDeposit: boolean;
  /** Allocation overhead class (ADR-0048): charged to no line, never capped. */
  allocationOverhead: boolean;
  notes: string | null;
  /** The cockpit page every class's live state lives on — one constant rule (INV-13). */
  home: string;
  secondaryHome: string;
  source: SourceRef;
}

/** One row of the skills family (docs/generated/skills.json, #4592): one operator playbook. */
export interface SkillRow {
  /** The frontmatter name (== file basename, enforced by the extractor). */
  name: string;
  /** Repo-relative playbook path. */
  path: string;
  /** DERIVED from the class table (INV-15); one of the ten-value stage enum. */
  stage: string;
  description: string | null;
  /** Classes that dispatch this skill and how — `via` is "default" or the ticket type. */
  dispatchedBy: Array<{ class: string; via: string }>;
  /** compose_base + reference_files + @include targets (repo-relative, on disk or extraction fails). */
  composedFrom: string[];
  /** The skill view route — /docs/skill/<name>. */
  route: string;
  source: SourceRef;
}

/** One row of the redis-keys family (docs/generated/redis-keys.json, #4594). */
export interface RedisKeyRow {
  /** The `redisKeys` member name; null for a retired-family row. */
  builder: string | null;
  /** The key shape with `{param}` placeholders (retired rows: the declared literal). */
  pattern: string;
  /** Builder parameter names, in order. */
  params: string[];
  /** `redisKeys.<builder>` tokens in src/ + scripts/ outside keys.ts (comments stripped). */
  callSites: number;
  /** The src/redis/*.ts files among the call sites (Redis Adapters), sorted. */
  accessors: string[];
  /** `METHOD /api/path` labels of routes whose router directly imports an accessor. */
  servedBy: string[];
  /** The first serving route's home, or null when no route reads this directly. */
  home: string | null;
  /** True only for a declared retired family still referenced in adapter code. */
  retired: boolean;
  source: SourceRef;
}

/** One row of the streams family (docs/generated/streams.json, #4594). */
export interface StreamRow {
  /** The constant name inside STREAMS / RETAINED_STREAMS, e.g. "NOTIFICATIONS". */
  constant: string;
  /** The on-wire stream key, e.g. "hydra:notifications". */
  key: string;
  /** True for a RETAINED_STREAMS member (no live consumer). */
  retained: boolean;
  /** CONSUMER_GROUPS entry for the key; [] when none. */
  consumerGroups: string[];
  servedBy: string[];
  home: string | null;
  source: SourceRef;
}

/** One row of the schemas family (docs/generated/schemas.json, #4594). */
export interface SchemaRow {
  /** The exported zod value's identifier. */
  name: string;
  /** Repo-relative src/schemas/<domain>.ts file. */
  file: string;
  /** Every first-party src file importing it, sorted. */
  importedBy: string[];
  /** `METHOD /api/path` labels joined by nearest-preceding registration. */
  routes: string[];
  source: SourceRef;
}

/** One row of the tier-paths family (docs/generated/tier-paths.json, #4594). */
export interface TierPathRow {
  tier: 1 | 2 | 3 | 4;
  kind: "prefix" | "file" | "default";
  /** The path or prefix; "*" for the T3 default row. */
  path: string;
  source: SourceRef;
}

/** One row of the chores family (docs/generated/chores.json, #4594). */
export interface ChoreRow {
  /** 0-based registry execution order. */
  order: number;
  name: string;
  cadence: "weekly" | "daily" | "every-run";
  source: SourceRef;
}

/** One row of the env-vars family (docs/generated/env-vars.json, #4594). Names and sites only — never a value. */
export interface EnvVarRow {
  name: string;
  readSites: SourceRef[];
  inEnvExample: boolean;
  source: SourceRef;
}

/** One row of the pages family (docs/generated/pages.json, #4595): one App.jsx `<Route>`. */
export interface PageRow {
  /** 0-based App.jsx source order (the family's one exception to label sorting). */
  order: number;
  path: string;
  kind: "live" | "detail" | "redirect";
  /** The element's first upper-case JSX tag, or null. */
  component: string | null;
  /** The literal `to` of an inline `<Navigate to="...">`, else null. */
  redirectTo: string | null;
  /** True when a Sidebar.jsx nav `to` equals the path (or the path minus a trailing `/*`). */
  inNav: boolean;
  navGroup: "journey" | "reference" | null;
  source: SourceRef;
}

/** One row of the config family (docs/generated/config.json, #4595). Paths and readers only — never contents. */
export type ConfigRow =
  | {
      kind: "file";
      /** Repo-relative path under config/. */
      path: string;
      /** The CONFIG_SECTIONS key whose dir is the file's parent directory, else null. */
      section: string | null;
      /** Sorted repo files containing the file's literal repo-relative path. */
      readBy: string[];
      /** section === null && readBy is empty. */
      unread: boolean;
      source: SourceRef;
    }
  | {
      kind: "section";
      section: string;
      dir: string;
      ext: string;
      /** Whether config/<dir>/ holds any file in the tree. */
      exists: boolean;
      /** Files directly in config/<dir>/ carrying the section's extension. */
      fileCount: number;
      source: SourceRef;
    };

/** One row of the ci-gates family (docs/generated/ci-gates.json, #4595): one workflow job. */
export interface CiGateRow {
  /** Workflow file basename, e.g. "ci.yml". */
  workflow: string;
  /** The job id (a two-space key under `jobs:`). */
  job: string;
  /** The job's four-space `name:`, or null. */
  name: string | null;
  /** Sorted event keys of the workflow's `on:`. */
  triggers: string[];
  /** workflow === "ci.yml" — a CONVENTION, not branch protection. */
  required: boolean;
  /** The evidence behind `required`: always "ci.yml convention". */
  requiredBy: "ci.yml convention";
  source: SourceRef;
}

/** One row of the units-scripts family (docs/generated/units-scripts.json, #4595). What the repo ships — never host state. */
export interface UnitScriptRow {
  path: string;
  kind: "service" | "timer" | "sh" | "ts" | "bin";
  /** File basename. */
  name: string;
  /** Unit Description= or the first non-empty header-comment line; null when absent. */
  description: string | null;
  /** Services: the first ExecStart= verbatim; else null. */
  execStart: string | null;
  /** Timers: Unit= (default <basename>.service); else null. */
  triggers: string | null;
  /** Timers: OnCalendar=/OnBootSec=/OnUnitActiveSec= values joined in file order; else null. */
  schedule: string | null;
  source: SourceRef;
}

/** The envelope every generated inventory file carries. */
export interface Inventory<Row> {
  family: string;
  schemaVersion: 2;
  generatedFrom: string[];
  rows: Row[];
}

/** The routes inventory: envelope + route rows. */
export type RoutesInventory = Inventory<RouteRow>;

/** The corpus inventory: envelope + corpus rows. */
export type CorpusInventory = Inventory<CorpusRow>;

/** Closed status vocabulary (ADR-0037 Decision 5; #4593 INV-3). The leading token of an ADR's status line. */
export type AdrStatus = "proposed" | "accepted" | "deprecated" | "superseded" | "superseded-in-part";

/** Which of the three in-use Status spellings an ADR's status was read from (#4593 INV-3). */
export type AdrStatusDialect = "frontmatter" | "inline" | "section";

/** One row of the adrs family (docs/generated/adrs.json, #4593): one docs/adr/NNNN-*.md. */
export interface AdrRow {
  /** The 4-digit number, e.g. "0042". */
  number: string;
  /** Repo-relative file path, e.g. "docs/adr/0042-x.md". */
  file: string;
  /** /docs/adr/NNNN — corpusRoute(file), derived once in corpus.ts. */
  route: string;
  /** The H1 minus any "ADR-NNNN: " prefix. */
  title: string;
  /** Leading token of statusLine, from the closed vocabulary. */
  status: AdrStatus;
  /** The status declaration verbatim, joined to one line — never rewritten. */
  statusLine: string;
  /** Which of the three spellings the status was read from. */
  statusDialect: AdrStatusDialect;
  /** YYYY-MM-DD from the head, else null — never derived from git. */
  date: string | null;
  /** ADR numbers this one supersedes, symmetric with their supersededBy. */
  supersedes: string[];
  /** ADR numbers that supersede this one, symmetric with their supersedes. */
  supersededBy: string[];
  /** The roster row's hand-authored Decision cell (docs/adr/README.md). */
  decision: string;
  /** The roster row's hand-authored Read-when cell (docs/adr/README.md). */
  readWhen: string;
  /** Sorted corpus member paths whose raw text cites ADR-NNNN on a word boundary. */
  citedBy: string[];
  source: SourceRef;
}

/**
 * One term a CONTEXT-MAP row's Glossary-terms cell names (#4596): the term's
 * name plus its CONTEXT.md paragraph anchor (`term-<slug>`), or null for a
 * retired row's verbatim, never-resolved term.
 */
export interface AreaTerm {
  name: string;
  /** `term-<slug>` into /docs/ref/context for resolved terms; null (retired rows). */
  anchor: string | null;
}

/** One Reference docs cell link (#4596): target path plus optional heading anchor. */
export interface AreaReferenceDoc {
  path: string;
  anchor: string | null;
}

/**
 * One row of the areas family (docs/generated/areas.json, #4596): one
 * CONTEXT-MAP row joined with every inventory family. Everything is DERIVED
 * at extraction time (INV-6) — counts are `slices[family].length`, never a
 * separate typed field.
 */
export interface AreaRow {
  /** areaSlug(first code path), else areaSlug(normalised name) (INV-7). */
  slug: string;
  /** Normalised first cell of the CONTEXT-MAP row. */
  name: string;
  table: "domain" | "infra";
  /** Code spans of the first cell containing a '/' (INV-5). */
  paths: string[];
  /** Struck-through row — renders as a tombstone, never an area view. */
  retired: boolean;
  terms: AreaTerm[];
  /** The Module map cell's file, repo-relative; null when the row has none. */
  moduleMap: string | null;
  /** ADR-NNNN numbers of the Relevant ADRs cell, CELL ORDER. */
  adrs: string[];
  /** adrs.json numbers whose citedBy covers the module map or a reference doc, minus `adrs`, sorted. */
  adrsCited: string[];
  referenceDocs: AreaReferenceDoc[];
  /** Registry label strings of the joined rows, one key per family with >= 1 row. */
  slices: Record<string, string[]>;
  /** Distinct non-/api homes of joined routes + redis-keys + streams rows, first-seen order. */
  homes: string[];
  /** /docs/area/<slug>, or null for retired rows. */
  route: string | null;
  source: SourceRef;
}

export type RedisKeysInventory = Inventory<RedisKeyRow>;
export type StreamsInventory = Inventory<StreamRow>;
export type SchemasInventory = Inventory<SchemaRow>;
export type TierPathsInventory = Inventory<TierPathRow>;
export type ChoresInventory = Inventory<ChoreRow>;
export type EnvVarsInventory = Inventory<EnvVarRow>;
export type PagesInventory = Inventory<PageRow>;
export type ConfigInventory = Inventory<ConfigRow>;
export type CiGatesInventory = Inventory<CiGateRow>;
export type UnitsScriptsInventory = Inventory<UnitScriptRow>;
export type ClassesInventory = Inventory<ClassRow>;
export type SkillsInventory = Inventory<SkillRow>;
export type AdrsInventory = Inventory<AdrRow>;
export type AreasInventory = Inventory<AreaRow>;

/**
 * The emitted form of a value: every `line` key on a path-bearing source
 * object is dropped, and a `readSites` list that thereby collapses to
 * repeated same-path entries keeps the first of each path (order preserved).
 */
function emit(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => emit(v));
    if (key !== "readSites") return items;
    const seen = new Set<string>();
    return items.filter((it) => {
      const p = (it as { path?: string }).path ?? "";
      if (seen.has(p)) return false;
      seen.add(p);
      return true;
    });
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const isSourceRef = typeof (value as { path?: unknown }).path === "string";
    for (const [k, v] of Object.entries(value)) {
      if (k === "line" && isSourceRef) continue;
      out[k] = emit(v, k);
    }
    return out;
  }
  return value;
}

/** The committed byte form: two-space JSON + trailing newline, internal line numbers stripped (#5262). */
export function serializeInventory<Row>(inventory: Inventory<Row>): string {
  return `${JSON.stringify(emit(inventory), null, 2)}\n`;
}
