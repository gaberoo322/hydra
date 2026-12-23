/**
 * Drift guard for the ADR routing layer (issue #4015, follow-up to PR #4013).
 *
 * ## Why this is a test and not a sibling workflow
 *
 * `docs/adr/README.md` (the roster) and `CONTEXT-MAP.md` (the code-area → ADR
 * tables) are the *routing* layer ADR-0037 Decision 6 names as the alternative
 * to compacting the corpus. Both are hand-maintained, and both have already
 * drifted: PR #4013 landed with three stale `CONTEXT-MAP` rows to fix, and a
 * duplicate ADR number (`0016`) that had shipped unnoticed and whose citations
 * resolved ambiguously across live docs, `src/` comments and tests.
 *
 * Routing that rots is worse than no routing — an agent that trusts a stale map
 * reads the wrong ADRs and never learns it did. So the guard lives inside the
 * REQUIRED `npm test` gate. An advisory sibling workflow could not block a merge
 * (no seam-check workflow in this repo is a required check), which is exactly
 * the failure mode that lets a routing defect land.
 *
 * ## Four assertions
 *
 * 1. ROSTER COVERAGE — every `docs/adr/NNNN-*.md` has a roster row, and every
 *    roster row resolves to a file that exists. Both directions, because either
 *    half alone permits a silent hole.
 *
 * 2. UNIQUE NUMBERS — no two ADR files share a 4-digit number. This currently
 *    passes and the point is to keep it that way: the `0016` collision above is
 *    what an unenforced numbering scheme produces, and at the time of writing
 *    issue #3989 and PR #4004 *both* claim `ADR-0034`, so whichever merges
 *    second must renumber. The failure message says so and names the files.
 *
 * 3. MANDATORY STATUS — ADR-0037 Decision 5 makes `Status` required, because a
 *    Hydra ADR states rules an agent must obey and the agent must be able to
 *    tell a live rule from a retired one. THREE spellings are in use and all
 *    three are valid — YAML frontmatter `status:` (0004, 0015, 0002), an inline
 *    `Status:` line under the H1 (0008, 0012), and a `## Status` section (0006).
 *    This guard deliberately accepts all three and does NOT normalise them:
 *    pinning one spelling would be a corpus-wide reformat, which is precisely
 *    the compaction ADR-0037 Decision 6 forbids.
 *
 * 4. PER-AREA NON-GROWTH RATCHET — ADR-0037 Decision 6 holds *routed* weight
 *    flat rather than capping the corpus. The area → ADR mapping is derived
 *    from `CONTEXT-MAP.md`, never hand-written here: one home for the routing
 *    data, only the numbers get baselined in
 *    `test/fixtures/adr-area-baseline.json`. Deliberately raising a baseline in
 *    the same PR is the intended escape hatch; silently growing an area is not.
 *    A side effect worth keeping: deriving the mapping means a `CONTEXT-MAP`
 *    row citing an ADR number that does not exist fails here too.
 *
 * Out of scope, per ADR-0037 Decision 6: this file NEVER motivates trimming,
 * merging or shortening an existing ADR. When an area is over baseline the
 * legitimate resolutions are to re-route (move the ADR to a narrower area) or
 * to bump the baseline on purpose in the same PR.
 *
 * No Redis, no network, no running service — pure filesystem reads.
 *
 * ## Why the assertions aggregate instead of generating one test per ADR / area
 *
 * The first draft generated a subtest per ADR file and per routing row (66 in
 * total, all fully synchronous). Measured directly: `node --test
 * --test-force-exit` reports a NON-DETERMINISTIC count for an all-synchronous
 * file once it gets large — repeated identical runs of that draft returned 66,
 * 47, 38, 23 tests and still exited 0, silently dropping whole suites. A
 * standalone repro (40 trivial `assert.ok(true)` tests, no I/O) reproduces it
 * with no code of ours involved, and the flakiness disappears at this file's
 * size. So each assertion collects ALL offenders and reports them in one
 * message — which is also the better failure report for a drift guard. Do not
 * "improve" this back into a per-item loop.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
// The ONE CONTEXT-MAP parser (#4596 INV-1): the projection used by assertion 4
// moved to the extractor module verbatim, so this suite and the areas family
// derive their routing rows from the same code.
import {
  parseContextMapAreas,
  parseContextMapRows,
  readContextMap,
} from "../scripts/docs/inventories/context-map.ts";
import { extractCorpus } from "../scripts/docs/inventories/corpus.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADR_DIR = resolve(REPO_ROOT, "docs/adr");
const ROSTER = resolve(ADR_DIR, "README.md");
const CONTEXT_MAP = resolve(REPO_ROOT, "CONTEXT-MAP.md");
const BASELINE = resolve(REPO_ROOT, "test/fixtures/adr-area-baseline.json");

/** An ADR file on disk: its 4-digit number, filename and byte size. */
export interface AdrFile {
  number: string;
  filename: string;
  bytes: number;
}

/** One `CONTEXT-MAP.md` routing row: an area and the ADR numbers it cites. */
export interface AreaRow {
  area: string;
  adrs: string[];
}

/**
 * Every `docs/adr/NNNN-*.md` on disk, sorted by filename.
 *
 * `README.md` is the roster, not an ADR, so the `NNNN-` prefix is the filter.
 * Duplicate numbers are NOT collapsed here — assertion 2 needs to see them.
 */
export function listAdrFiles(dir: string = ADR_DIR): AdrFile[] {
  return readdirSync(dir)
    .filter((name) => /^\d{4}-.+\.md$/.test(name))
    .sort()
    .map((filename) => ({
      number: filename.slice(0, 4),
      filename,
      bytes: statSync(resolve(dir, filename)).size,
    }));
}

/**
 * The ADR links in the roster table of `docs/adr/README.md`.
 *
 * Rows look like `| [0001](./0001-untouchable-core-and-gate-extraction.md) | … |`
 * so the link target is the filename the row claims. Returns number → filename;
 * both halves of assertion 1 read it.
 */
export function parseRoster(markdown: string): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) continue;
    const match = /^\|\s*\[(\d{4})\]\(\.\/(\d{4}-[^)]+\.md)\)/.exec(line);
    if (match) rows.set(match[1], match[2]);
  }
  return rows;
}

/*
 * The parser bodies above were the verbatim source of
 * scripts/docs/inventories/context-map.ts's parseContextMapAreas / normaliseArea.
 */

/**
 * Does this ADR declare a status? All three in-use spellings count.
 *
 * Scoped to the head of the file so a `Status:` mention buried in prose (or a
 * `## Status` reference inside an `Alternatives considered` block) cannot
 * satisfy the gate — a real declaration sits above the body.
 */
export function declaresStatus(markdown: string): boolean {
  const lines = markdown.split("\n");

  // (a) YAML frontmatter `status:`
  if (lines[0]?.trim() === "---") {
    const close = lines.slice(1).findIndex((l) => l.trim() === "---");
    if (close !== -1) {
      const frontmatter = lines.slice(1, close + 1);
      if (frontmatter.some((l) => /^status\s*:/i.test(l.trim()))) return true;
    }
  }

  // (b) inline `Status:` line, or (c) a `## Status` section heading
  return lines
    .slice(0, 30)
    .some((l) => /^\s*(?:\*\*)?status(?:\*\*)?\s*:/i.test(l) || /^#{2,}\s+status\b/i.test(l));
}

const adrFiles = listAdrFiles();
const rosterRows = parseRoster(readFileSync(ROSTER, "utf8"));
const contextMap = parseContextMapAreas(readFileSync(CONTEXT_MAP, "utf8"));
const baseline: Record<string, number> = JSON.parse(readFileSync(BASELINE, "utf8"));

describe("ADR roster coverage (assertion 1)", () => {
  test("the corpus is non-empty and the roster parsed (guards a vacuous pass)", () => {
    assert.ok(adrFiles.length >= 30, `expected 30+ ADR files, found ${adrFiles.length}`);
    assert.ok(rosterRows.size >= 30, `expected 30+ roster rows, parsed ${rosterRows.size}`);
  });

  test("every ADR file has a row in docs/adr/README.md", () => {
    // Matched on FILENAME, not number: a duplicate-numbered file would otherwise
    // borrow its twin's row and slip through this half of the coverage check.
    const rostered = new Set(rosterRows.values());
    const missing = adrFiles.filter((f) => !rostered.has(f.filename)).map((f) => f.filename);
    assert.deepEqual(
      missing,
      [],
      `ADR file(s) with no row in docs/adr/README.md: ${missing.join(", ")}\n` +
        `Fix: add a roster row (number, status, one-sentence decision, "read when") — ` +
        `ADR-0037 Decision 6 makes the roster the routing layer, so an unrostered ADR is invisible.`,
    );
  });

  test("every roster row resolves to an ADR file that exists", () => {
    const onDisk = new Set(adrFiles.map((f) => f.filename));
    const dangling = [...rosterRows.entries()]
      .filter(([, filename]) => !onDisk.has(filename))
      .map(([number, filename]) => `${number} -> ${filename}`);
    assert.deepEqual(
      dangling,
      [],
      `docs/adr/README.md row(s) pointing at a file that does not exist: ${dangling.join(", ")}\n` +
        `Fix: correct the link target, or drop the row if the ADR was renumbered.`,
    );
  });
});

describe("ADR numbers are unique (assertion 2)", () => {
  test("no two ADR files share a 4-digit number", () => {
    const byNumber = new Map<string, string[]>();
    for (const f of adrFiles) {
      byNumber.set(f.number, [...(byNumber.get(f.number) ?? []), f.filename]);
    }
    const collisions = [...byNumber.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([number, files]) => `${number}: ${files.join(" + ")}`);
    assert.deepEqual(
      collisions,
      [],
      `Duplicate ADR number(s) — two unrelated ADRs share one number, so every ` +
        `ADR-NNNN citation to them resolves ambiguously:\n  ${collisions.join("\n  ")}\n` +
        `Fix: RENUMBER the newer file to the next free number (see the reserved-number ` +
        `note at the top of docs/adr/README.md), update its roster row, and re-point its ` +
        `citations. This already happened once: 0036 is a renumbered duplicate 0016.`,
    );
  });
});

describe("every ADR declares a Status (assertion 3 — ADR-0037 Decision 5)", () => {
  test("no ADR is missing its Status declaration", () => {
    const statusless = adrFiles
      .filter((f) => !declaresStatus(readFileSync(resolve(ADR_DIR, f.filename), "utf8")))
      .map((f) => f.filename);
    assert.deepEqual(
      statusless,
      [],
      `ADR(s) declaring no Status: ${statusless.join(", ")}\n` +
        `ADR-0037 Decision 5 makes Status mandatory — an agent must be able to tell a live ` +
        `rule from a retired one.\n` +
        `Fix: add ONE of the three accepted spellings (all three are valid; do NOT normalise ` +
        `the others to match):\n` +
        `  - YAML frontmatter:  ---(newline)status: accepted(newline)---\n` +
        `  - an inline line under the H1:  Status: Accepted\n` +
        `  - a section heading:  ## Status`,
    );
  });

  test("all three status spellings are recognised (guards the detector itself)", () => {
    assert.ok(declaresStatus("---\nstatus: accepted\n---\n\n# ADR-9999: x\n"), "frontmatter");
    assert.ok(declaresStatus("# ADR-9999: x\n\nStatus: Accepted\n"), "inline line");
    assert.ok(declaresStatus("# ADR-9999: x\n\n## Status\n\nAccepted\n"), "section heading");
    assert.ok(!declaresStatus("# ADR-9999: x\n\nSome prose.\n"), "no declaration");
  });
});

describe("per-area ADR weight ratchet (assertion 4 — ADR-0037 Decision 6)", () => {
  test("both CONTEXT-MAP.md routing tables were parsed", () => {
    assert.equal(
      contextMap.tables,
      2,
      `Expected 2 tables with a "Relevant ADRs" column in CONTEXT-MAP.md, found ` +
        `${contextMap.tables}. A table that loses that column stops being ratcheted ` +
        `silently — restore the column, or update this count deliberately.`,
    );
    assert.ok(contextMap.rows.length >= 15, `parsed only ${contextMap.rows.length} area rows`);
  });

  test("every ADR cited by CONTEXT-MAP.md exists on disk", () => {
    const onDisk = new Set(adrFiles.map((f) => f.number));
    const dangling: string[] = [];
    for (const row of contextMap.rows) {
      for (const number of row.adrs) {
        if (!onDisk.has(number)) dangling.push(`${row.area} cites ADR-${number}`);
      }
    }
    assert.deepEqual(
      dangling,
      [],
      `CONTEXT-MAP.md routes to ADR(s) that do not exist:\n  ${dangling.join("\n  ")}\n` +
        `Fix: correct the number in CONTEXT-MAP.md (a typo, or an ADR that was renumbered).`,
    );
  });

  test("the baseline covers exactly the areas CONTEXT-MAP.md declares", () => {
    const areas = [...new Set(contextMap.rows.map((r) => r.area))].sort();
    const keys = Object.keys(baseline).sort();
    const missing = areas.filter((a) => !(a in baseline));
    const stale = keys.filter((k) => !areas.includes(k));
    assert.deepEqual(
      { missing, stale },
      { missing: [], stale: [] },
      `test/fixtures/adr-area-baseline.json is out of sync with CONTEXT-MAP.md.\n` +
        `  Areas with no baseline entry: ${missing.join(", ") || "(none)"}\n` +
        `  Baseline entries with no CONTEXT-MAP row: ${stale.join(", ") || "(none)"}\n` +
        `Fix: add/remove the entry to match the routing tables. A new area starts at its ` +
        `measured byte sum; a removed row drops its key.`,
    );
  });

  test("no area exceeds its baseline routed ADR weight", () => {
    const sizes = new Map(adrFiles.map((f) => [f.number, f.bytes]));
    const over: string[] = [];
    for (const row of new Map(contextMap.rows.map((r) => [r.area, r])).values()) {
      const limit = baseline[row.area];
      if (typeof limit !== "number") continue; // covered by the key-sync test above
      const actual = row.adrs.reduce((sum, n) => sum + (sizes.get(n) ?? 0), 0);
      if (actual > limit) {
        over.push(
          `${row.area}\n` +
            `      ADRs:     ${row.adrs.map((n) => `ADR-${n}`).join(", ") || "(none)"}\n` +
            `      baseline: ${limit} bytes\n` +
            `      actual:   ${actual} bytes (+${actual - limit})`,
        );
      }
    }
    assert.deepEqual(
      over,
      [],
      `Routed ADR weight grew past baseline for:\n    ${over.join("\n    ")}\n` +
        `ADR-0037 Decision 6 holds routed weight flat so a task loads 2-4 ADRs, not 35.\n` +
        `Fix (pick one): re-route — move the ADR to a narrower CONTEXT-MAP.md area — OR raise ` +
        `that area's number in test/fixtures/adr-area-baseline.json IN THIS PR, deliberately.\n` +
        `Do NOT trim, merge or shorten an existing ADR: ADR-0037 Decision 6 forbids managing ` +
        `the corpus by compaction.`,
    );
  });
});

/**
 * Assertion 5 — routing coverage, the mirror of assertion 1's roster coverage.
 *
 * Assertion 1 makes an ADR *listed*. This one makes it *routed*. Without it an
 * ADR can land with a correct roster row and no CONTEXT-MAP area, which means
 * (a) no code area points a reader at it, and (b) it belongs to no area, so
 * assertion 4's ratchet never weighs it — an unrouted ADR could grow without
 * limit. ADR-0035 landed in exactly that state, which is why this exists.
 *
 * There is deliberately NO exemption list. CONTEXT-MAP.md carries a
 * "process / policy (no code area)" row precisely so a decision with no `src/`
 * home still has somewhere to be routed; an escape hatch here would just become
 * the default.
 */
describe("every ADR is routed by CONTEXT-MAP (assertion 5 — ADR-0037 Decision 6)", () => {
  test("no ADR is absent from every routing table", () => {
    const routed = new Set(contextMap.rows.flatMap((r) => r.adrs));
    const unrouted = adrFiles
      .filter((f) => !routed.has(f.number))
      .map((f) => `ADR-${f.number} (${f.filename})`);
    assert.deepEqual(
      unrouted,
      [],
      `These ADRs have a roster row but no CONTEXT-MAP.md area:\n  ${unrouted.join("\n  ")}\n` +
        `An unrouted ADR is invisible to readers (nothing points at it from a code area) and ` +
        `weightless to assertion 4's ratchet, so it can grow without limit.\n` +
        `Fix: add its number to the "Relevant ADRs" cell of whichever area it governs. If it ` +
        `governs no code area, the "process / policy (no code area)" row is its home. Adding a ` +
        `NEW area also needs a baseline entry — see the key-sync test above.`,
    );
  });
});

/**
 * Assertion 6 — generated-in-place markers (#4593).
 *
 * The roster table between the two adr-roster HTML-comment markers is
 * regenerated by `npm run docs:inventories`; everything outside them stays
 * hand-authored. A row that drifts outside the markers would never be
 * regenerated (its Status cell goes stale silently), and a missing or
 * duplicated marker breaks the splice — so this one AGGREGATE assertion
 * checks all three shapes at once (marker counts, begin-before-end, and every
 * roster row between them). The byte-level "committed table equals a fresh
 * splice" parity lives in test/generated-inventories-drift.test.mts, which
 * runs the same extractor the runner does; this guard stays regex-simple so
 * the two can disagree loudly rather than share a bug.
 */
describe("the roster table is generated in place between its markers (assertion 6 — #4593)", () => {
  test("both adr-roster markers appear exactly once and every roster row sits between them", () => {
    const lines = readFileSync(ROSTER, "utf8").split("\n");
    const begin = lines.flatMap((l, i) => (/<!--\s*adr-roster:begin\s*-->/.test(l) ? [i] : []));
    const end = lines.flatMap((l, i) => (/<!--\s*adr-roster:end\s*-->/.test(l) ? [i] : []));

    const offenders: string[] = [];
    if (begin.length !== 1) offenders.push(`adr-roster:begin marker appears ${begin.length} time(s), expected exactly 1`);
    if (end.length !== 1) offenders.push(`adr-roster:end marker appears ${end.length} time(s), expected exactly 1`);
    if (begin.length === 1 && end.length === 1 && begin[0] >= end[0]) {
      offenders.push(`the begin marker (line ${begin[0] + 1}) must precede the end marker (line ${end[0] + 1})`);
    }
    if (begin.length === 1 && end.length === 1) {
      lines.forEach((line, i) => {
        if (!/^\|\s*\[\d{4}\]\(/.test(line)) return;
        if (i < begin[0] || i > end[0]) {
          offenders.push(`roster row outside the markers (line ${i + 1}): ${line.slice(0, 60)}…`);
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `docs/adr/README.md roster-marker shape is broken:\n  ${offenders.join("\n  ")}\n` +
        `Fix: wrap the table in exactly one <!-- adr-roster:begin --> / <!-- adr-roster:end --> ` +
        `pair and keep every row between them — npm run docs:inventories regenerates only what ` +
        `sits inside, so a row outside goes stale silently.`,
    );
  });
});

/**
 * Assertion 7 — Reference-docs column integrity (#4596 INV-3).
 *
 * The Reference docs column added to both CONTEXT-MAP tables is the routing
 * layer's third leg: it is what the area views' Reference-docs links render
 * (via the vite plugin's areaRefs), so a dead link or an unlinked living doc
 * is a routing hole, not cosmetic. Two aggregate checks:
 *
 *  - RESOLVES: every cell link's target exists on disk, and its #anchor (if
 *    any) is a real heading slug of that target — computed with the ONE
 *    slugger (docs-core.js createSlugger) over the target's non-fenced
 *    headings, so this guard cannot disagree with what renders.
 *  - NOT ORPHANED: every LIVING corpus member except the explicit
 *    NOT_AREA_SCOPED set (entry / System-view docs and the maps themselves) is
 *    named by at least one row's cell. An anchor mismatch inside a linked file is NOT an
 *    orphan — the path-level link exists; the resolves half catches dead
 *    anchors separately.
 */
describe("Reference docs links resolve and cover every living /docs/ref/ doc (assertion 7 — #4596)", () => {
  test("assertion 7 — every Reference docs link resolves and no living /docs/ref/ doc is orphaned", async () => {
    const { createSlugger } = await import("../dashboard/vite-plugins/docs-core.js");
    const parsed = parseContextMapRows(readContextMap(REPO_ROOT)).rows;
    assert.ok(parsed.length >= 15, `parsed only ${parsed.length} CONTEXT-MAP rows`);

    /** Heading slugs of one markdown file, via the ONE slugger, fences skipped. */
    const headingSlugs = (source: string): Set<string> => {
      const slug = createSlugger();
      const out = new Set<string>();
      let fence = false;
      for (const line of source.split("\n")) {
        if (/^\s{0,3}```/.test(line)) {
          fence = !fence;
          continue;
        }
        if (fence) continue;
        const heading = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
        if (heading) out.add(slug.slug(heading[1]));
      }
      return out;
    };

    const broken: string[] = [];
    const linked = new Set<string>();
    for (const row of parsed) {
      for (const ref of row.referenceDocs) {
        linked.add(ref.path);
        const abs = resolve(REPO_ROOT, ref.path);
        if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) {
          broken.push(`${row.name}: ${ref.path} does not exist on disk`);
          continue;
        }
        if (ref.anchor !== null) {
          const slugs = headingSlugs(readFileSync(abs, "utf8"));
          if (!slugs.has(ref.anchor)) {
            broken.push(`${row.name}: ${ref.path}#${ref.anchor} is not a heading of that file`);
          }
        }
      }
    }

    // EVERY living corpus doc must be linked from a row, except the explicit
    // set of docs that render as the entry / System views or ARE the routing
    // table's own source — they describe the whole system, not one area. A new
    // living doc anywhere therefore fails here until a row links it.
    const NOT_AREA_SCOPED = new Set([
      "README.md",
      "CLAUDE.md",
      "CONTEXT.md",
      "CONTEXT-MAP.md",
      "config/orchestrator/vision.md",
      "config/orchestrator/architecture-review.md",
    ]);
    const orphans = extractCorpus(REPO_ROOT).rows
      .filter((r) => r.tier === "living")
      .filter((r) => !NOT_AREA_SCOPED.has(r.path))
      .filter((r) => !linked.has(r.path))
      .map((r) => r.path);

    assert.deepEqual(
      { broken, orphans },
      { broken: [], orphans: [] },
      `CONTEXT-MAP.md Reference-docs routing is broken:\n` +
        `  unresolvable links:\n    ${broken.join("\n    ") || "(none)"}\n` +
        `  living docs no row links:\n    ${orphans.join("\n    ") || "(none)"}\n` +
        `Fix: correct the link (target or #anchor), or add the doc to the Reference docs cell ` +
        `of the area it belongs to. Anchors are GitHub heading slugs — verify against the file.`,
    );
  });
});
