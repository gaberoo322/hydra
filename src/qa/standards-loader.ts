/**
 * Coding-standards loader (S4, #5260; ADR-0046, #5186).
 *
 * `CODING_STANDARDS.md` at a reviewed repo's ROOT is the Standards reviewer's
 * rule catalog. This module owns the file's rule grammar, its integrity rules
 * and the word-count ratchet comparison. Everything is pure except the one
 * injected read; nothing here throws — callers get result objects.
 *
 * Grammar: an h2 area section (`## Code`, `## Tests`, `## Design`, ...) holds
 * h3 rules `### STD-<AREA>-<NAME>`. A rule body runs to the next heading and
 * holds exactly one `enforced-by: <v>[, <v>...]` line, each `<v>` the literal
 * `reviewer` or a repo-relative path. A path may carry one trailing space plus
 * the literal `(advisory)` marker, declaring the check blocks nothing.
 *
 * `countWords` mirrors scripts/ci/skill-size-ratchet.ts (whitespace-split
 * tokens); src/ cannot import scripts/ (tsconfig rootDir), so it is defined here.
 */
import { readFile as fsReadFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../logger.ts";

/** The catalog is inlined into every Standards review, so size is a per-PR token cost. */
export const CODING_STANDARDS_WORD_CEILING = 2000;

const CODING_STANDARDS_FILENAME = "CODING_STANDARDS.md";

/**
 * The one home of the STD rule-ID grammar: two or more segments, so a bare
 * family token such as `STD-PLAYBOOK` is never a rule ID.
 */
export const STD_RULE_ID_RE = /^STD-[A-Z]+(-[A-Z0-9]+)+$/;
const ADVISORY_MARKER_RE = /^(\S+) \(advisory\)$/;
const ID_TOKEN_RE = /\bSTD-[A-Z]+(?:-[A-Z0-9]+)+\b/g;

export function isStandardsRuleId(token: string): boolean {
  return STD_RULE_ID_RE.test(token);
}

export interface StandardsRule {
  id: string;
  area: string;
  /** Bare refs: the `(advisory)` marker is stripped. */
  enforcedBy: string[];
  /** Subset of `enforcedBy` whose line carried the `(advisory)` marker. */
  advisory: string[];
  /** Count of `enforced-by:` lines found in the body (integrity wants exactly 1). */
  enforcedByLines: number;
  body: string;
}

export interface StandardsSection {
  area: string;
  ruleIds: string[];
}

export interface ParsedStandards {
  sections: StandardsSection[];
  rules: StandardsRule[];
}

type IntegrityCode =
  | "ceiling-exceeded"
  | "duplicate-rule-id"
  | "invalid-rule-id"
  | "missing-enforced-by"
  | "dangling-enforced-by"
  | "unwired-enforced-by"
  | "check-does-not-name-rule"
  | "dangling-fence-id"
  | "missing-section"
  | "empty-section";

export interface IntegrityProblem {
  code: IntegrityCode;
  message: string;
}

export type LoadResult =
  | { ok: true; found: true; path: string; text: string; parsed: ParsedStandards }
  | { ok: true; found: false; path: string }
  | { ok: false; code: "standards-read-failed"; path: string; message: string };

/** Whitespace-token word count. Pure. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => w.length > 0).length;
}

/** Parse the catalog. Pure; never throws. */
export function parseCodingStandards(text: string): ParsedStandards {
  const sections: StandardsSection[] = [];
  const rules: StandardsRule[] = [];
  let area: string | null = null;
  let current: StandardsRule | null = null;
  let section: StandardsSection | null = null;
  const bodyLines: string[] = [];

  const flush = () => {
    if (!current) return;
    current.body = bodyLines.join("\n").trim();
    const values: string[] = [];
    const advisory: string[] = [];
    let count = 0;
    for (const line of bodyLines) {
      const m = /^\s*enforced-by:\s*(.*)$/.exec(line);
      if (!m) continue;
      count++;
      for (const v of m[1].split(",")) {
        const t = v.trim();
        if (!t) continue;
        const marked = ADVISORY_MARKER_RE.exec(t);
        if (marked && marked[1] !== "reviewer") {
          values.push(marked[1]);
          advisory.push(marked[1]);
        } else {
          values.push(t);
        }
      }
    }
    current.enforcedBy = values;
    current.advisory = advisory;
    current.enforcedByLines = count;
    bodyLines.length = 0;
    current = null;
  };

  for (const line of String(text ?? "").split(/\r?\n/)) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flush();
      const id = h3[1];
      current = { id, area: area ?? "", enforcedBy: [], advisory: [], enforcedByLines: 0, body: "" };
      rules.push(current);
      section?.ruleIds.push(id);
      continue;
    }
    if (h2 && !line.startsWith("###")) {
      flush();
      area = h2[1];
      section = { area, ruleIds: [] };
      sections.push(section);
      continue;
    }
    if (/^#\s/.test(line)) {
      flush();
      continue;
    }
    if (current) bodyLines.push(line);
  }
  flush();
  return { sections, rules };
}

export interface IntegrityDeps {
  /** Raw CLAUDE.md text, scanned for `STD-*` fence tokens. Omit to skip. */
  claudeMdText?: string;
  /** Does this repo-relative path exist? Injected so tests need no filesystem. */
  pathExists: (relPath: string) => boolean;
  /** Section areas that must exist with >=1 rule. Default: Tests, Design. */
  requiredSections?: string[];
  /**
   * Is this cited path wired into a required (blocking) job? Omit to skip the
   * `unwired-enforced-by` rule (Target catalogs, packet builder).
   */
  requiredWiring?: (relPath: string) => boolean;
  /** Text of a cited path, or null when unreadable. Omit to skip `check-does-not-name-rule`. */
  readText?: (relPath: string) => string | null;
}

/** Check the catalog's structural integrity. Pure; never throws. */
export function checkStandardsIntegrity(
  text: string,
  parsed: ParsedStandards,
  deps: IntegrityDeps,
): IntegrityProblem[] {
  const problems: IntegrityProblem[] = [];
  const add = (code: IntegrityCode, message: string) => problems.push({ code, message });

  const words = countWords(text);
  if (words > CODING_STANDARDS_WORD_CEILING) {
    add("ceiling-exceeded", `${CODING_STANDARDS_FILENAME} has ${words} words; ceiling is ${CODING_STANDARDS_WORD_CEILING}`);
  }

  const seen = new Set<string>();
  for (const r of parsed.rules) {
    if (!STD_RULE_ID_RE.test(r.id)) add("invalid-rule-id", `rule heading "${r.id}" does not match ${STD_RULE_ID_RE}`);
    if (seen.has(r.id)) add("duplicate-rule-id", `rule id ${r.id} is defined more than once`);
    seen.add(r.id);
    if (r.enforcedByLines !== 1 || r.enforcedBy.length === 0) {
      add("missing-enforced-by", `${r.id} needs exactly one non-empty "enforced-by:" line (found ${r.enforcedByLines})`);
    }
    for (const v of r.enforcedBy) {
      if (v === "reviewer") continue;
      let exists = false;
      try {
        exists = deps.pathExists(v);
      } catch (err) {
        logger.error({ err, v }, "[standards-loader] pathExists threw");
      }
      if (!exists) add("dangling-enforced-by", `${r.id} cites enforced-by path "${v}" which does not exist`);
    }
    for (const v of r.enforcedBy) {
      if (v === "reviewer") continue;
      if (deps.requiredWiring && !r.advisory.includes(v)) {
        let wired = false;
        try {
          wired = deps.requiredWiring(v);
        } catch (err) {
          logger.error({ err, v }, "[standards-loader] requiredWiring threw");
        }
        if (!wired) {
          add("unwired-enforced-by", `${r.id} cites "${v}" as enforcement but no required job runs it; wire it or mark it "${v} (advisory)"`);
        }
      }
      if (deps.readText) {
        let src: string | null = null;
        try {
          src = deps.readText(v);
        } catch (err) {
          logger.error({ err, v }, "[standards-loader] readText threw");
        }
        if (src !== null && !new RegExp(`\\b${r.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src)) {
          add("check-does-not-name-rule", `${r.id} cites "${v}", but that file never names ${r.id}`);
        }
      }
    }
  }

  for (const area of deps.requiredSections ?? ["Tests", "Design"]) {
    const s = parsed.sections.find((x) => x.area.toLowerCase() === area.toLowerCase());
    if (!s) add("missing-section", `required section "## ${area}" is missing`);
    else if (s.ruleIds.length === 0) add("empty-section", `section "## ${area}" has no rules`);
  }

  const defined = new Set(parsed.rules.map((r) => r.id));
  const scan = (source: string, label: string, stripOwnHeadings: boolean) => {
    const body = stripOwnHeadings ? source.replace(/^###\s+.*$/gm, "") : source;
    for (const tok of new Set(body.match(ID_TOKEN_RE) ?? [])) {
      if (!defined.has(tok)) add("dangling-fence-id", `${label} references ${tok}, which names no defined rule`);
    }
  };
  scan(text, CODING_STANDARDS_FILENAME, true);
  if (typeof deps.claudeMdText === "string") scan(deps.claudeMdText, "CLAUDE.md", false);

  return problems;
}

export interface WordBaselineEntry {
  words: number;
}
export interface WordBaseline {
  files: Record<string, WordBaselineEntry>;
}
export type RatchetCode = "word-count-grew" | "word-count-untightened" | "baseline-over-ceiling" | "baseline-missing";
export interface RatchetProblem {
  code: RatchetCode;
  file: string;
  message: string;
}

/**
 * Two-sided word ratchet: growth fails, shrink fails (print the number to
 * paste), and a baseline may never exceed the ceiling. Pure; never throws.
 */
export function compareWordBaseline(
  baseline: WordBaseline,
  actual: Record<string, number>,
): RatchetProblem[] {
  const out: RatchetProblem[] = [];
  for (const [file, words] of Object.entries(actual)) {
    const entry = baseline?.files?.[file];
    if (!entry || typeof entry.words !== "number") {
      out.push({ code: "baseline-missing", file, message: `${file} has no baseline; set words to ${words}` });
      continue;
    }
    if (file === CODING_STANDARDS_FILENAME && entry.words > CODING_STANDARDS_WORD_CEILING) {
      out.push({ code: "baseline-over-ceiling", file, message: `${file} baseline ${entry.words} exceeds ceiling ${CODING_STANDARDS_WORD_CEILING}` });
    }
    if (words > entry.words) {
      out.push({ code: "word-count-grew", file, message: `${file} grew to ${words} words (baseline ${entry.words}); trim it, or bump the baseline deliberately in this PR` });
    } else if (words < entry.words) {
      out.push({ code: "word-count-untightened", file, message: `${file} shrank to ${words} words (baseline ${entry.words}); tighten the baseline: set "words": ${words}` });
    }
  }
  return out;
}

export interface LoaderDeps {
  readFile: (path: string) => Promise<string>;
  /** Info sink for the logged ENOENT skip; defaults to the src/logger.ts pino seam. */
  log: (fields: Record<string, unknown>, msg: string) => void;
}

/**
 * Load `<repoRoot>/CODING_STANDARDS.md` and nothing else. ENOENT is a
 * legitimate "no catalog" state; any other read error is surfaced.
 */
export async function loadCodingStandards(
  repoRoot: string,
  deps: Partial<LoaderDeps> = {},
): Promise<LoadResult> {
  const readFile = deps.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
  const log = deps.log ?? ((fields: Record<string, unknown>, msg: string) => logger.info(fields, msg));
  const path = join(repoRoot, CODING_STANDARDS_FILENAME);
  let text: string;
  try {
    text = await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      log({ path }, "[standards-loader] no CODING_STANDARDS.md at repo root; skipping the catalog");
      return { ok: true, found: false, path };
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, path }, "[standards-loader] failed to read file");
    return { ok: false, code: "standards-read-failed", path, message };
  }
  return { ok: true, found: true, path, text, parsed: parseCodingStandards(text) };
}

export interface StandardsCliOutput {
  found: boolean;
  path: string;
  ruleIds: string[];
  text?: string;
}

/**
 * CLI body for the Target QA playbook: `--repo-root <dir>` -> one JSON object.
 * An absent catalog is exit 0 with `found:false`; a non-ENOENT read failure is
 * exit 1 so the run aborts before any reviewer is spawned; bad usage is exit 2.
 * Never throws.
 */
export async function runStandardsCli(
  argv: string[],
  deps: Partial<LoaderDeps> = {},
): Promise<{ exitCode: 0 | 1 | 2; output: StandardsCliOutput | { error: string } }> {
  const i = argv.indexOf("--repo-root");
  const repoRoot = i >= 0 ? argv[i + 1] : undefined;
  if (!repoRoot) return { exitCode: 2, output: { error: "usage: standards-loader.ts --repo-root <dir>" } };
  let r: Awaited<ReturnType<typeof loadCodingStandards>>;
  try {
    r = await loadCodingStandards(repoRoot, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, repoRoot }, "[standards-loader] catalog load threw");
    return { exitCode: 1, output: { error: `standards-load-threw: ${message}` } };
  }
  if (r.ok === false) return { exitCode: 1, output: { error: `${r.code}: ${r.message}` } };
  if (r.found === false) return { exitCode: 0, output: { found: false, path: r.path, ruleIds: [] } };
  const ruleIds = r.parsed.rules.map((x) => x.id).filter(isStandardsRuleId);
  return { exitCode: 0, output: { found: true, path: r.path, ruleIds, text: r.text } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { exitCode, output } = await runStandardsCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(output)}\n`, () => process.exit(exitCode));
}
