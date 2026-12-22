---
name: hydra-target-build
description: Run a complete Hydra development build — picks a task, plans, challenges, executes, verifies, merges, and syncs state. Delegates to a subagent for context-window protection when a spawn tool is available; otherwise runs under the explicit inline-mode contract.
when_to_use: "When the user wants to build a feature, fix a bug, run a dev cycle, or says 'build', 'ship', 'execute'"
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*) Agent(*) WebSearch(*) WebFetch(*)
arguments: [task]
reference_files: [_fragments/hydra-target-build-merge-flow.md, _fragments/hydra-target-build-inline-mode.md, _fragments/hydra-target-build-anchor-preflight.md]
---

# Hydra Build

Run one complete Hydra development build operating as every agent (planner, skeptic, executor, reporter). You write the code yourself — do NOT call the Hydra scheduler.

To prevent context window saturation under `/loop`, delegate the build to a child **when a spawn capability exists**:
- **Claude:** spawn an `Agent` with the build prompt below.

Autopilot dispatch sessions carry NO Agent/Task spawn tool. In that environment the build runs under the **explicit inline-mode contract** in Step 2 — silently running the child prompt inline as an undeclared fallback is forbidden, and so is aborting just because the spawn tool is absent.

In delegated mode the parent does pre-flight, spawns the child, blocks on the
child in the FOREGROUND until it reaches a terminal state, and only then
relays its outcome. The child does the heavy work; the parent must never end
its turn while the child is still running — relaying a summary
for a still-running child, or narrating a future notification instead of
watching the child finish now, is a forbidden ending, not a valid handoff. See
the `dev_target` variant of the `## NEVER END WAITING` preamble in
`hydra-autopilot.md`, which every `dev_target` dispatch carries verbatim
alongside this skill's own contract.

## Step 1: Pre-flight (parent context)

Before delegating, resolve the Target seam in THIS parent shell (the child
resolves it again for itself in Step 0.0 below — spawning a fresh session
does not inherit these exports):

@include _fragments/target-seam-preamble.md

Then run:

**Concurrency check (Claude cycles only):**
```bash
CLAUDE_LOCK=$(docker exec hydra-redis-1 redis-cli GET hydra:cycle:active:claude 2>/dev/null)
if [ -n "$CLAUDE_LOCK" ]; then echo "BLOCKED: another Claude cycle running ($CLAUDE_LOCK)"; fi
```

**WIP limit check (GitHub-Issues board — ADR-0031 Decision 4):** Target tracking now lives as GitHub Issues on `$TARGET_GH_REPO`, not the Redis backlog. The WIP limit AND the rule for which `in-progress` claims count toward it live in `~/hydra/scripts/autopilot/target-wip.py` for this gate. The autopilot computes the same liveness in its Turn Snapshot `target-board` collector (ADR-0043 slice 4), whose limit is test-pinned to `target-wip.py --limit` and whose reference predicate is held in parity with pr-refs.py by `test/github-pr-refs.test.mts` — so `decide.py` never dispatches `dev_target` into a gate that would bounce it (and vice versa). A claim counts as live WIP only when an OPEN Target PR references it; an orphaned `in-progress` label with no PR (a crashed build — such claims are released at reap time) does not, and neither does a PR whose issue already moved to `needs-qa`. Never hard-code the limit here. Read via **REST** (`gh api`), never `gh --json` / GraphQL — the money-critical Target loop must draw from the underused REST pool (ADR-0031 Decision 6). **A resume dispatch (Step 0.7, `prompt_args.resume`) SKIPS this check** — the resume issue carries `needs-dev-resume`, not `in-progress`, and the PR already exists; this is not new WIP.
```bash
# REST reads only (never GraphQL): open in-progress issue numbers + open PRs
# projected to target-wip.py's {headRefName, body} input rows.
WIP_IP=$(gh api "repos/$TARGET_GH_REPO/issues?labels=in-progress&state=open&per_page=100" \
  --jq '[.[] | select(.pull_request == null) | .number]' 2>/dev/null || echo '')
WIP_PRS=$(gh api "repos/$TARGET_GH_REPO/pulls?state=open&per_page=100" \
  --jq '[.[] | {headRefName: .head.ref, body: (.body // "")}]' 2>/dev/null || echo '')
if [ -z "$WIP_IP" ] || [ -z "$WIP_PRS" ]; then
  # Fail OPEN: an unreadable board never blocks the build.
  echo "WARN: WIP gate reads failed — proceeding without the WIP check" >&2
else
  WIP_OUT=$({ printf '%s\n' "$WIP_IP"; printf '%s\n' "$WIP_PRS"; } \
    | jq -cs '{in_progress: .[0], prs: .[1]}' \
    | python3 ~/hydra/scripts/autopilot/target-wip.py)
  WIP_LIMIT=$(printf '%s\n' "$WIP_OUT" | sed -n 's/^target_wip_limit=//p')
  WIP_LIVE=$(printf '%s\n' "$WIP_OUT" | sed -n 's/^target_wip_live=//p')
  if [ "$(printf '%s\n' "$WIP_OUT" | sed -n 's/^target_wip_saturated=//p')" = "true" ]; then
    echo "BLOCKED: WIP limit reached (${WIP_LIVE}/${WIP_LIMIT} live in-progress claims)"
    gh api "repos/$TARGET_GH_REPO/issues?labels=in-progress&state=open&per_page=100" \
      --jq '.[] | select(.pull_request == null) | "  #\(.number) — \(.title[0:60])"'
    exit 1
  fi
fi
```

If either fails, stop. Do not delegate.

## Step 2: Delegate — or declare inline mode

**Mode detection (mandatory):** make exactly ONE `ToolSearch` query (`+agent spawn task`) against the deferred-tool list, then commit to a mode. Skip the query when an `Agent`/`Task` spawn tool is already in the loaded tool list; never retry it and never assume availability either way.

**Delegated mode (spawn tool available):** spawn the child with
`Agent(run_in_background=true, ...)` and the prompt below, passing `$task` if
provided and always forwarding the parent's trailing `--target <id>` pair after it (the child's own seam preamble binds the id from it). **Immediately after spawning, poll the child to a terminal state in
the FOREGROUND** — repeated status checks with a bounded interval between
them, in THIS session — before your final message. Do NOT end your turn on a
still-running child, a narrated future wait ("I'll relay its summary once it
completes"), or an armed Monitor; and if a notification wakes you while the
child is STILL not done, re-arming the wait and ending your turn again is the
same forbidden ending repeated. Once the child reaches a
terminal state, relay its outcome: the child returns ONLY a summary table,
`Mode | delegated`.

**Inline mode (no spawn tool):** permitted ONLY under this explicit contract — never as a silent fallback. Do NOT abort: fail-loud here zeros Target throughput.

> **CONTEXT POINTER:** in inline mode, read `hydra-target-build-inline-mode.md` (sibling of this SKILL.md) before Step 0 for the contract: declare loudly, friction-log, apply context-budget discipline, cap complexity at standard.

---

<child-prompt>
Full autonomy: pick the task, plan, challenge your own plan, execute, verify, merge, sync state, report. Don't ask the user. If you hit a blocker, solve it.

## Step 0.0: Resolve the Target seam (run this FIRST, before anything below)

@include _fragments/target-seam-preamble.md

## CRITICAL SAFETY RULE — READ FIRST

Two repos are in play: `~/hydra` (orchestrator) and `$TARGET_WS` (target). `dev_target` is dispatched WITHOUT harness `isolation: "worktree"`: the harness's worktree isolation only covers `~/hydra`, and because `$TARGET_WS` is a sibling repo not nested under it, a pinned session is refused ALL git ops against the target. So this skill isolates the target ITSELF via Step 0.6 below (nested under `$TARGET_APP_DIR/.worktrees/`), and the installed `worktree-write-fence.sh` PreToolUse hook denies Edit/Write/MultiEdit into the main checkout. Step 0.6 is therefore the SOLE isolation for the target repo — never skip it.

Before running ANY `git`, `npm`, `Edit`, or `Write` against the target repo:

1. Run `pwd` and `git rev-parse --git-dir`. If cwd is `$TARGET_WS` (the main target tree), ABORT. If cwd is `$TARGET_APP_DIR`, ABORT — same tree.
2. Create, enter and verify the target worktree with Step 0.6 below; its block ABORTs when the isolation checks fail.
3. Afterwards, target paths are **worktree paths only**: repo-relative from `$TARGET_WT`, or absolute under `$TARGET_WT/...`, never under `$TARGET_WS/...`.

**`$TARGET_WS` is also the Target's serving tree** — the checkout its own deploy pipeline pulls, builds, and restarts from. The build never fast-forwards it, never builds or tests in it, and never restarts the Target's service: shipping is PR → the Target's CI → its automerge → its CI-owned deploy (Steps 7–8, merge-flow reference).

No fallback. No `cd "$TARGET_WS"` in any step below — every step uses `$TARGET_WT`. If `$TARGET_WT` is unset when a step needs it, ABORT — that means Step 0.6 was skipped.

### 0. Register cycle
```bash
CYCLE_ID="claude-cycle-$(date -u +%Y-%m-%d-%H%M)"
hydra raw POST /cycle/register "{\"cycleId\":\"$CYCLE_ID\",\"source\":\"claude\"}"
```

### 0.6. Create the target worktree

Symmetric with how `hydra-dev` worktree-isolates `~/hydra`. The target repo (`$TARGET_WS`) is a separate git repo — the harness can't isolate it for us. Create one ourselves with the shared create+verify block below (the ONE source every self-isolated Target class runs; `$TARGET_WS` / `$TARGET_APP_DIR` come from the seam preamble above, and `TARGET_WT_BASE` stays at its `origin/$TARGET_BASE_BRANCH` default here, except on a resume dispatch — see Step 0.7):

@include _fragments/target-self-isolation-preamble.md

Then, still inside `$TARGET_WT`, mirror the gate scripts and re-resolve the seam against the worktree's own manifest:

```bash
# No install step here: node_modules AND `npm run <script>` binaries resolve
# by the ancestor walk above; Step 6 decides whether a dependency change needs
# a worktree-local install.
#
# Mirror the Target SDLC gate scripts (mutation-check / target-design-concept /
# post-merge-health / verify-install-decision and their src closure, which live
# only in this orchestrator repo) into the SIBLING scratch dir
# `${TARGET_WT}.hydra-gate`. Outside the worktree no Target tool (an `eslint .`,
# a test glob) can reach the mirror; under `$TARGET_APP_DIR/.worktrees/` its
# bare `zod` import still resolves through the ancestor node_modules walk.
bash ~/hydra/scripts/sync-target-gate.sh "$TARGET_WT"
# Every later step references the gate dir through $HYDRA_GATE_DIR only.
export HYDRA_GATE_DIR="${TARGET_WT}.hydra-gate"
```

**Manifest re-resolution.** The worktree is this cycle's canonical checkout, so the verify commands and `appSubdir` come from its own `.hydra/manifest.json` (ADR-0026), read once through the seam. Steps 1, 4, 6 and 6.6 read `$TARGET_APP_SUBDIR` and `$TARGET_VERIFY_TEST` / `_TYPECHECK` / `_BUILD` / `_LINT` / `_INSTALL` from it; `$TARGET_WS` and `$TARGET_APP_DIR` stay the main checkout. Risk and gating facts (the `riskCritical.surface` that Steps 4.5 and 6.6 classify against) still come from the serving checkout: those two gate calls set `$TARGET_MANIFEST_ROOT` to `$TARGET_WS` per command. The plain seam preamble exports the same variables from the serving checkout's manifest, so each consuming block first checks that `$TARGET_MANIFEST_ROOT` (the root the seam read) is `$TARGET_WT`; re-running only the preamble fails that check. Run this block again first in any later Bash call that reads those variables:

```bash
# Fail closed: a missing or malformed manifest prints nothing exportable and
# exits 1, so the build aborts instead of guessing a verify command.
TARGET_ID='<id after the trailing --target in the skill arguments, else empty>'
_target_seam_sh=$(cd "$HOME/hydra" && npx tsx scripts/target/print-target-facts.ts --sh --manifest-root "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" ${TARGET_ID:+--target "$TARGET_ID"}) || { echo "ABORT: [target-manifest] no valid manifest in $TARGET_WT (see ADR-0026)" >&2; exit 1; }
eval "$_target_seam_sh"
unset _target_seam_sh
```

`scripts/branch-prune.sh` sweeps stale worktrees under `$TARGET_APP_DIR/.worktrees/*`. Step 8.5 removes the worktree and the `$HYDRA_GATE_DIR` sibling on success (the `pmh-baseline.json` + build logs live there, never under `$TARGET_WT`); leaking either is acceptable only on a crash.

### 0.5. Drift check
```bash
hydra metrics --count 10 | python3 -c "
import json,sys
d=json.load(sys.stdin)
recent=[m.get('taskTitle','') for m in d.get('trend',[]) if int(m.get('tasksMerged',0))>0]
if recent:
    print('Recently merged (do NOT re-propose):')
    for t in recent[:10]: print(f'  - {t}')
"
```

### 0.7. Resume arm (dev_target resume dispatch

**Trigger:** the dispatch carries `prompt_args.resume: true` with `anchor` (`issue-<N>`), `resume_issue` (<N>), `resume_pr` (<PR number>), and `resume_branch` (<head.ref>). This is the durable bridge back from an operator "fix forward on PR #N, push to its existing branch" decision: the issue carries `needs-dev-resume` (written ONLY by /hydra-review's per-Target fix-forward resolution), decide.py's `_select_slot_dev_target` pinned it via `target_dev_resume_pick`, and this arm continues the EXISTING PR — it never starts a new build.

```bash
RESUME_ISSUE="$resume_issue"      # the needs-dev-resume issue number
RESUME_PR="$resume_pr"            # the open PR that closes it
RESUME_BRANCH="$resume_branch"    # that PR's head.ref
```

**What this arm SKIPS — the PR already exists, this is not new work:**

- **The Step 0 WIP-limit check** — the WIP limit counts live `in-progress` claims; a resume is not a new claim (the issue is labelled `needs-dev-resume`, not `in-progress`), so the WIP check does not apply.
- **Step 2's board pick + in-progress claim** — the anchor IS `issue-$RESUME_ISSUE`; do NOT run the `ready-for-agent` search and do NOT relabel anything to `in-progress`.
- **Step 3.5's scope contract and Step 4.5's design-concept artifact** — the original build already declared scope and (if risk-critical) captured its artifact; a resume fixes what the QA verdict named, it does not re-plan. The QA verdict's findings ARE the scope.
- **Steps 7–10's PR creation and merge** — see the push contract below: NEVER `gh pr create` (the PR is `$RESUME_PR`), never a merge from the build, no changelog fragment (the original PR carries it).

**What still runs, unchanged:** Step 0.0 (seam), Step 0 (cycle register), **Step 0.6 with one override** — export `TARGET_WT_BASE="origin/$RESUME_BRANCH"` before including the self-isolation fragment, so the worktree is cut from the PR's own head (the fragment already fetches `origin --prune` before `worktree add`, so the resume branch is present; the worktree branch name stays `feature/${CYCLE_ID}` — only the BASE moves). Step 0.5 (drift check), Step 1 (ground), Step 6 (the verify ladder), and, on success, Step 8.5 worktree cleanup as written in `hydra-target-build-merge-flow.md`.

**The work, bounded by the decision:** read the LATEST `hydra-target-qa` verdict comment on PR `$RESUME_PR` (the FAIL findings) and the operator's fix-forward decision on issue `$RESUME_ISSUE` (the resolution that stamped `needs-dev-resume`). Fix ONLY what those two name — no drive-by refactors, no scope creep beyond the verdict's findings list. Then verify (Step 6) and commit.

**Pre-push guards (run in this order, BOTH before the push; the PR must carry the fence label before the new head's CI run starts, because the Target's `automerge.yml` reads labels when that run concludes).** A resume never rewrites a closing ref (`Closes/Fixes/Resolves #$RESUME_ISSUE`) to a non-closing one (`Refs #N`) — on ANY anchor. Scoping a resume down is not the resume's decision: fix what the verdict named, push with the ref intact, and report partial delivery in the summary (splitting a child issue is an operator / hydra-review act). Never remove a fencing label from the issue or the PR. If any guard command below fails, do NOT push — fall into the "If nothing can be pushed" terminal state (leave `needs-dev-resume`, report why).

```bash
# 1. Closing-ref guard (fail closed): the PR body must still close the anchor.
PR_BODY=$(gh pr view "$RESUME_PR" --repo "$TARGET_GH_REPO" --json body --jq .body) || exit 1
# (The PR-edit subcommand is documented broken for labels/body in this repo; mutate via `gh api`.)
if ! printf '%s' "$PR_BODY" | grep -qiE "(^|[^[:alnum:]])(close[sd]?|fix(e[sd])?|resolve[sd]?) #${RESUME_ISSUE}([^0-9]|$)"; then
  gh api -X PATCH "repos/$TARGET_GH_REPO/pulls/$RESUME_PR" \
    -f body="$(printf '%s\n\nCloses #%s' "$PR_BODY" "$RESUME_ISSUE")" >/dev/null || exit 1
fi
# 2. Fence-label mirror (fail closed): copy the anchor's fencing labels onto the PR.
#    Same literal set as the merge-flow fragment's 7b lookup and the Target workflow.
#    The read is its OWN assignment so a failed `gh issue view` aborts here (a
#    pipeline would report only grep's status and read a failure as "unfenced").
ANCHOR_LABELS=$(gh issue view "$RESUME_ISSUE" --repo "$TARGET_GH_REPO" --json labels --jq '.labels[].name') || exit 1
FENCE_LABELS=$(printf '%s\n' "$ANCHOR_LABELS" | grep -xE 'money-critical|hold-for-operator') || [ $? -eq 1 ] || exit 1   # grep exit 1 = no match = unfenced
# One label per line; here-string + `read` (a plain `for` over the variable relies on word-splitting, which zsh does not do).
while IFS= read -r L; do
  [ -n "$L" ] || continue
  gh api -X POST "repos/$TARGET_GH_REPO/issues/$RESUME_PR/labels" -f "labels[]=$L" >/dev/null || exit 1
done <<< "$FENCE_LABELS"
```

A non-zero exit from this block means NO push: leave `needs-dev-resume` on the issue and report the failing command.

**Push contract (the ONLY shipping step):**

```bash
# Fast-forward ONLY (QA's verdict names the head SHA): no --force, no gh pr create, no merge.
git push origin "HEAD:${RESUME_BRANCH}"
```

After a successful push, hand the new head back to QA — the label flip is the idempotency key the whole resume loop keys on:

```bash
npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$RESUME_ISSUE" needs-qa
```

A non-zero exit is final: print the JSON line, take no other relabel (never a raw `gh` label write), and report the refusal in the summary and the friction report.

`qa_target` then re-reviews the new head through the ordinary `target_needs_qa` lane (hydra-target-qa's own flow is unchanged — this is a normal needs-qa arrival, not a special QA mode).

**If nothing can be pushed** (the named findings turn out already-fixed, the branch is unfixable, the push is rejected as non-fast-forward): LEAVE `needs-dev-resume` on the issue — the next turn re-pins it after the class cooldown — and report exactly why in the summary + friction report. Do not relabel to `ready-for-agent` (that would strand the PR), do not close the PR, do not force.

### 1. Ground (read-only, in the manifest's appSubdir)

**Verify commands come from the Target Manifest, NOT hardcoded**: run `$TARGET_VERIFY_TEST` and `$TARGET_VERIFY_TYPECHECK` from the Step 0.6 manifest re-resolution — never a hardcoded `npm test`. Some targets alias a bare `npm test` to a count-gate + a handful of sentinels rather than the real suite (an agent that reads its "X passed" footer as a green suite can ship a change that breaks untested modules), so grounding runs the manifest's DECLARED test command, whatever it names. A missing/malformed manifest is **fail-closed**: the re-resolution aborts with the `[target-manifest]` error; never default to `npm test`.

Ground runs the test and typecheck commands ONLY — deliberately no build and no lint here: the build is the most expensive command in the ladder and grounds no decision at this stage; both build and lint run in Step 6 against the actual diff, in the worktree.

```bash
# $TARGET_APP_SUBDIR / $TARGET_VERIFY_* come from the Step 0.6 manifest re-resolution.
[ "${TARGET_MANIFEST_ROOT:-}" = "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" ] || { echo "ABORT: manifest facts not read from \$TARGET_WT - re-run the Step 0.6 manifest re-resolution in this Bash call" >&2; exit 1; }
cd "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}/$TARGET_APP_SUBDIR"      # appSubdir='' => repo root
# eval word-splits the multi-word manifest commands under zsh, where a bare `$TARGET_VERIFY_TEST` is one command word.
eval "$TARGET_VERIFY_TEST"        # the manifest's declared REAL suite, NEVER assume bare `npm test` is it
eval "$TARGET_VERIFY_TYPECHECK"
git log --oneline -5
git status --short
```

Load context (parallel):
- `~/hydra/config/direction/priorities.md`
- `~/hydra/config/direction/vision.md`
- The Target board (open issues), via **REST** — never `gh --json` / GraphQL (ADR-0031 Decision 6): `gh api -X GET search/issues -f q="repo:$TARGET_GH_REPO is:issue is:open" --jq '.items[] | "#\(.number) [\(.labels | map(.name) | join(","))] \(.title)"'`.

> **Direction docs are a mirror — refresh if stale.** The
> `~/hydra/config/direction/priorities.md` file loaded above is the
> orchestrator's COMMITTED copy and the runtime source of truth for the
> in-process readers. The LIVE docs that
> `/hydra-target-research` writes each cycle live in the Target repo at
> `$HYDRA_TARGET_REPO/direction/` (falls back to `$TARGET_WS/direction/` when
> `HYDRA_TARGET_REPO` is unset — see `src/target-config.ts`).
> Nothing auto-syncs the two, so the orch copy can lag the research cycle by
> milestones. The
> Turn Snapshot's `direction-drift` collector sets `direction_drift` true when the
> committed orch copy differs from the live Target docs. When you see that
> signal (or notice the loaded `priorities.md` frontmatter `updated:` lagging
> the Target's), refresh the committed copy on a feature branch and open a PR —
> never write into `config/direction/` from a read-only collector or from the
> deploy tree (a dirty serving tree blocks the deploy):
>
> ```bash
> cp "${HYDRA_TARGET_REPO:-$TARGET_WS}"/direction/priorities.md ~/hydra/config/direction/priorities.md
> ```

> **Superseded direction docs are non-groundable — check the banner before you plan from a doc.** A direction doc whose premise has been retired carries a machine-readable header banner as its first non-blank content line:
>
> ```
> > **STATUS: superseded by <doc-or-ADR> on <YYYY-MM-DD>.** <one-line pointer to the current doc.>
> ```
>
> A banner'd doc is a dead premise: **do NOT plan from it** — read the banner's pointer and ground on the doc it names instead. The full check (banner contract, detection recipe, STOP-AND-REFRAME handling) is the Step 3.2 grounding preflight in `hydra-target-build-anchor-preflight.md`.

### 2. Anchor (select task) — GitHub-Issues board (ADR-0031)

Target work is tracked as **GitHub Issues on `$TARGET_GH_REPO`**, orch-style label-driven (ADR-0031 Decision 2/4). Pick a `ready-for-agent`, **unblocked** issue, ordered by priority; there is no scored ranking, no semantic dedup and no Redis claim.

> **Resume dispatches (Step 0.7, `prompt_args.resume`) SKIP this entire step** — the anchor is already pinned (`prompt_args.anchor` = `issue-<resume_issue>`) and the `in-progress` claim is not taken (the issue carries `needs-dev-resume`, whose ONLY writer is /hydra-review's fix-forward resolution, and whose ONLY consumer is the Step 0.7 resume arm).

If operator gave a task, use it. Otherwise priority order:
1. Failing tests
2. Typecheck errors
3. **`ready-for-agent` board pick** — read the board via **REST** (`gh api`, never `gh --json` / GraphQL — ADR-0031 Decision 6, the money-critical Target loop stays off the Orchestrator's saturated GraphQL pool), then claim by moving it to `in-progress` through the Target board move command (mirrors the Orchestrator `hydra-dev` claim).:
   ```bash
   # Pick the highest-priority open `ready-for-agent` Target issue via the REST
   # search pool. Priority label ordering (priority/high > priority/medium > …)
   # is the intra-lane tiebreak; without one, oldest-open wins.
   ANCHOR_NUM=$(gh api -X GET search/issues \
     -f q="repo:$TARGET_GH_REPO is:issue is:open label:ready-for-agent" \
     -f sort=created -f order=asc \
     --jq '.items[0].number // empty')
   if [ -n "$ANCHOR_NUM" ]; then
     ANCHOR_REF="issue-${ANCHOR_NUM}"
     # Claim it: move ready-for-agent -> in-progress through the Target board
     # move command (REST under the hood — no GraphQL on the hot path). A refusal is
     # final: never fall back to a raw label write; drop the anchor and fall through.
     npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$ANCHOR_NUM" in-progress || { ANCHOR_NUM=""; ANCHOR_REF=""; }
   fi
   # No open `ready-for-agent` issue -> fall through to the priorities doc.
   ```
   Empty `ANCHOR_NUM` → fall through to step 4.
4. Priorities doc (skip "What's been completed").

Cross-reference drift check. Skip if recently merged.

> **CONTEXT POINTER:** for a board-picked anchor run the shipped-anchor preflight (Step 2.1) and the two grounding preflights (Steps 3.1 ledger-intersection, 3.2 doc-banner) before finalising the plan. Full bash recipes live in `hydra-target-build-anchor-preflight.md` (sibling of this SKILL.md). Summary: board anchor — treat as suspected-shipped ONLY if a MERGED PR on `$TARGET_GH_REPO` carries a closing verb (`Closes`/`Fixes`/`Resolves`) for the anchor number — a citation, `Refs`, or subject-word overlap is never evidence (skip the anchor non-destructively — never close or relabel the issue — and take the next candidate); wire-or-retire ledger hit → HARD STOP-AND-REFRAME; superseded-doc banner → HARD STOP-AND-REFRAME. All three are fail-open on uncertainty.

### 3. Plan (planner role)

Read relevant source. Design ONE bounded task:
- ≤5 files, 3–5 testable criteria, scope boundary, advances vision, hard verification commands.

Complexity:
- **quick-fix** (≤2 files, ≤3 criteria, failing-test): skip skeptic.
- **standard** (3–5 files, 4–8 criteria): full ceremony.
- **complex** (>5 files): split.

### 3.3. Operator-decision comment read (EVERY board-picked anchor)

The issue BODY is not the whole scope contract. An operator decision posted as a
**comment** — the hydra-review convention when routing a `ready-for-human`
anchor back to `ready-for-agent` — **overrides the body's option list wherever
they conflict**; the body stays authoritative for everything the decision does
not address. A build that reads only the body's options can carry out a move the
operator's comment excluded and land it on the risk surface. So for EVERY
board-picked anchor (`ANCHOR_NUM` set) —
safe-path builds included; this read is NOT gated on Step 4.5's risk-critical
capture — read the comment thread NOW, before scope self-declaration (3.5):

```bash
OPERATOR_DECISION_JSON=""
# The design-concept CLI in the gate mirror (Step 0.6); Step 4.5 defines the same path.
DC_CLI="${HYDRA_GATE_DIR:-}/scripts/target/target-design-concept.ts"
if [ -n "${ANCHOR_NUM:-}" ]; then
  # REST only — never `gh --json` / GraphQL (ADR-0031 Decision 6). The thread
  # travels via a temp FILE / stdin, never argv (a long thread would blow ARG_MAX).
  OD_TMP=$(mktemp)
  if gh api --paginate "repos/$TARGET_GH_REPO/issues/$ANCHOR_NUM/comments" >"$OD_TMP" 2>/dev/null; then
    # --paginate concatenates pages as adjacent JSON arrays; jq -s add merges
    # them into one. The pure selector tolerates the raw REST objects as-is.
    if jq -s 'add' "$OD_TMP" >"$OD_TMP.merged" 2>/dev/null && [ -f "$DC_CLI" ] && OD_OUT=$(node --experimental-strip-types "$DC_CLI" select-decision --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}" <"$OD_TMP.merged"); then
      OPERATOR_DECISION_JSON="$OD_OUT"
    else
      echo "hydra-target-build: WARN: operator-decision selection FAILED for ${ANCHOR_REF:-issue-$ANCHOR_NUM} (jq/node error after a successful read) — proceeding on the issue body alone (fail-open)" >&2
    fi
  else
    # Fail-open: a failed read proceeds on the issue body alone —
    # loudly. The artifact only informs; it never blocks a merge.
    echo "hydra-target-build: WARN: operator-decision comment read FAILED for ${ANCHOR_REF:-issue-$ANCHOR_NUM} — proceeding on the issue body alone (fail-open)" >&2
  fi
  rm -f "$OD_TMP" "$OD_TMP.merged"
fi
```

**Enforcement boundary (explicit):** on a **safe-path
build** Step 4.5 is skipped, so no design-concept artifact exists and the
decision is NOT persisted or machine-checked anywhere — the binding is carried
solely by the plan quoted to the executor role and by the QA Spec axis reading
the issue thread. That prose-only path is deliberate (safe-path builds cannot
touch the money-critical surface; the artifact only ever informs) and is
pinned by `test/target-design-concept.test.mts` only insofar as Step 3.3
precedes 3.5 and streams via stdin. Risk-critical builds additionally get the
verbatim `operatorDecision` field (Step 4.5), which IS tested.

The selector runs through the `$DC_CLI` path under `$HYDRA_GATE_DIR` (set by
Step 0.6) — never from `~/hydra`, never cwd-relative. A missing mirror falls
into the fail-open WARN arm above.

A comment is a decision by **CONTENT MARKER, never by author**: its body
contains "Operator decision" (case-insensitive — the hydra-review convention
`**Operator decision (YYYY-MM-DD): …**`, optionally preceded by the
`> *This was generated by AI during operator review.*` header). Author login is
NOT a discriminator — every comment on a Target thread (routing notes,
autopilot notes, QA verdicts) shares the operator's login, and the AI-review
header ALONE also appears on non-decision status reports; only the marker marks
a decision. `selectOperatorDecision` picks the most recent marker comment by
`created_at` and returns it verbatim.

When `$OPERATOR_DECISION_JSON` is non-empty, the decision is the **binding scope
statement**: the plan's `scopeBoundary.in`/`out` and the Step 4.5 scope line
must not contradict it, and the issue body's option list yields wherever they
conflict. Quote the decision verbatim in the plan handed to the executor role,
and carry `$OPERATOR_DECISION_JSON` forward into Step 4.5's `$DC_INPUT_JSON`.

### 3.5. Self-declare scope

When hydra-target-build picks its own task from a failing test or the priorities doc there is no pre-existing scope contract, so the child MUST write its own before opening the PR. A board-picked anchor (Step 2 priority 3) is now a GitHub issue on `$TARGET_GH_REPO` and may already carry a `## Files in scope` section — reuse it verbatim when present; otherwise author the contract as below. **A resume dispatch (Step 0.7) does NOT author a scope contract** — the original PR already carries one, and the QA verdict's named findings are the resume's scope.

Compute the in-scope list from the plan's `scopeBoundary.in`, as **repo-relative** paths (prefix each with `$TARGET_APP_SUBDIR/` when the manifest declares a non-empty `appSubdir`; the examples below assume the empty/repo-root shape). Record it locally so it can be embedded in the PR body in Step 7:

```bash
SCOPE_IN_LIST=$(cat <<'EOF'
- `src/foo.ts`
- `src/foo/`
EOF
)
```

If executing requires touching a file outside the planned scope (shared fixture, adjacent import), record a justification rationale at the same time:

<!-- ref-check: example-start -->
```bash
SCOPE_JUSTIFICATIONS=$(cat <<'EOF'
scope-justification: `src/test-helpers.ts` — shared fixture required by the new test
EOF
)
```
<!-- ref-check: example-end -->

CI's `scope-check` gate (`.github/workflows/ci.yml` in the orchestrator repo, mirrored in the target repo if present) reads these sections from the PR body. Skipping this step doesn't block the build today (no hard requirement on PR body shape for target-repo PRs), but it's how the orchestrator learns the subagent's intended blast radius — and it's the contract reviewers + `hydra-qa` use to spot scope creep.

### 3.6. Inject per-anchor Reflections + deposit telemetry

**Two mandatory halves — do BOTH every build:**

(a) Fetch reflection narrative: `GET /api/reflections?anchor=$ANCHOR_REF&files=$FILES_CSV`. Weave `formatted` into the plan; empty → graceful no-op. Use `anchor.reference` NOT `task.title`. Verify with `/api/reflections`, NOT `/api/learning/context-trace`.

(b) Run the deposit script immediately after — MANDATORY even when zero reflections served:

@include _fragments/reflection-telemetry-deposit.md

### 4. Skeptic (skip for quick-fix)

Challenge:
1. Anchored to real artifact?
2. Duplicating recent work? (`git log --oneline -20`)
3. Scope bounded? >5 files → reject.
4. Verification hard? (shell commands, not "review")
5. Smallest possible move?
6. Before deleting, prove the module is truly orphaned — but a **single-line `from`-grep is a false-negative trap** (retro cue `multiline-import-misses-importer-grep`, recurrence 4): a live consumer whose `import { … }` list spans several lines puts the symbol and the `from "./x"` clause on *different* lines, so a `from.*['"].*<name>` regex matches neither line. It also misses relative + `.ts`-suffixed specifiers (a path-fragment regex like `arbitrage/mod` skips `./mod` and `./mod.ts`). Verify by **bare basename** across the Target code root (`$TARGET_WT/$TARGET_APP_SUBDIR/src` — the manifest's `appSubdir`, which may be empty, i.e. the repo root), then let the compiler be the proof:
   ```bash
   [ "${TARGET_MANIFEST_ROOT:-}" = "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" ] || { echo "ABORT: manifest facts not read from \$TARGET_WT - re-run the Step 0.6 manifest re-resolution in this Bash call" >&2; exit 1; }
   grep -rn "<basename-without-ext>" "$TARGET_WT/$TARGET_APP_SUBDIR/src"   # bare name, every line — necessary-but-not-sufficient
   eval "$TARGET_VERIFY_TYPECHECK"   # red ⇒ NOT orphaned
   # plus the Target's own dead-code ratchet script, if its package.json declares one
   ```
   An empty bare-basename grep is only a *hint*; the retire is safe **only** when typecheck/deadcode still pass. When a `wire-or-retire` ledger row is the anchor, the row itself is the authoritative orphan source — trust it over a hand-grep, and re-verify each module against `origin/$TARGET_BASE_BRANCH` before deleting (the ledger lags the active retire wave).

If rejected, replan narrower.

### 4.5. Design-concept artifact (risk-critical only

**A resume dispatch (Step 0.7) skips this step** — the original build's artifact (if any) still stands; a resume fixes QA-named findings on an existing PR, it does not re-conceive the design.

Before execute, risk-critical Target builds capture a **lightweight
design-concept artifact** and persist it per-anchor, so a retry on the same
anchor reuses it instead of rediscovering scope every cycle. It is a flat
4-field record (scope / modules-touched / invariants / rejected-alternatives)
— plus the optional `operatorDecision` provenance field
carrying the Step 3.3 selection verbatim — NOT the Orchestrator's `hydra-grill`
Q&A loop, draft/approved/stale gate, or tier ladder. The pure
builder/serializer lives in the gate
mirror at `$HYDRA_GATE_DIR/scripts/target/target-design-concept.ts` (synced
into the sibling scratch dir by Step 0.6); this step is
the I/O wrapper. Invoke its subcommands through the `$DC_CLI` path under
`$HYDRA_GATE_DIR` (the mirror is a sibling of the worktree, so a cwd-relative
path cannot reach it) — never from `~/hydra`.

**Gate on risk-critical first — safe-path builds skip this step entirely.**
`shouldCaptureDesignConcept()` routes on the keystone classifier
(`classifyRisk` in `src/target/risk-critical.ts`): a path is
risk-critical iff it touches the Target's declared risk surface
(`riskCritical.surface` in the serving checkout's `$TARGET_WS/.hydra/manifest.json`, ADR-0026; a branch cannot narrow it). If no
expected path is risk-critical, there is no artifact to create, persist, or
diff against — proceed straight to Step 5.

```bash
# EXPECTED_PATHS is the planner's `scopeBoundary.in` risk-critical surface,
# whitespace-separated; ANCHOR_REF is anchor.reference (e.g. "issue-1056").
DC_KEY="hydra:target:design-concept:${ANCHOR_REF}"

DC_CLI="${HYDRA_GATE_DIR:-}/scripts/target/target-design-concept.ts"
if [ -f "$DC_CLI" ]; then
  # SERVING manifest; paths on stdin (zsh won't split); non-zero exit captures.
  CAPTURE=$(TARGET_MANIFEST_ROOT="$TARGET_WS" node --experimental-strip-types "$DC_CLI" should-capture --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}" --stdin <<<"${EXPECTED_PATHS:-}")
else
  # Fail CLOSED: this step only runs for risk-critical builds, so a missing
  # mirror must not silently skip the artifact. Treat as capture-required and
  # let the persist step below surface the failure loudly.
  echo "hydra-target-build: ERROR: design-concept CLI missing at $DC_CLI — failing closed (capture required)" >&2
  CAPTURE="yes"
fi

if [ "$CAPTURE" = "no" ]; then
  echo "safe-path build — skipping design-concept artifact"
else
  # Reuse-on-retry: if a prior attempt persisted one, read it back and reuse.
  EXISTING=$(docker exec hydra-redis-1 redis-cli GET "$DC_KEY" 2>/dev/null)
  REUSED=$(node --experimental-strip-types "$DC_CLI" parse "$EXISTING" --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}")

  # staleness: a persisted artifact captured BEFORE the latest
  # operator decision — or one carrying no `operatorDecision` field at all —
  # must NOT be reused. Discard and fall through to recapture.
  if [ -n "$REUSED" ] && [ -n "${OPERATOR_DECISION_JSON:-}" ]; then
    STALE=$(node --experimental-strip-types "$DC_CLI" stale "$REUSED" "$OPERATOR_DECISION_JSON" --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}")
    if [ "$STALE" != "fresh" ]; then  # anything but a clean "fresh" (incl. a node failure) recaptures
      echo "persisted design-concept for $ANCHOR_REF predates the latest operator decision — recapturing"
      REUSED=""
    fi
  fi

  if [ -n "$REUSED" ]; then
    echo "reusing persisted design-concept for $ANCHOR_REF (retry):"
    printf '%s\n' "$REUSED" | node --experimental-strip-types "$DC_CLI" summarize --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"
    # Fold the reused artifact into the plan you hand the executor role.
  else
    # First attempt (or corrupt prior value): the planner authors the four
    # fields now and persists. Build the input JSON from the plan, then:
    # When Step 3.3 selected an operator decision, fold it in
    # VERBATIM as the `operatorDecision` field, so the QA Spec axis diffs
    # against the operator's call, not the body's option list.
    if [ -n "${OPERATOR_DECISION_JSON:-}" ]; then
      DC_INPUT_JSON=$(printf '%s' "$DC_INPUT_JSON" | jq --argjson od "$OPERATOR_DECISION_JSON" '. + {operatorDecision: $od}')
    fi
    DC_JSON=$(node --experimental-strip-types "$DC_CLI" build "$DC_INPUT_JSON" --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}")
    # Persist per-anchor with a 14-day TTL so a stale anchor self-cleans.
    # Never SET an empty artifact (a failed build prints nothing).
    if [ -n "$DC_JSON" ]; then
      docker exec hydra-redis-1 redis-cli SET "$DC_KEY" "$DC_JSON" EX 1209600 >/dev/null
      echo "persisted design-concept for $ANCHOR_REF"
    else
      echo "design-concept build produced no output; not persisted" >&2
    fi
  fi
fi
```

`$DC_INPUT_JSON` is the planner-authored
`{anchorRef, scope, modulesTouched, invariants, rejectedAlternatives}` object
(`rejectedAlternatives` is `[{alt, why}, ...]`), plus — when Step 3.3 found one
— the optional `operatorDecision` `{url, createdAt, body}` carried VERBATIM
from the operator's decision comment (`body` is the full comment
body, never a paraphrase). The Target QA Spec axis
 reads the same `$DC_KEY` key to diff
the merged change against the captured intent — that is the artifact's only
consumer; it never blocks a merge by itself.

### 5. Execute

Step 0.6 already created `$TARGET_WT` on branch `feature/$CYCLE_ID` off `origin/$TARGET_BASE_BRANCH`. Stay in that worktree — do NOT `cd` into `$TARGET_WS`, do NOT check out the base branch, do NOT `git pull` from the main checkout (that is a race).

```bash
cd "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}"
git status --short    # must be clean — we just branched off origin/$TARGET_BASE_BRANCH
```

**Path discipline for Read/Edit/Write tools:** every `file_path` argument MUST be either repo-relative (e.g. `$TARGET_APP_SUBDIR/src/foo.ts`) when cwd is `$TARGET_WT`, OR an absolute path anchored to `$TARGET_WT/...`. Do NOT construct paths directly under `$TARGET_APP_DIR/...` (the main checkout) — those bypass the worktree and write to the main checkout. This applies to **Read** too: reading the main-checkout copy of a file anchors you on the path your later Edit/Write would ghost-write into the main tree. The `worktree-write-fence.sh` PreToolUse hook denies a subagent's Edit/Write/MultiEdit into the main checkout (not Bash), naming the worktree root plus relative path — re-issue under `$TARGET_WT/` rather than `cd`-ing out of the worktree.

**EnterWorktree / cwd discipline:** `dev_target` is dispatched WITHOUT `isolation="worktree"`, so you reach `$TARGET_WT` via Step 0.6 (`git worktree add` + `cd`) — there is normally NO harness `EnterWorktree` anchor engaged, and the installed `worktree-write-fence.sh` PreToolUse hook denies a stray Edit/Write into the main checkout. If a harness anchor IS engaged (a session that genuinely called `EnterWorktree`), the harness tracks ONE writable-worktree-root anchor per agent: NEVER call `EnterWorktree` when your `pwd` already satisfies the worktree predicate (`git rev-parse --git-dir` under `.git/worktrees/`); a redundant or sibling switch desyncs that anchor from cwd and makes a perfectly-valid in-cwd Edit/Write get DENIED. After ANY `EnterWorktree`, re-run `pwd` immediately and re-derive every subsequent `file_path` from that fresh root. If an in-`$TARGET_WT` Edit/Write is STILL denied even though the file resolves inside your cwd, the anchor has desynced — recover by `ExitWorktree` then `EnterWorktree` by `path` (the documented re-anchor path), NOT by writing the file via `python3`/`Bash`. The shell-out workaround bypasses the harness diff tracking.

Rules:
- Smallest change wins (20 lines > 200 lines).
- Tests mandatory — write alongside.
- Match existing patterns.
- NEVER delete a path on the Target's declared risk surface (`$TARGET_RISK_SURFACE_JSON`, from the manifest's `riskCritical.surface`) unless the anchor explicitly asks for it.
- NEVER "cleanup" / "remove unused" commits.
- **Target-specific conventions come from the Target's own docs, never this skill** (ADR-0013): stack/framework versions, migration workflow, test-mocking idioms, protected directories. Read whichever of these exist — each is optional, so check with `[ -f … ]` and skip a missing one explicitly rather than treating it as an input: `$TARGET_WS/CONTEXT.md`, `$TARGET_WS/README.md`, `$TARGET_APP_DIR/AGENTS.md`, `$TARGET_APP_DIR/CLAUDE.md`.
- **Stay in scope.** If you must touch a file outside the Step 3.5 in-scope list, append it to `$SCOPE_JUSTIFICATIONS` with a one-line reason before continuing.
- **Co-located glossary rule.** Treat any `CONTEXT.md` sibling of a file you're editing as required reading before the edit. Use that file's canonical vocabulary in identifiers, variable names, test names, and comments. The risk-critical design-concept artifact (if present at `$DC_KEY` from Step 4.5) already carries the scope and invariants forward — the co-located read is the residual case for files the artifact didn't anticipate.

### 6. Verify (NOT an agent)

**Commit before you verify:** `git commit` the structurally-complete change on the feature branch *before* this long verification, so a stall degrades to an unmerged PR the autopilot resumes next tick rather than work destroyed by the worktree-orphan-prune (which reaps uncommitted state).

Verify commands are the manifest's (ADR-0026), from the Step 0.6 manifest re-resolution — never hardcoded, never a bare `npm test` assumed to be the real suite. The lint gate is OPTIONAL: a target that ships none omits `verify.lint`, `$TARGET_VERIFY_LINT` is then empty, and Step 6 skips the lint rung entirely.

**A red build or a red lint fails the cycle exactly like a red test**: the ladder order is lint (iff declared) → typecheck → test → build. **The install decision is made by the mirrored pure leaf (`verify-install-decision.ts`), never re-derived in bash** — see its header for the two triggers: the lockfile-diff trigger (install BEFORE typecheck/test/build) and the result-driven trigger (a build that failed with a module-resolution signature AND no worktree-local node_modules → install once, re-run ONLY the build, once — a build tool that pins its resolution root, such as `next build`, does not reach the ancestor node_modules from a nested worktree). **"No worktree-local node_modules" means no REAL install** — a directory holding only tool-cache entries (`.vite`, `.vite-temp`, `.cache/jiti`) does not count, because the ladder's earlier `test` rung reliably creates exactly that cache before the `build` rung ever runs.

```bash
# $TARGET_APP_SUBDIR / $TARGET_VERIFY_* come from the Step 0.6 manifest re-resolution;
# $TARGET_VERIFY_LINT is "" when the manifest declares no lint gate.
[ "${TARGET_MANIFEST_ROOT:-}" = "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" ] || { echo "ABORT: manifest facts not read from \$TARGET_WT - re-run the Step 0.6 manifest re-resolution in this Bash call" >&2; exit 1; }
cd "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}/$TARGET_APP_SUBDIR"

# --- Install decision, trigger 1 (lockfile diff) -------------
# The leaf probes worktree-local node_modules presence/symlink itself and
# answers in one JSON line; the playbook never re-derives the decision.
LOCKFILE_CHANGED=false
git diff --quiet "origin/${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}" -- package.json package-lock.json || LOCKFILE_CHANGED=true
DECISION=$(node "$HYDRA_GATE_DIR/scripts/target/verify-install-decision.ts" \
  --app-dir "$PWD" --lockfile-changed "$LOCKFILE_CHANGED")
ACTION=$(printf '%s' "$DECISION" | jq -r '.action')
if [ "$ACTION" = "abort" ]; then
  echo "ABORT: $DECISION" >&2  # worktree-local node_modules is a SYMLINK — never install through it
  exit 1
fi
if [ "$ACTION" = "install-then-retry" ]; then
  eval "$TARGET_VERIFY_INSTALL --no-audit --no-fund"   # npm never walks up: writes ONLY worktree-local node_modules
fi

# --- The verify ladder: lint → typecheck → test → build ------
# eval word-splits the multi-word manifest commands under zsh (see Step 1). Portable.
if [ -n "$TARGET_VERIFY_LINT" ]; then eval "$TARGET_VERIFY_LINT"; fi  # rung skipped entirely when undeclared
eval "$TARGET_VERIFY_TYPECHECK"  # must pass
eval "$TARGET_VERIFY_TEST"       # must pass; count must not decrease

# The build — the one rung whose failure can be a missing worktree-local
# install rather than a code defect. Output goes to a log in the SIBLING gate
# dir (never under $TARGET_WT, so no Target tool sees it) and is shown on
# failure — a bare `... | tee` pipe would eat the exit code.
BUILD_LOG="$HYDRA_GATE_DIR/build.log"
BUILD_EXIT=0
eval "$TARGET_VERIFY_BUILD" >"$BUILD_LOG" 2>&1 || BUILD_EXIT=$?

if [ "$BUILD_EXIT" -ne 0 ]; then
  head -60 "$BUILD_LOG"

  # --- Install decision, trigger 2 (result-driven) -----------------
  # The leaf reads the CAPTURED build output: install-then-retry only when the
  # failure carries a module-resolution signature AND no worktree-local
  # node_modules exists. Any other red build is 'fail' — a real defect.
  DECISION=$(node "$HYDRA_GATE_DIR/scripts/target/verify-install-decision.ts" \
    --app-dir "$PWD" --build-exit "$BUILD_EXIT" --build-log "$BUILD_LOG")
  ACTION=$(printf '%s' "$DECISION" | jq -r '.action')
  case "$ACTION" in
    abort)
      echo "ABORT: $DECISION" >&2
      exit 1 ;;
    install-then-retry)
      # ONE install, then re-run ONLY the build, ONCE. Typecheck/test are NOT
      # re-run: the lockfile is unchanged (a changed lockfile took trigger 1
      # above), so the resolved dependency set is identical — only the
      # resolver root differed. After this install a worktree-local
      # node_modules EXISTS, so the leaf can never return install-then-retry
      # again this pass: the once-only bound is structural, not a counter.
      eval "$TARGET_VERIFY_INSTALL --no-audit --no-fund"
      BUILD_EXIT=0
      eval "$TARGET_VERIFY_BUILD" >"$BUILD_LOG" 2>&1 || BUILD_EXIT=$?
      [ "$BUILD_EXIT" -eq 0 ] || { head -60 "$BUILD_LOG"; exit 1; }  # second failure is real
      ;;
    *)
      exit 1 ;;   # 'fail' — real build failure: fix → re-verify (2 strikes ⇒ abandon)
  esac
fi
```

After the first edit batch, sanity-check that the edits actually landed in the worktree (cheap canary against ghost edits):
```bash
( cd "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" && git diff --name-only ) | head
# If this is empty when Edit calls were made, edits leaked to the main checkout —
# ABORT and do not push. Run `git -C "${TARGET_WS:?unset - re-run the seam preamble in this Bash call}" status --short` to confirm.
```

Fail → fix → re-verify. After 2 failed fixes, abandon branch.

**NEVER run a bare `node --test <file>` — always pass `--test-force-exit`.** Modules that open a DB/Redis connection or a timer keep `node:test`'s event loop alive, so the process **hangs forever** after the assertions pass and blocks the Bash tool call.

### 6.6. Risk-critical mutation gate (diff-scoped)

After the test/typecheck gate passes (Step 6), the changed-file set runs through
the **risk-critical mutation gate**. It mutates ONLY the changed files that
`classifyRisk()` (the keystone classifier, in
`src/target/risk-critical.ts`) flags as risk-critical — the paths the Target's
own `.hydra/manifest.json` declares under `riskCritical.surface` (ADR-0026). When no changed file is risk-critical the gate exits 0 with a
`skipped` status and never spins up the runner. There is a single kill-floor,
NOT a tier ladder: either the changed risk-critical files clear it or the build
fails.

Invoke the **mirrored** gate script under `$HYDRA_GATE_DIR` from the target
worktree, feeding it the PR diff against the merge base. Do NOT run
`scripts/target/mutation-check.ts` from `~/hydra`, and
do NOT hand-strip the `appSubdir` prefix from `CHANGED_FILES` — pass the raw
repo-rooted diff paths straight through: the mirrored script strips the
manifest's declared `appSubdir` prefix itself, so hand-stripping runs the gate
inconsistently.

**Commit brand-new files BEFORE running the gate.** Mutant scoping follows the
git diff, so an untracked (or unstaged-new) risk-critical file produces
**zero mutants** — the gate degrades to a non-blocking `0-mutant` warn instead
of actually testing the new code (friction cue
`stryker-no-mutants-on-untracked-files`, recurred 4×). The `CHANGED_FILES`
computation below only sees committed work: run the gate only after every new
file the cycle created is committed on the feature branch, and treat a
`0-mutant` warn on a diff that adds risk-critical files as a red flag, not a
pass.

**Large-file pure-enrichment diffs: the gate verdict is unreliable, not a
pass to trust.** A second, opposite failure mode (a recurring friction): when the changed
file is a **large** risk-critical module (e.g.
a large file under one of the manifest's `riskCritical.surface` prefixes)
and your diff is **pure enrichment** — it adds/annotates without changing the
existing logic lines (a new field, a relocation, a comment-level tweak) — the
gate mutates the *whole* file, hits `MUTATION_TIME_BUDGET_MS` before reaching a
full verdict, and any surviving mutants it reports live in **untouched code you
did not write**. That is neither a real pass nor a real fail of *your* change;
it is a budget-exhausted partial run whose verdict is noise. Do NOT treat the
incomplete result as a kill-floor failure of your diff, and do NOT pad the PR
with throwaway tests against untouched lines to chase those mutants.

Handle it as follows:
- **Confirm the diff is genuinely pure-enrichment** for the scanned file: `git
  diff "$(git merge-base origin/$TARGET_BASE_BRANCH HEAD)"...HEAD -- <large-file>` shows only
  additive/annotative hunks, no edit to an existing executable line. If your
  diff *does* change logic in that file, the gate verdict stands — fix the
  surviving mutants normally.
- **For a confirmed pure-enrichment diff on a too-large-to-mutate-in-budget
  file, the gate is skippable** — but the skip must be *declared, not silent*.
  Record the rationale in the PR body (e.g. `Mutation gate: skipped on
  <path/to/large-module.ts> — pure-enrichment diff, no logic-line change;
  surviving mutants are budget-truncated and land in untouched code`) so QA and
  the audit trail see why the floor was not enforced. A bare green from a
  budget-truncated run with no note is the failure mode to avoid.
- **Prefer raising the budget over skipping when the file is borderline.** If
  the file is only marginally over budget, bump `MUTATION_TIME_BUDGET_MS` for
  this run so the gate reaches a full verdict on the *changed* hunks before you
  reach for the skip.

```bash
cd "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}"
# CHANGED_FILES: the raw repo-rooted diff (the gate strips appSubdir itself).
# The merge base is resolved first: the Bash guard refuses nested `$( $( ) )`.
MERGE_BASE=$(git merge-base "origin/${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}" HEAD)
CHANGED_FILES=$(git diff --name-only "${MERGE_BASE}"...HEAD)
# $TARGET_APP_SUBDIR comes from the Step 0.6 manifest re-resolution ('' = repo-root app).
[ "${TARGET_MANIFEST_ROOT:-}" = "${TARGET_WT:?unset - re-run the seam preamble in this Bash call}" ] || { echo "ABORT: manifest facts not read from \$TARGET_WT - re-run the Step 0.6 manifest re-resolution in this Bash call" >&2; exit 1; }
# The risk surface comes from the SERVING checkout's manifest, so a diff that narrows it cannot exempt itself.
CHANGED_FILES="$CHANGED_FILES" \
TARGET_PROJECT_DIR="$TARGET_WT/$TARGET_APP_SUBDIR" \
TARGET_MANIFEST_ROOT="$TARGET_WS" \
  npx tsx "$HYDRA_GATE_DIR/scripts/target/mutation-check.ts" --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"
```

Exit codes: 0 = pass (or skipped/neutral), 2 = kill-rate below the floor (block
merge), 1 = usage/unexpected error. Tune the floor with
`TARGET_MUTATION_KILL_FLOOR` (default 60 — higher than the Orchestrator base
because every file the gate reaches is on the Target's declared risk surface) and the time budget
with `MUTATION_TIME_BUDGET_MS`. A `[quick-fix]` tag in `PR_BODY` writes a
neutral status and exits 0, mirroring the Orchestrator gate's exemption.

### 6.5. Glossary / ADR gate

Before opening the code PR, answer the two yes/no glossary/ADR questions below. Both answers go in the code PR body **even when both are "none"** — the declaration is the audit trail.

**The Target's domain-doc protocol is OPTIONAL input.** If `$TARGET_WS/docs/agents/domain.md` exists, follow its WRITE protocol (and its "Where the glossary/ADR change lands" section). If it does not exist — not every Target has a `docs/agents/` tree — skip it explicitly and use the criteria in this step: glossary changes land in the Target's `CONTEXT.md` (or the co-located `CONTEXT.md` nearest the code), ADRs under the Target's `docs/adr/`. A missing optional doc is never a blocker and never an input to invent.

```bash
DOMAIN_DOC="$TARGET_WS/docs/agents/domain.md"
if [ -f "$DOMAIN_DOC" ]; then echo "domain protocol: $DOMAIN_DOC"; else echo "domain protocol: none (optional doc absent — using this step's defaults)"; fi
```

```
Glossary impact: <term — one-line gloss | none>
ADR impact:     <one-line description | none>
```

If "Glossary impact" is not `none`:
- Identify the right file per the target's domain.md when present; otherwise the Target's `CONTEXT.md`.
- Open a **separate** PR from a sibling branch (`feature/$CYCLE_ID-glossary` off the same base) containing **only** the CONTEXT.md / CONTEXT-MAP.md delta.
- Label it `ubiquitous-language`.
- Reference its number from the code PR body. Do NOT bundle the glossary change into the code PR.

If "ADR impact" is not `none`:
- Same separate-PR pattern. ADR file is `docs/adr/NNNN-kebab-slug.md`, or a context-local `docs/adr/` directory when the Target's own docs define one.
- Same `ubiquitous-language` label. Same code-PR reference.

**Companion-PR referencing rule.** Both separate PRs above are companion / partial PRs — neither itself finishes the anchor. Reference the anchor from the companion PR body as `Refs #N` or `Part of #N` and never put any closing verb (negated or not) next to `#N`: the closing predicate (`pr-refs.py` / `src/github/pr-refs.ts`) rejects a negated verb but a plain one still counts, and GitHub's own auto-close IGNORES negation — a companion body reading "Does not close #N" still auto-closes the anchor on merge.

**Partial delivery of a fresh build.** When a FRESH (non-resume) build ships only a slice of its anchor, never open a `Refs`-only PR: the QA and dev-resume lanes find a PR through the issue it CLOSES, so it strands green and unreviewed (`targetDevResumePick` never pairs it). File a child issue on `$TARGET_GH_REPO` for exactly that slice, link it as a native sub-issue of the anchor, and open the PR with `Closes #<child>` plus `Part of #<anchor>` (never a closing verb next to the anchor). The child's first state is `in-progress`: once it is filed and linked, BEFORE `gh pr create`, run:

```bash
CHILD_NUM="<child issue number>"
npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$CHILD_NUM" in-progress
```

A non-zero exit is final: still open the PR, report `child-first-state-refused:<code>` in the summary and friction report, and never write the label by hand or in the child's create request. Write the child number literally into the merge-flow fence's `CLOSES_NUM` binding; after `gh pr create`, the child continues `in-progress` -> `needs-qa` at merge-flow Step 7 through the same single invocation as an anchor.

**Fence preservation for companions.** A `Refs #N` companion is not in the anchor's `closingIssuesReferences`, so the Target's `automerge.yml` operator fence cannot see the anchor's labels through the link — the fence reads the PR's OWN labels. When the anchor carries `money-critical` or `hold-for-operator`, apply that same label to the companion PR itself at creation, BEFORE its CI concludes, so a companion of a fenced anchor never becomes merge-on-green unreviewed.

Gating discipline: the criteria are deliberately strict. **Both** ADR criteria must hold (hard-to-reverse AND surprising-to-a-reader AND has a real trade-off). Glossary updates fire only when you can write the one-line gloss now — if you can't, there's no glossary entry to add. Most builds declare `none / none`. The design-concept gate (hydra-grill) already caught the anticipated terms upfront; this step covers only the residual case where new vocabulary surfaced during implementation.

### 6.7. Changelog fragment (or opt out)

Before opening the code PR, author a per-PR changelog fragment for any user- or operator-visible change. This mirrors the Orchestrator convention on the Target board.

**Only when the Target repo has adopted the `.changelog/` convention** (a `.changelog/README.md` exists in `$TARGET_WS/`): write **one** file `.changelog/<issue>-<slug>.md` — `<issue>` is the issue this build closes, `<slug>` a short kebab-case description — whose sole line is a curated, imperative, user-facing note (NOT the issue title):

```
- <type>: <description> (#<issue>)
```

`<type>` is a Conventional-Commits type (`feat`/`fix`/`perf`/`refactor`/`docs`/`test`/`build`/`ci`/`chore`/`revert`); the dashboard groups by type at render time and links the note to the issue. Commit the fragment with your change. For a genuinely user-invisible change (pure chore, test-only, internal refactor with no observable effect), apply the **`skip-changelog`** label to the PR instead of adding an empty fragment. There is no committed `CHANGELOG.md`; per-PR fragment files are conflict-free across parallel builds.

**Graceful no-op when the Target has no changelog convention:** if `$TARGET_WS/.changelog/README.md` is absent, skip this step entirely (the Target's Versions card degrades to "no releases yet"). Do NOT create the directory or the `skip-changelog` label yourself; that is the follow-on Target adoption ticket's job. QA gets no changelog role.

### Foreground-wait contract — read before the merge phase

A backgrounded wait is **structurally unrecoverable**: end the turn while CI (or
any other result) is still pending and the result is delivered to a session
that has already exited — the only path back is an external `SendMessage`
resume.

**The rule: a turn ends only when the result you were waiting for is in hand
and acted on.** For the merge phase that means: block on CI in the FOREGROUND
(bounded poll below) and merge — or fix — when it settles. Do NOT background a
monitor and stop. This is the same discipline as `hydra-qa`'s blocking-dispatch
mandate (`run_in_background: false` on every spawn), applied to this build's
own CI wait.

**Foreground bounded poll** — block on CI in THIS turn instead of backgrounding
a monitor and stopping:

```bash
# BOUNDED FOREGROUND POLL — block in THIS turn until CI on $PR settles. This is
# the foreground alternative to backgrounding a monitor/wait and ending the turn.
#
# Name a state variable `pending`, `run_state` or `st`, never `status` — zsh aliases
# `$status` to `$?`, so the assignment silently fails and the loop exits 1.
# Guard-compatible form (see "Guard-compatible shell forms" below): the guard
# REFUSES `deadline=$((SECONDS + N)); while [ "$SECONDS" -lt "$deadline" ]`
# (SECONDS arithmetic is "too complex to verify") and ALSO refuses the loop once
# a multi-line `--jq` program sits inside it; budget = fixed iterations, probe =
# `gh pr checks | grep -c` (this exact form ran under the guard on 2026-10-25).
pending=unknown                        # stays "unknown" if gh never answers: never read as terminal
for i in $(seq 1 40); do               # 40 x 15s = 10-min budget; size to your slowest check
  checks=$(gh pr checks "$PR" --repo "$REPO" 2>/dev/null)
  if [ -z "$checks" ]; then sleep 15; continue; fi   # gh error / rate limit / no checks yet: keep polling (fail closed)
  pending=$(printf '%s\n' "$checks" | cut -f2 | grep -cx pending)   # state column only (pass|fail|pending|skipping|cancel)
  if [ "$pending" = 0 ]; then break; fi
  sleep 15
done
gh pr checks "$PR" --repo "$REPO"      # read the terminal conclusions
# pending == 0  => every check is terminal: read conclusions and act
#                  (merge on success, fix on failure).
# pending != 0 after the last iteration => budget expired: fall through to the
#                            partial-but-posted branch below — post what you can
#                            stand behind now, with CI state as of the last poll.
#                            NEVER re-arm the loop; one bounded budget per wait.
```

**Prefer a partial-but-posted result over a pending one.** If the budget
expires, do not leave the build unshipped: make sure the PR is open with the
verification state recorded as of the last poll and a one-line note on what is
pending. A built-and-green-locally PR that is **open** is a valid end state the
autopilot resumes next tick; a built-and-green-locally PR that is still local
(or unmerged with no PR) because you backgrounded a monitor and stopped is the
failure mode.

**Releasing the claim with no PR (fresh builds only).** This applies when a FRESH build ends with no PR and no partial-delivery child, its anchor is still `in-progress` under its own claim, and what is left is not something another build can do. A resume dispatch never runs it (its issue carries `needs-dev-resume` and holds no claim). A failed or crashed build, and a suspected-shipped anchor skip, are not this case. `$ANCHOR_NUM` is the anchor's issue number. FIRST post one comment saying what is left and, for `ready-for-human`, the exact choice or measurement the operator must supply; `gh issue comment "$ANCHOR_NUM" --repo "$TARGET_GH_REPO" --body "<what is left>"`. Open the comment with "Held: waiting on ..." and never write the phrase "Operator decision" in it: the scope-reading step reads that phrase, whoever wrote it, as a binding decision. If the comment command exits non-zero, run no move and report the failure in the summary and the friction report. THEN run exactly one move, straight from `in-progress`:

- Left waiting on an operator choice or operator measurement: `npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$ANCHOR_NUM" ready-for-human`
- Left waiting on another issue: `npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$ANCHOR_NUM" blocked`

The `blocked` move reads the blocker from the anchor's issue body, not your comment, and refuses unless the body declares a blocker that is an open issue which does not itself declare the anchor; on `blocker-unconfirmed`, run the `ready-for-human` move instead. Any other non-zero exit is final: report the refusal code in the summary and the friction report, and never write a label by hand.

### 7–10. Merge, deploy, verify, state sync, and report

> **Resume dispatches (Step 0.7) NEVER reach this phase** — the PR already exists (`resume_pr`) and the Target's automerge owns merging. The resume's shipping step is one fast-forward push (`git push origin HEAD:$RESUME_BRANCH`, Step 0.7's push contract) plus the `needs-dev-resume` → `needs-qa` relabel, preceded by the closing-ref guard and fence-label mirror (Step 0.7 pre-push guards); no PR creation, no merge, no changelog fragment, no deploy steps.

> **CONTEXT POINTER:** when you reach the merge phase, read `hydra-target-build-merge-flow.md` (sibling of this SKILL.md). It owns Steps 7–10: the MANDATORY pre-merge health baseline, the PR-only merge path (the build never pushes to the base branch and never deploys), the 7b outcome table (already-merged-post-green is SUCCESS; a fenced PR is the operator's to merge, and the fence reads the PR's own labels first, then its linked issues and the anchor, failing closed), deploy observation, post-merge verify with the revert-PR path, the alarm-only health smoke check, worktree cleanup, state sync, the friction report and the summary table.

Step 8.5 worktree cleanup runs on every successful build, the resume arm included; its recipe lives once, in `hydra-target-build-merge-flow.md` Step 8.5.

</child-prompt>

## Context

- **Hydra orchestrator**: `~/hydra/` (TS, ESM, node:test)
- **Target**: `$TARGET_APP_DIR` (verify commands per the target's own `.hydra/manifest.json`; stack, framework versions, and conventions per the Target's own docs — `$TARGET_WS/CONTEXT.md`, plus `$TARGET_APP_DIR/AGENTS.md` / `CLAUDE.md` when present)
- **Config**: `~/hydra/config/direction/`
- **Backlog/API**: `bin/hydra` → http://localhost:4000
- **Redis**: `docker exec hydra-redis-1 redis-cli`

Never assume a stack from this skill (ADR-0013 — generality lives in the swap): framework/library versions may differ from training data, so read the Target's own docs above before assuming conventions. Every Target path derives from the manifest (`verify.appSubdir`) and the seam (`scripts/target/print-target-facts.ts`).

## Guard-compatible shell forms

The harness's worktree-isolation Bash guard — the same fence `hydra-dev` meets on
the Orchestrator side — refuses Bash commands it judges too complex to verify
stay inside `$TARGET_WT`. Confirmed triggers (refused in one-line OR multi-line
form; loops are judged by their shape — a clock-budgeted loop is refused, a
fixed-iteration `for` is accepted, see the last bullet):

- **Process substitution** — `comm -12 <(...) <(...)`, `mapfile -t X < <(...)`.
- **Nested command substitution** — `$( ... $(...) ... )`.
- **Clock-budgeted loops** — `deadline=$((SECONDS + N)); while [ "$SECONDS" -lt "$deadline" ]`
  is refused ("evaluates SECONDS arithmetically"). A fixed-iteration
  `for i in $(seq 1 N)` loop with an `if …; then break; fi` exit WAS accepted
  (verified in-dispatch 2026-10-25) — budget by count, not clock.

This is about our snippets meeting the guard halfway. Split compound commands
into plain sequential ones: write intermediate results to temp files or plain
variables, then operate on those — never nest `$( $( ) )` and never use `<(...)`
(the Step 6.6 mutation-gate recipe resolves `MERGE_BASE` first for exactly this
reason); where a loop only exists to scan a list, prefer a single flat `gh api | jq | python3 pr-refs.py --closing`
pipeline plus a `case` test (as the shipped-anchor preflight does).

Do NOT disable or work around the guard itself — it is the isolation fence. The
full note (with the `Monitor` CI-poll corollary) lives in
`_fragments/hydra-dev-parent-flow.md` under the same heading.

@include _fragments/slot-lifecycle-hook.md
