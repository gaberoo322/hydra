#!/usr/bin/env -S npx tsx
/**
 * Target-coupling check — ADR-0013 swap-seam guard.
 *
 * Hydra is a *swappable single-target builder* (ADR-0013): one orchestrator
 * process builds exactly one target (ADR-0002), and the operator swaps targets
 * by editing env vars — NOT by editing `src/`. Hardcoding a target's name, repo
 * slug, or domain vocabulary anywhere in `src/` silently breaks that swap model
 * and is therefore a **defect**, not a cosmetic nit.
 *
 * The swap seam is `src/target-config.ts` (`getTargetName()`,
 * `getTargetGithubRepo()`, `getTargetServiceName()`, …). Everything in `src/`
 * that needs a target identifier must route through it. This check defends the
 * seam so coupling cannot drift back in unnoticed.
 *
 * # Lanes (issue #4412)
 *
 * The scan covers three LANES, declared as data in the `LANES` table below
 * (adding a fourth lane is one table entry, zero new control flow):
 *
 *   `src`        — `src/**\/*.ts` minus the seam file. TS comment heuristic
 *                  (`//`, `*`, `/*`) downgrades matches to advisory.
 *   `playbooks`  — `docs/operator-playbooks/**\/*.md` (incl. `_fragments/` and
 *                  `_vendor/`). Playbooks ARE the prompt: a sentence naming the
 *                  target steers an agent exactly as code would, so there is NO
 *                  comment context — every match is fatal-class. The single
 *                  line-level allow is a `Historical:`-prefixed provenance line
 *                  (tolerating the blockquote `> Historical:` and list forms).
 *   `autopilot`  — `scripts/autopilot/**\/*.{py,sh}`. `#`-prefix comment
 *                  heuristic only (covers shebangs); docstrings and heredoc
 *                  bodies classify as code — stricter-is-safer, the same default
 *                  the `src` lane applies to string literals.
 *
 * The token lists are shared verbatim across lanes; lanes differ ONLY in globs,
 * comment context, and the exempt-line pattern. `.claude/skills/**` is never a
 * lane — skills are regenerated artifacts of the playbooks (and untracked), so
 * ratcheting the source is sufficient.
 *
 * # What it flags
 *
 *   HARD (error in code, warn in comments): the literal target name / repo slug
 *     (the registry's repo slug, id and repo name) appearing anywhere in a lane
 *     except `src/target-config.ts` (which legitimately owns the default). In
 *     CODE this fails the gate — it is the defect that breaks the swap at
 *     runtime. In a COMMENT it is a non-fatal warning: prose referencing the
 *     current target doesn't change behavior, so we surface it for cleanup
 *     without blocking the merge queue.
 *
 *   VOCAB (error in code, warn in comments): a configurable domain-vocab
 *     denylist (`kalshi`, `polymarket`, `bankroll`, …). These are betting-domain
 *     terms that should never be hardcoded into the target-agnostic orchestrator.
 *     A match inside a comment is reported at lower severity (does not fail the
 *     gate on its own) because comments don't change runtime behavior; a match
 *     in code fails the gate.
 *
 * # Baseline ratchet
 *
 * Runs on the Ratchet module (`ratchet.ts`, #5654): a SET ceiling. Pre-existing
 * violations live in `scripts/ci/target-coupling-baseline.json` (a sorted JSON
 * array of `lane::file::token::severity` keys) and are tolerated; ANY new key
 * fails the gate — comment-context keys (`name-comment` / `vocab-comment`) ratchet
 * like fatal ones; a key that gets cleaned up must be removed from the baseline
 * (a stale row fails the verdict). The intended end state (issue #731 / #4412) is
 * an EMPTY baseline.
 *
 * Usage:
 *   npx tsx scripts/ci/target-coupling-check.ts
 *   npm run coupling-check
 *
 * Update flow when removing a known violation: fix it, then `--write-baseline`
 * (only tightens; add `--allow-grow` for reviewed growth plus a PR-body
 * `Baseline-raise:` line) and commit the shrunk baseline.
 *
 * Self-test:
 *   --self-test exercises the pure classifier against synthetic fixtures and
 *   exits non-zero if the classifier fails to catch a planted leak in ANY lane.
 *   This proves the gate would catch a newly-introduced hardcoded Target
 *   reference (acceptance criterion) without writing a throwaway file into the
 *   scanned trees.
 */

import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { InvalidArgumentError, NotFoundError } from "../../src/errors.ts";
import { loadTargetRegistry } from "../../src/target-registry.ts";
import { isCliEntrypoint } from "./seam-check-lib.ts";
import { defineRatchet, runIfCli } from "./ratchet.ts";

const execFileAsync = promisify(execFile);

/** The seam itself legitimately owns the default literals. */
const SEAM_FILE = "src/target-config.ts";

/**
 * HARD literals — the concrete Target identity, derived from the Target Registry
 * (ADR-0048, issue #6062), never hand-listed. Per registry entry (retired ones
 * included: a retired Target's name hardcoded in src/ is still dead coupling)
 * the repo slug, the id and the repo name, deduped and longest-first. Derived
 * lazily, never at import. A registry load failure throws, so the measure
 * crashes (exit 2) instead of running with an empty literal list. `path` picks
 * a registry file (tests, self-test); the default is the live registry.
 * Case-insensitive whole-token matching, shared verbatim by every lane.
 */
export function deriveHardLiterals(path?: string): string[] {
  const loaded = loadTargetRegistry(path);
  if (loaded.ok === false) {
    throw new NotFoundError(
      `[target-coupling-check] Target registry unreadable (${loaded.code}): ${loaded.errors.join("; ")}`,
    );
  }
  const literals = new Set<string>();
  for (const t of loaded.targets) {
    literals.add(t.repo);
    literals.add(t.id);
    literals.add(t.repo.slice(t.repo.lastIndexOf("/") + 1));
  }
  return [...literals].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * Domain-vocab denylist — Target-domain vocabulary that couples the orchestrator to
 * the current target's problem domain. Matched as whole words (case-insensitive)
 * so substrings of unrelated identifiers don't false-positive. Shared verbatim
 * by every lane.
 */
const VOCAB_DENYLIST = [
  "kalshi",
  "polymarket",
  "bankroll",
  "PortfolioShellNav",
];

export type Severity =
  | "name" // hardcoded target identity in CODE — fatal
  | "name-comment" // hardcoded target identity in a COMMENT — advisory
  | "vocab-code" // domain vocab in CODE — fatal
  | "vocab-comment"; // domain vocab in a COMMENT — advisory

export type LaneId = "src" | "playbooks" | "autopilot";

/**
 * A scan lane: WHERE to look (globs), WHAT counts as a comment there (the only
 * thing that downgrades a match to advisory), an optional LINE-level allow, and
 * the seam the failure message points the author at.
 */
export interface Lane {
  id: LaneId;
  /** `git ls-files` pathspecs, repo-relative. */
  globs: string[];
  /** Lane-local exclusion (e.g. the seam file itself). */
  exclude?: (file: string) => boolean;
  /** Comment context for this lane's file type — constant false = no context. */
  isComment: (line: string) => boolean;
  /** A line matching this is skipped entirely BEFORE token matching. */
  exemptLine?: RegExp;
}

/** TS heuristic: `//`, `*`, or `/*` after trimming (line comments + JSDoc). */
function isTsCommentLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

/** `#`-prefix after trimming (covers shebangs). Docstrings/heredocs are code. */
function isHashCommentLine(line: string): boolean {
  return line.trim().startsWith("#");
}

/**
 * `Historical:` line-level allow (playbooks lane only): the first non-blank,
 * non-blockquote (`>`), non-list-marker text is `Historical:`. Both existing
 * provenance lines are the blockquoted `> Historical: …` form.
 */
export const HISTORICAL_EXEMPT_RE = /^\s*(?:>\s*)*(?:[-*]\s+)?Historical:/;

export const LANES: readonly Lane[] = [
  {
    id: "src",
    globs: ["src/*.ts", "src/**/*.ts"],
    exclude: file => file === SEAM_FILE,
    isComment: isTsCommentLine,
  },
  {
    id: "playbooks",
    globs: ["docs/operator-playbooks/*.md", "docs/operator-playbooks/**/*.md"],
    // Playbook prose IS the program — no comment context, every match is fatal-class.
    isComment: () => false,
    exemptLine: HISTORICAL_EXEMPT_RE,
  },
  {
    id: "autopilot",
    globs: [
      "scripts/autopilot/*.py",
      "scripts/autopilot/*.sh",
      "scripts/autopilot/**/*.py",
      "scripts/autopilot/**/*.sh",
    ],
    isComment: isHashCommentLine,
  },
];

const LANE_BY_ID: ReadonlyMap<LaneId, Lane> = new Map(LANES.map(l => [l.id, l]));

/**
 * Infer the lane from a repo-relative path. Falls back to `src` so every
 * pre-existing `classifyFile("src/fake.ts", …)` call keeps its meaning.
 */
export function laneFor(file: string): LaneId {
  if (file.startsWith("docs/operator-playbooks/")) return "playbooks";
  if (file.startsWith("scripts/autopilot/")) return "autopilot";
  return "src";
}

export interface Violation {
  /** Which lane the file was scanned under. */
  lane: LaneId;
  /** Repo-relative path, POSIX-style. */
  file: string;
  /** 1-based line number. */
  line: number;
  /** The denylisted token that matched. */
  token: string;
  severity: Severity;
  /** The trimmed source line (truncated) — for human-readable output. */
  excerpt: string;
}

/**
 * Stable key for baseline membership. We key on lane+file+token+severity, NOT
 * line, because line numbers churn on unrelated edits while the *fact* of a
 * leak in a file is what we want to ratchet on. The lane prefix is uniform for
 * ALL lanes so the baseline stays one flat list with one key shape.
 */
export function violationKey(v: Violation): string {
  return `${v.lane}::${v.file}::${v.token}::${v.severity}`;
}

// ---------------------------------------------------------------------------
// Pure classifier — exported for tests / self-test.
// ---------------------------------------------------------------------------

/**
 * Decide whether a given line sits inside a comment for the given lane. This is
 * a deliberately simple line-oriented heuristic (not a parser):
 *
 *   src        — starts with `//`, `*`, or `/*` after trimming (JSDoc + line
 *                comments). A vocab term in a string literal or identifier is
 *                treated as code (the stricter classification).
 *   playbooks  — never (prose is the program).
 *   autopilot  — starts with `#` after trimming.
 *
 * `lane` defaults to `src` so existing callers keep their meaning.
 */
export function isCommentLine(line: string, lane: LaneId = "src"): boolean {
  const l = LANE_BY_ID.get(lane);
  if (!l) throw new InvalidArgumentError(`[target-coupling-check] unknown lane: ${lane}`);
  return l.isComment(line);
}

function wholeWordRegex(token: string): RegExp {
  // Escape regex metachars in the token (the slug contains `/` and `-`).
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Target names and repo slugs contain `-` and `/`, which are
  // not \w, so a plain \b won't anchor cleanly. Use lookarounds on the
  // identifier-character class so we don't match a longer alphanumeric run.
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "i");
}

const hardRegexCache = new Map<string, { token: string; re: RegExp }[]>();
/** Compile (and memoize) the whole-token regexes for a literal list, longest first. */
function hardRegexesFor(literals: readonly string[]): { token: string; re: RegExp }[] {
  const ordered = [...literals].sort((a, b) => b.length - a.length);
  const key = ordered.join("\n");
  let hit = hardRegexCache.get(key);
  if (!hit) {
    hit = ordered.map(t => ({ token: t, re: wholeWordRegex(t) }));
    hardRegexCache.set(key, hit);
  }
  return hit;
}
const VOCAB_REGEXES = VOCAB_DENYLIST.map(t => ({ token: t, re: wholeWordRegex(t) }));

/**
 * Classify a single file's body into violations. Pure — no I/O. Exported so the
 * self-test and unit tests can plant fixtures without touching the filesystem.
 *
 * `lane` is inferred from `file` via `laneFor` when omitted, so existing
 * `classifyFile("src/fake.ts", …)` calls keep their meaning.
 *
 * HARD literals default to the live registry's ({@link deriveHardLiterals}); a
 * caller passes its own list to plant tokens from a fixture registry. They are
 * checked longest-first so a repo slug is reported as the slug rather than
 * double-counting the embedded repo name on the same line.
 */
export function classifyFile(
  file: string,
  body: string,
  lane?: LaneId,
  hardLiterals: readonly string[] = deriveHardLiterals(),
): Violation[] {
  const laneId = lane ?? laneFor(file);
  const l = LANE_BY_ID.get(laneId);
  if (!l) throw new InvalidArgumentError(`[target-coupling-check] unknown lane: ${laneId}`);

  const out: Violation[] = [];
  const lines = body.split("\n");

  const hardOrdered = hardRegexesFor(hardLiterals);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // Line-level allow (e.g. `Historical:` provenance in playbooks): skipped
    // entirely, before any token matching — no violation object is produced.
    if (l.exemptLine && l.exemptLine.test(line)) continue;

    const comment = l.isComment(line);

    // Track characters already consumed by a longer HARD match so a shorter
    // literal's regex doesn't re-flag the same span.
    let consumed = line;

    for (const { token, re } of hardOrdered) {
      if (re.test(consumed)) {
        out.push({
          lane: laneId,
          file,
          line: lineNo,
          token,
          severity: comment ? "name-comment" : "name",
          excerpt: line.trim().slice(0, 120),
        });
        // Blank out the matched token so a shorter overlapping literal on the
        // same line isn't double-counted.
        consumed = consumed.replace(new RegExp(re.source, "gi"), " ".repeat(token.length));
      }
    }

    for (const { token, re } of VOCAB_REGEXES) {
      if (re.test(line)) {
        out.push({
          lane: laneId,
          file,
          line: lineNo,
          token,
          severity: comment ? "vocab-comment" : "vocab-code",
          excerpt: line.trim().slice(0, 120),
        });
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Distinctive-dependency filter — swap-seam vocabulary (ADR-0013).
//
// Relocated here from the (now-deleted) src/codebase-analyzer.ts in issue #785:
// it is the only export that survived, it was consumed solely by this guard's
// test, and the filter IS swap-seam logic — it decides which of a target's
// package.json dependencies *distinguish* that target from a generic web app.
// Co-locating it with the coupling check keeps that vocabulary inside the
// swap-seam guard and CI-exercisable, instead of stranding a production src/
// module alive only because a test borrowed one function.
// ---------------------------------------------------------------------------

/**
 * Common web-framework dependency prefixes that every target sharing this
 * Next/React/Drizzle stack carries — these say nothing distinctive about what a
 * target *is*, so they're filtered out of the "key dependencies" signal. This
 * is an EXCLUSION list of generic infrastructure, deliberately containing no
 * target-domain vocabulary (ADR-0013): a new target's domain packages surface
 * automatically because they aren't on this list.
 */
export const GENERIC_DEP_PREFIXES = [
  "next", "react", "react-dom", "tailwind", "drizzle", "postgres", "pg",
  "zod", "typescript", "eslint", "prettier", "vitest", "@types/",
  "@radix-ui/", "clsx", "tailwind-merge", "lucide-react", "ws", "dotenv",
];

/**
 * Pick the dependencies that distinguish this target from a generic web app —
 * i.e. everything that isn't part of the common framework stack. Target-agnostic
 * by construction: no venue/domain names are hardcoded.
 */
export function pickDistinctiveDependencies(deps: string[]): string[] {
  return deps.filter(
    d => !GENERIC_DEP_PREFIXES.some(p => d === p || d.startsWith(p)),
  );
}

// ---------------------------------------------------------------------------
// File discovery + I/O
// ---------------------------------------------------------------------------

async function listTrackedFiles(lane: Lane, root: string): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["ls-files", ...lane.globs],
    { cwd: root },
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of stdout.split("\n")) {
    const p = raw.trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (lane.exclude && lane.exclude(p)) continue;
    out.push(p);
  }
  return out;
}

const LANE_ORDER: ReadonlyMap<LaneId, number> = new Map(LANES.map((l, i) => [l.id, i]));

async function findViolations(root: string): Promise<Violation[]> {
  const all: Violation[] = [];
  for (const lane of LANES) {
    const tracked = await listTrackedFiles(lane, root);
    for (const relPath of tracked) {
      const abs = join(root, relPath);
      let body: string;
      try {
        body = await readFile(abs, "utf8");
      } catch (err) {
        // A tracked path that cannot be read (e.g. deleted-but-not-yet-committed)
        // has nothing to scan; say so rather than silently dropping it.
        console.warn(`[target-coupling-check] skipping unreadable ${relPath}: ${(err as Error).message}`);
        continue;
      }
      all.push(...classifyFile(relPath, body, lane.id));
    }
  }
  return all.sort((a, b) => {
    const la = LANE_ORDER.get(a.lane) ?? 0;
    const lb = LANE_ORDER.get(b.lane) ?? 0;
    if (la !== lb) return la - lb;
    return a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file);
  });
}

// ---------------------------------------------------------------------------
// Self-test — proves the classifier catches a planted leak.
// ---------------------------------------------------------------------------

function runSelfTest(): number {
  const failures: string[] = [];

  // The planted tokens come from a throwaway fixture registry run through the
  // SAME derivation the live gate uses (issue #6062).
  const dir = mkdtempSync(join(tmpdir(), "coupling-selftest-"));
  const fixturePath = join(dir, "targets.yaml");
  writeFileSync(
    fixturePath,
    [
      "targets:",
      "  - id: acme-widget",
      "    repo: acme-org/acme-widget",
      "    workspace: /srv/acme-widget",
      "    baseBranch: main",
      "    ciRunner: acme-runner",
      "    lifecycle: active",
      "",
    ].join("\n"),
  );
  let lits: string[];
  try {
    lits = deriveHardLiterals(fixturePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const classify = (file: string, text: string, lane?: LaneId): Violation[] => classifyFile(file, text, lane, lits);

  // 1. A newly-introduced hardcoded repo slug must be caught as a `name` leak.
  const planted = classify(
    "src/fake.ts",
    'const repo = "acme-org/acme-widget";\n',
  );
  if (!planted.some(v => v.severity === "name" && v.token === "acme-org/acme-widget")) {
    failures.push("classifier failed to catch hardcoded repo slug");
  }
  // The embedded `acme-widget` must NOT be double-reported on that line.
  if (planted.filter(v => v.severity === "name").length !== 1) {
    failures.push(`expected exactly 1 name violation for the repo slug, got ${planted.filter(v => v.severity === "name").length}`);
  }

  // 2. A bare target name in code is caught.
  const bareName = classify("src/fake.ts", 'const t = "acme-widget";\n');
  if (!bareName.some(v => v.severity === "name" && v.token === "acme-widget")) {
    failures.push("classifier failed to catch bare target name");
  }

  // 3. Domain vocab in code is an error; in a comment it is downgraded.
  const vocabCode = classify("src/fake.ts", 'if (d.includes("kalshi")) {}\n');
  if (!vocabCode.some(v => v.severity === "vocab-code" && v.token === "kalshi")) {
    failures.push("classifier failed to flag vocab in code as vocab-code");
  }
  const vocabComment = classify("src/fake.ts", "// supports kalshi and polymarket\n");
  if (vocabComment.length === 0 || !vocabComment.every(v => v.severity === "vocab-comment")) {
    failures.push("classifier failed to downgrade vocab in a comment");
  }

  // 4. A target-agnostic line must NOT trip the gate.
  const clean = classify(
    "src/fake.ts",
    "const repo = getTargetGithubRepo();\nconst name = getTargetName();\n",
  );
  if (clean.length !== 0) {
    failures.push(`clean target-agnostic code produced ${clean.length} false positives`);
  }

  // 5. A substring of an unrelated identifier must not false-positive.
  const substring = classify("src/fake.ts", "const x = bankrolling;\n");
  // `bankroll` is a whole-word denylist entry; `bankrolling` should NOT match.
  if (substring.some(v => v.token === "bankroll")) {
    failures.push("whole-word matching failed: matched a substring of an unrelated identifier");
  }

  // 6. Playbooks lane (issue #4412): a bare prose plant is FATAL — playbook
  //    prose is the program, there is no comment context to downgrade it.
  const playbookProse = classify(
    "docs/operator-playbooks/fake.md",
    "Run the build from ~/acme-widget/web before opening the PR.\n",
  );
  if (!playbookProse.some(v => v.lane === "playbooks" && v.severity === "name" && v.token === "acme-widget")) {
    failures.push("playbooks lane failed to flag a bare prose target mention as fatal");
  }

  // 7. Playbooks lane: the same line under a `> Historical:` prefix is exempt
  //    (line-level allow — zero violations, not merely advisory).
  const playbookHistorical = classify(
    "docs/operator-playbooks/fake.md",
    "> Historical: this shipped as acme-widget PR #93 — provenance only.\n",
  );
  if (playbookHistorical.length !== 0) {
    failures.push(`playbooks lane flagged a Historical: provenance line (${playbookHistorical.length} violations)`);
  }

  // 8. Autopilot lane: a target path string in decide.py is fatal vocab-code.
  const autopilotCode = classify(
    "scripts/autopilot/decide.py",
    'RISK_CARVEOUT = ("web/src/lib/kalshi/", "web/src/lib/execution/")\n',
  );
  if (!autopilotCode.some(v => v.lane === "autopilot" && v.severity === "vocab-code" && v.token === "kalshi")) {
    failures.push("autopilot lane failed to flag a domain-vocab path string in decide.py as vocab-code");
  }

  // 9. Autopilot lane: a `#` shell comment is advisory (name-comment).
  const autopilotComment = classify(
    "scripts/autopilot/turn.sh",
    "# Target repo (acme-widget) — parity with the orch block above.\n",
  );
  if (autopilotComment.length === 0 || !autopilotComment.every(v => v.severity === "name-comment")) {
    failures.push("autopilot lane failed to downgrade a `#` comment mention to advisory");
  }

  // 10. `Historical:` is a playbooks-only allow — in a code lane the same prefix
  //     inside a string literal is still a fatal leak.
  const historicalInCode = classify(
    "scripts/autopilot/reap.py",
    'note = "Historical: acme-widget"\n',
  );
  if (!historicalInCode.some(v => v.severity === "name")) {
    failures.push("Historical: allow leaked into the autopilot lane (a code literal escaped the gate)");
  }

  if (failures.length > 0) {
    console.error("[target-coupling-check --self-test] FAILED:");
    for (const f of failures) console.error(`  - ${f}`);
    return 1;
  }
  console.log(
    `[target-coupling-check --self-test] OK — classifier catches planted leaks in every lane (${LANES.map(l => l.id).join(", ")}) and ignores clean code.`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * ALL severities ratchet (name / name-comment / vocab-code / vocab-comment): a new
 * comment-context key fails the verdict exactly like a fatal one.
 *
 * Seam routing for a new leak, by lane:
 *   src        route target identifiers through src/target-config.ts
 *              (getTargetName / getTargetGithubRepo / getTargetServiceName) and replace
 *              betting-domain literals with target-agnostic heuristics (ADR-0013, ADR-0002).
 *   playbooks  resolve the Target through `@include _fragments/target-seam-preamble.md`
 *              ($TARGET_NAME / $TARGET_GH_REPO / $TARGET_WS / $TARGET_SERVICE /
 *              $TARGET_WEB_URL / $TARGET_APP_DIR); target facts come from src/target-config.ts
 *              and the Target Manifest (ADR-0026) via scripts/target/print-target-facts.ts; a
 *              provenance-only mention may stay on a `Historical:`-prefixed line.
 *   autopilot  read HYDRA_TARGET_* env (no literal fallback) or the per-turn seam output of
 *              scripts/target/print-target-facts.ts; target identity lives ONLY in
 *              src/target-config.ts and the Target Manifest (ADR-0013, ADR-0002).
 */
export const targetCouplingRatchet = defineRatchet({
  id: "target-coupling-check",
  baseline: "scripts/ci/target-coupling-baseline.json",
  shape: "set",
  polarity: "ceiling",
  enforcement: "advisory",
  async measure(root) {
    return (await findViolations(resolve(root))).map(violationKey);
  },
  help: [
    "Route target identifiers through src/target-config.ts; playbooks resolve the Target via the seam preamble",
    "(`@include _fragments/target-seam-preamble.md`). Seam routing per lane: header comment of scripts/ci/target-coupling-check.ts.",
  ],
});

// --self-test is script-handled; every other flag belongs to the Ratchet CLI.
if (isCliEntrypoint(import.meta.url) && process.argv.includes("--self-test")) {
  process.exit(runSelfTest());
} else {
  runIfCli(import.meta.url, targetCouplingRatchet);
}
