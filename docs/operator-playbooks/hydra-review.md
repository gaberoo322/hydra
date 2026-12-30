---
name: hydra-review
description: The operator's HITL cockpit — surfaces everything needing the operator's hand and walks each item toward AFK-dispatchable: stalled PRs, ready-for-human (including hydra-grill's design-concept handoffs), stale-blocked, every configured Target project's operator-attention items (ready-for-human, reframe, stale-blocked). The hitl-grill park lane is NOT here — drain it with /hydra-hitl-grill.
when_to_use: "When the user says 'review issues', 'what needs my attention', 'check blocked issues', 'review target work', or wants to advance stuck work (orchestrator OR any Target project) toward autopilot. Also the morning hand-off for an overnight `/hydra-autopilot --unattended=true` run. For the single most valuable action instead of the whole queue, use /hydra-next."
disable-model-invocation: true
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*)
---

# Operator Review — the HITL pipeline cockpit

Interactive session to advance every item that needs the operator's hand toward
**AFK-dispatchable** — the point where `hydra-autopilot` can work it with no
operator in the loop. Not just a label drainer: it classifies each item,
verifies the classification against the tracker rather than trusting a label, and
names the single action that unsticks it.

**Scope: the Orchestrator plus every configured Target project.** This one cockpit
covers both boards (ADR-0031 unified the Target onto a GitHub-Issues board, exactly
like the Orchestrator's). Stalled PRs (§0.9) and the operator-attention tail
(`ready-for-human`, `reframe`, stale-`blocked`) are walked for the Orchestrator
**and** each Target board in one session (§0.9, §1.5). The Target
enumeration is a **loop** whose one entry is the Target this run was resolved for
(`$TARGET_GH_REPO`, from the target seam below). The `hitl-grill` park lane is **not** part of
this cockpit: a parked idea blocks no AFK work. `/hydra-hitl-grill` is its standalone drain.

## Buckets, in drain order

1. **Stalled PRs** (§0.9) — green-but-conflicted and green-but-unshepherded PRs across `gaberoo322/hydra` and every Target repo. A PR is not an issue, so no bucket above walks it, and a merge conflict raises no signal.
2. **`ready-for-human`** (Orchestrator) — `gaberoo322/hydra` issues requiring operator decisions, including a `hydra-grill` gate-fail handoff (a `## hydra-grill handoff` comment on the anchor issue, ADR-0034 §8.1).
3. **Stale-blocked** (Orchestrator) — `blocked` issues where no linked open issue justifies the block
4. **Parked (cap-exhausted work)** (Orchestrator) — open `gaberoo322/hydra` issues carrying the `parked` human-hold label (ADR-0047 Decision 6): the lifecycle writer seam parked them in the same call that found a cap exceeded, and the autopilot skips every PR whose closing issue is parked. Only the operator un-parks. These are not stalled PRs — the PR is deliberately left open.
5. **Per-Target operator-attention items** (§1.5) — for the resolved Target's board, the Target's `ready-for-human`, `reframe` (a build that failed 2+ times, stamped by `hydra-target-qa`), and stale-`blocked` issues. Deliberately **not** `needs-triage` — that is `hydra-target-sweep`'s autonomous lane.

Stalled PRs drain first: a green-but-stuck PR is finished work that is not landing, and it is the cheapest thing on the board to unstick — usually one command — so clearing it first converts effort into merged work before the session spends judgment on undecided issues. `ready-for-human` and stale-blocked follow: these need real operator thought, and a stale-blocked row in particular is only worth walking after its blocker has been verified against the tracker rather than trusted from the label. Per-Target items drain after the Orchestrator buckets: the Orchestrator-self board is primary (it builds the machine that builds the Targets), and a Target `reframe`/`ready-for-human` blocks only that one Target build loop, not the whole AFK frontier. `hitl-grill` is deliberately absent: parked ideas are not attention items, and `/hydra-hitl-grill` drains that lane on its own schedule.

## Procedure

@include _fragments/target-seam-preamble.md

### GLM dev-drainer beachhead report (informational — read once, no draining)

Before touching any bucket, print the GLM dev-drainer's beachhead readout
(issue #3690, ADR-0032 Decision 6's ~2-week/~25-PR keep-or-kill window):

```bash
bash scripts/glm-beachhead-report.sh
```

This is context, not a queue entry: it carries no operator-decision options
and nothing here drains it — it is a single informational line placed ahead
of the operator-decision buckets below because it colors how the operator
reads everything else this session (e.g. a KILL-signal readout is a cue to
look harder at any `glm-authored` PR encountered later in the session). The
script computes window progress, first-pass QA PASS-rate, the live
`percentLast7d` delta against a bootstrapped day-0 baseline, and churn vs a
non-GLM baseline, folding them into a `recommendation:` string. **That
recommendation is advisory prose only** — no code path anywhere auto-flips
keep/kill/expand (ADR-0032 #3671 explicitly rejected an auto-flip
circuit-breaker); acting on it (disabling the timer, changing labels) is
always the operator's own decision, made by hand outside this script.

### 0.5. Open wayfinder maps — liveness probe only (issue #4179)

`/hydra-review` no longer carries the wayfinder/spec drain procedure. Two of
its gating labels (`wayfinder:destination-pending`,
`needs-tickets`) had never been applied to a single issue in the repo's history,
and `needs-tickets` already has an autonomous consumer (the Turn Snapshot emits
`tickets_available`; `decide.py` dispatches `tickets_orch` on it). Deleting a
procedure that has never had an input is free — but silently losing track of a
chartered map is not, because its whole AFK frontier stalls with nothing alarming.
So the detection stays and the procedure goes:

```bash
gh issue list --repo gaberoo322/hydra --state open --label 'wayfinder:map' \
  --json number,title --jq 'if length == 0 then empty else
    "OPEN WAYFINDER MAPS (\(length)) — run /hydra-wayfinder to work them:",
    (.[] | "  #\(.number) \(.title)") end'
```

Report whatever it prints as a single informational line and **move on** — do not
drain it here. Map work (approving a Destination, resolving a `wayfinder:grilling`
or `wayfinder:prototype` ticket, handing a cleared map off, closing it) all belongs
to `/hydra-wayfinder`, which owns the map lifecycle end to end. Empty output means
no open maps: print nothing.

### 0.9. Drain stalled PRs (green-but-stuck pull requests)

A PR that is green but unmergeable — or mergeable and green but never armed for
auto-merge — is invisible to every bucket above: it is not an issue, its passing
checks alarm nothing, and a merge conflict raises no signal at all (four such
PRs sat unexamined on 2026-08-11). This bucket walks every open non-draft PR on
`gaberoo322/hydra` **and** each configured Target repo in the **same** step
(mirroring §1.5's `TARGET_REPOS` loop — Target coverage is not deferred to the
end-of-session phase) and surfaces the two failure modes:

- **`conflicted`** — `mergeable == "CONFLICTING"`. The branch fell behind master
  and nothing re-bases or reports it.
- **`unshepherded`** — `mergeable == "MERGEABLE"` **AND** every *required* check
  passes **AND** `autoMergeRequest == null`. Mergeable and green, but no
  mechanism will ever merge it.
- **`no-closing-issue`** (Orchestrator repo only, #5400) — open, non-draft PR
  whose body carries no `Closes|Fixes|Resolves #N`. Every PR lane keys on a
  closing issue, so a `Refs #N`-only partial delivery is unreachable and strands
  unreviewed. The autopilot Turn Snapshot surfaces these automatically
  (`orch_prs_no_closing_issue` -> `surface-pr {cause: no-closing-issue}`,
  `ready-for-human`); list the rest by hand with
  `gh pr list --repo gaberoo322/hydra --state open --json number,isDraft,body | jq '[.[] | select(.isDraft|not) | select(.body // "" | test("(?i)(close[sd]?|fix(e[sd])?|resolve[sd]?):?[ ]+#[0-9]+") | not) | .number]'`.
  Recommended action: file the child issue for the slice, edit the body to
  `Closes #<child>` (then ONE more push so synchronize-time gates re-read the
  body), or merge by hand for a docs companion.

> **`mergeable == "UNKNOWN"` is "no verdict", never conflicted.** GitHub computes
> mergeability asynchronously; a freshly-pushed PR reports `UNKNOWN` for a few
> seconds. Reporting that as a conflict cries wolf on every active PR and gets
> the signal ignored — re-poll once after a short delay, or skip the row for
> this pass.

> **"Required" means the branch-protection set, not "all checks" — read it
> live, never from memory** — it changes whenever branch protection does
> (#4850). For illustration only, `gaberoo322/hydra` currently
> requires `test`, `dashboard-build`, `tier-gate`, `mutation-test`,
> `scope-check`, `secret-scan`, `deep-qa-gate`, `design-concept-reconcile`; a
> Target repo has its own set on its own default branch. Read the set per repo
> and report each required context's state:
>
> ```bash
> DEFAULT=$(gh repo view "$RREPO" --json defaultBranchRef --jq .defaultBranchRef.name)
> REQ_JSON=$(gh api "repos/$RREPO/branches/$DEFAULT/protection/required_status_checks" --jq '.contexts')
> gh pr checks <PR> --repo "$RREPO" --json name,state \
>   | jq -c --argjson req "$REQ_JSON" '[$req[] as $c | {($c): ([.[] | select(.name == $c) | .state] | first // "MISSING")}] | add'
> ```
>
> A row is unshepherded only when every required context is `SUCCESS`. A
> `MISSING` context (no check run yet) is not green. `advisory-checks` can be
> **red on master** and is NOT in branch protection — it must NEVER count
> toward the predicate, or every PR in the repo reports as stalled.

Gather across the Orchestrator and each Target repo:

```bash
REVIEW_REPOS=("gaberoo322/hydra" "$TARGET_GH_REPO")

for RREPO in "${REVIEW_REPOS[@]}"; do
  echo "=== stalled PRs: $RREPO ==="
  # conflicted: open, non-draft, mergeable == CONFLICTING (UNKNOWN is never conflicted — see above)
  gh pr list --repo "$RREPO" --state open \
    --json number,title,isDraft,mergeable \
    --jq '[.[] | select(.isDraft | not) | select(.mergeable == "CONFLICTING")]
          | sort_by(.number) | .[] | "CONFLICTED\t\(.number)\t\(.title)"'
  # unshepherded candidates: open, non-draft, mergeable == MERGEABLE, autoMerge not set
  gh pr list --repo "$RREPO" --state open \
    --json number,title,isDraft,mergeable,autoMergeRequest \
    --jq '[.[] | select(.isDraft | not) | select(.mergeable == "MERGEABLE")
              | select(.autoMergeRequest == null)]
          | sort_by(.number) | .[] | "UNSHEPHERDED?\t\(.number)\t\(.title)"'
done
```

`UNSHEPHERDED?` is a candidate, not a verdict — confirm every **required** check
above passes before treating the row as stalled. Walk the combined list
oldest-first, one PR at a time, and offer the canonical four (§4):

- **Land it** — the slot-1 recommended action, offered only once the QA merge
  guard (`qa-merge-guard.ts`, below) allows it or the operator overrides a
  denial. **The mechanism is decided by the required checks, never guessed.** A
  `gaberoo322/hydra` row lands through the merge effector (guard, then a
  head-pinned write): all required checks passing →
  `node --experimental-strip-types scripts/ci/qa-merge.ts --pr <PR> --repo <RREPO> --mode merge`;
  otherwise `--mode arm`. Exit 1: surface its `reason`, never retry around it. A
  Target row has no guard allow (below), so it merges head-pinned:
  `gh pr merge <PR> --squash --repo <RREPO> --match-head-commit <head-sha>`, or
  `gh pr merge <PR> --auto --squash --repo <RREPO> --match-head-commit <head-sha>` to arm.
  State which one will fire in
  the option's `description`, and put the check table in the `preview` so the
  operator sees the state that decided it. **The collapse is in the operator's
  CHOICE, not in the commands available** — both mechanisms remain, reachable via
  "Other".

  **QA merge guard first (issue #4738).** For a `gaberoo322/hydra` row, run the
  guard BEFORE presenting the row, from `~/hydra`:
  `node --experimental-strip-types scripts/ci/qa-merge-guard.ts --pr <PR> --repo <RREPO>`
  (exit 0 allowed, 1 denied, 2 bad args; the result JSON is on stdout. Treat any
  non-zero exit as denied). Add the guard JSON to the `preview`. Allowed → Land
  it as above. **Denied** → the Land-it `description` states the guard's
  `reason` and the latest `verdict` @ `verdictSha`, and picking it asks ONE
  follow-up `AskUserQuestion` (header `QA override`). This is the only
  sanctioned second question on a row, because an override must be an explicit
  choice:
  1. **Route to QA (Recommended)** — relabel the linked issue `needs-qa` via `POST /api/autopilot/board/relabel`; no merge.
  2. **Override: accept the FAIL** / 3. **Override: QA not needed** — the label
     is the reason ("Other" text replaces it). Run the QA-Override recipe below.
  4. **Skip**.

  Target rows are exempt: Target QA verdicts live on the linked Target issue,
  not in `QA-Verdict:` trailers on the PR, so the guard would deny every one.
- **Update branch** — `gh pr update-branch <PR> --repo <RREPO>`; if it reports
  conflicts, surface them and move on. **Do not auto-resolve** — a conflict on a
  regenerated file or a modify/delete usually encodes a real design question.
- **Close** — the PR is superseded or wrong.
- **Skip** — leave for tomorrow.

No path here re-bases or merges automatically; a merge fires only when the
operator explicitly picks **Enable auto-merge** or **Merge now** for that row. Do
not yield to the later steps until every stalled PR is resolved or skipped.

**Handing an Orchestrator stalled PR back to an autonomous lane clears the PR's
stranding labels (issue #5058).** An Orchestrator (`gaberoo322/hydra`) row whose
resolution returns the PR to the autopilot must clear `ready-for-human` AND
`conflict-fix-attempted` from the **PR itself**, not only relabel the linked
issue. That covers three resolutions: **fix forward**, the slot-1 escape hatch
**"Fix and push"**, or routing the linked issue to `needs-dev-resume` /
`needs-qa`. Both durable resume picks in the Turn Snapshot (`orch_dev_resume_pick`,
and the #4807 dirty-PR conflict fix-forward) skip a PR that still carries
`ready-for-human`. The conflict lane also never re-attempts a PR marked
`conflict-fix-attempted`. So an issue-only relabel strands the PR forever: PRs #4810
and #4818 sat 8+ days after "fix forward" decisions this way. Clearing both labels
gives the conflict lane a fresh attempt on a still-DIRTY PR, and the resume pick
then takes it once it is clean. A QA round-cap escalation (#4735) that the operator
leaves with the operator is NOT a hand-back, so leave its labels alone. Run from
`~/hydra`, substituting the row's values. This mirrors the #4739 Target
fix-forward recipe in §4:

```bash
# Orchestrator stalled-PR row handed back to an autonomous lane (issue #5058).
RREPO=gaberoo322/hydra
PR=<pr>          # the stalled PR
ISSUE=<issue>    # its single closing issue
LANE=needs-dev-resume   # or needs-qa — the lane the operator's resolution names
# The subshell scopes every `exit 1` below: a failure aborts the recipe loudly
# without closing the operator's shell.
(
# 1. Clear the PR's stranding labels (PR FLAGS, not issue lifecycle state: ready-for-human
#    on a PR is the pr-gate "surfaced" flag - ADR-0047 D2 scopes state to issues).
#    `gh pr edit` is the PR-label route the state-label hook exempts (it denies a
#    REST DELETE on issues/<n>/labels/<state>: it cannot tell a PR from an issue).
#    An absent label exits 0, so any failure aborts BEFORE the issue relabel.
gh pr edit "$PR" --repo "$RREPO" --remove-label ready-for-human --remove-label conflict-fix-attempted \
  || { echo "ERROR: could not remove the stranding labels from PR #$PR; issue #$ISSUE NOT relabelled" >&2; exit 1; }
# 2. Re-read the PR's labels. Refuse to relabel the issue while either
#    stranding label is still present, because the PR would stay stranded.
LEFT=$(gh api "repos/$RREPO/issues/$PR/labels" \
  --jq '[.[].name | select(. == "ready-for-human" or . == "conflict-fix-attempted")] | join(",")') \
  || { echo "ERROR: could not re-read PR #$PR labels; issue #$ISSUE NOT relabelled" >&2; exit 1; }
if [ -n "$LEFT" ]; then
  echo "ERROR: PR #$PR still carries $LEFT; issue #$ISSUE NOT relabelled" >&2
  exit 1
fi
# 3. Route the linked issue to the chosen lane through the board route (ADR-0047:
#    the sanctioned operator-route exit; never a direct gh label write).
RESP=$(curl -s -X POST http://localhost:4000/api/autopilot/board/relabel \
  -H 'content-type: application/json' \
  -d "{\"issue\":$ISSUE,\"label\":\"$LANE\"}") \
  && echo "$RESP" | jq -e '.ok == true' >/dev/null \
  || { echo "ERROR: relabel of #$ISSUE refused: $RESP" >&2; exit 1; }
echo "issue #$ISSUE relabelled to $LANE"
)
```

**QA-Override recipe (issue #4738).** Run from `~/hydra`. Paste the operator's
reason VERBATIM between the quoted-heredoc markers. The quoted delimiter means
no quote, `$(…)` or backtick in it is ever expanded, and the reason is never
interpolated into a command line. The recipe re-runs the guard for the head
SHA, renders the one `QA-Override:` line with the same renderer
`npm run qa:catch-rate` parses (it counts the line as `overridden`), posts it via
`--body-file`, and only then merges, pinned to that head:

```bash
# >>> qa-override
PR="<PR>"; RREPO="<RREPO>"
REASON=$(cat <<'QA_OVERRIDE_REASON'
<operator's reason, verbatim>
QA_OVERRIDE_REASON
)
GUARD_JSON=$(node --experimental-strip-types scripts/ci/qa-merge-guard.ts --pr "$PR" --repo "$RREPO")
HEAD_SHA=$(jq -r '.headSha // empty' <<<"$GUARD_JSON")
OVERRIDE_LINE=$(PR="$PR" HEAD_SHA="$HEAD_SHA" REASON="$REASON" node --no-warnings --experimental-strip-types -e "
  import('./scripts/ci/qa-catch-rate.ts').then(({renderQaOverrideLine}) => {
    const line = renderQaOverrideLine({pr: Number(process.env.PR), headSha: process.env.HEAD_SHA, reason: process.env.REASON});
    if (!line) { console.error('[hydra-review] QA-Override refused: bad pr, head or reason'); process.exit(1); }
    process.stdout.write(line);
  }).catch((err) => { console.error('[hydra-review] renderQaOverrideLine failed:', err); process.exit(1); });
") \
  && BODY_FILE=$(mktemp) \
  && printf '%s\n\n%s\n' '> *This was generated by AI during operator review.*' "$OVERRIDE_LINE" > "$BODY_FILE" \
  && gh pr comment "$PR" --repo "$RREPO" --body-file "$BODY_FILE" \
  && gh pr merge "$PR" --repo "$RREPO" --squash --match-head-commit "$HEAD_SHA"
# A required check still pending? Replace the last line with the --auto arm,
# which is head-pinned the same way:
#   gh pr merge "$PR" --repo "$RREPO" --auto --squash --match-head-commit "$HEAD_SHA"
# <<< qa-override
```

If any step fails (a bad head, a blank reason, a comment error), nothing
merges: the override is recorded before the merge or not at all.

### 1. Gather (Orchestrator)

```bash
gh issue list --repo gaberoo322/hydra --label "ready-for-human" --state open --json number,title,labels,createdAt,updatedAt
gh issue list --repo gaberoo322/hydra --label "blocked" --state open --json number,title,labels,body,createdAt,updatedAt
```

For each blocked issue, check body/comments for "blocked by #N", "depends on #N", or links. Referenced issue closed or no blocker referenced → stale-blocked.

Parked (cap-exhausted work) is gathered separately (issue #5319):

```bash
gh issue list --repo gaberoo322/hydra --label "parked" --state open --json number,title,labels,createdAt,updatedAt,comments
```

For each parked issue, read the LATEST `Hydra-Cap-Park:` machine line in its comments (`Hydra-Cap-Park: arm=… count=… limit=… unit=… [pr=N] source=… ts=…`, posted under the `## Hydra cap park` comment). Its `arm`, `count`/`limit` and `pr` fields fill the §2 table; no machine line (a hand-applied `parked` label) → show `?` for those cells and say so.

### 1.5. Gather (per Target board)

Enumerate the configured Target repos and gather each board's operator-attention
labels. The repo is the seam-resolved `$TARGET_GH_REPO`, held in an **array**; run
the section once per Target with the seam preamble's `--target` id when several are active (and pass that id as `--target <id>` to every Target board move below):

```bash
TARGET_REPOS=("$TARGET_GH_REPO")

for TREPO in "${TARGET_REPOS[@]}"; do
  echo "=== target: $TREPO ==="
  gh issue list --repo "$TREPO" --label "ready-for-human" --state open --json number,title,labels,createdAt,updatedAt
  gh issue list --repo "$TREPO" --label "reframe"         --state open --json number,title,labels,body,createdAt,updatedAt
  gh issue list --repo "$TREPO" --label "blocked"          --state open --json number,title,labels,body,createdAt,updatedAt
done
```

Same stale-blocked test as the Orchestrator: for each Target `blocked` issue, check
body/comments for a "blocked by #N" reference — referenced issue closed, or no
blocker referenced, → stale-blocked. **Do not** gather `needs-triage` (that is
`hydra-target-sweep`'s autonomous lane). A `reframe` item is a Target build that
failed 2+ times (stamped by `hydra-target-qa` alongside `ready-for-human`); surface
its prior-attempt history so the operator decides informed.

### 2. Present

```
## Issues needing attention (N total)

### Stalled PRs (C) — green-but-conflicted / green-but-unshepherded (§0.9)
(both Orchestrator and every Target repo)
| # | Repo | State | Title |
|---|------|-------|-------|

### Ready-for-human (M) — Orchestrator
| # | Title | Age | Why here |
|---|-------|-----|----------|

### Stale-blocked (K) — Orchestrator
| # | Title | Age | Blocker status |
|---|-------|-----|----------------|

### Parked (P) — Orchestrator, cap-exhausted work
| # | Arm | Count/Limit | PR | Age | Title |
|---|-----|-------------|----|-----|-------|

### Target: <repo> — ready-for-human / reframe / stale-blocked (T) — §1.5
(one block per configured Target board; omit a Target with nothing needing attention)
| # | Kind | Title | Age | Why here / prior attempts |
|---|------|-------|-----|---------------------------|
```

### 2.5. Classify before presenting

**Classification is not optional, and it runs inline.** Before presenting
anything, resolve each gathered row's *cheap* facts with parallel `gh` calls — no
subagents:

- **stale-blocked candidates** — does the named blocker still exist, is it CLOSED,
  and does its close event carry a real `commit_id`? A `completed` close with a
  null `commit_id` is not proof a fix shipped, so confirm the change is actually
  on the default branch before calling a row stale.
- **stalled PRs** — the state of each *required* check (branch-protection set
  only; `advisory-checks` is ambient-red and must never count).

~1–2 `gh` calls per row, and what makes the table and the §3 previews truthful.
It is also the real winnowing — report a row confirmed *genuinely* blocked as a
suppressed count, never walk it.

**Everything else is walked.** There is no separate filter step and no
subagent fan-out: after classification a board is routinely 2–3 actionable rows,
which is already the shortlist a filter would have produced. If one row genuinely
needs a deep read (CI logs, full comment history, prior attempts), read it inline
when you reach it — spinning up subagents to make a handful of `gh` calls costs
more than it saves.

Then: "I'll walk through these one at a time, starting with stalled PRs. Ready?"

### 3. Review loop — one issue at a time, via `AskUserQuestion`

Every row is presented as a **single-select `AskUserQuestion`**, never as prose
asking the operator to type a reply.

Per row:

1. Read the full issue (body, comments, labels, linked PRs) — for a Target row,
   against that Target's repo.
2. Identify the entry path (grill handoff / stalled PR / triage / tracking parent /
   dev failure / stale-blocked / **Target ready-for-human / reframe /
   stale-blocked**).
3. Write a concise summary as ordinary text *above* the prompt — the prompt
   carries the choice, the text carries the reasoning.
4. Call `AskUserQuestion` with **exactly one question** for this row, using that
   bucket's canonical options from §4. One row = one question = one call; never
   batch two rows into one call, and never pre-stage the next row's question.
5. Execute the pick — Orchestrator rows' state moves ride the board routes
   (`POST /api/autopilot/board/{promote|relabel|close|reopen}`, ADR-0047; JSON
   `{"issue":N}`, plus `"confirm":true` for promote, `"label"` for relabel); Target
   rows and flag labels use `gh` with **the row's own repo** (`--repo <TREPO>`). Orchestrator verbs: "Make it agent-ready" = promote,
   "Needs more info" = relabel `needs-info`, "Won't do" = close. Explore that
   repo's checkout (`~/hydra` vs `$TARGET_APP_DIR`) before asking obvious questions.
6. Move on.

**Prompt shape.** `header` is the bucket (≤12 chars: `Stalled PR`, `Blocked`,
`Triage`, `Reframe`). `question` names the row by number and title. Each option
carries a `description` saying what will actually happen — the label is the verb,
the description is the consequence.

**Slot 1 is the recommendation**, labelled `<action> (Recommended)`. This is the
whole point: the operator clicks option 1 without reading further when they agree.
Never present a neutral menu — commit to a position and put it first.

**Slot 4 is always Skip.** "Other" is appended automatically by the tool for free
text, so it is never an option you write.

**Parked rows (issue #5319).** Read the issue, the `Hydra-Cap-Park:` line and the
open PR (if `pr=N`), then ask whether the cap that tripped was a real signal (a
runaway loop: leave it parked, or close) or a limit that was set too low (un-park).
There is NO §4 option-table row for this bucket yet: a row needs a
`waiting-on-you:parked` admission line in ADR-0034 §8.1's closed vocabulary. The
walk is a plain `AskUserQuestion` whose slot 1 is the recommendation and slot 4 is
Skip. A judgment park (journal reason `off-list-escalation` / `deferred` /
`duplicate-candidate`, no `Hydra-Cap-Park:` machine line) is walked and un-parked
exactly like a cap park. The un-park route, when the operator chooses to resume:

1. **The state exit.** The confirm-first board route `POST /api/autopilot/board/promote`
   for "resume as `ready-for-agent`", or `POST /api/autopilot/board/relabel` for any
   other lane - the sanctioned `operator-route` exit from a human-hold state (the
   seam strips `parked` as it strips `hitl-grill`). Never write a lifecycle state
   label with `gh issue edit` from this playbook.
2. **The reset marker.** The board route posts `Hydra-Cap-Reset: by=<actor> ts=<ISO-8601>`
   on the ISSUE when it removes `parked` (not when it closes) and stamps the journal
   entry `capReset=posted` or `capReset=failed:<code>`. Post it by hand on the ISSUE
   only, never on the PR, and only in these cases:
   - `capReset=posted`: do nothing.
   - `capReset=failed:<code>`: `gh issue comment <N> --repo gaberoo322/hydra --body
     "Hydra-Cap-Reset: by=operator:<name> ts=<ISO-8601>"`.
   - `parked` removed by hand and the reconciler has not yet run: the same comment.

**Evidence `preview` — two buckets only.** `preview` renders monospace markdown
beside the options and is single-select-only, which is exactly this walk. Use it
where **evidence decides the row**:

- **Stale-blocked** — the blocker's number, state, and (if closed) its close-event
  `commit_id`, plus whether that commit is actually on the default branch. A
  `completed` close with a null `commit_id` is NOT proof a fix shipped.
- **Stalled PRs** — the required-check table (name → state), so the operator sees
  the state that decided which mechanism "Land it" will use.

Do **not** attach a preview to judgment rows (triage, `ready-for-human`,
`reframe`). There the decision is prose the summary already carries, and a
preview would compete with the options instead of informing them.

**Transcript deep-link (issue #695).** Whenever a row references a subagent
dispatch — a dev failure naming its dispatching session — include a deep-link
line in the summary text:

```
- transcript: http://localhost:4000/dispatch/<sessionId>/transcript
```

`<sessionId>` is the harness session id (the unified active-dispatch row's `id`
for `source === "subagent"`). It resolves a known dispatch even after its row
expires from the Now page; a registered dispatch whose JSONL was cleaned up
renders a "transcript not available" state, never a 500. One line per referenced
dispatch; omit it for rows with none.

Explore the codebase before asking obvious questions.

### 4. The canonical option table

One row per bucket. **Slot 1 is the recommended action, slot 4 is always Skip**,
giving three substantive options plus the tool's automatic "Other". This table is
the contract — pinned by `test/hydra-review-option-table.test.mts` — so the same
bucket renders the same choices every session and the operator builds muscle
memory on position, not wording. Each row is also pinned to the operator-action
registry (ADR-0034 §8.2 assertion b): the Bucket cell names exactly one
`reviewBucket` entry in `src/operator-actions/registry.ts` whose three action
labels are cells 1–3, asserted by the same test — so changing a label here means
changing that registry entry in the same PR.

| Bucket | 1 (Recommended) | 2 | 3 | 4 |
|---|---|---|---|---|
| Grill handoff | Grill with docs | Won't do | Approve draft as-is | Skip |
| Stalled PR | Land it | Update branch | Close | Skip |
| Triage origin | Make it agent-ready | Needs more info | Won't do | Skip |
| Tracking parent | Close (children done) | Restructure | Unblock children | Skip |
| Dev failure | Retry with narrower scope | Provide implementation hints | Abandon | Skip |
| Stale-blocked | Unblock | Still blocked (update ref) | No longer relevant | Skip |
| Target ready-for-human | Make it agent-ready | Needs more info | Won't do | Skip |
| Target reframe | Narrow scope | Provide implementation approach | Abandon | Skip |
| Target stale-blocked | Unblock | Still blocked (update ref) | No longer relevant | Skip |

**The slot-1 escape hatch.** Slot 1's *label* may be specialised to the row when
the generic action would be wrong — e.g. a stalled PR wedged on a fixable gate
takes **"Fix and push"** instead of "Land it". **Slots 2–4 never change.**

**Reachable only via "Other" (deliberate).** *Break it down* (triage), *Split
into steps* (Target reframe) and *Hold behind a blocker* (a bare Target
`ready-for-human` row, recipe below) — the first two create child issues, all are
rare here, and all lose to keeping slot 4 free for Skip.

**Target rows resolve against the Target repo.** Every `gh` call for a Target row
carries `--repo <TREPO>`, and exploration uses that Target's workspace
(`$TARGET_APP_DIR`). A `reframe` row is a build that failed 2+ times: surface
the prior attempts, with transcript deep-links, *before* the prompt.

**Fix-forward resolution stamps `needs-dev-resume` (issue #4739).** When a
Target row has an OPEN PR closing it, from `reframe` or from no state label
(after a QA PASS), and the operator resolves to
continue that PR (slot 1 **"Fix forward on PR #N"**, or slot 2 *Provide
implementation approach*), ensure the label exists on $TREPO
(`gh label create needs-dev-resume --repo "$TREPO" --description "Held fix-forward: dev_target resumes the open PR" --color B60205 || true`),
then run `npx tsx scripts/target/target-board-move.ts <issue> needs-dev-resume --target <id>`
from `~/hydra` (stamps `needs-dev-resume`) — **never
`ready-for-agent`**. A non-ok result is final: report it, never fall back to
`gh` label writes. A bare `ready-for-human` row (no `reframe`) is refused for
`needs-dev-resume`: leave it held and file a Hydra issue for the missing transition.
`ready-for-agent` would strand the PR: the #4474 in-flight exclusion removes
open-PR-referenced `ready-for-agent` issues from `target_ready_for_agent`.
`needs-dev-resume` is the marker the Turn Snapshot's
`target_dev_resume_pick` reads; /hydra-review is its ONLY writer on the Target
repo (hydra-target-qa's FAIL routing goes to the operator first). The
Orchestrator analogue is the PR-side stranding-label clear in §0.9
(issue #5058).

**Hold a bare `ready-for-human` row behind a blocker (prompt's "Other").** This
exit RELEASES the human hold: the row moves to `blocked` and `hydra-target-sweep`
promotes `blocked` once the blocker closes. A row that still needs an operator decision
stays `ready-for-human`. The body must carry the blocker reference
`src/github/blockers.ts` reads, else the move is refused `blocker-unconfirmed`. Run
`npx tsx scripts/target/target-board-move.ts <issue> blocked --target <id>` from `~/hydra`; non-ok is final.

### 5. Wrap-up

```
## Session summary

| # | Title | Was | Resolution | Now |
|---|-------|-----|------------|-----|

Resolved: X | Deferred: Y | Remaining: Z
Targets: <repo> — agent-ready=G, reframed=F, unblocked=U, abandoned=B (one line per Target board touched)
```

Report how much work crossed the AFK line this session: every row relabelled
`ready-for-agent` and every PR landed turns operator judgment into work autopilot
carries on its next tick. That is the point of the cockpit — count it.

### 6. Publish the attention feed page

When the `Artifact` and `ArtifactData` tools are available, refresh the Attention feed page and send its link to the operator's phone; without them, skip this step and the session summary stands alone. The page lists what needs the operator in drain order with each row's recommended action. Its address and dataset id live in `config/orchestrator/attention-artifact/artifact.json`; the data file is shaped by `scripts/attention-artifact.ts`.

```bash
cd ~/hydra && npx tsx scripts/attention-artifact.ts build
```

It reads the feed route, writes the page's data file to a fresh temp directory, and prints the page's address, its dataset id and the data file as JSON. A non-zero exit means the feed could not be read, or the config names no published page: the page stays as it was, so add the error to the session summary and stop here.

Then run the upload, patch, dataset update and old-upload removal from [`hydra-digest.md`](./hydra-digest.md) "Publish the visual digest", with this page's data file and the patch printed by `scripts/attention-artifact.ts patch`:

```bash
cd ~/hydra && npx tsx scripts/attention-artifact.ts patch --blob-url "<the /_blob/ address the upload returned>"
```

A non-zero exit means the address is not an upload address: copy it again from the upload result. Last, send the link; it prints the channel's result, and a delivery problem shows there and never exits non-zero.

```bash
cd ~/hydra && npx tsx scripts/attention-artifact.ts notify --summary "<the session summary's Resolved line>"
```

## Rules

- **Drain order: stalled PRs (§0.9) → Orchestrator ready-for-human → Orchestrator stale-blocked → Orchestrator parked → per-Target items (§1.5).** Stalled PRs come first because they are the cheapest conversion of effort into merged work on the board — don't reorder anything ahead of them. **Per-Target items drain after the Orchestrator buckets** (the Orchestrator-self board is primary); within the Target phase, finish one Target board fully before starting the next.
- **Target rows resolve against the Target repo, never `gaberoo322/hydra`.** Every `gh` command for a Target row carries `--repo <TREPO>` (the row's own repo from the §1.5 enumeration), and codebase exploration uses that Target's workspace (`$TARGET_APP_DIR`, not `~/hydra`). Never gather or resolve a Target `needs-triage` item here — that is `hydra-target-sweep`'s autonomous lane.
- **`hitl-grill` is out of scope for this session — never gather, report, promote, close, relabel, or comment on a parked idea here.** The lane has exactly two write paths, the Work page's HITL grill inbox and `/hydra-hitl-grill`, and both go through the board routes (`POST /api/autopilot/board/promote` / `close`) so a promote strips the park label in the same verified write that adds `ready-for-agent`, and a dismiss retains it as the producers' dedup baseline. A third path from here would risk the half-written states that design exists to prevent. If the operator asks about parked ideas, point them at `/hydra-hitl-grill`.
- **One issue at a time. No batching.** This survives `AskUserQuestion` intact:
  one row = one question = one call. Classification (§2.5) does the winnowing a
  batch step would otherwise do, and it does it on evidence rather than on a
  guess from a title. See the pre-close PR check below for what batching cost
  once.
- **Classify before presenting, and verify rather than trust a label.** A
  `blocked` row is only stale once its blocker is confirmed closed AND its fix
  confirmed on the default branch — a `completed` close with a null `commit_id`
  ships nothing. A stalled PR is only unshepherded once every *required* check is
  confirmed green; `advisory-checks` is ambient-red on master and must never
  count toward that predicate.
- **Never present a neutral menu.** Slot 1 is a committed recommendation labelled
  `(Recommended)`, so agreeing costs one click. Slot 4 is always Skip. "Other" is
  appended by the tool — never write it as an option.
- Every comment posted to GitHub starts with: `> *This was generated by AI during operator review.*`
- Agent briefs (when relabeling to `ready-for-agent`) include: category, summary, current/desired behavior, acceptance criteria, out-of-scope, key interfaces.
- Explore the codebase before asking obvious questions.
- "Skip" / "later" → move on without action.
- Track before/after states as you go — don't re-read labels at the end.
- **Before closing any issue, check for open PRs that reference it.** Tracking parents in particular can have in-flight work that supersedes a stale "no plan / no signal" close-comment. Run:
  ```bash
  gh pr list --repo gaberoo322/hydra --state open --search "#<num>" --json number,title,body \
    --jq "[.[] | select(.body | test(\"#<num>\\\\b\"))] | .[] | \"#\(.number) \(.title)\""
  ```
  If any PR references the issue (in body or title), surface it before recommending close. Reason: 2026-05-28 incident — `/hydra-review` closed epic #437 claiming "Phase C has no plan / no signal" while PR #677 (already open, CLEAN, 850 lines) was actively shipping that exact plan. Reopen + correction comment cost more than the 10-second pre-close grep would have.
