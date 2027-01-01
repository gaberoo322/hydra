#!/usr/bin/env -S npx tsx
/**
 * Playbook vocabulary ratchet (issue #5500, epic #5492).
 *
 * The playbook authoring standard (CODING_STANDARDS.md, the STD-PLAYBOOK-* rules) says a
 * playbook describes current behaviour, points at a fact's home instead of
 * copying it, and reads the Target's shape from the Target facts seam. This
 * module counts the mechanically detectable breaches of that standard in every
 * operator playbook and fragment, and caps each count per file with a
 * shrink-only baseline. It enforces STD-PLAYBOOK-POINT-DONT-RESTATE,
 * STD-PLAYBOOK-CURRENT-BEHAVIOUR, STD-PLAYBOOK-TARGET-SEAM and
 * STD-PLAYBOOK-LOGIC-IN-SCRIPTS.
 *
 * The same detector also backs the ADR-corpus ratchet (`adrVocabularyRatchet`,
 * ADR-0037 Decision 7), exported below with its own baseline; the CLI entry
 * runs the playbook ratchet.
 *
 * The banned shapes are the entries of the three tables below (LINE_SHAPES,
 * FENCE_SHAPES, FILE_SHAPES); each entry carries its own description in the
 * comment above it. Adding a shape is one entry in one table plus its hit and
 * non-hit fixture rows in the test.
 *
 * A line that starts with `Historical:` (the existing playbook provenance
 * convention, HISTORICAL_EXEMPT_RE) is exempt from every shape. The exemption
 * covers that physical line only: the continuation lines of a hard-wrapped note
 * are counted, so a provenance note is written on one line.
 *
 * The baseline (scripts/ci/playbook-vocabulary-baseline.json) holds one count
 * per file per shape. A count above its baseline fails; a count below it fails
 * too until the baseline is lowered, so a removed phrase cannot creep back.
 *
 * The functions that decide are pure. The filesystem is touched only by
 * `scanRepo`, `loadBaseline` and `main`. Run by
 * test/playbook-vocabulary-ratchet.test.mts in the required suite.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderShell } from "../target/print-target-facts.ts";
import { renderCapabilityShell } from "../target/target-capabilities.ts";
import { fenceStep, type OpenFence } from "./markdown-fence.ts";
import { attributedSymbols, isTargetPlaybook, listPlaybooks } from "./playbook-reference-check.ts";
import { defineRatchet, runIfCli } from "./ratchet.ts";
import { REPO_ROOT, escapeRegExp } from "./seam-check-lib.ts";
import { HISTORICAL_EXEMPT_RE, classifyFile } from "./target-coupling-check.ts";

export const STANDARD_REL = "CODING_STANDARDS.md";

/** One occurrence before its shape is attached: what an entry's scan returns. `line` is 1-based. */
export interface ScanHit {
  line: number;
  phrase: string;
  /** Weight of this hit in the per-shape count; absent means 1 (shell-lines sets the block size). */
  count?: number;
}

/** One banned-shape occurrence. */
export interface Hit extends ScanHit {
  shape: Shape;
}

export type ShapeCounts = Partial<Record<Shape, number>>;

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Status and history phrases. "used to" is excluded after a passive auxiliary
 * ("is used to compute"), where it states purpose and not history.
 */
const STATUS_RE = new RegExp(
  [
    "\\bnot yet\\b",
    "\\bcurrently\\b",
    "\\bformerly\\b",
    "\\bno longer\\b",
    "(?<!\\b(?:is|are|be|been|being|was|were|get|gets|got) )\\bused to\\b",
    "\\b(?:until|once|after|when) (?:issue |PR )?#\\d+(?: (?:lands|merges|ships|is merged|is fixed))?",
    "\\b(?:shadow|enforce)[- ]mode\\b",
    "\\brollout\\b",
  ].join("|"),
  "gi",
);

/** `src/foo.ts:42`, `scripts/x.py:10-20` — a line cite into a source file. */
const LINE_CITE_RE = /[\w./-]+\.(?:ts|mts|tsx|jsx|js|mjs|py|sh):\d+(?:-\d+)?/g;

/** `#1234`, `issue #1234`, `PR #1234`, `per #1234`: 3 to 5 literal digits, so `#N` placeholders never match. */
const ISSUE_CITE_RE = /(?:\b(?:issue|PR|per) )?#\d{3,5}\b/g;

/** A template token the issue-tracker contract needs literally; removed before the issue-cite scan. */
const TEMPLATE_TOKEN_RE = /(?:Closes|Fixes|Resolves|Refs?|Part of|Blocked by|Parent)\s*:?\s*#\d+/g;

/** Retention and back-compat phrasing (closed list). */
const BACK_COMPAT_RE = /\bkept for\b|\blegacy\b|\bretained\b|\bpreviously\b|\bback-compat(?:ible|ibility)?\b/gi;
const PHASE_RE = /\b[Pp]hase [A-Z]\b/g;

/**
 * symbol-cite token forms. (i) a constant of 2+ segments, not behind `$` or `{`
 * (a shell variable read) and not a filename stem; (ii) a camelCase call; (iii) a
 * `.dotted.field` path of 2+ segments, not a filename or glob.
 */
const CONST_TOKEN_RE = /(?<![\w${])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?!\w)(?!\.[a-z])/g;
const CALL_TOKEN_RE = /(?<!\w)[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\(\)/g;
const FIELD_TOKEN_RE = /(?<![\w/*.])\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+/g;
const FILE_EXT_TAIL_RE = /\.(?:ts|mts|tsx|js|mjs|md|json|yml|yaml|py|sh|toml|txt|tap)$/;

/** An invariant id: `INV-` plus one to three digits or one capital letter. */
const INVARIANT_ID = "INV-(?:\\d{1,3}|[A-Z])";
const INVARIANT_RE = new RegExp(`\\b${INVARIANT_ID}\\b`, "g");
/** The label that opens a definition bullet (`- **INV-A** — ...`); removed by token before the scan. */
const INVARIANT_DEFINITION_RE = new RegExp(
  `^(\\s*(?:>\\s*)*(?:[-*+]|\\d+\\.)\\s+)\\**${INVARIANT_ID}\\**(?=\\s*[\\u2014:-])`,
);

/** PR-process meta-commentary (closed list); bare "follow-up" and "this PR" are live procedure and never match. */
const PROCESS_META_RE = new RegExp(
  [
    "\\btracked (?:as a (?:separate )?follow-up|separately)\\b",
    "\\bseparate follow-up\\b",
    "\\bin a (?:separate |later )?follow-up (?:PR|issue|slice|change)\\b",
    "\\bout of scope for this (?:PR|change|issue|slice)\\b",
    "\\bin scope (?:of|for) this (?:PR|change|issue|slice)\\b",
    "\\bthis PR['\u2019]s scope\\b",
  ].join("|"),
  "gi",
);

/** A step or gate number: `Step 0.6`, `child-step 7a`, `parent-Step 2`, `Gate 1`. */
const STEP_LABEL = "(?:(?:child-|parent-)?[Ss]tep \\d+(?:\\.\\d+)*[a-z]?|Gate \\d+)";
const STEP_CITE_RE = new RegExp(`\\b${STEP_LABEL}\\b`, "g");
/** The step or gate label that opens a heading or definition bullet; removed by token before the scan. */
const STEP_DEFINITION_RE = new RegExp(
  `^(\\s*(?:>\\s*)*(?:#{1,6}\\s+|(?:[-*+]|\\d+\\.)\\s+)?\\**)${STEP_LABEL}(?=\\**\\s*(?:[:.\\u2014\\u2013-]|'s|$))`,
);

/**
 * The duration pattern sources, one home (STD-DESIGN-NO-REIMPLEMENT): a digit run plus a duration unit
 * (`24h`, `90 min`, `7 days`) and its hyphenated adjective form (`45-day`). Strings, not a compiled
 * regex, because each consumer composes them differently (the taxonomy tests join them with other
 * alternatives; the `unit-number` shape wraps them in a lookbehind).
 */
export const DURATION_PATTERNS: readonly string[] = [
  String.raw`\d+\s?(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)\b`,
  String.raw`\d+-(?:second|minute|hour|day|week)s?\b`,
];

/** The closed non-duration nouns the `unit-number` shape counts after a digit run. */
const UNIT_NOUNS = "(?:percentage points?|classes|rounds?|tokens)";
/** A digit run (not after `#`, a word character or `.`) before a duration unit or a closed noun. */
const UNIT_NUMBER_RE = new RegExp(
  `(?<![#\\w.])(?:${DURATION_PATTERNS.join("|")}|\\d+[ -]${UNIT_NOUNS}\\b)`,
  "g",
);
/** Tokens that look like a duration but are not: an HTTP status plural (`404s`) and a numbered label (`Step 2d`, `Phase 2d`, `Gate 1`). */
const UNIT_NUMBER_STRIP_RE = new RegExp(`\\b[45]\\d\\ds\\b|\\b(?:${STEP_LABEL}|Phase \\d+[a-z]?)`, "g");

/** An `/api/<letter…>` route path whose preceding character is not a letter, `_`, `.` or `-`, so a source path (`src/api/x.ts`) never hits. */
const ROUTE_CITE_RE = /(?<![A-Za-z_.-])\/api\/[A-Za-z][\w\-/:.{}<>$]*/g;
/** The exit word family, optionally `code`/`status` and `of`/`is`, then a digit run; the digit is what is counted. */
const EXIT_CODE_RE = /\bexit(?:s|ed|ing)?(?: (?:code|status))?(?: (?:of|is))? \d+\b/gi;

/** A `mktemp` command word; a `trap` word anywhere in the same fenced shell block discharges every mktemp in it. Both are matched against the shared shell view's code text, so comments and strings are not read and a backslash-wrapped command is one command. */
const MKTEMP_RE = /\bmktemp\b/g;
const TRAP_RE = /\btrap\b/;

/** A count before a constant: a cardinal word (one to twelve) or digit run, a space, an optional backtick, then a SCREAMING_SNAKE constant with an underscore. A `#NNNN` digit run never matches. */
const CARDINALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const COUNT_BEFORE_CONST_RE = new RegExp(
  `(?<![#\\w.])(?:(?:${CARDINALS.map((w) => `[${w[0]}${w[0].toUpperCase()}]${w.slice(1)}`).join("|")})|\\d+) \`?${CONST_TOKEN_RE.source}`,
  "g",
);

/** A base-branch literal: `origin/main`, a backticked `main`, `--base main`, `--base=main`, `branch=main`, `origin main`, `checkout main`, each as a whole word (so "main checkout", "shipped-on-main" and `origin/mainline` never match). */
const BASE_BRANCH_LITERAL_RE = /(?<![\w/-])(?:origin\/main|--base[ =]main|branch=main|origin main|checkout main)(?![\w-])|`main`/g;

const SHELL_INFO = new Set(["bash", "sh", "zsh", "shell"]);

/** An empty line, or an empty blockquote line: what ends a prose paragraph. */
const BLANK_LINE_RE = /^\s*(?:>\s*)*$/;
const BLOCKQUOTE_PREFIX_RE = /^\s*(?:>\s?)+/;

/** two-hop-filing: the create half, and the first-state write that follows it (an issue token, so "re-advance to needs-triage" never matches). */
const ISSUE_CREATE_RE = /\bgh\s+issue\s+create\b/g;
const FIRST_STATE_ADVANCE_RE = /\badvance\s+(?:<[^<>\n]*>|["']?\$\{?\w+\}?["']?|\d+)\s+needs-triage(?![\w-])/g;

/** Split on `sep` at parenthesis depth 0. */
function splitTopLevel(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * The retired terms CONTEXT.md lists under `_Avoid_`. An item qualifies when
 * its parenthetical note says "retired"; a single ordinary lowercase word
 * ("digest", "spec") is left out because it also has live everyday uses.
 */
export function parseAvoidTerms(contextMd: string): string[] {
  const terms = new Set<string>();
  for (const line of contextMd.split("\n")) {
    const m = /^_Avoid_:\s*(.*)$/.exec(line);
    if (!m) continue;
    for (const item of splitTopLevel(m[1], ",")) {
      const paren = item.indexOf("(");
      if (paren === -1 || !/\bretired\b/i.test(item.slice(paren))) continue;
      for (const raw of item.slice(0, paren).split(" / ")) {
        const term = raw.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/\(\)$/, "").trim();
        if (term.length < 3 || /^[a-z]+$/.test(term)) continue;
        terms.add(term);
      }
    }
  }
  return [...terms].sort();
}

function avoidRegex(terms: readonly string[]): RegExp | null {
  if (terms.length === 0) return null;
  const alt = [...terms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  return new RegExp(`(?<![\\w-])(?:${alt})(?![\\w-])`, "gi");
}

/** What a matcher may read besides the line: the avoid-term regex, built once per scan from CONTEXT.md. */
interface MatchContext {
  avoid: RegExp | null;
}

/**
 * One banned shape decided from a single line: its name, where it applies
 * (`all` lines, or `prose` only, never inside a fenced block), a pure matcher
 * returning the matched phrases left to right, and an optional remedy line.
 * The scanner owns fence state and the Historical: exemption; a matcher never sees them.
 */
interface LineEntry {
  shape: string;
  where: "all" | "prose";
  match: (line: string, ctx: MatchContext) => string[];
  help?: string;
}

/** A matcher over one regex; `prep` rewrites the line before the scan (a label or token strip). */
function fromRegex(re: RegExp, prep?: (line: string) => string): (line: string) => string[] {
  return (line) => Array.from((prep ? prep(line) : line).matchAll(re), (m) => m[0]);
}

/** symbol-cite: constants, camelCase calls and .dotted.field paths, minus filenames and attributed symbols. */
function matchSymbolCites(line: string): string[] {
  const attributed = attributedSymbols(line);
  const out: string[] = [];
  for (const re of [CONST_TOKEN_RE, CALL_TOKEN_RE, FIELD_TOKEN_RE]) {
    for (const m of line.matchAll(re)) {
      const tok = m[0];
      if (re === FIELD_TOKEN_RE && FILE_EXT_TAIL_RE.test(tok)) continue;
      if (attributed.has(tok)) continue;
      out.push(tok);
    }
  }
  return out;
}

/** A backtick code span; the inline-write-curl shape reads each span on its own. */
const CODE_SPAN_RE = /`([^`\n]+)`/g;
const CURL_WORD_RE = /\bcurl\b/;
/** A write method flag: `-X POST`, `-XPOST`, a clustered `-sX POST`, `--request=DELETE`. */
const CURL_WRITE_METHOD_RE = /(?<!\S)(?:-[A-Za-z]*X\s*|--request[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b/i;
/** A request-body flag: `-d`, a clustered `-sd`, `--data` and its `--data-*` forms, `--json`, `-F`, `--form`; a value may be glued to the flag (`-d'{}'`, `-d@f`, `-Fa=b`). */
const CURL_BODY_FLAG_RE = /(?<!\S)(?:-[A-Za-z]*[dF]|--data[\w-]*|--json|--form\b)/;
/** A retry flag: any `--retry*` flag. */
const CURL_RETRY_FLAG_RE = /(?<!\S)--retry[\w-]*/;

/** inline-write-curl: one hit per prose code span holding a `curl` that writes (method or body flag) or retries. */
function matchInlineWriteCurl(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(CODE_SPAN_RE)) {
    const span = m[0];
    if (!CURL_WORD_RE.test(span)) continue;
    if (CURL_WRITE_METHOD_RE.test(span) || CURL_BODY_FLAG_RE.test(span) || CURL_RETRY_FLAG_RE.test(span)) out.push(span);
  }
  return out;
}

/** Every shape decided from one line, one entry each; findHits walks this table. */
export const LINE_SHAPES = [
  /** status: a status or history phrase: "not yet", "currently", "formerly", "no longer", "used to", "until #N", a rollout label. */
  { shape: "status", where: "all", match: fromRegex(STATUS_RE) },
  /** line-cite: a file-and-line-number cite into a source file. */
  { shape: "line-cite", where: "all", match: fromRegex(LINE_CITE_RE) },
  /** avoid-term: a term CONTEXT.md lists under _Avoid_ and marks retired; the list is parsed from CONTEXT.md at run time, never restated here. */
  { shape: "avoid-term", where: "all", match: (line, ctx) => (ctx.avoid ? fromRegex(ctx.avoid)(line) : []) },
  /** issue-cite: a bare `#NNN` issue or PR number in prose (not in a fenced block; a `Closes #N`-style template token is exempt by token). */
  { shape: "issue-cite", where: "prose", match: fromRegex(ISSUE_CITE_RE, (l) => l.replace(TEMPLATE_TOKEN_RE, "")) },
  /** back-compat: a retention or back-compat phrase: "kept for", "legacy", "retained", "previously", "back-compat", "Phase B". */
  {
    shape: "back-compat",
    where: "prose",
    match: (line) => [...fromRegex(BACK_COMPAT_RE)(line), ...fromRegex(PHASE_RE)(line)],
  },
  /** symbol-cite: a code symbol copied into prose: a SCREAMING_SNAKE constant, a camelCase() call or a .dotted.field path (not in a fenced block; a `$VAR`/`${VAR}` shell read, a filename or glob, and a symbol tied to its file by an attribution phrase are exempt). */
  {
    shape: "symbol-cite",
    where: "prose",
    match: matchSymbolCites,
    help: "symbol-cite: attribute the symbol to its file with an attribution phrase (so playbook-reference-check resolves it), or name the fact's home without copying the symbol.",
  },
  /** invariant-cite: an `INV-<n>` or `INV-<A>` invariant id in prose (not in a fenced block; the label that opens a definition bullet is exempt by token: that bullet is the invariant's home). */
  {
    shape: "invariant-cite",
    where: "prose",
    match: fromRegex(INVARIANT_RE, (l) => l.replace(INVARIANT_DEFINITION_RE, "$1")),
    help: "invariant-cite: name the invariant's home (the design-concept artifact, or the assert_invariants.py docstring) instead of copying the invariant id.",
  },
  /** process-meta: PR-process meta-commentary, a closed list of phrases such as "tracked as a follow-up" or "out of scope for this PR" (not in a fenced block). */
  { shape: "process-meta", where: "prose", match: fromRegex(PROCESS_META_RE) },
  /** step-cite: a step or gate number copied into prose: `Step 0.6`, `child-step 7a`, `Gate 1`. Scanned on every line, fenced or not; the label that opens a heading or definition bullet is exempt by token and the rest of that line is still scanned. */
  {
    shape: "step-cite",
    where: "all",
    match: fromRegex(STEP_CITE_RE, (l) => l.replace(STEP_DEFINITION_RE, "$1")),
    help: "step-cite: name the step by what it does, or link its heading, instead of copying its number (a step number drifts on every insertion or retitle).",
  },
  /** count-before-const: a cardinal word (one to twelve) or digit run directly before a SCREAMING_SNAKE constant (not in a fenced block); the count restates the constant's home and drifts when it changes. */
  {
    shape: "count-before-const",
    where: "prose",
    match: fromRegex(COUNT_BEFORE_CONST_RE),
    help: "count-before-const: drop the number (\"the VERIFIER_CORE_PATHS files\"); the constant's home owns the count (STD-PLAYBOOK-POINT-DONT-RESTATE).",
  },
  /** unit-number: a digit run directly before a duration unit (`24h`, `7 days`, `45-day`) or one of `percentage points`, `classes`, `rounds`, `tokens` (not in a fenced block; an HTTP status plural and a `Step`/`Phase`/`Gate` label are stripped first). The number restates its owner's value and drifts when it changes. */
  {
    shape: "unit-number",
    where: "prose",
    match: fromRegex(UNIT_NUMBER_RE, (l) => l.replace(UNIT_NUMBER_STRIP_RE, " ")),
    help: "unit-number: name the owning constant, column or script instead of copying the number and its unit (STD-PLAYBOOK-POINT-DONT-RESTATE).",
  },
  /** route-cite: an `/api/<segment>` route path copied into prose (not in a fenced block; a source path such as `src/api/x.ts` is not a route). */
  {
    shape: "route-cite",
    where: "prose",
    match: fromRegex(ROUTE_CITE_RE),
    help: "route-cite: describe the endpoint in words or name the module that serves it instead of copying the route path (STD-PLAYBOOK-POINT-DONT-RESTATE).",
  },
  /** exit-code: an exit-code number copied into prose ("exits 1", "exit code 2"; not in a fenced block). The digit is counted, so "a non-zero exit means X" stays legal. */
  {
    shape: "exit-code",
    where: "prose",
    match: fromRegex(EXIT_CODE_RE),
    help: "exit-code: say what a non-zero exit means, or name the script that owns the code, instead of copying the digit (STD-PLAYBOOK-POINT-DONT-RESTATE).",
  },
  /** inline-write-curl: a prose code span holding a `curl` with a write method (`-X POST`), a request-body flag (`-d`, `--data*`, `--json`, `-F`) or a retry flag (`--retry*`), table cells included (not in a fenced block). The hit phrase is the span. */
  {
    shape: "inline-write-curl",
    where: "prose",
    match: matchInlineWriteCurl,
    help: "inline-write-curl: move the call into a tested script that owns the retry tuning and what a non-zero exit means, and name the script (STD-PLAYBOOK-LOGIC-IN-SCRIPTS).",
  },
  /** base-branch-literal: a hardcoded base-branch name (`origin/main`, a `main` code span, `--base main`, `branch=main`, `origin main`, `checkout main`); a Target playbook reads the seam's TARGET_BASE_BRANCH instead. Scanned on every line, fenced or not. */
  {
    shape: "base-branch-literal",
    where: "all",
    match: fromRegex(BASE_BRANCH_LITERAL_RE),
    help: "base-branch-literal: read the base branch from the seam (`${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}`) or say 'the base branch'; never name `main`.",
  },
] as const satisfies readonly LineEntry[];

/** What a fence scan is told when a fence opens: the lowercased first info word, the 1-based opener line, and the names bound for every block of this file. */
interface FenceView {
  info: string;
  line: number;
  bound: ReadonlySet<string>;
}

/**
 * One line inside an open fence as a fence scan reads it: the shared shell view of the line, never its raw
 * text (so a shape cannot match a comment or a quoted string by reading around the view). `historical` marks a
 * `Historical:` line, `marker` a non-closing inner fence marker (its `code` and `expanded` are empty).
 */
interface FenceLine {
  line: number;
  historical: boolean;
  marker: boolean;
  /** The line outside any comment, string or heredoc body (a shell fence); the blockquote-stripped line in any other fence. */
  code: string;
  /** The line as the shell expands it: comments and single-quoted text dropped, double-quoted text kept (a shell fence). */
  expanded: string;
  /** The line as a call scan reads it: `expanded` plus single-quoted text (a shell fence); the blockquote-stripped line in any other fence. */
  calls: string;
}

/** One fenced shell block as the shared view saw it: the opener line and every line of the fence, markers included. */
interface ShellFence {
  line: number;
  lines: readonly FenceLine[];
}

/**
 * The one place a fence's raw lines become scan text. A shell fence (SHELL_INFO) drives one `shellStripper`
 * across its lines, the blockquote prefix removed once; any other fence passes its blockquote-stripped text through,
 * since no shape reads it as shell. Every walker over fenced lines opens its fence here.
 */
function openFenceView(info: string): (raw: string, line: number, historical: boolean, marker: boolean) => FenceLine {
  const strip = SHELL_INFO.has(info) ? shellStripper() : null;
  return (raw, line, historical, marker) => {
    if (marker) return { line, historical, marker, code: "", expanded: "", calls: "" };
    const text = raw.replace(BLOCKQUOTE_PREFIX_RE, "");
    const { code, expanded, calls } = strip ? strip(text) : { code: text, expanded: text, calls: text };
    return { line, historical, marker, code, expanded, calls };
  };
}

/** Per-fence state of one fence entry: fed every line of the fence, then asked for its hits when the fence closes. */
interface FenceScan {
  line: (view: FenceLine) => void;
  close: () => ScanHit[];
}

/**
 * One banned shape decided from a whole fenced block. `open` runs once per
 * opened fence and returns fresh state for that fence, or null to decline it.
 */
interface FenceEntry {
  shape: string;
  open: (fence: FenceView) => FenceScan | null;
  /** True when the scan reads the shared shell view of a fenced shell block (SHELL_VIEW_SHAPES lists these). */
  shellView?: true;
  help?: string;
}

/** shell-lines: one hit per fenced shell block, weighted by its line count; every line counts. */
function openShellLines(fence: FenceView): FenceScan | null {
  if (!SHELL_INFO.has(fence.info)) return null;
  let n = 0;
  return {
    line: () => {
      n++;
    },
    close: () => (n > 0 ? [{ line: fence.line, phrase: `${fence.info} fence, ${n} lines`, count: n }] : []),
  };
}

/** mktemp-no-trap: a `mktemp` call in a fenced shell block with no `trap` word anywhere in the block; both words are read outside comments, strings and heredoc bodies. */
function openMktempNoTrap(fence: FenceView): FenceScan | null {
  if (!SHELL_INFO.has(fence.info)) return null;
  const mktemps: ScanHit[] = [];
  let trap = false;
  return {
    line: ({ code, line, historical, marker }) => {
      if (marker) return;
      if (TRAP_RE.test(code)) trap = true;
      if (historical) return;
      for (const m of code.matchAll(MKTEMP_RE)) mktemps.push({ line, phrase: m[0] });
    },
    close: () => (trap ? [] : mktemps),
  };
}

/**
 * The names the Target seam exports, read off the seam's own `--sh` renderers
 * (rendered over empty facts), so a new export is bound here with no edit.
 */
function seamExportNames(): string[] {
  const facts = renderShell({
    name: "",
    githubRepo: "",
    workspace: "",
    serviceName: "",
    webUrl: "",
    manifestRoot: "",
    worktreeRoot: "",
    manifest: {
      ok: true,
      appSubdir: "",
      surface: [],
      surfaceRepoRelative: [],
      verify: { install: "", test: "", typecheck: "", build: "", lint: "" },
    },
  });
  const rendered = Array.from(`${facts}\n${renderCapabilityShell({})}`.matchAll(/^export ([A-Za-z_]\w*)=/gm), (m) => m[1]);
  // The seam also emits exports outside renderShell (the base branch is derived at CLI time): read the seam's own template text.
  const seamSource = readFileSync(join(REPO_ROOT, "scripts/target/print-target-facts.ts"), "utf8");
  const cliTime = Array.from(seamSource.matchAll(/export (TARGET_[A-Z0-9_]+)=/g), (m) => m[1]);
  return [...new Set([...rendered, ...cliTime])];
}

/** Names bound in every fenced shell block of every playbook. */
export const AMBIENT_VARS: ReadonlySet<string> = new Set(["HOME", "HYDRA_ROOT", ...seamExportNames()]);

/** The playbook's own frontmatter `arguments: [a, b]`: the skill loader substitutes `$a` before any shell runs. */
function frontmatterArguments(text: string): string[] {
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  const list = front ? /^arguments:\s*\[([^\]]*)\]/m.exec(front[1]) : null;
  return list ? list[1].split(",").map((a) => a.trim()) : [];
}

/** One shell line: `expanded` is the text the shell expands, `code` the part of it outside any string or heredoc. */
interface ShellLine {
  expanded: string;
  /** `expanded` plus single-quoted text (a command inside `bash -c '...'` is still a call); comments and quoted heredoc bodies stay dropped. */
  calls: string;
  code: string;
}

const HEREDOC_RE = /^<<-?[ \t]*(\\?)(["']?)([A-Za-z_]\w*)\2/;

/**
 * A line-at-a-time quote tracker whose state carries across lines. Single-quoted
 * text, comments and quoted heredoc bodies are dropped; double-quoted text and
 * unquoted heredoc bodies stay in `expanded` only; `$( ... )` restarts normal
 * quoting, inside double quotes too.
 */
function shellStripper(): (line: string) => ShellLine {
  const stack: ('"' | "(")[] = [];
  let single: "'" | "$'" | null = null;
  const heredocs: { tag: string; quoted: boolean }[] = [];
  return (line) => {
    if (heredocs.length > 0 && !single) {
      const doc = heredocs[0];
      if (line.trim() === doc.tag) heredocs.shift();
      else if (!doc.quoted) {
        const body = line.replace(/\\./g, "");
        return { expanded: body, calls: body, code: "" };
      }
      return { expanded: "", calls: "", code: "" };
    }
    let expanded = "";
    let calls = "";
    let code = "";
    const keep = (s: string): void => {
      expanded += s;
      calls += s;
      if (stack[stack.length - 1] !== '"') code += s;
    };
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (single) {
        if (single === "$'" && ch === "\\") i++;
        else if (ch === "'") {
          single = null;
          keep("'");
        } else calls += ch;
        continue;
      }
      if (ch === "\\") {
        if (/^\s*$/.test(line.slice(i + 1))) keep(ch); // a continuation backslash, trailing whitespace tolerated
        i++;
        continue;
      }
      if (ch === "$" && line[i + 1] === "$") {
        i++;
        continue;
      }
      if (ch === "$" && line[i + 1] === "(") {
        keep("$(");
        stack.push("(");
        i++;
        continue;
      }
      if (stack[stack.length - 1] === '"') {
        if (ch === '"') stack.pop();
        keep(ch);
        continue;
      }
      if (ch === "'" || (ch === "$" && line[i + 1] === "'")) {
        single = ch === "'" ? "'" : "$'";
        if (ch === "$") i++;
        keep("'");
        continue;
      }
      if (ch === "#" && (i === 0 || /[\s;&|(]/.test(line[i - 1]))) break;
      if (ch === "<" && line[i + 1] === "<") {
        const doc = HEREDOC_RE.exec(line.slice(i));
        if (doc) heredocs.push({ tag: doc[3], quoted: doc[1] !== "" || doc[2] !== "" });
        const width = line[i + 2] === "<" ? 3 : 2;
        keep(line.slice(i, i + width));
        i += width - 1;
        continue;
      }
      keep(ch);
      if (ch === '"') stack.push('"');
      else if (ch === "(") stack.push("(");
      else if (ch === ")" && stack[stack.length - 1] === "(") stack.pop();
    }
    return { expanded, calls, code };
  };
}

const ASSIGN_RE = /(?:^|[\s;&|(!`{])([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/g;
const FOR_RE = /\bfor\s+([A-Za-z_]\w*)\s+in\b/g;
/** `read` / `mapfile` / `readarray` in command position, capturing the command name and its words up to the next operator. */
const READ_RE = /(?:^|[;&|({!`]|\b(?:while|until|if|then|do|else)\s|\bIFS=\S*)\s*(read|mapfile|readarray)\b([^;&|<>)`]*)/g;
/** The flags of each builtin whose next word is the flag's value, not a variable name. */
const READ_VALUE_FLAG_RE = /^-\w*[dpnNtui]$/;
const MAPFILE_VALUE_FLAG_RE = /^-\w*[dnOsucC]$/;
/** `$NAME`, or `${NAME` with its optional subscript, operator and immediate close brace. */
const VAR_READ_RE = /\$(?:\{[#!]?([A-Za-z_]\w*)(?:\[[^\]]*\])?(:?[-=?+])?(\})?|([A-Za-z_]\w*))/g;

/** The names a `read` / `mapfile` / `readarray` command binds. */
function readTargets(command: string, args: string): string[] {
  const valueFlag = command === "read" ? READ_VALUE_FLAG_RE : MAPFILE_VALUE_FLAG_RE;
  const words = args.trim().split(/\s+/);
  const names: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (valueFlag.test(words[i])) i++;
    else if (/^[A-Za-z_]\w*$/.test(words[i])) names.push(words[i]);
  }
  return names;
}

/** The words of an assignment-only simple command: `VAR=v`, `VAR[i]=v`, `VAR+=v`. */
const ASSIGN_WORD_RE = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;
/** Declaration builtins that may prefix an assignment-only command. */
const DECLARE_BUILTINS = new Set(["local", "readonly", "declare", "typeset", "export"]);
/** Command separators and grouping, so each simple command is looked at alone. */
const COMMAND_SPLIT_RE = /&&|\|\||[;&|(){}`!]/;
/** `$(( ... ))` and `(( ... ))`: bare identifiers inside are reads. */
const ARITH_RE = /\(\(([^)]*)\)\)/g;

/**
 * The names a line's assignment-only simple commands bind, and the names it exports.
 * `VAR=x cmd` (a prefix assignment) and `name=value` argument words are not assignments.
 */
function assignedNames(code: string): { assigned: string[]; exported: string[] } {
  const assigned: string[] = [];
  const exported: string[] = [];
  for (const segment of code.split(COMMAND_SPLIT_RE)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length > 0 && /^(?:then|do|else|elif|if|while|until)$/.test(words[0])) words.shift();
    const builtin = words.length > 0 && DECLARE_BUILTINS.has(words[0]) ? words.shift() : undefined;
    let exports = builtin === "export";
    while (builtin && words.length > 0 && /^-\w+$/.test(words[0])) {
      if (words[0].includes("x")) exports = true;
      words.shift();
    }
    if (words.length === 0) continue;
    if (builtin) {
      // `export V` and `declare -x V` name a variable without assigning it.
      for (const w of words) {
        const m = ASSIGN_WORD_RE.exec(w);
        const bare = /^[A-Za-z_]\w*$/.test(w);
        if (exports && (m || bare)) exported.push(m?.[1] ?? w);
        else if (m) assigned.push(m[1]);
      }
    } else if (words.every((w) => ASSIGN_WORD_RE.test(w))) {
      for (const w of words) assigned.push(ASSIGN_WORD_RE.exec(w)![1]);
    }
  }
  return { assigned, exported };
}

/**
 * The one per-block variable scan unbound-fence-var and dead-fence-var share: one pass over
 * the block's shared shell view, recording what binds, what reads, what is assigned and what is exported.
 */
function scanBlockVars() {
  const binds = new Set<string>();
  const reads = new Map<string, number>();
  const expands = new Set<string>();
  const assigns = new Map<string, number>();
  const exported = new Set<string>();
  let colonCommand = false;
  const feed = ({ code, expanded, line, historical, marker }: FenceLine): void => {
    if (marker) return;
    for (const re of [ASSIGN_RE, FOR_RE]) for (const m of code.matchAll(re)) binds.add(m[1]);
    for (const m of code.matchAll(READ_RE)) for (const name of readTargets(m[1], m[2])) binds.add(name);
    colonCommand ||= /^\s*:\s/.test(code);
    if (!historical) {
      const found = assignedNames(code);
      for (const name of found.assigned) if (!assigns.has(name)) assigns.set(name, line);
      for (const name of found.exported) exported.add(name);
      for (const m of expanded.matchAll(ARITH_RE)) for (const id of m[1].match(/[A-Za-z_]\w*/g) ?? []) expands.add(id);
    }
    for (const [, braced, op, close, bare] of expanded.matchAll(VAR_READ_RE)) {
      const name = braced ?? bare;
      if (!historical) expands.add(name);
      // `${V:=w}` assigns V; `: "${V:?}"` declares V as the block's input.
      if (op?.endsWith("=") || (colonCommand && op?.endsWith("?"))) binds.add(name);
      // An operator supplies a value, tests set-ness or fails loudly; an empty `${V:-}` does none of these.
      if (op && !(op.endsWith("-") && close)) continue;
      // `$_` is the one special parameter spelled like a name.
      if (!historical && name !== "_" && !reads.has(name)) reads.set(name, line);
    }
    if (!code.endsWith("\\")) colonCommand = false;
  };
  return { feed, binds, reads, expands, assigns, exported };
}

/** unbound-fence-var: the reads a block never binds, each at its first read line. Binding is order-insensitive in the block. */
function openUnboundFenceVar(fence: FenceView): FenceScan | null {
  if (!SHELL_INFO.has(fence.info)) return null;
  const scan = scanBlockVars();
  return {
    line: scan.feed,
    close: () =>
      Array.from(scan.reads)
        .filter(([name]) => !scan.binds.has(name) && !fence.bound.has(name))
        .map(([name, line]) => ({ line, phrase: `$${name}` })),
  };
}

/** dead-fence-var: the assignment-only commands whose variable no line of the block expands, each at its first assignment line. Exports are read by a child process. */
function openDeadFenceVar(fence: FenceView): FenceScan | null {
  if (!SHELL_INFO.has(fence.info)) return null;
  const scan = scanBlockVars();
  return {
    line: scan.feed,
    close: () =>
      Array.from(scan.assigns)
        .filter(([name]) => !scan.expands.has(name) && !scan.exported.has(name))
        .map(([name, line]) => ({ line, phrase: `$${name}` })),
  };
}

/** Every shape decided from a whole fenced block, one entry each; findHits walks this table. */
export const FENCE_SHAPES = [
  /** shell-lines: the lines inside fenced shell blocks (bash, sh, zsh, shell), one hit per block carrying its line count. The `Historical:` exemption does not apply: this shape counts a whole fenced block, not a line. */
  { shape: "shell-lines", open: openShellLines },
  /** mktemp-no-trap: a `mktemp` call inside a fenced shell block (bash, sh, zsh, shell) with no `trap` word anywhere in the block; a comment or a quoted string is not read, so a `trap` or `mktemp` named there neither discharges nor counts: a trailing `rm -f` is skipped by an early `|| exit`, so only a `trap ... EXIT` cleans up on every path. One hit per `mktemp` call. */
  {
    shape: "mktemp-no-trap",
    open: openMktempNoTrap,
    shellView: true,
    help: "mktemp-no-trap: add `trap 'rm -f \"$TMP\"' EXIT` in the same fenced block, right after the mktemp; a trailing `rm -f` is skipped by an early `|| exit`. Comments and strings are not read (a `trap` named in one does not count), and a backslash-wrapped command is one command.",
  },
  /** unbound-fence-var: a variable a fenced shell block (bash, sh, zsh, shell) reads and no command in that block binds; each Bash call is a fresh shell, so the value is silently empty. HOME, HYDRA_ROOT, the Target seam's exports and the file's frontmatter arguments are bound everywhere; single-quoted text, comments and quoted heredocs are not read. One hit per variable per block. */
  {
    shape: "unbound-fence-var",
    open: openUnboundFenceVar,
    shellView: true,
    help: "unbound-fence-var: bind the variable in the same fenced block, or declare it as the block's input with a leading `: \"${VAR:?set VAR to <what>}\"` line; shell variables do not survive between Bash calls.",
  },
  /** dead-fence-var: a variable a fenced shell block (bash, sh, zsh, shell) assigns in an assignment-only command (`V=x`, `cmd || V=$?`) and no line of that block expands; each Bash call is a fresh shell and only printed output reaches the reader, so the value is dropped. An exported name is read by a child process and exempt; a prefix assignment (`V=x cmd`), a `name=value` argument word and a `for` / `read` target are not assignments. One hit per variable per block. */
  {
    shape: "dead-fence-var",
    open: openDeadFenceVar,
    shellView: true,
    help: "dead-fence-var: print the value (`echo \"...$VAR...\"`) or drop the assignment; shell variables do not survive between Bash calls, so a variable the block never reads reaches nobody.",
  },
] as const satisfies readonly FenceEntry[];

/** One banned shape decided from a whole file, called once per findHits after the line walk. */
interface FileEntry {
  shape: string;
  /** `shellFences` is the shared shell view of every fenced shell block of the file; a shape reading shell text reads it from there. */
  scan: (file: string, text: string, shellFences: readonly ShellFence[]) => ScanHit[];
  /** True when the scan reads the shared shell view of a fenced shell block (SHELL_VIEW_SHAPES lists these). */
  shellView?: true;
  help?: string;
}

/** One line of a paragraph or fenced block, blockquote prefix removed. */
interface BlockLine {
  line: number;
  text: string;
}

/** The text's raw blocks: blank-line-delimited prose paragraphs and whole non-shell fenced blocks. A `Historical:` line is left out of its block; a fenced shell block is left to the shared shell view. */
function textBlocks(text: string): BlockLine[][] {
  const blocks: BlockLine[][] = [[]];
  let fence: OpenFence | null = null;
  let shell = false;
  text.split("\n").forEach((line, i) => {
    const step = fenceStep(line, fence);
    if (step.kind === "open" || step.kind === "close") {
      fence = step.kind === "open" ? step.fence : null;
      shell = step.kind === "open" && SHELL_INFO.has(step.info);
      blocks.push([]);
    } else if (shell) {
      // intentional: a shell fence's lines reach two-hop-filing through the shared shell view, not as raw text
    } else if (!fence && BLANK_LINE_RE.test(line)) {
      blocks.push([]);
    } else if (!HISTORICAL_EXEMPT_RE.test(line)) {
      blocks[blocks.length - 1].push({ line: i + 1, text: line.replace(BLOCKQUOTE_PREFIX_RE, "") });
    }
  });
  return blocks;
}

/**
 * The logical lines of a block: a line ending in a backslash continues onto the next, the backslash dropped and the
 * pieces joined by one space. A logical line carries its first physical line. The one continuation join of this module.
 */
function joinContinuations(lines: readonly BlockLine[]): BlockLine[] {
  const out: BlockLine[] = [];
  let pending: BlockLine | null = null;
  for (const { line, text } of lines) {
    const piece = text.replace(/\\\s*$/, "");
    if (pending) pending.text += ` ${piece}`;
    else pending = { line, text: piece };
    if (piece !== text) continue;
    out.push(pending);
    pending = null;
  }
  if (pending) out.push(pending);
  return out;
}

/** The blocks two-hop-filing pairs within, as logical lines: each raw prose or non-shell block, and each fenced shell block read through the shared view (comments and single-quoted text dropped). */
function twoHopBlocks(text: string, shellFences: readonly ShellFence[]): BlockLine[][] {
  const shell = shellFences.map((f) =>
    f.lines.filter((l) => !l.marker && !l.historical).map((l) => ({ line: l.line, text: l.expanded })),
  );
  return [...textBlocks(text), ...shell].map(joinContinuations);
}

/** One hit per first-state advance that follows a non-Target `gh issue create` in the same block of logical lines. */
function twoHopHits(block: readonly BlockLine[]): ScanHit[] {
  const text = block.map((l) => l.text).join("\n");
  const create = Array.from(text.matchAll(ISSUE_CREATE_RE)).find(
    (m) => !text.slice(m.index + m[0].length).split("\n", 1)[0].includes("TARGET_GH_REPO"),
  );
  if (!create) return [];
  return Array.from(text.matchAll(FIRST_STATE_ADVANCE_RE))
    .filter((m) => m.index > create.index)
    .map((m) => ({
      line: block[text.slice(0, m.index).split("\n").length - 1].line,
      phrase: m[0].replace(/\s+/g, " "),
    }));
}

/** Every shape decided from a whole file, one entry each; the Target token list lives in target-coupling-check.ts, which applies the Historical: exemption itself. */
export const FILE_SHAPES = [
  /** target: a hardcoded Target name; detection is delegated to target-coupling-check.ts, which owns the token list. */
  {
    shape: "target",
    scan: (file, text) =>
      classifyFile(file, text, "playbooks")
        .filter((v) => v.severity === "name")
        .map((v) => ({ line: v.line, phrase: v.token })),
  },
  /** target-vocab: copied Target-domain vocabulary (a denylisted domain term); detection is delegated to target-coupling-check.ts, which owns the one token list. */
  {
    shape: "target-vocab",
    scan: (file, text) =>
      classifyFile(file, text, "playbooks")
        .filter((v) => v.severity === "vocab-code" || v.severity === "vocab-comment")
        .map((v) => ({ line: v.line, phrase: v.token })),
    help: "target-vocab: a Target's own domain vocabulary belongs in the Target's docs; point at them through the seam (`$TARGET_CAP_*`) instead of copying the term.",
  },
  /** two-hop-filing: an Orchestrator Work Item filed by hand: a `gh issue create` followed, in the same paragraph or fenced block, by an `advance <issue> needs-triage`. A backslash-wrapped command is one command, and in a fenced shell block a commented-out or single-quoted create or advance is not read; a hit is reported at the first physical line of its command. A create addressed to the Target (outside the lifecycle seam) and a create with no first-state write (not a Work Item) are not hits. */
  {
    shape: "two-hop-filing",
    scan: (_file, text, shellFences) => twoHopBlocks(text, shellFences).flatMap(twoHopHits),
    shellView: true,
    help: "two-hop-filing: file with one `npx tsx scripts/lifecycle.ts file` call (add --lane/--reason/--rationale for a lane other than needs-triage); docs/operator-playbooks/_fragments/issue-first-state.md holds the filing contract. In a fenced shell block comments and single-quoted text are not read, and a backslash-wrapped command is one command.",
  },
] as const satisfies readonly FileEntry[];

/** Every banned shape, derived from the three entry tables: an entry is the only place a shape is named. */
export type Shape = (typeof LINE_SHAPES)[number]["shape"] | (typeof FENCE_SHAPES)[number]["shape"] | (typeof FILE_SHAPES)[number]["shape"];
export const SHAPES: readonly Shape[] = [...LINE_SHAPES, ...FENCE_SHAPES, ...FILE_SHAPES].map((e) => e.shape);

/** The shapes that read the shared shell view of a fenced shell block, derived from the `shellView` flag on the entry tables. */
export const SHELL_VIEW_SHAPES: readonly Shape[] = [...FENCE_SHAPES, ...FILE_SHAPES]
  .filter((e): e is typeof e & { shellView: true } => "shellView" in e && e.shellView === true)
  .map((e) => e.shape);

/** Every banned-shape hit in one playbook, in line order. The scanner owns fence structure and the Historical: exemption for line shapes; it names no shape. */
export function findHits(file: string, text: string, avoidTerms: readonly string[]): Hit[] {
  const hits: Hit[] = [];
  const ctx: MatchContext = { avoid: avoidRegex(avoidTerms) };
  const bound: ReadonlySet<string> = new Set([...AMBIENT_VARS, ...frontmatterArguments(text)]);
  const shellFences: ShellFence[] = [];
  let fence:
    | (OpenFence & {
        scans: { shape: Shape; scan: FenceScan }[];
        view: ReturnType<typeof openFenceView>;
        info: string;
        opener: number;
        lines: FenceLine[];
      })
    | null = null;
  const closeFence = (): void => {
    if (!fence) return;
    for (const { shape, scan } of fence.scans) {
      for (const h of scan.close()) hits.push({ shape, ...h });
    }
    if (SHELL_INFO.has(fence.info)) shellFences.push({ line: fence.opener, lines: fence.lines });
    fence = null;
  };
  const feedFence = (raw: string, lineNo: number, historical: boolean, marker: boolean): void => {
    if (!fence) return;
    const view = fence.view(raw, lineNo, historical, marker);
    fence.lines.push(view);
    for (const { scan } of fence.scans) scan.line(view);
  };
  text.split("\n").forEach((line, i) => {
    const lineNo = i + 1;
    const historical = HISTORICAL_EXEMPT_RE.test(line);
    const step = fenceStep(line, fence);
    if (step.kind === "close") return closeFence();
    if (step.kind === "inner") {
      feedFence(line, lineNo, historical, true);
      return;
    }
    if (step.kind === "open") {
      const view: FenceView = { info: step.info, line: lineNo, bound };
      const scans: { shape: Shape; scan: FenceScan }[] = [];
      for (const entry of FENCE_SHAPES) {
        const scan = entry.open(view);
        if (scan) scans.push({ shape: entry.shape, scan });
      }
      fence = { ...step.fence, scans, view: openFenceView(step.info), info: step.info, opener: lineNo, lines: [] };
      return;
    }
    feedFence(line, lineNo, historical, false);
    if (historical) return;
    for (const entry of LINE_SHAPES) {
      if (entry.where === "prose" && fence) continue;
      for (const phrase of entry.match(line, ctx)) hits.push({ shape: entry.shape, line: lineNo, phrase });
    }
  });
  closeFence(); // an unclosed fence runs to the end of the file
  for (const entry of FILE_SHAPES) {
    for (const h of entry.scan(file, text, shellFences)) hits.push({ shape: entry.shape, ...h });
  }
  return hits.sort((a, b) => a.line - b.line || SHAPES.indexOf(a.shape) - SHAPES.indexOf(b.shape));
}

export function countByShape(hits: readonly Hit[]): ShapeCounts {
  const counts: ShapeCounts = {};
  for (const h of hits) counts[h.shape] = (counts[h.shape] ?? 0) + (h.count ?? 1);
  return counts;
}

// ---------------------------------------------------------------------------
// Repository adapter
// ---------------------------------------------------------------------------

export function scanRepo(root: string = REPO_ROOT): Record<string, Hit[]> {
  const avoidTerms = parseAvoidTerms(readFileSync(join(root, "CONTEXT.md"), "utf8"));
  const out: Record<string, Hit[]> = {};
  for (const file of listPlaybooks(root)) {
    const hits = findHits(file, readFileSync(join(root, file), "utf8"), avoidTerms);
    if (hits.length > 0) out[file] = hits;
  }
  return out;
}

/** One `<playbook>\t<shape>` row per file per shape, valued at the shape's count (shell-lines: weighted lines). */
export function measureRows(root: string = REPO_ROOT): Record<string, number> {
  const rows: Record<string, number> = {};
  for (const [file, hits] of Object.entries(scanRepo(root))) {
    for (const [shape, n] of Object.entries(countByShape(hits))) {
      if (n > 0) rows[`${file}\t${shape}`] = n;
    }
  }
  return rows;
}

/** The optional remedy lines of a table's entries, in table order. */
function entryHelp(entries: readonly object[]): string[] {
  return entries.flatMap((e) => ("help" in e && typeof e.help === "string" ? [e.help] : []));
}

export const vocabularyRatchet = defineRatchet({
  id: "playbook-vocabulary-ratchet",
  baseline: "scripts/ci/playbook-vocabulary-baseline.json",
  shape: "counted",
  polarity: "ceiling",
  enforcement: "required",
  measure: async (root) => measureRows(root),
  help: [
    `Rewrite the sentence so it states current behaviour and points at the fact's home (${STANDARD_REL}, STD-PLAYBOOK-*). A provenance note kept on one line may start it with \`Historical:\`; a wrapped continuation line is counted.`,
    ...entryHelp(LINE_SHAPES),
    ...entryHelp(FENCE_SHAPES),
    ...entryHelp(FILE_SHAPES),
    "To find the hit, diff the named playbook against master; findHits(file, text, avoidTerms) lists every hit with its line.",
  ],
});

// ---------------------------------------------------------------------------
// ADR corpus (issue #5682): the same detector over docs/adr, two shapes only
// ---------------------------------------------------------------------------

/** The shapes counted over an ADR; status / back-compat prose is legitimate in Status and Consequences, issue-cite is provenance. */
export const ADR_SHAPES = ["invariant-cite", "symbol-cite"] as const satisfies readonly Shape[];

/** The numbered ADR files, `docs/adr/<4 digits>-*.md` (never README.md), sorted. */
export function listAdrs(root: string = REPO_ROOT): string[] {
  return readdirSync(join(root, "docs/adr"))
    .filter((f) => /^\d{4}-.*\.md$/.test(f))
    .sort()
    .map((f) => `docs/adr/${f}`);
}

/** One `<adr>\t<shape>` row per ADR per counted shape, valued at the count; zero-count rows absent. */
export function measureAdrRows(root: string = REPO_ROOT): Record<string, number> {
  const avoidTerms = parseAvoidTerms(readFileSync(join(root, "CONTEXT.md"), "utf8"));
  const rows: Record<string, number> = {};
  for (const file of listAdrs(root)) {
    const hits = findHits(file, readFileSync(join(root, file), "utf8"), avoidTerms).filter((h) =>
      (ADR_SHAPES as readonly string[]).includes(h.shape),
    );
    for (const [shape, n] of Object.entries(countByShape(hits))) {
      if (n > 0) rows[`${file}\t${shape}`] = n;
    }
  }
  return rows;
}

export const adrVocabularyRatchet = defineRatchet({
  id: "adr-vocabulary-ratchet",
  baseline: "scripts/ci/adr-vocabulary-baseline.json",
  shape: "counted",
  polarity: "ceiling",
  enforcement: "required",
  measure: async (root) => measureAdrRows(root),
  help: [
    "An ADR points at the home of an invariant or symbol instead of copying it (ADR-0037 Decision 7): name the artifact or file that owns it, not its INV id, constant or field path.",
    "An in-file definition bullet (`- **INV-A** \u2014 ...`) is exempt; a count below its baseline row must be lowered in the same PR.",
    "To find the hit, run findHits(file, text, avoidTerms) over the named ADR and keep invariant-cite / symbol-cite.",
  ],
});

// ---------------------------------------------------------------------------
// Bare Target-seam call scan (issue #6061, ADR-0048 Decision 7)
// ---------------------------------------------------------------------------

/** The one fragment that may carry a bare seam call: the empty-id arm of the seam preamble (a manual run that named no Target). */
export const BARE_CALL_HOME = "target-seam-preamble.md";

/** The one script a bare call may invoke: the seam itself, which applies the manual-run rule. */
export const BARE_CALL_SCRIPT = "print-target-facts.ts";

/**
 * The CLIs under scripts/ that accept `--target`, derived from the code and never hand-listed: every script
 * importing `parseTargetFlags` / `resolveCliTarget` from target-risk-surface, plus any script declaring a
 * `target: { type: "string" }` argument spec (post-merge-health). Returns base file names, sorted.
 */
export function targetFlagClis(root: string = REPO_ROOT, scriptsRel = "scripts"): string[] {
  const out = new Set<string>();
  const importRe = /import\s*\{[^}]*\b(?:parseTargetFlags|resolveCliTarget)\b[^}]*\}\s*from\s*["'][^"']*target-risk-surface(?:\.ts)?["']/;
  const specRe = /^\s*target:\s*\{\s*type:\s*"string"/m;
  for (const rel of readdirSync(join(root, scriptsRel), { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts") || rel.includes("node_modules")) continue;
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (base === "target-risk-surface.ts") continue;
    const text = readFileSync(join(root, scriptsRel, rel), "utf8");
    if (importRe.test(text) || specRe.test(text)) out.add(base);
  }
  return [...out].sort();
}

/** One invocation of a `--target` CLI that passes no `--target`. `line` is the 1-based first line of the unit. */
export interface BareCall {
  line: number;
  cli: string;
  unit: string;
}

/** Shell-runner words: a unit naming a CLI without one of these is prose about the file, not a call. */
const RUNNER_RE = /(?<![\w-])(?:tsx|node)(?![\w-])/;

/** The units a playbook can invoke from: each fenced logical line (read through the shared view's call text: comments and quoted heredoc bodies dropped, single-quoted text kept, backslash continuations joined) and each inline code span. */
function invocationUnits(text: string): Array<{ line: number; unit: string }> {
  const units: Array<{ line: number; unit: string }> = [];
  let open: OpenFence | null = null;
  let view: ReturnType<typeof openFenceView> | null = null;
  let body: BlockLine[] = [];
  const flush = (): void => {
    for (const { line, text: unit } of joinContinuations(body)) units.push({ line, unit });
    body = [];
  };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const step = fenceStep(lines[i], open);
    if (step.kind === "open") {
      open = step.fence;
      view = openFenceView(step.info);
      continue;
    }
    if (step.kind === "close") {
      open = null;
      flush();
      continue;
    }
    if (step.kind === "inner") continue;
    if (open && view) {
      body.push({ line: i + 1, text: view(lines[i], i + 1, false, false).calls });
      continue;
    }
    for (const m of lines[i].matchAll(/`([^`]+)`/g)) units.push({ line: i + 1, unit: m[1] });
  }
  flush(); // an unclosed fence runs to the end of the file
  return units;
}

/** The one conditional form that stands for the seam's empty-id arm: `--target` only when `TARGET_ID` is set. */
const SEAM_CONDITIONAL_TARGET = '${TARGET_ID:+--target "$TARGET_ID"}';

/**
 * Whether a unit passes `--target`. An unconditional `--target` always does; a conditional `${VAR:+--target ...}` does
 * only in the canonical `TARGET_ID` form (the empty-id arm INV-2 allows), so any other conditional stays a bare call. Pure.
 */
function dischargesTarget(unit: string): boolean {
  const withoutSeamArm = unit.split(SEAM_CONDITIONAL_TARGET).join(" ");
  if (withoutSeamArm !== unit) return true;
  return /(?<![\w-])--target(?:=|\s|$)/.test(unit) && !/:\+\s*--target/.test(unit.replace(SEAM_CONDITIONAL_TARGET, ""));
}

/**
 * Every invocation in one Target playbook or fragment of a `--target` CLI that passes no `--target`, fenced or inline.
 * A unit is an invocation when it names a CLI (by base name, or through a variable the same file assigns a path to the
 * CLI) beside a shell runner; `--target` (unconditional, or the canonical `TARGET_ID` conditional) discharges it. Pure.
 */
export function findBareTargetCalls(text: string, clis: readonly string[]): BareCall[] {
  const names = clis.map(escapeRegExp).join("|");
  const cliRe = new RegExp(`(?<![\\w-])(${names})(?![\\w-])`);
  const vars = new Set<string>();
  for (const m of text.matchAll(new RegExp(`^\\s*(?:export\\s+)?([A-Za-z_]\\w*)=["']?[^\\n]*?(?:${names})`, "gm"))) vars.add(m[1]);
  const varRe = vars.size > 0 ? new RegExp(`\\$\\{?(?:${[...vars].join("|")})\\}?`) : null;
  const out: BareCall[] = [];
  for (const { line, unit } of invocationUnits(text)) {
    if (!RUNNER_RE.test(unit)) continue;
    const viaName = cliRe.exec(unit);
    const viaVar = varRe ? varRe.exec(unit) : null;
    if (!viaName && !viaVar) continue;
    if (dischargesTarget(unit)) continue;
    out.push({ line, cli: viaName ? viaName[1] : (viaVar as RegExpExecArray)[0], unit: unit.trim().slice(0, 160) });
  }
  return out;
}

/**
 * The bare calls a Target playbook or fragment is not allowed to carry: every one, except the seam-preamble
 * fragment's single empty-id call to the seam script. `file` is repo-relative.
 */
export function disallowedBareCalls(file: string, text: string, clis: readonly string[]): BareCall[] {
  if (!isTargetPlaybook(file)) return [];
  const calls = findBareTargetCalls(text, clis);
  if (!file.endsWith(`/${BARE_CALL_HOME}`)) return calls;
  const homeIdx = calls.findIndex((c) => c.cli === BARE_CALL_SCRIPT);
  return calls.filter((_, i) => i !== homeIdx);
}

/** One `<file>:<line> <cli>` string per disallowed bare call across every Target playbook and fragment of the repo. */
export function scanBareTargetCalls(root: string = REPO_ROOT): string[] {
  const clis = targetFlagClis(root);
  return listPlaybooks(root).flatMap((file) =>
    disallowedBareCalls(file, readFileSync(join(root, file), "utf8"), clis).map((c) => `${file}:${c.line} ${c.cli}`),
  );
}

/** The measured rows (`<file>\t<shape>`) a Target playbook or fragment holds for the two shapes it must never carry. */
export function targetPlaybookBannedRows(root: string = REPO_ROOT): string[] {
  return Object.keys(measureRows(root)).filter(
    (row) => isTargetPlaybook(row.split("\t")[0]) && /\t(?:base-branch-literal|target-vocab)$/.test(row),
  );
}

runIfCli(import.meta.url, vocabularyRatchet);
