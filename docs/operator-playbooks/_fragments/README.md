# Shared playbook fragments (issue #2552)

Files in this directory are **fragments** included into one or more
`docs/operator-playbooks/<name>.md` playbooks via an `@include` directive,
resolved at sync time by `scripts/sync-skills.sh`.

## Why

Several `hydra-*` playbooks carry byte-identical (modulo a per-skill log-tag)
blocks that must currently be kept in sync by hand — a bug fixed in one
silently misses the other (e.g. the #1945 reflection-deposit `task_id` fix).
Lifting those blocks into a single fragment makes `sync-skills.sh` the single
source of truth: edit the fragment once, re-sync, and every including skill
picks up the change.

## Directive syntax

In a playbook body, a line of exactly:

```
@include _fragments/<name>.md
```

(trailing whitespace allowed; the path is relative to
`docs/operator-playbooks/`) is replaced by the fragment's content during sync.
The directive must be the whole line. A column-0 include inlines at column 0. An
indented include must sit at its enclosing list item's content column (marker
indent + marker width + following spaces) and every non-empty fragment line is
re-indented to it, so the fragment nests inside that item; any other indent, a
tab, or no enclosing list item fails the sync with `include-indent-mismatch`.

- **`{{SKILL_NAME}}` substitution.** Any occurrence of `{{SKILL_NAME}}` in the
  fragment is replaced with the including skill's frontmatter `name`
  (`hydra-dev`, `hydra-target-build`, …). This is the only systematic per-skill
  difference the shared blocks carry today (the `[hydra-dev]` vs
  `[hydra-target-build]` log-tag prefix), so one flat token suffices.
- **Non-recursive.** A fragment may not itself contain an `@include` — the
  resolver is single-level by design (ADR-0014 simplicity). A nested include
  fails the sync loud.
- **Fail loud.** A missing/typo'd fragment, a path that escapes
  `operator-playbooks/`, or a nested include makes the Python resolver exit
  non-zero, which (under `set -euo pipefail`) aborts the sync and, via the
  issue-#433 deploy contract, the deploy — so a skill never ships a literal
  `@include …` line.

## Why a subdirectory

The skill-generation glob in `sync-skills.sh` is
`PLAYBOOK_FILES=("$PLAYBOOKS"/*.md)` — **non-recursive**, so fragment files
under this subdirectory are never themselves emitted as a `SKILL.md`. (Putting
them directly under `operator-playbooks/` would rely on the fragile
no-frontmatter skip path.) This `README.md` is likewise never read by the glob.

## Editing

Edit the fragment here, then run `scripts/sync-skills.sh` (or let the deploy /
post-merge hook do it). **Never hand-edit a generated `SKILL.md`** — it carries
a DO-NOT-EDIT banner and will be overwritten on the next sync.

## Authoring standard and vocabulary ratchet (issue #5500)

The rules for writing a playbook or fragment are the `STD-PLAYBOOK-*` entries in
[`CODING_STANDARDS.md`](../../../CODING_STANDARDS.md). Their mechanical part is
counted by `test/playbook-vocabulary-ratchet.test.mts` in the required `npm test`
suite, per file and per shape: status and history phrases, file-and-line-number
cites, hardcoded Target names, the retired terms `CONTEXT.md` lists under
`_Avoid_`, and the other banned shapes, each one an entry in the shape tables of
`scripts/ci/playbook-vocabulary-ratchet.ts`. Adding a banned shape is one entry in
one of those tables plus its hit and non-hit fixture cases in the test. The baseline
`scripts/ci/playbook-vocabulary-baseline.json` is a sorted `{key: n}` object keyed
`<playbook>\t<shape>`, valued at that shape's count in that playbook. All three
playbook ratchets run on the Ratchet module (`scripts/ci/ratchet.ts`), which renders
every failure: the row, its baseline and measured counts, and the fix. A count above
its baseline fails; rewrite the sentence, never raise the baseline. A count below
its baseline fails too, until `npx tsx scripts/ci/playbook-vocabulary-ratchet.ts --write-baseline`
lowers it (`--allow-grow` only for reviewed growth, with a `Baseline-raise:` PR-body
line). The per-shape remedies are in the ratchet's failure help. A provenance note that starts its line with
`Historical:` is exempt on that line only: write the note on one line, because the
continuation lines of a hard-wrapped note are counted. The advice names the playbook
and shape, not the line: diff the playbook against master to find the hit.

## Duplicate ratchet (issue #5587)

`test/playbook-duplicate-ratchet.test.mts` counts passages a playbook shares verbatim
with another playbook source. `scripts/ci/playbook-duplicate-baseline.json` is a
sorted `{playbook: spans}` object. A row above its baseline fails: move the passage
into a `_fragments/` file and `@include` it from every holder. A removed copy also
lowers its partner playbook's row; leave that row unless the partner is in your
diff, because the ratchet-tighten chore lowers it (`STD-BASELINE-EDIT-ROWS`).

## Reference check (issue #5499)

Every playbook and fragment is scanned by `test/playbook-reference-check.test.mts`,
part of the required `npm test` suite. A cited repo path, HTTP API route,
`npm run` script, ADR number, or code symbol attributed to a file must resolve
against the tree, and a cited ADR must not be superseded, or the suite fails
naming the file, line and reference. The exact rules live in the header of
`scripts/ci/playbook-reference-check.ts`.

When a cite is an illustration and not a real reference, mark it:

- one line — put `ref-check: example` on that line, inside an HTML comment in
  prose (`<!-- ref-check: example -->`) or a `#` comment in a shell block;
- several lines — wrap them in `<!-- ref-check: example-start -->` and
  `<!-- ref-check: example-end -->`.

Placeholders (`<name>`, `NNNN`, `*`), metasyntactic names (`foo`, `bar`, `baz`, `qux`),
paths under another root (`$TARGET_WS/...`), Target-side `npm run` scripts and
routes behind `$TARGET_WEB_URL` are skipped without a marker. This `README.md` is not scanned.

Dead references that predate the check sit in
`scripts/ci/playbook-reference-baseline.json`. The baseline only shrinks: fix a
dead cite and the suite fails until you lower it with
`npx tsx scripts/ci/playbook-reference-check.ts --write-baseline`. The baseline is a
sorted JSON array of `<playbook>\t<kind> <ref>` strings (a set: one row per dead cite). Never add an
entry to make a new dead cite pass — fix the cite or mark it as an example.
