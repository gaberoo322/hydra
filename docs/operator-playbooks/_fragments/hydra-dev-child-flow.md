# hydra-dev — CHILD execution contract (in-worktree implementation)

You reached this file because you are the **CHILD**: dispatched into a fresh
worktree with NO `Agent`/`Task` spawn tool (the autopilot inline-dispatch case).
The dispatcher already selected your issue, prepended the worktree-guard /
path-anchoring / EnterWorktree / scope-respect preambles, and placed you in the
worktree. Do NOT spawn another agent; do NOT re-select or re-label the issue.
Run these numbered steps.

## The child execution contract

1. **Verify isolation** — `pwd` + `git rev-parse --git-dir` under `.git/worktrees/`.
   Abort loudly if cwd is `/home/gabe/hydra` (never fall back to the main tree).
1a. **Anchor claim — the dispatcher writes `in-progress`, never you.** The
   claim keeps the anchor out of the `glm-eligible` sweep for the whole dispatch
   (`isGlmEligibleCandidate`, `src/scheduler/chores/glm-eligibility-sweep.ts`).
   Run from the repo root of the worktree:
   - **Pinned anchor** (the issue number is in the `hydra-dispatch v1` sentinel
     / dispatch prompt): only READ the claim —
     `npx tsx scripts/lifecycle.ts claim-show "$ISSUE_NUMBER"`. If it reports no
     open claim, log `[hydra-dev] WARN: no dispatch claim` to stderr and
     continue. No write.
   - **Unpinned, self-selected anchor**: fire the composite verb with the ids
     from the sentinel —
     `npx tsx scripts/lifecycle.ts dispatch "$ISSUE_NUMBER" --dispatch "$DISPATCH_ID" --class dev_orch --run "$RUN_ID" --purpose fresh`.
     A `claim-held` refusal means another dispatch owns that issue: pick a
     different issue.
   The lifecycle-seam rule in SKILL.md applies: log the JSON line and continue
   (reap/reconcile own the hand-back). `claim-held` is the exception: stop work on
   that issue and pick another.
2. Read CLAUDE.md / AGENTS.md, CONTEXT.md, relevant ADRs.
3. Extract the `## Files in scope` + `## Files out of scope` lists from the issue body.
4. **Fetch per-anchor Reflections via the live API** (see "Reflection injection"
   below) and weave any returned narrative into your implementation plan. Never
   skip — a retry of a prior-failure anchor depends on it.
4a. **MANDATORY — deposit the reflection-source telemetry file AND the anchor
   deposit.** Immediately after the reflection fetch, run the deposit recipe in
   "Reflection injection" below. It writes
   `${HYDRA_AUTOPILOT_REFL_DIR:-/tmp}/hydra-refl-sources-<task_id>` so `reap.py`
   can stamp the `reflectionMatchSource` metric, AND
   `${HYDRA_AUTOPILOT_REFL_DIR:-/tmp}/hydra-refl-anchor-<task_id>` so `reap.py`
   can fire the per-anchor reflection PRODUCER on a non-merged failure. NOT
   optional and NOT conditional on reflections being served — ALWAYS run it. The
   deposit is best-effort on I/O error but the step is mandatory.
5. Grep/read the source for context, then implement — touching out-of-scope
   files only with a `scope-justification:` block in the PR body. Follow the
   upstream `implement` cadence (Pocock v1.1): use **TDD at pre-agreed seams**
   where practical — **red before green, one slice at a time** (the `tdd` skill
   is reference-only in v1.1: refactoring is NOT part of the loop, it belongs in
   review) — and run `npm run typecheck` plus **single test files**
   (`npm run test:file -- test/<name>.test.mts`) **regularly as you go**,
   reserving the full `npm test` sweep for the verification item below.
6. **Declare glossary/ADR impact** — per `docs/agents/domain.md`, add a
   `Glossary impact:` / `ADR impact:` line to the PR body for any term resolved
   or decision made. Do NOT edit `CONTEXT.md` in the code PR — that delta lands
   in a separate `ubiquitous-language`-labelled PR. That companion PR is a
   PARTIAL PR: it must reference the anchor as `Refs #N` or `Part of #N` and
   never put any closing verb (negated or not) next to `#N` — the closing
   predicate (`scripts/autopilot/pr-refs.py` / `src/github/pr-refs.ts`) AND
   GitHub's own auto-close both key on the verb, and GitHub's auto-close IGNORES
   negation, so a companion carrying any closing verb would close the anchor
   early and re-wedge the QA lane.
   **Partial delivery of the anchor itself** follows the slice and decomposition
   rule in SKILL.md. Mechanics for this dispatch: file the child before
   `gh pr create` and link it with
   `gh api repos/gaberoo322/hydra/issues/<parent>/sub_issues -F sub_issue_id=<child-id>`;
   right after the PR exists, label the child `needs-qa` (reap's needs-qa
   promotion is anchor-keyed and does not fire for a child); release the parent
   (`in-progress` -> `ready-for-agent`) and post one comment naming the shipped
   slice, the child/PR and the remaining slices. A `ubiquitous-language`
   companion stays `Refs`-only. The Turn Snapshot's `orch_prs_no_closing_issue`
   signal surfaces any open PR with no closing issue to the operator.
7. Run the full `npm test` per the canonical "Full `npm test` recipe" in
   `hydra-dev.md` (background launch into `npm-test.log` with a sentinel,
   foreground poll; the `*.log` ignore keeps it out of commits), then read the
   `# tests` / `# pass` / `# fail` footer, `NPM_TEST_EXIT=` and the VERDICT line
   from it. Also run `npm run typecheck` and `npm run build`.
7a. **Fail-loud lint on changed files** — run the
   ast-grep `fail-loud-catch` rule over the PR's changed `.ts`/`.mts` files,
   `fail-loud-except-py` over changed `.py` files, `fail-loud-devnull-sh` over
   changed `.sh` files and `typed-error-throw` over changed `src/`/`scripts/` `.ts`
   files (bare `throw new Error`, STD-ERROR-TYPED-CODE), and fix every hit before `gh pr create` (the shrink-only
   `test/fail-loud-ratchet.test.mts` in `npm test` blocks any new or edited hit). Recipe: "Fail-loud lint — changed files" below.
   Also run the whole-tree pin-site ratchet (`npx tsx scripts/ci/test-source-read-scan.ts`, under a second) and convert any `pins` row over its baseline in a test file this PR touches before `gh pr create` (STD-TEST-RUN-THE-CODE / STD-TEST-PIN-PHRASE, #5487).
7b. **Test-can-fail proof on changed tests** (STD-TEST-CAN-FAIL) —
   run the same advisory judge CI runs over the test files you added or
   extended; for each `passes-at-merge-base` file make a case red-then-green, or
   justify it in the PR body. Recipe: "Test-can-fail proof — changed tests" below.
8a. **MANDATORY — deposit the grounding test-count telemetry file.**
   Immediately after `npm test` passes, run the grounding-deposit recipe
   in "Reflection injection" below. Best-effort on I/O error but mandatory.
8b. **Author a changelog fragment (or opt out) BEFORE tier classification.**
    This MUST run before the classify item so the `.changelog/<issue>-<slug>.md`
    file is part of the diff the tier classifier reads. If the change ships anything
    user- or operator-visible, write **one** file `.changelog/<issue>-<slug>.md` —
    `<issue>` is the issue this PR closes, `<slug>` a short kebab-case description —
    whose sole line is a curated, imperative, user-facing note (NOT the issue title):
    ```
    - <type>: <description> (#<issue>)
    ```
    `<type>` is a Conventional-Commits type (`feat`/`fix`/`perf`/`refactor`/
    `docs`/`test`/`build`/`ci`/`chore`/`revert`); the dashboard groups by type at
    render time and links the note to the issue. Commit the fragment with your
    change. For a genuinely user-invisible change (pure chore, test-only, internal
    refactor with no observable effect) apply the **`skip-changelog`** label to the
    PR instead of adding an empty fragment. There is no committed `CHANGELOG.md`;
    per-PR fragment files are conflict-free across parallel PRs. Full convention:
    `.changelog/README.md`. The advisory `changelog-check.yml` workflow posts a
    non-blocking sticky comment when a PR adds no fragment and lacks the label — it
    never blocks merge.
8. **Classify the change via the live tier API** (see "Tier classification"
   below). Never self-classify by path patterns.
9a. **Fetch the design-concept artifact unconditionally, then reconcile the
   diff against it BEFORE opening the PR.** Run
   the fetch recipe under "Design-concept artifact — live API" — the RESPONSE
   decides, not your memory of planning and not the issue's labels. Non-empty:
   run the "Design-concept reconciliation gate" below and write its
   section into the PR body — **mechanically enforced inside the REQUIRED
   `test` job**: a missing, miscounted, misquoted or falsified entry fails
   `npm test` and blocks auto-merge. If ANY invariant cannot be satisfied, do
   NOT open the PR — emit a `## Friction Report` naming the unmet invariant
   and stop.
9b. **MANDATORY — run the pre-PR mechanical gate BEFORE `gh pr create`**
   Write the PR body to a file first, then run all four checks
   under "Pre-PR mechanical gate" below — reconcile dry-run against that body
   file, baseline rows plus strict raise check, foreground `npm test` + `npm run typecheck:test`,
   and the `Merge danger:` field check (Gate 4).
   Do NOT open the PR while any of them is red; open it with
   `gh pr create --body-file <that same file>` so the checked body is the
   submitted body.
9c. **Pre-PR review (trial arm only) — see "Pre-PR review" below.** Runs after 9b is
   green on a committed, pushed HEAD and before `gh pr create`. Control-arm, `off`
   and flat-ban dispatches skip the review; the arm's record line still goes in the PR body.
9. Open a PR with `closes #$issue_number`, a `## Files in scope` mirror of the
    issue's section, a `Tier: <1|2|3|4>` line from the API, and a
    `Merge danger: <one-way|two-way> — <reason>` line (ADR-0046 D5) as its own
    top-level line beside `Tier:` — never inside
    `## Files in scope`. It declares whether `git revert` plus the automatic
    redeploy restores the world. Self-check BEFORE looking at the detector:
    does the PR (1) change persistent state or its schema, (2) cause an
    external side effect, (3) break the way back (migration, deleted data,
    dropped compat), (4) change an out-of-repo contract? Any yes means
    `one-way` (name the class in the reason). Acceptance
    criteria MUST be checkboxes with a mechanical "verified by:" assertion —
    each names the exact command or observable output a reviewer can check:
    ```
    - [ ] Criterion A — verified by: `npm test -- --test-name-pattern "criterion-A"` exits 0
    - [ ] Criterion B — verified by: `curl -s http://localhost:4000/api/foo | jq '.status'` returns "ok"
    - [ ] Criterion C — verified by: `git diff --name-only origin/master...HEAD` includes path/to/file.ts
    ```
    Prose-only criteria are rejected by QA.
10. Return: PR URL + summary table, then emit the `## Friction Report` (see below).

## Reflection injection — live API

A prior **failed** attempt on the same anchor (or a different anchor that
touched the same files) leaves a per-anchor **Reflection** — "what was
attempted, why it failed, what to change". Fetch it at planning time and weave it
into the plan. The endpoint composes the per-anchor + by-file reads server-side.

**Endpoint:** `GET /api/reflections?anchor=<anchor.reference>&files=<csv>`.
Response `{ anchor, formatted, count, blocks: [{source, count}] }`. `formatted`
is prompt-ready markdown; `count: 0` / `formatted: ""` is a clean no-op.

**Fetch recipe (planning time, before writing code):**
```bash
# ANCHOR_REF is anchor.reference, e.g. "issue-841". FILES_CSV is the
# `## Files in scope` list, comma-separated.
# Guard-compatible form: no command substitution at all.
# curl -G --data-urlencode encodes each query value itself. rm -f first so a
# failed fetch or a resumed run never leaves a stale file for the deposit.
rm -f .hydra-refl.json
curl -sf --max-time 5 -G -o .hydra-refl.json \
  --data-urlencode "anchor=${ANCHOR_REF}" \
  --data-urlencode "files=${FILES_CSV}" \
  "http://localhost:4000/api/reflections"
# Then read .hydra-refl.json: its `.formatted` field is prompt-ready markdown to
# prepend to your plan; do NOT repeat the prior approach. The file is also the
# input to the deposit. Empty / unreachable → graceful no-op (the deposit
# treats a missing file as an empty body). Never fail the dispatch over a miss.
```

**Reflection-source + anchor telemetry deposit (issue #1912, MANDATORY, the deposit item).**
The deposit derives the harness `task_id` from the `agent-<HASH>` worktree cwd
and always writes the anchor deposit; both live in the deterministic helper
`scripts/reflection-deposit.sh`. reap.py reads the deposit on its single
authoritative `cycle-record` write; do NOT POST `cycle-record` yourself. The
worktree Bash guard refuses `bash <script-path>` and `$(git rev-parse …)` forms,
so use the single-command npm alias — it wraps the helper, takes the body from
the file the reflection fetch wrote, and needs no shell variables beyond the
anchor ref:
```bash
npm run deposit:reflect -- hydra-dev <ANCHOR_REF> --file .hydra-refl.json
```

**Grounding test-count deposit (MANDATORY, right after `npm test` passes).** The helper parses the node:test footer of the log
you just captured (it never re-runs the full suite with `--from-log`) and
deposits `hydra-grounding-tests-<task_id>` (`testsAfter` / `testsPassingAfter`)
keyed on the SAME harness `task_id`. Best-effort:
```bash
npm run deposit:grounding -- hydra-dev --from-log npm-test.log
```

**Reap-time deposit-presence diagnostic.** A
`reflectionMatchSource` of `'none'` is ambiguous; `reap.py completion` stamps
`refl_presence=<token>` (`deposit-absent` / `deposit-empty` / `deposit-present` /
`read-error` / `no-task-id`) on the `slot_complete` log line so an honest none
(nothing served → nothing deposited) is distinguishable from a false none (the
#1945-shaped plumbing failure). Verify reflections-reach-retry with
`/api/reflections`, NOT `/api/learning/context-trace` (the latter reports
composition, not delivery).

## Design-concept artifact — live API (cue: design-concept-endpoint-path-plural)

A grilled anchor carries a **design-concept artifact**. Its existence is
invisible from the issue's labels — only the endpoint knows — so the
design-concept item fetches it unconditionally, every dispatch:

```bash
DC_JSON=$(curl -sf --max-time 5 "http://localhost:4000/api/design-concepts/${ANCHOR_REF}" || echo '')
# empty  -> 404 or unreachable: genuine clean no-op, say so in the PR body
# non-empty -> you MUST reconcile every .invariants[] entry and cite .artifactHash
```

**Endpoint:** `GET /api/design-concepts/<anchor.reference>` — **plural**
name, anchor ref as a **path param**; no singular route, no `?anchor=` form. Response
(200): the artifact fields at the **top level** plus a `gate` sub-object — there
is NO `.concept` envelope, read `.invariants` directly. 404 → no artifact; do not
retry alternate spellings.

Orchestrator anchors only; Target reads need `?repo=`.

**Design-concept reconciliation gate (MANDATORY pre-PR step).** Run it AFTER
the change is committed and tier-classified, BEFORE `gh pr create`. **Mechanical, not advisory:**
`test/design-concept-reconcile-check.test.mts` runs in the REQUIRED `test`
job, re-fetches the artifact for your `Closes #N` anchor — whether or not you
did — and re-executes every assertion you declare.

Write this into the PR body as a TOP-LEVEL `##` heading, never nested inside
`## Files in scope` (`scope-check` reads that section to the next heading and
would swallow these backticked paths as scope entries):

```
## Design-concept reconciliation

Artifact: `<first 12+ chars of .artifactHash>`

- INV-1: "<verbatim prefix of invariants[0], >=16 chars>" — verified by: `file-contains: src/foo.ts :: doThing(`
- INV-2: "<verbatim prefix of invariants[1], a MUST NOT>" — verified by: `test: test/api.test.mts :: "pruneIndex is never called on a closed lane"`
```

Rules: one `INV-<n>` bullet per invariant (count must match); the quote must be
a verbatim whitespace-normalised **prefix** of that invariant (paraphrase
fails); the cited hash must prefix the live `artifactHash`; and an invariant
containing **MUST NOT / MUST NEVER can ONLY be discharged with a `test:`
assertion** — not `manual:` prose, and not any lexical kind either (issue
#4118). A prohibition is a claim about behaviour, and a substring count proves
only that some text exists in some file: PR #4090 discharged a MUST-NEVER
invariant with `occurrences: … == 1` against an implementation that did the
opposite, and the gate returned 7/7 TRUE while adversarial QA FAILed it. Name
the test that asserts the prohibition instead; the required `test` job proves
it passed.
The `INV-<n>` label may optionally be wrapped in Markdown emphasis —
`**INV-1**`, `*INV-2*`, `__INV-3__` all parse identically to the plain
`INV-1` form shown above (issue #4037); the bullet-marker anchor still means a
mid-sentence mention of "INV-1" elsewhere in a bullet's prose is never
mistaken for a label.

Assertion grammar (Node-stdlib only, evaluated against the tree at HEAD — never
`git diff`; the `test` job checks out at depth 1): `file-exists: <path>` ·
`file-absent: <path>` · `file-contains: <path> :: <literal>` ·
`file-lacks: <path> :: <literal>` · `file-matches: <path> :: /<re>/<flags>` ·
`file-not-matches: <path> :: /<re>/<flags>` ·
`occurrences: <path> :: <literal> == <n>` (also `<=`, `>=`) ·
`test: test/<file>.test.mts :: "<subtest name>"` (**required** for MUST NOT /
MUST NEVER; permitted for any invariant) · `manual: <prose>` (positive
invariants only). `file-lacks` / `file-not-matches` FAIL on a missing file —
never a vacuous pass.

`test:` is satisfied only when the named file declares that subtest
structurally — a line opening `test(`, `it(` or `describe(` followed by the
exact quoted name. A mention in a comment or a string does not count, a
`test.skip(` does not count (a skipped test asserts nothing), and the path must
be a `test/**.test.mts` file: a path outside the suite could not have been
executed by the `test` job, so it is rejected as unparseable rather than
passing.

**If ANY invariant cannot be satisfied, do NOT open the PR**: emit a
`## Friction Report` naming the unmet invariant and stop. "Not applicable" is
valid ONLY for an empty response (404 / unreachable) — N/A asserted while an
artifact exists is the most expensive way to be wrong: `entry-count-mismatch`
plus one `missing-entry` per invariant, and since the gate reads the PR body
from the webhook payload, clearing it needs a **new commit**, not just an edit.
It fails OPEN on transport misses, never reddening on downtime.

## Pre-PR mechanical gate (issue #4731)

Process-gate failures (a missing, paraphrased or truncated reconciliation
section, an un-regenerated test-subject baseline, the PR's own
new test red) each cost a dev resume plus a full re-review. A script catches
every one of them; run all four gates yourself before `gh pr create`, in the
FOREGROUND.

### Gate 1 — design-concept reconcile dry-run

Write the exact PR body you will submit to a file, then run the SAME check the
`design-concept-reconcile` workflow runs, against that file (the script's
`--body-file` mode wraps the body in a synthetic `pull_request` payload and
feeds it through the CI adapter — identical parser, identical violations):

```bash
PR_BODY_FILE="$(mktemp)"            # write the full PR body here
# ... compose the body into "$PR_BODY_FILE" ...
npx tsx scripts/ci/design-concept-reconcile-run.ts \
  --body-file "$PR_BODY_FILE" --anchor "$ANCHOR_REF"
```

- exit `0` + `OK — issue #N reconciled` → the section passes.
- exit `0` + `skipped (fail-open): no design-concept artifact` → no approved
  artifact; say so in the PR body.
- exit `0` + `skipped (fail-open): artifact fetch failed` → the orchestrator
  was unreachable, so nothing was checked; re-run once it is up, and never
  read this as a pass.
- exit `1` → the printed violations are exactly what CI would report. Fix the
  body file and re-run until it exits 0. `--anchor` also fails when the
  body's `Closes #N` does not name your anchor (CI binds to that ref).

### Gate 2 — edit baseline rows, never regenerate

The rule is `STD-BASELINE-EDIT-ROWS` in `CODING_STANDARDS.md`: move only the rows
for files your PR changes, lower a row for a file you shrank, and never commit a
blanket writer's output. A raised row needs a PR-body `Baseline-raise:` line
(the strict check below prints it).

- Added, removed, or renamed a `test/*.test.mts` file? There is no suite-count
  manifest to edit: per-file expected counts are scanned from the test source at
  run time. Only the baselines below can move.
- Added a test file that resolves to a new or already-baselined **subject**
  (`test/test-file-sprawl-guard.test.mts` fails)? First prefer extending the
  subject's existing test file — sprawl is what the ratchet exists to stop.
  Only when a new file is justified, run the command below, set the printed
  row by hand (or `--write-baseline --allow-grow` when it moves no other row),
  and add the `Baseline-raise:` PR-body line:
  ```bash
  npx tsx scripts/ci/test-subject-map.ts
  ```
- Any other ratchet baseline (word counts, skill size): edit only your files'
  rows by hand; run no unscoped writer.
- Commit the edited `test/fixtures/*-baseline.json` rows in the SAME PR.
- Then, with the baseline edits committed, run the strict check on the reconcile dry-run's body file:
  ```bash
  : "${PR_BODY_FILE:?the body file the reconcile dry-run checks}"
  git fetch origin --quiet
  npx tsx scripts/ci/baseline-raise-check.ts --base origin/master --head HEAD --strict --body-file "$PR_BODY_FILE"
  ```
  Non-zero: do not open the PR. Paste each printed line into the body or revert
  the row, then re-run; the script header defines the codes.

### Gate 3 — suite + test typecheck green, in the foreground

npm test runs per the canonical recipe in `hydra-dev.md` (must end
`NPM_TEST_EXIT=0`); then, in the foreground:

```bash
npm run typecheck:test    # src-only `typecheck` misses test-file type errors
```

Both must be green on the final commit — re-run after Gates 1–2 if they
touched files. Never end the turn waiting on either, and never open the PR while
either is red (including the PR's own new test). A failure you believe is a
pre-existing master flake: confirm it fails on `origin/master` too and name it
in the PR body; do not open silently over it.

### Gate 4 — `Merge danger:` field present and not under-declared

The QA reviewer compares your declaration with the one-way-door detector; an
`under-declared` call (you wrote `two-way`, the detector fired `one-way`) is a
medium finding that costs a review round. Catch it first, in the foreground,
against the same body file as Gate 1 — both checks call the SAME exported
functions through `scripts/ci/qa-verdict.ts`:

```bash
git fetch origin --quiet
MD_TMP=$(mktemp -d)
git diff --no-renames --name-only origin/master...HEAD > "$MD_TMP/paths.txt"
git diff origin/master...HEAD > "$MD_TMP/diff.txt"
MD_BODY_FILE="$PR_BODY_FILE" MD_TMP="$MD_TMP" node --no-warnings --experimental-strip-types -e "
Promise.all([import('node:fs'), import('./scripts/ci/qa-verdict.ts')]).then(([fs, q]) => {
  const paths = fs.readFileSync(process.env.MD_TMP + '/paths.txt', 'utf8').split(String.fromCharCode(10)).filter(Boolean);
  const det = q.detectOneWayDoor({ paths, diff: fs.readFileSync(process.env.MD_TMP + '/diff.txt', 'utf8') });
  const field = q.parseMergeDangerField(fs.readFileSync(process.env.MD_BODY_FILE, 'utf8'));
  const check = q.compareMergeDanger(field, det);
  console.log('[merge-danger] outcome=' + check.outcome + ' detector=' + det.door);
  if (check.outcome === 'missing' || check.outcome === 'malformed' || check.outcome === 'under-declared') {
    console.error(check.finding && check.finding.finding);
    process.exit(1);
  }
}).catch((err) => { console.error('[merge-danger] gate crashed:', err); process.exit(1); });
"
md_rc=$?   # capture node's exit BEFORE cleanup, or rm masks a red gate
rm -rf "$MD_TMP"
exit $md_rc
```

Exit `1` means do NOT open the PR: add the line (missing/malformed) or flip it
to `one-way` (under-declared; note a suspected false positive in the reason).
Over-declaring is always allowed.

## Pre-PR review (ADR-0046 pre-PR review trial)

The arm lives in one script, never in this prose: run it once, with the PR body file the
mechanical gates already checked, and read the JSON it prints.

```bash
: "${ISSUE_NUMBER:?set to the anchor issue number}" "${PR_BODY_FILE:?set to the checked body file}"
node --experimental-strip-types scripts/qa/packet.ts --pre-pr --issue "$ISSUE_NUMBER" --body-file "$PR_BODY_FILE"
```

A usage error is the only non-zero exit (skip the review and record nothing); a degraded or failed packet still
succeeds with the arm and a named reason. Branch on `.arm`:

- `off` — no review, no record line; the flow is unchanged.
- `control` — no review; put `.recordLineNotRun` in the PR body as its own line.
- `trial` — a packet was built when `.reviewPacketPath` is non-null. You hold the
  one-blocking-reviewer dispatch block only for a trial-arm dispatch; with no Agent tool, or
  with the flat-ban block, or with a null `.reviewPacketPath`, skip the review and put
  `.recordLineNotRun` in the PR body.
  Otherwise spawn exactly ONE `general-purpose` sub-agent with `run_in_background: false`.
  Its prompt is the single-reviewer brief from `hydra-qa.md` § 7c (Standards brief, Spec brief and
  the findings contract, all by name there — do not copy them) plus the three file PATHS
  (`.reviewPacketPath`, `.standardsPacketPath`, `.specInputPath` or `.specSkippedReason`). Never read the
  standards packet file or `CODING_STANDARDS.md` yourself, and put no account of your
  implementation in the prompt: the reviewer must come to the diff fresh.

One pass. Fix the findings you accept, list any you reject in the PR body with a reason, commit and push,
re-run Gates 1 to 4 on the new HEAD, then open the PR. Never spawn a second reviewer. The pre-PR review is
never a QA verdict: write no `QA-Verdict:` trailer, no `qa` label and no review state.

Record the outcome in the PR body as its own top-level line (never inside `## Files in scope`): put
`.recordLineRan` only when the reviewer returned a findings block (an empty list counts); a spawn error, an
empty return or a missing findings block is a review that did not run, so use `.recordLineNotRun`. A review that
did not run never blocks the PR.

## Tier classification — live API (issue #406)

The service exposes a deterministic classifier at
`GET http://localhost:4000/api/tier?files=<comma-separated repo-relative paths>`.
Call it with the exact files you changed and use the returned `tier` verbatim.
Never infer tier from path patterns. Response (200):
`{ "tier": 1|2|3|4, "reason": "<string>", "perFile": [...] }`; (400) missing-files.
```bash
# After committing on the feature branch, before opening the PR. Diff against
# origin/master, never local master (the shared gitdir's local master goes stale
# as sibling PRs merge; cue: stale-local-master-ref).
git fetch origin --quiet
CHANGED=$(git diff --name-only origin/master...HEAD | paste -sd, -)
# Guard-compatible form (issue #3896): encode CHANGED into a plain variable first
# to avoid nested `$( ... $(...) ...)` in the curl URL.
CHANGED_ENC=$(printf '%s' "$CHANGED" | jq -sRr @uri)
TIER_JSON=$(curl -sf --max-time 5 \
  "http://localhost:4000/api/tier?files=${CHANGED_ENC}")
if [ -z "$TIER_JSON" ]; then
  TIER_LINE="Tier: unknown (live classifier unreachable; needs operator triage)"
  TIER_LABEL_FLAG="--label needs-triage"
else
  TIER_VALUE=$(printf '%s' "$TIER_JSON" | jq -r '.tier')
  TIER_REASON=$(printf '%s' "$TIER_JSON" | jq -r '.reason')
  TIER_LINE="Tier: ${TIER_VALUE} (${TIER_REASON})"
  TIER_LABEL_FLAG=""
fi
```
`gh pr create` MUST include `$TIER_LINE` as its own line (near the top, starting
`Tier:`) and pass `$TIER_LABEL_FLAG` so an unreachable classifier yields a
`needs-triage` label, not a silently-wrong tier. GET not POST — `src/api/tier.ts`
reads `req.query.files`; a POST body returns 400. The authoritative logic is
`src/tier-classifier.ts` (the only tier source CI consults) — a
self-asserted tier that disagrees wastes a QA cycle.

## Friction Report (ALWAYS, even on success)

Emit a `## Friction Report` at the bottom of your return describing each piece of
soft friction you worked around, so the next dispatch doesn't re-discover it:
```markdown
## Friction Report

- cue: stale-local-master-ref
  workaround: used origin/master for diff base instead of master
  context: git rev-parse origin/master
```
Rules: `cue` MUST be kebab-case and stable across runs (NOT free text);
`workaround` and `context` are exactly one line each. No friction worth noting →
emit `## Friction Report` with the literal body `- (none)`.

## Test-can-fail proof — changed tests

STD-TEST-CAN-FAIL: a new test that already passes at the merge-base cannot be
pinning your change.
`scripts/ci/qa-fix-proof.ts` in `--mode changed-tests` overlays your changed `test/**`
files onto a throwaway merge-base worktree and runs the candidates (added test
files, plus modified ones that add a `test(`/`it(` call). It is the same CLI the
advisory CI step runs and it ALWAYS exits 0:

```bash
git fetch origin --quiet
node --experimental-strip-types scripts/ci/qa-fix-proof.ts --mode changed-tests --base origin/master --head HEAD
```

Per file: `proven` (at least one assertion failure at the merge-base) is clean;
`inconclusive` (crashes at the merge-base, e.g. imports a module your PR adds) is
not a finding; `passes-at-merge-base` prints a `::warning file=...::` line. That
finding is per FILE and may be legitimate (a drift guard for an already-true
invariant): fix the case so it fails without your change, or say why in the PR body.

## Fail-loud lint — changed files

CLAUDE.md "Fail loud": every `catch` either logs with context or is annotated
`/* intentional: <reason> */`. The ast-grep rule `src/ast-grep-rules/fail-loud-catch.yml` flags a
`try … catch` clause that neither logs (`console.error` / `console.warn` /
`logger.error` / `logger.warn` / `process.stderr.write`), rethrows, nor carries
a comment containing `intentional`. Under `src/`, `fail-loud-catch-src` applies
instead (`console.*` is not a logs branch) and `logger-seam` flags any `console.*`
call (STD-LOG-PINO-SEAM; `scripts/` and `src/index.ts` exempt). Run it at the fail-loud lint step, over ONLY the
files this PR touches — existing hits elsewhere on master are advisory and not
yours to fix:

```bash
git fetch origin --quiet
for spec in "fail-loud-catch:*.ts *.mts" "fail-loud-catch-src:*.ts" "logger-seam:*.ts" "fail-loud-except-py:*.py" "fail-loud-devnull-sh:*.sh" "test-restates-module-literal:*.test.mts"; do
  rule="${spec%%:*}"
  read -ra pats <<<"${spec#*:}"   # quoted below: the git pathspecs must not glob in the shell
  LINT_ARGS=()
  while IFS= read -r f; do
    [ -f "$f" ] && LINT_ARGS+=(--path "$f")
  done < <(git diff --name-only --diff-filter=AM origin/master...HEAD -- "${pats[@]}")
  if [ "${#LINT_ARGS[@]}" -gt 0 ]; then
    npx tsx scripts/ast-search.ts --rule "$rule" --text "${LINT_ARGS[@]}"
  fi
done
# STD-ERROR-TYPED-CODE: bare `throw new Error(...)` in changed src/ + scripts/ .ts files.
TE_ARGS=()
while IFS= read -r f; do
  [ -f "$f" ] && TE_ARGS+=(--path "$f")
done < <(git diff --name-only --diff-filter=AM origin/master...HEAD -- '*.ts')
if [ "${#TE_ARGS[@]}" -gt 0 ]; then
  npx tsx scripts/ast-search.ts --rule typed-error-throw --text "${TE_ARGS[@]}"
fi
# Pin-site ratchet (#5487): whole tree, <1 s; an added `pins` row names the test file to fix.
npx tsx scripts/ci/test-source-read-scan.ts
# STD-TEST-OWN-FEATURE (#5511): QA-history provenance in titles/comments of changed test files.
TP_FILES=()
while IFS= read -r f; do
  [ -f "$f" ] && TP_FILES+=("$f")
done < <(git diff --name-only --diff-filter=AM origin/master...HEAD -- 'test/*.test.mts')
if [ "${#TP_FILES[@]}" -gt 0 ]; then
  npx tsx scripts/ci/test-title-provenance-scan.ts --files "${TP_FILES[@]}"
fi
# Prints `file:line:col: <catch text>` per hit (0-based line/col); no output = clean.
# Python/shell use `# intentional: <reason>` as the annotation.
```

For every hit in a catch you **added or edited**: log with context
(`console.error("[module] what failed:", err)` or `logger.warn({ err }, "…")`),
rethrow, or — only when swallowing is genuinely correct — annotate it
`/* intentional: <reason> */`. A `typed-error-throw` hit means replace the bare
`Error` with the `src/errors.ts` subclass that fits the failure kind (the rule
message lists them; `InvariantViolationError` is never for I/O). A hit in untouched pre-existing code in a changed
file is optional to fix; do not widen the diff for it. The shrink-only
`test/fail-loud-ratchet.test.mts` runs in the required suite and blocks new hits;
this step catches them before the PR. Rule fixtures:
`src/ast-grep-rule-tests/fail-loud-catch-test.yml`, run with
`npx --yes -p @ast-grep/cli@0.43.0 ast-grep test --skip-snapshot-tests`.

## Test and baseline commands

The single-file runner, the failing-test reader and the SUITE-COUNT GATE are
documented once, in CLAUDE.md "Common Pitfalls". Never run a bare `node --test`. Never edit the `npm test` script in `package.json`: its `HYDRA_FULL_SUITE=1` is what arms the file-set coverage gate (`docs/reference.md` "Pitfall mechanisms").
