/**
 * src/github/pr-refs.ts — the PR-ref detection predicate, ported from
 * `scripts/autopilot/pr-refs.py` (ADR-0040 Decision 4 row 6, Decision 5;
 * wayfinder #4517, issue #4683).
 *
 * `pr-refs.py` is the ONE reference-detection predicate the bash autopilot
 * lane (the Turn Snapshot, `recover-stale.sh`) and `reap.py` share — see its
 * own docstring for the full history. This module ports the same three
 * regexes and three matcher semantics into TypeScript for the two
 * `scripts/ci/*.ts` consumers (`epic-close.ts`, `design-concept-reconcile-check.ts`)
 * that previously hand-rolled their own copy of the closing-verb alternation.
 * `pr-refs.py` is NOT replaced — it stays the bash-facing predicate until
 * #4686/#4688 give the bash lane a TS-backed path. This module and the
 * Python script are two independent implementations kept in sync by
 * `test/github-pr-refs.test.mts` in two ways: a source-string parity test
 * (a change to either side's pattern alone fails it) and, since #5763, one
 * shared truth table (`test/fixtures/pr-refs-truth-table.json`) run through
 * BOTH languages, so a body the two engines answer differently fails too.
 * The orch-lane picks collector
 * (src/autopilot/turn-snapshot/picks.ts, ADR-0043 slice 3) calls
 * {@link mergedPrReferences} directly, so `pr-refs.py --merged` is gone.
 *
 * # What counts as a close — the GitHub-parity contract (issue #5812)
 *
 * For one PR body, {@link closingIssuesInBody} answers "which issues would
 * GitHub auto-close when this PR merges to the default branch": a closing
 * keyword, an optional colon, whitespace, then `#N` counts WHEREVER it sits in
 * the body — mid-sentence, after a noun ("remain the primary fix: #5326"),
 * after a modal verb ("That PR will close #4933."). GitHub closes on all of
 * these (#4933 was really closed by PR 4943's merge on that prose), so
 * narrowing the module to line-start would under-detect and strand an issue
 * GitHub closes while the lifecycle seam never promotes it to needs-qa. The
 * ONLY deliberate divergence from GitHub stays the #4767 negation guard; no
 * second one (no modal-verb guard) is added. Accepted residuals: a prose
 * "<noun> <closing verb>: #N" or "<modal> close #N" in a PR body is a close.
 * They are pinned as the `prose:` rows of
 * `test/fixtures/pr-refs-truth-table.json`. Authoring rule: reference an issue
 * you do not close as `Refs #N`; never write `<noun>: #N` or `<modal> close #N`
 * in a PR body. The branch channel is pinned by the fixture's `branchRows`.
 *
 * # Family membership (CONTEXT.md: GitHub CLI Adapter)
 *
 * This module joins the `src/github/*` family as a PURE predicate sibling of
 * `src/github/blockers.ts` — no `gh`/`git` spawn, no import of
 * `src/github/exec.ts`. It is a leaf: stdin-shaped rows in,
 * `ReadonlySet<number>` out — or, for the per-body answers at the foot of
 * the file (#5763), one PR body in, `number[]` / `boolean` out.
 *
 * # Purity contract
 *
 * No `node:fs` / `node:child_process` / `fetch` / `process.env`, no
 * module-scope side effects beyond regex construction, no classes. Every
 * export is a pure function or a constant. No function throws on a row with
 * null/undefined/missing `headRefName`, `body`, or `title` — such a row
 * simply contributes nothing to the result.
 */

/**
 * The GitHub closing-verb alternation — close/fix/resolve, any tense — as a
 * bare regex-alternation fragment (no `\b`, no anchors, no flags). This is
 * the SINGLE TypeScript home for the verb list: `BODY_RE` and `CLOSE_RE`
 * below compose it, and the two `scripts/ci/*.ts` consumers import this
 * constant and compose their OWN existing tail (differing at the edges —
 * `\b` placement, `\s*` vs `\s+`) so each file's resulting `.source` stays
 * byte-identical to the inline literal it replaces.
 */
export const CLOSING_VERB_ALTERNATION = "close[sd]?|fix(?:e[sd])?|resolve[sd]?";

/**
 * `issue-<N>` head-branch prefix (hydra-dev's branch-naming convention; the
 * `-<slug>` tail is optional). `\b` after the digits stops `issue-385`
 * matching branch `issue-3852-foo`. No flags — mirrors `pr-refs.py`'s
 * `_BRANCH_RE`, which anchors via `re.match` (start-of-string) rather than a
 * `^` in the pattern source; {@link branchRef} reproduces that anchoring by
 * requiring `match.index === 0`.
 */
export const BRANCH_RE = /issue-(\d+)\b/;

/**
 * PR-body keyword refs: a GitHub closing verb OR the non-closing `Ref(s) #N`
 * form. Case-insensitive, global (consumed only via `matchAll`, never an
 * `.exec` loop, so the constant's `lastIndex` never advances). Mirrors
 * `pr-refs.py`'s `_BODY_RE`.
 */
export const BODY_RE = new RegExp(
  String.raw`\b(?:${CLOSING_VERB_ALTERNATION}|refs?)\s*:?\s+#(\d+)\b`,
  "gi",
);

/**
 * The negations the {@link CLOSE_RE} guard recognises (issue #4767): `not`
 * (with `cannot`), the `n't` contraction in either apostrophe, `never`, and
 * `no longer`. A bare regex-alternation fragment, like
 * {@link CLOSING_VERB_ALTERNATION}.
 */
const NEGATION_ALTERNATION = String.raw`\b(?:can)?not|n't|n’t|\bnever|\bno[ \t]+longer`;

/**
 * The bounded set of filler adverbs {@link CLOSE_RE}'s guard tolerates
 * (at most one) between the negation and the closing verb (issue #4767).
 */
const NEGATION_FILLER_ALTERNATION = "yet|fully|actually|necessarily|really|entirely|completely";

/**
 * Closing-verb-only subset of {@link BODY_RE} — deliberately excludes the
 * non-closing `Ref(s) #N` form and never matches on branch name alone.
 * Mirrors `pr-refs.py`'s `_CLOSE_RE`.
 *
 * Negation guard (issue #4767): a closing verb preceded by a negation is
 * NOT a close — "Does not close #26 — #63 does." is a companion PR saying
 * another PR does the closing, and counting it made the qa_target resolver
 * re-pick the already-PASSed companion over the real closing PR. The source
 * is a two-arm alternation, not a lookbehind (Python `re` rejects
 * variable-width lookbehind, and the parity test pins this `.source`
 * byte-identical to the Python literal):
 *
 * - arm 1 (non-capturing): a negation ({@link NEGATION_ALTERNATION}),
 *   HORIZONTAL whitespace only (`[ \t]+` — a line break ends the
 *   negation's reach, so "This is not\n\nCloses #5" still closes; QA
 *   #4810), at most ONE bounded filler adverb
 *   ({@link NEGATION_FILLER_ALTERNATION}), then the verb + `#N`. It CONSUMES
 *   the negated ref without capturing, so `m[1]` is `undefined` and
 *   {@link matchAllNumbers} drops it (`Number(undefined)` is `NaN`).
 * - arm 2 (capturing): the plain closing verb + `#N`.
 *
 * Leftmost-match semantics make arm 1 win whenever a negation precedes the
 * verb, so "does not yet fix #5", "never closes #5" and "no longer resolves
 * #5" drop their number while "Closes #1, does not close #2" still yields 1.
 * The guard deliberately narrows ONLY the closing predicate: {@link BODY_RE}
 * still counts a negated ref as REFERENCED (the in-flight exclusion stays
 * conservative), and {@link CLOSING_VERB_ALTERNATION} is untouched, so the
 * two `scripts/ci` consumers keep their byte-pinned patterns. Accepted
 * residuals, covered by the companion-PR authoring rule in the playbooks and
 * pinned in the test table: a filler outside the bounded list, or two
 * fillers ("does not quite close #N", "does not yet fully close #N"), still
 * counts as a close.
 */
export const CLOSE_RE = new RegExp(
  String.raw`(?:${NEGATION_ALTERNATION})[ \t]+(?:(?:${NEGATION_FILLER_ALTERNATION})[ \t]+)?(?:${CLOSING_VERB_ALTERNATION})\s*:?\s+#\d+\b|\b(?:${CLOSING_VERB_ALTERNATION})\s*:?\s+#(\d+)\b`,
  "gi",
);

/**
 * A `(#N)` anchor in a PR title — the `(#4236)`/`(#4130)` shape the GLM
 * drainer's `issue_has_merged_pr` jq rule also recognises. Global (consumed
 * only via `matchAll`).
 */
export const TITLE_ANCHOR_RE = /\(#(\d+)\)/g;

/**
 * The structural subset of a PR row this module needs. `PrRow` from
 * `src/github/prs.ts` satisfies this unchanged (its `body` field, when
 * absent, is simply not present — every field here is optional). No new
 * adapter type, no JSON parsing: parsing stays at the seam (`parsePrRows`).
 */
export interface PrRefRow {
  headRefName?: string | null;
  body?: string | null;
  title?: string | null;
}

/** The issue number one row references via its head-branch name, or `null`. */
function branchRef(row: PrRefRow): number | null {
  const headRefName = row.headRefName ?? "";
  const m = BRANCH_RE.exec(headRefName);
  if (!m || m.index !== 0) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Every positive-integer capture group 1 match of a global `re` over `text`. */
function matchAllNumbers(re: RegExp, text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

/**
 * The union of both evidence channels: the `issue-<N>` head-branch
 * convention OR a body keyword ref (closing verb or `Refs #N`). Mirrors
 * `pr-refs.py`'s `referenced_issues()`.
 */
export function referencedIssues(prs: readonly PrRefRow[]): ReadonlySet<number> {
  const out = new Set<number>();
  for (const pr of prs) {
    const b = branchRef(pr);
    if (b !== null) out.add(b);
    for (const n of matchAllNumbers(BODY_RE, pr.body ?? "")) out.add(n);
  }
  return out;
}

/**
 * Issue numbers an open PR ACTUALLY CLOSES — `CLOSE_RE` over the body ONLY
 * (never the branch name, never `Refs #N`). Mirrors `pr-refs.py`'s
 * `closing_issues()`.
 */
export function closedIssues(prs: readonly PrRefRow[]): ReadonlySet<number> {
  const out = new Set<number>();
  for (const pr of prs) {
    for (const n of matchAllNumbers(CLOSE_RE, pr.body ?? "")) out.add(n);
  }
  return out;
}

/**
 * Issue numbers a (typically MERGED) PR references via a closing verb over
 * `title + body`, UNION a `(#N)` title anchor. This is the drainer's
 * `issue_has_merged_pr` rule (ADR-0040 Decision 4 row 7), consumed later by
 * #4686/#4687/#4690.
 */
export function mergedPrReferences(prs: readonly PrRefRow[]): ReadonlySet<number> {
  const out = new Set<number>();
  for (const pr of prs) {
    const combined = `${pr.title ?? ""}\n${pr.body ?? ""}`;
    for (const n of matchAllNumbers(CLOSE_RE, combined)) out.add(n);
    for (const n of matchAllNumbers(TITLE_ANCHOR_RE, pr.title ?? "")) out.add(n);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-body answers (issue #5763, epic #5762)
// ---------------------------------------------------------------------------
//
// The row-set functions above answer "which issues does this PR LIST touch".
// The three below answer the same two questions for ONE body, in body order,
// so a caller that holds a single PR body (the lifecycle seam's pr-open gate,
// QA preflight) asks this module instead of carrying its own verb regex. They
// are thin views over the SAME `CLOSE_RE` / `BODY_RE` — no second verb list —
// and are pinned, together with their Python twins in `pr-refs.py`, by the one
// shared truth table `test/fixtures/pr-refs-truth-table.json`.

/** First-occurrence-ordered, de-duplicated copy of `nums`. */
function orderedUnique(nums: readonly number[]): number[] {
  return [...new Set(nums)];
}

/**
 * The issue numbers ONE PR body CLOSES — {@link CLOSE_RE} (closing verb,
 * negation-guarded; never `Refs #N`) — in body order, de-duplicated on first
 * occurrence. A null/undefined/empty body — or any non-string value that
 * slipped past the types (untyped JSON) — yields `[]`; never throws. Mirrors
 * `pr-refs.py`'s `body_closing_issues()`.
 */
export function closingIssuesInBody(body: string | null | undefined): number[] {
  if (typeof body !== "string") return [];
  return orderedUnique(matchAllNumbers(CLOSE_RE, body));
}

/**
 * The issue numbers ONE PR body REFERENCES — {@link BODY_RE}: a closing verb
 * OR the non-closing `Ref(s) #N` form — in body order, de-duplicated on first
 * occurrence, so element `[0]` is the FIRST issue the body references. Like
 * {@link referencedIssues}, a negated closing ref ("does not close #N") still
 * counts as referenced. A null/undefined/empty body yields `[]`; never
 * throws. Mirrors `pr-refs.py`'s `body_referenced_issues()`.
 */
export function referencedIssuesInBody(body: string | null | undefined): number[] {
  if (typeof body !== "string") return [];
  return orderedUnique(matchAllNumbers(BODY_RE, body));
}

/**
 * True iff ONE PR body closes `issue` — i.e. `issue` is among
 * {@link closingIssuesInBody}. A null/undefined/empty body, or an `issue`
 * that is not a positive integer, is `false`; never throws. Mirrors
 * `pr-refs.py`'s `body_closes_issue()`.
 */
export function bodyClosesIssue(body: string | null | undefined, issue: number): boolean {
  return closingIssuesInBody(body).includes(issue);
}
