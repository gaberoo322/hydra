---
name: hydra-wire-or-retire
description: Non-interactive resolver that turns the Target's open wire-or-retire decision items into WIRE, RETIRE, or UNCLEAR verdicts, recovering intent from git history and vision docs; risk and live-execution modules always route to a human, and ambiguity never deletes.
when_to_use: "When the Target triage lane holds open wire-or-retire decision items, or the operator says 'resolve wire-or-retire' or 'make the wiring decisions'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
---

# Hydra Wire-or-Retire (headless Target decision resolver)

`hydra-wire-or-retire` is the **judgment counterpart** to `/hydra-target-cleanup`'s
mechanical demote-only sweep. `/hydra-target-cleanup` files an issue labelled
**`wire-or-retire` + `needs-triage`** on the Target board (`$TARGET_GH_REPO`, ADR-0031) for each
Target module past the 45-day wiring grace with no runtime importer — modules Hydra built with
intent that either stalled (wire it) or died (retire it). Those issues are the **decision
queue**; deciding which requires **recovering the intent**, which a static tool cannot do. This
skill makes the call. Each issue body carries the resolver protocol.

The exits are a WIRE/RETIRE `ready-for-agent` task (relabel), a `ready-for-human` operator
hand-off (relabel), or a stale close — there is no destructive lane.

## Resolve the Target seam (run this first)

@include _fragments/target-seam-preamble.md

## What it is vs. what it is not

| | `/hydra-target-cleanup` (mechanical) | `/hydra-wire-or-retire` (judgment) |
|---|---|---|
| Input | knip report + wiring-status ledger | the open `wire-or-retire` + `needs-triage` issues on `$TARGET_GH_REPO` |
| Decision | deterministic (demote-only, self-checking) | an **opinion** — recover intent, then decide |
| Output | `ready-for-agent` demote issues | per issue: a rewritten WIRE/RETIRE task relabelled `ready-for-agent`, OR relabelled `ready-for-human` |
| Deletes anything? | never | never (it rewrites items into tasks; the *follow-up* task may delete) |
| Cadence | 1h (`target_backfill_idle`) | 24h (`wire_or_retire_target_available`) |

This skill **never edits the Target working tree** and **never deletes a module**. It only
reads (`git log`, `rg`, direction docs, the board) and **rewrites the anchor issue** into the
next actionable task via `gh issue edit` (body + labels) on `$TARGET_GH_REPO`. The deletion,
if any, happens later inside the `ready-for-agent` retirement task a human/agent picks up.

## Trigger

Dispatched by the autopilot `wire_or_retire_target` signal class when the Turn Snapshot emits
**`wire_or_retire_target_available`** — true when ≥1 open issue carrying **`wire-or-retire` +
`needs-triage`** sits on the Target board (`$TARGET_GH_REPO`). The class carries a **24h
cooldown** (`scripts/autopilot/classes.json`; `bootstrap.sh` carries its `signal_last_fired`
stamp across a pace-gate relaunch), and this skill **resolves at most 2 items per run** (the
dispatch's `prompt_args.max_items`). The class model is `inherit`, so the resolver runs on the
parent session's model: this is judgment work, and a low-tier model that narrates "standing by"
and exits in seconds files nothing.

## The resolution loop

Read the board (`gh api repos/$TARGET_GH_REPO/issues?state=open&labels=wire-or-retire,needs-triage`
— REST comma is AND, so this requires **co-presence** of both labels, never `gh --json`/GraphQL,
ADR-0031 Decision 6), pick the up-to-2 oldest open matching issues, and for **each**
(`$ANCHOR_NUM` = its issue number):

Co-presence is required, not optional: the resolver's own UNCLEAR verdict (step 4c below) and
risk carve-out (step 2 below) both *remove* `needs-triage` while *deliberately keeping*
`wire-or-retire` so the operator can see the decision class. Filtering on the `wire-or-retire`
label in isolation would re-match that already-adjudicated output forever, re-picking items this
skill has already resolved. Requiring `needs-triage` too makes this skill the sole legitimate
retirer of the pairing and stops it from re-selecting its own prior output.

### 1. Verify first (the ledger / triage snapshot may be a regeneration behind)

- The module path is in the item title (`cleanup(target): wire-or-retire <path under $TARGET_APP_DIR>`).
- Confirm the module still exists on the current base branch in `$TARGET_WS` AND still has **no
  runtime importer** — `rg` its import path under `$TARGET_APP_DIR`, excluding test files.
- If the module was wired or removed since the scan, **close this issue as stale**
  (`gh issue close $ANCHOR_NUM --repo $TARGET_GH_REPO --reason completed --comment "Stale — module wired/removed since scan."`)
  and go to the next item. Do **not** regenerate the ledger.

### 2. Hard carve-out — risk / live-execution modules ALWAYS route ready-for-human

Before recovering intent, check the module path against **`prompt_args.risk_carveout`** — the
list the autopilot dispatch stamped from `$TARGET_RISK_SURFACE_JSON` (the Target Manifest's
`riskCritical.surface`, ADR-0026, resolved fresh every turn by
`scripts/target/print-target-facts.ts`). A module path matches the carve-out when
it is prefixed by (or equals) any entry in the list. If it matches — or if `risk_carveout` is
**missing or empty** (the autopilot withholds the dispatch when the Target Manifest cannot be
resolved, so a prompt without the list is not a valid dispatch) — relabel **`ready-for-human`** immediately
(`npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" $ANCHOR_NUM ready-for-human --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"`)
and STOP for this item — do not attempt a wire-vs-retire verdict, do not queue a retirement.

There is no hardcoded fallback list: an absent/empty `risk_carveout` is itself carve-out
evidence (over-routing to a human is safe, under-routing is not), never a signal to fall through
to intent-recovery. The carve-out this skill matches against IS the manifest's
`riskCritical.surface` (the same surface `classifyRisk` reads), not a copy of it.

Rationale: retiring or rewiring a money-critical module is an operator-escalation-class
decision (ADR-0005). Ambiguity here is not a judgment call — it is a fail-closed route to a
human: ambiguity never resolves to deletion.

### 3. Recover the intent

- **`git log --follow`** the module in `$TARGET_WS`: who created it, in which cycle,
  alongside what feature. Read the commit messages of the introducing PR.
- Cross-reference the target's **`$TARGET_WS/.hydra/direction/`** (vision, priorities, outcomes) AND
  its own **`$TARGET_WS/CONTEXT.md`** (the
  domain angles and feature history live there, not in this playbook): is
  the feature this module belongs to a **current** priority, a **superseded** one, or absent?
- Search the **Target board** (`gh issue list --repo $TARGET_GH_REPO --search "<feature>" --state all`)
  across **open AND closed** issues for the feature: a **closed** issue that superseded / retired
  the feature is decisive evidence for RETIRE; an open `ready-for-agent` issue that needs this
  module is decisive evidence for WIRE. (Lexical search — REST-first, never `gh --json`/GraphQL.)
- Read the target's own ADR history (`$TARGET_WS/docs/adr/`) for a supersession decision that
  bears on this module — a feature area the target's own ADRs record as retired is strong
  RETIRE evidence.

### 4. Decide — exactly one of

All three exits are a Target board move plus, for WIRE/RETIRE, a body edit on `$TARGET_GH_REPO`. State moves go through the Target board move command and a non-zero exit is final (print the JSON line, STOP for this item, never fall back to a raw label write). Drop **both** `needs-triage` and `wire-or-retire` on a WIRE/RETIRE resolution
(the decision is made — the issue is now an actionable task, not a pending decision): body edit first, then the move to `ready-for-agent`, then the plain `--remove-label wire-or-retire` flag removal (a failure at any step leaves the item in the decision queue or at `ready-for-agent` with the new body, never at `ready-for-agent` with the stale ledger body).

- **(a) WIRE** — the intent is live (matches a current direction priority, or an
  obvious runtime seam exists to wire it into). **Rewrite the issue body** into a concrete wiring
  task: name the entry point / route / runner to wire the module into, state the acceptance
  criteria ("module is imported from a runtime entry point; the target's test + typecheck
  commands (`$TARGET_WS/.hydra/manifest.json`'s `verify.test` / `verify.typecheck`) pass; the
  wiring-status ledger does not list it"). Then:
  `gh issue edit $ANCHOR_NUM --repo $TARGET_GH_REPO --body-file <task>`, then `npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" $ANCHOR_NUM ready-for-agent --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"` (refused = STOP), then `gh issue edit $ANCHOR_NUM --repo $TARGET_GH_REPO --remove-label wire-or-retire`.
- **(b) RETIRE** — the intent is gone (superseded, dropped, experiment concluded).
  **Rewrite the issue body** into a retirement task using the **standard RETIRE-task body template**
  below (delete the module AND its test files, sweep orphaned imports, run
  the target's deadcode-baseline update, verify with the target's real test suite + typecheck,
  commit citing the scan). Then:
  `gh issue edit $ANCHOR_NUM --repo $TARGET_GH_REPO --body-file <task>`, then `npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" $ANCHOR_NUM ready-for-agent --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"` (refused = STOP), then `gh issue edit $ANCHOR_NUM --repo $TARGET_GH_REPO --remove-label wire-or-retire`.
- **(c) UNCLEAR** — the intent cannot be established either way. Relabel to **`ready-for-human`**
  (drop `needs-triage`; keep `wire-or-retire` so the operator sees the decision class):
  `npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" $ANCHOR_NUM ready-for-human --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"`,
  and STOP for this item. **Ambiguity never resolves to deletion** (fail closed).

## Standard RETIRE-task body template

When step 4(b) rewrites an item into a RETIRE task, use the template below verbatim as the
item's description (substituting the bracketed values). It is the **only sanctioned deletion
path** in the Target — it exists so `hydra-target-build` executes the deletion *safely*:
deleting a module without sweeping its now-orphaned imports leaves the build red, and verifying
against the wrong test script gives a false green. Both are documented Target failure modes the
template forecloses.

The template also encodes the two hard preconditions from this playbook: a RETIRE task is only
ever written for a module that **passed the carve-out** (step 2 — nothing matching
`prompt_args.risk_carveout` ever receives a RETIRE task; those route
`ready-for-human`), and only after the module was
**verified still dead** (step 1 — exists on the base branch, no runtime importer). Do not emit this
template for a module that failed either check.

```markdown
## RETIRE: delete `[<path under $TARGET_APP_DIR>]`

Verdict from `/hydra-wire-or-retire` ([ISO date]): the intent behind this module is gone
([one-line reason — cite the target's own ADR/vision history that superseded it]). Retire it.

### Preconditions (already checked by the resolver — do NOT re-decide)
- NOT a risk-carve-out path: the module does not match any entry in
  `prompt_args.risk_carveout` (the Target Manifest's `riskCritical.surface`).
  If your deletion would touch such a path, STOP and route ready-for-human — carve-out paths
  NEVER receive a RETIRE task.
- Verified still dead on the current base branch: the module exists and has no runtime importer
  (test-only importers do not count).

### Steps
1. **Delete the module AND its test file(s).** Remove `[<path>]` and every
   co-located test that exercises only it (e.g. `[<path>.test.ts]`,
   `[<path>.spec.ts]`). A test that also exercises surviving code stays — excise only the
   deleted module's cases from it.
2. **Sweep orphaned imports.** Deleting the module orphans every `import` of it. **Both `knip`
   and `tsc` miss these** — `knip` reports unused *exports/files*, not the dangling *import
   statements* left behind, and `tsc` with `noUnusedLocals` off does not flag a now-unused
   import. So sweep them by hand: `rg` the deleted module's import path across
   `$TARGET_APP_DIR`, remove each dead `import` line, and remove any symbol that was only used
   to call into the deleted module.
3. **Tighten the ratchet + regenerate the ledger.** Run the target's deadcode-baseline update
   command (per its own `docs/agents/domain.md` or `package.json` scripts). This tightens the
   baseline (it must end up strictly smaller — a retirement that does not shrink it did not
   actually remove dead code) AND regenerates the wiring-status ledger so this module leaves
   the wire-or-retire queue.
4. **Verify with the REAL suite + typecheck.** Run the target's manifest-declared `verify.test`
   and `verify.typecheck` commands (`$TARGET_WS/.hydra/manifest.json`) — read the manifest
   rather than assuming a script name: a `test` script can be a count-gate plus a handful of
   sentinels, and the manifest's declared command is the merge gate.
5. **Commit citing the scan.** The commit message MUST cite the
   deadcode scan that justified the deletion: the module path, the original scan date from this
   item's body ([ISO date]), and this RETIRE verdict. Example:
   `chore(deadcode): retire <path> — dead since <scan-date> scan, wire-or-retire RETIRE (item-<N>)`.

### Acceptance criteria
- [ ] `[<path>]` and its test file(s) are deleted — verified by:
      `git diff --name-only "origin/$TARGET_BASE_BRANCH"...HEAD` lists them under deletions.
- [ ] No orphaned imports remain — verified by: `rg "<deleted-import-path>" "$TARGET_APP_DIR"` returns no
      hits, and the manifest's `verify.typecheck` command exits 0.
- [ ] The deadcode baseline is strictly smaller and the wiring ledger is regenerated —
      verified by: the baseline diff shows a net reduction.
- [ ] The manifest's `verify.test` and `verify.typecheck` commands pass — verified by: both exit 0.
- [ ] Commit message cites the scan (module path + scan date).
```

**Why this is the only sanctioned deletion path.** Any path matching
`prompt_args.risk_carveout` **NEVER** receives a RETIRE
task — a deletion touching such a path is an operator-escalation-class decision (ADR-0005),
so those modules route `ready-for-human` at step 2 and this template is never emitted for them.
The template's precondition block re-states that carve-out so the follow-up
`hydra-target-build` dispatch fails closed if a deletion would stray into a carve-out path.

## The `gh`-write seam (ADR-0031)

The Target's tracker is the **GitHub-Issues board on `$TARGET_GH_REPO`**; all reads
and writes go through `gh` (REST-first, never `gh --json`/GraphQL on the hot path).

```bash
REPO="$TARGET_GH_REPO"

# Read the decision queue (open wire-or-retire + needs-triage issues) — REST:
gh api "repos/$REPO/issues?state=open&labels=wire-or-retire,needs-triage&per_page=100" \
  --jq '.[] | select(has("pull_request")|not) | "#\(.number)\t\(.title)"'

# Rewrite an issue's body + labels (WIRE or RETIRE task):
gh issue edit "$ANCHOR_NUM" --repo "$REPO" --body-file <task>
npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$ANCHOR_NUM" ready-for-agent --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"   # refused = STOP for this item
gh issue edit "$ANCHOR_NUM" --repo "$REPO" --remove-label wire-or-retire

# UNCLEAR → operator hand-off (keep wire-or-retire so the class is visible):
npx tsx "${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts" "$ANCHOR_NUM" ready-for-human --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"

# Stale (module wired/removed since the scan) → close as completed:
gh issue close "$ANCHOR_NUM" --repo "$REPO" --reason completed \
  --comment "Stale — module wired/removed since scan."
```

The only exits are a WIRE/RETIRE `ready-for-agent` task, a `ready-for-human` operator hand-off,
or a stale close.

## Report

```
hydra-wire-or-retire — Target ($TARGET_WS) — <ISO>
triage wire-or-retire items open: <N>
resolved this run (cap 2):
• #<N> <path-a> → RETIRE (<one-line reason>) → ready-for-agent
• #<N> <path-b> → WIRE (<one-line reason>) → ready-for-agent
skipped: #<N> <carve-out path>  → CARVE-OUT → ready-for-human
```

## Rules

- **Zero `AskUserQuestion`.** Non-interactive; decide from the evidence or route to a human.
- **At most 2 items per run.** The 24h cooldown + this cap keep the queue draining steadily
  rather than resolving a large batch in one under-examined pass.
- **Verify first.** A stale item (module already wired/removed) is closed as stale, not decided.
- **Risk / live-execution → ready-for-human, always.** The carve-out (`prompt_args.risk_carveout`,
  sourced from the Target Manifest's `riskCritical.surface`) is checked BEFORE intent
  recovery; missing/empty is itself carve-out evidence (fail closed).
- **Ambiguity never resolves to deletion.** UNCLEAR is
  `ready-for-human`, never a RETIRE task.
- **Never touch the Target working tree.** This skill reads and relabels/rewrites board issues
  via `gh`; the module change happens in the follow-up `ready-for-agent` task.
- **REST-first reads (ADR-0031 Decision 6).** Board reads use `gh api repos/...` / `gh issue list --search`, never `gh --json`/GraphQL.
- **One pass, then exit.**

## Manual smoke test

```bash
/hydra-wire-or-retire
```

Expected: reads the Target board (open `wire-or-retire` + `needs-triage` issues), resolves ≤2
into `ready-for-agent` WIRE/RETIRE tasks (or `ready-for-human` on UNCLEAR / carve-out), leaves
the rest for the next 24h tick, and reports the verdicts. A board with no open `wire-or-retire`
issues is a no-op (the `wire_or_retire_target_available` signal is false, so the autopilot never
dispatches this in the first place).
