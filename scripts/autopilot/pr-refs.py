#!/usr/bin/env python3
"""pr-refs.py — the ONE reference-detection predicate for autopilot open-PR
guards (issue #3852).

Reads `gh pr list --json headRefName,body` JSON from stdin and prints the
space-separated set of issue numbers that the open PRs reference, via EITHER:

  * the `issue-<N>-<slug>` head-branch convention (hydra-dev's branch name), OR
  * a keyword ref in the PR body — a GitHub closing verb (Closes / Fixes /
    Resolves, any tense) OR the non-closing `Refs #N` form.

This is the shared extractor issue #3852 asks for. recover-stale.sh pipes its
`gh pr list` payload through the zero-arg union form and reap.py imports the
narrower `closing_issues()` predicate. Its former biggest caller,
collect-state.sh (the orch-lane in-flight exclusion sets and, since #4474,
the Target lane), was replaced by the typed Turn Snapshot collectors (ADR-0043),
which use the TypeScript twin `src/github/pr-refs.ts`; collect-state.sh was
deleted with the kv wire (#4934). A change to the reference-detection rule (a
new closing verb, a branch-naming convention change) must be made in BOTH.

`closing_issues()` (issue #4045) is a second, NARROWER predicate over the
same JSON shape: issue numbers an open PR actually CLOSES (body closing verb
only — never the branch-name convention, never the non-closing `Refs #N`
form). `reap.py` uses it to promote an issue from `ready-for-agent` to
`needs-qa` once a real closing PR exists, which is a stricter bar than
`referenced_issues()`'s "this PR is at least related to the issue". Since
#4767 a closing verb preceded by a negation (`not` / `cannot` / `n't` /
`n’t` / `never` / `no longer`, optionally with one bounded filler adverb such
as `yet` / `fully`) does NOT count — "Does not close #N" is the companion-PR
idiom, not a close.

`branch_issues()` / `bodyref_issues()` (issue #4334) expose the two evidence
CHANNELS of `referenced_issues()` separately, for per-source attribution
(the Candidate Exclusion telemetry the Turn Snapshot now computes in
TypeScript) — which matcher actually fired for a given anchor. They are strict subsets of the union by
construction (same regexes, one channel each).

The MERGED-PR shipped-work rule (`--merged`, issue #4690) is gone from this
script: its only caller, collect-state.sh's dev-pin guard, became the typed
Turn Snapshot picks collector (ADR-0043 slice 3, #4931), which calls
src/github/pr-refs.ts's `mergedPrReferences()` directly.

`--closing` (issue #4694) selects the narrow `closing_issues()` predicate
(body closing verb only) from the CLI; hydra-target-build's shipped-anchor
preflight pipes a REST merged-pulls payload through it.

`--bodies` (issue #5763) is the PER-BODY entry point: stdin is a JSON array of
PR-body strings, stdout a JSON array of `{"closing": [...], "referenced":
[...]}` objects (one per body, numbers in body order, de-duplicated on first
occurrence) — `body_closing_issues()` / `body_referenced_issues()`, the twins
of pr-refs.ts's `closingIssuesInBody()` / `referencedIssuesInBody()`.
`body_closes_issue()` twins `bodyClosesIssue()`. One shared truth table
(`test/fixtures/pr-refs-truth-table.json`) drives both languages; a row where
they disagree fails the suite.

What counts as a close — the GitHub-parity contract (issue #5812). For one PR
body, `body_closing_issues()` answers "which issues would GitHub auto-close
when this PR merges to the default branch": a closing keyword, an optional
colon, whitespace, then `#N` counts WHEREVER it sits in the body — mid-sentence,
after a noun ("remain the primary fix: #5326"), after a modal verb ("That PR
will close #4933."). GitHub closes on all of these (#4933 was really closed by
PR 4943's merge on that prose), so narrowing the module to line-start would
under-detect and strand an issue GitHub closes while the lifecycle seam never
promotes it to needs-qa. The ONLY deliberate divergence from GitHub stays the
#4767 negation guard; no second one (no modal-verb guard) is added. Accepted
residuals: a prose "<noun> <closing verb>: #N" or "<modal> close #N" in a PR
body is a close. They are pinned as the `prose:` rows of
`test/fixtures/pr-refs-truth-table.json`. Authoring rule: reference an issue
you do not close as `Refs #N`; never write `<noun>: #N` or `<modal> close #N`
in a PR body. `Refs: #N` after a noun is a reference (non-closing), not a
close. The branch channel is pinned by the fixture's `branchRows`.

ENGINE PARITY (issue #5763). The pattern sources are byte-identical to the
TypeScript twin, but Python's `re` and JavaScript's RegExp read the same
source differently on non-ASCII text, and the truth table surfaced real
disagreements. Both sides now give the JavaScript answer, by three rules
applied to every body predicate here:

  * `re.ASCII` on `_BODY_RE` / `_CLOSE_RE` — word boundaries, digits and
    case-folding are ASCII-only, as in a JS regex without the `u` flag
    (before: `éCloses #5`, `Closes #5é`, `日本語fixes #7` were refs in TS
    only; `Closes #٥` and `cloſes #5` in Python only).
  * `_JS_ONLY_WS` — the non-ASCII characters a JS whitespace class matches
    (NBSP, U+2028, U+FEFF, ...) are translated to a vertical tab before
    matching, so whitespace agrees (a vertical tab is whitespace but NOT the
    negation guard's horizontal space-or-tab, exactly as in JS).
  * only POSITIVE numbers count — `Closes #0` is nothing, as in TS.

Pure: stdin JSON in, stdout out (space-separated numbers; `<issue> <pr>`
lines for `--pairs`; a JSON array for `--bodies`). It NEVER shells out to `gh` — the
callers (recover-stale.sh, the target-build preflight) own the `gh pr list` call and
the never-abort degradation contract. Any parse error prints nothing and
exits 0: an empty result is the caller's "no open PR" signal, which falls
through to today's behaviour (re-queue to ready-for-agent). An unknown
`--source` value is the one loud failure (exit 2): the bash call sites wrap
the invocation in `2>/dev/null || true`, so it degrades to the documented
empty-set no-op while staying diagnosable when run by hand.
"""

import json
import re
import sys

# `issue-<N>` head-branch prefix (the `-<slug>` tail is optional). `\b` after
# the digits stops `issue-385` matching branch `issue-3852-foo`. `re.match`
# anchors at the start of the head ref. `re.ASCII` (issue #5812) makes `\d`/`\b`
# ASCII-only as in a JS regex without the `u` flag, so `issue-12\u00e9` is 12 and
# Arabic-Indic digits are not a number, exactly as in the TypeScript twin.
_BRANCH_RE = re.compile(r"issue-(\d+)\b", re.ASCII)

# PR-body keyword refs: GitHub closing verbs (close / fix / resolve, any tense)
# PLUS the non-closing `Ref(s) #N` form (issue #3851). Case-insensitive.
_BODY_RE = re.compile(
    r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s*:?\s+#(\d+)\b",
    re.IGNORECASE | re.ASCII,
)

# Closing-verb-only subset of _BODY_RE (issue #4045) — deliberately EXCLUDES
# the non-closing `Ref(s) #N` form and never matches on branch name alone.
# GitHub's own auto-close mechanism keys on exactly these verbs in a PR body,
# so this is the predicate for "this PR marks the issue done", not merely
# "this PR is related to the issue".
#
# Negation guard (issue #4767): a closing verb preceded by a negation is NOT
# a close. A CSB companion PR whose body said, word for word, "Does not close
# #26 — #63 does." was counted as CLOSING #26 here, so the qa_target resolver
# kept re-picking the already-PASSed companion while the real closing PR
# waited. The pattern is a two-arm alternation, NOT a lookbehind (Python re
# rejects variable-width lookbehind, and the guard needs variable width):
#
#   arm 1 (non-capturing) — a negation (`not` / `cannot` / `n't` / `n’t` /
#     `never` / `no longer`), HORIZONTAL whitespace only (`[ \t]+` — a line
#     break ends the negation's reach, so "This is not\n\nCloses #5" still
#     closes; QA #4810), at most ONE bounded filler adverb
#     (yet / fully / actually / necessarily / really / entirely /
#     completely), then the verb + `#N`. It CONSUMES the negated ref without
#     capturing, so group(1) is None for that match and the caller skips it.
#   arm 2 (capturing) — the plain closing verb + `#N`.
#
# Leftmost-match semantics make arm 1 win whenever a negation precedes the
# verb (it starts earlier in the string), so "does not yet fix #5",
# "never closes #5", "doesn't fully resolve #5" all drop their number while
# "Closes #1, does not close #2" still yields 1. The parity test pins this
# source byte-identical to src/github/pr-refs.ts's CLOSE_RE. This
# deliberately DISAGREES with GitHub's own auto-close, which ignores
# negation: the authoring rule (hydra-dev child-flow fragment /
# hydra-target-build Step 6.5) makes companion PRs reference the anchor as
# `Refs #N`, removing the only case where the two would disagree. Accepted
# residuals, covered by that rule and pinned in the test table: a filler
# outside the bounded list or more than one filler ("does not quite close
# #N", "does not yet fully close #N") still counts as a close. The guard
# narrows ONLY this predicate: _BODY_RE still counts a negated ref as a
# reference, so the in-flight exclusion stays conservative.
_CLOSE_RE = re.compile(
    r"(?:\b(?:can)?not|n't|n’t|\bnever|\bno[ \t]+longer)[ \t]+(?:(?:yet|fully|actually|necessarily|really|entirely|completely)[ \t]+)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#\d+\b|\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b",
    re.IGNORECASE | re.ASCII,
)

# The non-ASCII characters a JavaScript `\s` matches (ECMAScript WhiteSpace +
# LineTerminator), translated to `\v` before matching so the ASCII-flagged
# patterns above see whitespace exactly where the TypeScript twin does (issue
# #5763 — see ENGINE PARITY in the module docstring). `\v`, not a space: the
# negation guard's `[ \t]+` must NOT accept them, as it does not in JS.
_JS_ONLY_WS = {
    cp: "\v"
    for cp in (
        [0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF]
        + list(range(0x2000, 0x200B))
    )
}


def _nums(regex, body):
    """Every POSITIVE group(1) number `regex` finds in one PR body, in body
    order (duplicates kept). A non-string body (None, missing) yields [].
    group(1) is None for _CLOSE_RE's negated arm (#4767) — skipped."""
    if not isinstance(body, str):
        return []
    out = []
    for m in regex.finditer(body.translate(_JS_ONLY_WS)):
        if m.group(1) is not None and int(m.group(1)) > 0:
            out.append(int(m.group(1)))
    return out


def body_closing_issues(body):
    """The issue numbers ONE PR body CLOSES (`_CLOSE_RE`: closing verb,
    negation-guarded, never `Refs #N`), in body order, de-duplicated on first
    occurrence. Twin of pr-refs.ts's `closingIssuesInBody()` (issue #5763)."""
    return list(dict.fromkeys(_nums(_CLOSE_RE, body)))


def body_referenced_issues(body):
    """The issue numbers ONE PR body REFERENCES (`_BODY_RE`: closing verb or
    `Ref(s) #N`; a negated closing ref still counts), in body order,
    de-duplicated on first occurrence — element [0] is the first referenced
    issue. Twin of pr-refs.ts's `referencedIssuesInBody()` (issue #5763)."""
    return list(dict.fromkeys(_nums(_BODY_RE, body)))


def body_closes_issue(body, issue):
    """True iff ONE PR body closes `issue`. Twin of pr-refs.ts's
    `bodyClosesIssue()` (issue #5763)."""
    return issue in body_closing_issues(body)


def _prs(pr_json):
    """Parse a `gh pr list --json` payload into its PR dict rows.

    Anything unparsable — empty stdin (a failed `gh pr list`), non-JSON, a
    non-list top level — degrades to NO rows, which every selector then folds
    into the empty set: the fail-open contract the never-abort callers rely on.
    """
    try:
        prs = json.loads(pr_json)
    except Exception:
        return []
    if not isinstance(prs, list):
        return []
    return [p for p in prs if isinstance(p, dict)]


def _branch_refs(pr):
    """The issue numbers one PR row references via its head-branch name."""
    m = _BRANCH_RE.match(pr.get("headRefName") or "")
    # Positive numbers only, as pr-refs.ts's branchRef() (`issue-0-foo` is nothing).
    return {int(m.group(1))} if m and int(m.group(1)) > 0 else set()


def _body_refs(pr):
    """The issue numbers one PR row references via body keyword refs."""
    return set(_nums(_BODY_RE, pr.get("body")))


def referenced_issues(pr_json):
    """Return the set of ints referenced by the open-PR JSON on stdin.

    The UNION of both evidence channels: the `issue-<N>` head-branch
    convention OR a body keyword ref (closing verb or `Refs #N`).
    """
    out = set()
    for pr in _prs(pr_json):
        out |= _branch_refs(pr)
        out |= _body_refs(pr)
    return out


def branch_issues(pr_json):
    """Return the set of ints referenced via the head-branch convention only.

    One channel of `referenced_issues()` in isolation (issue #4334), exposed
    for per-source Candidate Exclusion telemetry (#3964):
    distinguishing "the branch matcher fired" from "the body matcher fired".
    """
    out = set()
    for pr in _prs(pr_json):
        out |= _branch_refs(pr)
    return out


def bodyref_issues(pr_json):
    """Return the set of ints referenced via PR-body keyword refs only.

    The other channel of `referenced_issues()` in isolation (issue #4334),
    same telemetry rationale as `branch_issues()`.
    """
    out = set()
    for pr in _prs(pr_json):
        out |= _body_refs(pr)
    return out


def closing_issues(pr_json):
    """Return the set of ints a PR ACTUALLY CLOSES (issue #4045).

    Consumers: `reap.py` (open PRs) and the hydra-target-build Step 2.1
    shipped-anchor preflight (merged PRs, via `--closing`, issue #4694).

    Narrower than `referenced_issues()` on purpose: a bare `issue-<N>`
    branch-name match or a non-closing `Refs #N` body keyword both count as
    "referenced" (enough to say a dev_orch dispatch didn't stall — see
    `reap.py`'s `_dev_orch_pr_exists_for_anchor`), but neither means the PR
    is actually done and ready for review. Only a real GitHub closing verb
    in the PR body (Closes/Fixes/Resolves, any tense) counts here — this is
    the predicate `reap.py` uses to promote an issue from `ready-for-agent`
    to `needs-qa`, and promoting on a merely-related PR would move an issue
    into the review lane before it's reviewable.
    """
    out = set()
    for pr in _prs(pr_json):
        out.update(_nums(_CLOSE_RE, pr.get("body")))  # negated arm skipped (#4767)
    return out


def closing_pr_number(pr_json, issue):
    """The number of the first PR whose body CLOSES `issue` (negation-aware,
    same predicate as `closing_issues()`), or None. Issue #5318: reap passes it
    as the seam's `--evidence pr=<N>` on the needs-qa promotion."""
    for pr in _prs(pr_json):
        number = pr.get("number")
        if not isinstance(number, int) or isinstance(number, bool):
            continue
        if body_closes_issue(pr.get("body"), issue):
            return number
    return None


def referenced_pairs(pr_json):
    """Return `{issue: pr_number}` over the SAME union predicate as
    `referenced_issues()` (issue #5318 INV-10). First matching PR wins, in
    payload order. Rows without an integer `number` still contribute their
    issue refs via `referenced_issues`' semantics but carry no pr, so they
    are skipped here (a pair needs both halves).

    Consumer: recover-stale.sh, which passes the PR number as the seam's
    `--evidence pr=<N>` on its needs-qa promotions.
    """
    out = {}
    for pr in _prs(pr_json):
        number = pr.get("number")
        if not isinstance(number, int) or isinstance(number, bool):
            continue
        for issue in sorted(_branch_refs(pr) | _body_refs(pr)):
            out.setdefault(issue, number)
    return out


def _selector_for(argv):
    """Map argv onto a predicate. Zero args = the union (the contract
    recover-stale.sh and the hydra-dev parent flow already depend on);
    `--source branch|body` picks one channel; `--closing` the narrow closing
    predicate (issue #4694; negation-aware since #4767); anything else
    exits 2."""
    if not argv:
        return referenced_issues
    if len(argv) == 1 and argv[0] == "--closing":
        return closing_issues
    if len(argv) == 2 and argv[0] == "--source" and argv[1] in ("branch", "body"):
        return branch_issues if argv[1] == "branch" else bodyref_issues
    sys.stderr.write(
        "usage: pr-refs.py [--source branch|body] [--closing] [--pairs] < gh-pr-list-JSON\n"
        "       pr-refs.py --bodies < JSON-array-of-PR-body-strings\n"
        f"unknown arguments: {' '.join(argv)}\n"
    )
    sys.exit(2)


def main():
    if sys.argv[1:] == ["--pairs"]:
        pairs = referenced_pairs(sys.stdin.read())
        # One `<issue> <pr>` line per pair, sorted by issue for determinism.
        for issue in sorted(pairs):
            sys.stdout.write(f"{issue} {pairs[issue]}\n")
        return
    if sys.argv[1:] == ["--bodies"]:
        # Per-body answers (issue #5763): JSON array of bodies in, JSON array
        # of {closing, referenced} out. Unparsable / non-list stdin prints
        # nothing and exits 0, the same fail-open contract as every selector.
        try:
            bodies = json.loads(sys.stdin.read())
        except Exception:  # intentional: fail-open contract — empty output is the caller's "no answer"
            return
        if isinstance(bodies, list):
            json.dump(
                [
                    {"closing": body_closing_issues(b), "referenced": body_referenced_issues(b)}
                    for b in bodies
                ],
                sys.stdout,
            )
        return
    nums = _selector_for(sys.argv[1:])(sys.stdin.read())
    if nums:
        # Space-separated, sorted for determinism. No trailing newline needed —
        # callers word-split. An empty set prints nothing (= "no open PR").
        sys.stdout.write(" ".join(str(n) for n in sorted(nums)))


if __name__ == "__main__":
    main()
