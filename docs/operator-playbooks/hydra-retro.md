---
name: hydra-retro
description: Per-run retrospective for hydra-autopilot — consumes the retro bundle, deep-reads only the flagged transcripts, synthesises findings, drops speculative/duplicate ones via an adversarial self-check, then emits a tiered + capped set of improvement proposals (≤2 GitHub issues, ≤1 gated PR, artifact-only notes).
when_to_use: "When the user says 'retro', 'retrospective', 'analyze the last run', or autopilot wants to turn a completed run into conservative, recurrence-gated improvement proposals. Invoked as /hydra-retro [run_id] (default: latest completed run)."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*) Agent(*)
---

# Hydra Retro

Per-run retrospective for `hydra-autopilot`. Consumes the **retro bundle**
(issue #918), deep-reads **only the flagged transcripts**, synthesises
findings, runs an **adversarial self-check** to drop speculative/duplicate
findings, then emits a **tiered + capped** set of proposals. The pure
caps/dedup/recurrence-gate logic lives in
`scripts/ci/hydra-retro-emit.ts` (unit-tested in
`test/hydra-retro-emit.test.mts`) — this playbook orchestrates the
signals-first read, the synthesis, and the `gh`/git emit.

> **Safety:** `--audit` (dry-run) is the DEFAULT. The skill NEVER silently
> edits files — the only file-mutation path is a single gated PR, and it only
> runs under `--apply`. Without `--apply` the skill prints the emit plan and
> stops.

## 0. When the autopilot dispatches this (pre-check, issue #3871)

`retro_orch`'s daily trigger used to be a single signal: `retro_run_available`
(a COMPLETED run exists to analyse), enforced once/day by the 24h
`SIGNAL_COOLDOWNS["retro_orch"]`. That was too coarse — a completed run
existing does not mean it has anything worth drilling, and a clean run still
cost a full `/hydra-retro` dispatch (~115k tokens / 28 tool calls, observed on
the 2026-08-05 run `2bcba309`) just to discover the bundle's `reflections` /
`stuckSignals` / `recommendations` were all empty and no dispatch was flagged.

The Turn Snapshot now precomputes a second signal, `retro_run_drillable`, from
the SAME candidate run's retro bundle (`GET /autopilot/runs/:runId/retro`) —
`true` iff the fold in `src/autopilot/turn-snapshot/afk-frontier.ts` finds
drill material (it owns the rule, including which signals about the live run
`LIVE_RUN_SIGNAL_TYPES` in `src/autopilot/health-signals/common.ts` excludes) OR the bundle's run-level
`runFlagged` is true (issue #4584 — the fifth drill trigger). `runFlagged` is
computed by the pure TS selector `flagRunForDrill`
(`src/autopilot/retro-projections.ts`): `true` when the run terminated with
`term_reason` `crash` / `failure_backstop` or carries a `crash_detail` object
(`runFlagReason` names which). A crash-terminated run's dispatches are all
undrillable `run-crash` slots with an empty `cycleId`, so before #4584 it read
as clean and only the weekly override ever looked at it. The Turn Snapshot
reads the boolean and never re-derives it, so skill and pre-check cannot
drift; a bundle without the field reads as not-run-flagged. `decide.py`'s `retro_orch`
selector now dispatches only when **both** `retro_run_available` AND
`retro_run_drillable` are true — a clean run is skipped entirely, for the cost
of one extra HTTP GET instead of a full agent dispatch.

Two correctness backstops, both from 2026-08-19 operator grilling of the
original design:

- **A skipped (non-drillable) turn never stamps the cooldown.** If it did, and
  a *different* run completed an hour later carrying real findings,
  `retro_run_available` would track that newer run while the stale cooldown
  stamp suppressed it for the rest of the 24h window — by which time it is no
  longer the most-recent run and may never be retro'd. Skipping leaves
  `signal_last_fired.retro_orch` untouched.
- **A mandatory weekly override fires regardless of `retro_run_drillable`.**
  The entire savings rest on that predicate staying correct; if it silently
  breaks (a renamed bundle field, a flag that stops being set), "filed no
  findings" and "was never dispatched" look identical from outside, and
  nothing would surface the bug. `decide.py` forces a real dispatch at least
  once every 7 days (`RETRO_ORCH_WEEKLY_OVERRIDE_SEC`) no matter what
  `retro_run_drillable` says — ~115k/week against the ~800k/week the
  pre-check saves, and the only mechanism that turns a silent predicate bug
  into an observable one.

`retro_run_drillable` degrades to `true` (dispatch anyway) on ANY failure of
its own bundle fetch — a down orchestrator, a network error, an empty body, or
unparseable JSON — the OPPOSITE direction from `retro_run_available`
(which degrades to `false`, "nothing to retro"). A wasted dispatch is
recoverable; a silently dark retro loop is not.

None of this changes what happens once `/hydra-retro` actually runs — steps 1
through 9 below are unaffected. It only changes whether the autopilot
dispatches it at all on a given day.

## 1. Resolve the run id

`/hydra-retro [run_id]` — argument is optional. Parse via the pure helper so
`--audit` / `--apply` are honoured and dry-run is the default:

```bash
# parseArgs(args) → { apply, runId?, review? }  (exported by src/retro-inputs.ts; apply defaults to false; `--review` adds the section-10 pass)
```

If no `run_id` was given, default to the latest **completed** run:

```bash
RUN_ID=$(curl -sf http://localhost:4000/api/autopilot/runs/current | jq -r '.run_id // empty')
# If `current` is still in-flight, walk the index for the most recent
# status=ended run instead — never retro an in-flight run.
```

## 2. Fetch the retro bundle (signals-first)

The bundle is the read-only, never-throw join of the run's lifecycle data
(issue #918). Fetch it once:

```bash
BUNDLE=$(curl -sf "http://localhost:4000/api/autopilot/runs/${RUN_ID}/retro")
```

The bundle already carries the **flagged dispatches** signal — `dispatches[]`
plus the pure `flagDispatchesForDrill` selection (failed QA / stalled / churned
/ errored). The bundle's `reflections[]` are pre-bounded to the flagged subset.
Use those, the `stuckSignals` (`novelStuckSignals` / `priorRetro` mark those
the prior retro already recorded — context, not a fresh drill input), the `recommendations`, and the
`frictionPatterns` as the structured inputs; do NOT re-derive them.

If `bundle.errors[]` is non-empty, note the partial-ness in the artifact but
proceed — the bundle is intentionally partial-not-thrown.

The bundle also carries the **run-level drill flag** (issue #4584):
`runFlagged` + `runFlagReason`. It is additive — it never flips any
`dispatches[].flagged` (a `run-crash` dispatch with an empty `cycleId` stays
`undrillable`, per #1184). A `runFlagged` run with zero flagged dispatches is
still drill-worthy: its drill material is run-level, not transcripts (step 3).

**Clean bundle (issue #5406).** When the fetched bundle folds clean (the fold in
`src/autopilot/turn-snapshot/afk-frontier.ts` finds no drill material, with
`LIVE_RUN_SIGNAL_TYPES` in `src/autopilot/health-signals/common.ts` excluded) yet you were dispatched, read `observability.retro` from
`/tmp/hydra-autopilot-snapshot.json` and record its provenance block
in the artifact (or "weekly override" if that was the arm), so
a wasted dispatch names its own cause. A `fail-open-*` reason means the
snapshot's collector could not prove the bundle clean (a `retroBundle` degraded
marker is persisted alongside).

## 3. Deep-read ONLY the flagged transcripts

For each flagged dispatch (the ones the bundle flagged for drill), and ONLY
those, read the full transcript. The ONLY handle is `dispatches[].transcriptId`
(the bare agent hash, same value as `slot.task_id`); `cycleId` is the
cycle-record key, NOT a transcript handle — never pass it to the route. the flagged row's occupancy id fills the jq argument; an empty result is a transcript-less row:

```bash
TRANSCRIPT_ID=$(jq -r --arg oid "$OCCUPANCY_ID" '.dispatches[] | select(.flagged==true and .occupancyId==$oid) | .transcriptId // empty' <<<"$BUNDLE")
curl -sf "http://localhost:4000/api/dispatches/${TRANSCRIPT_ID}/transcript"
```

If the route 404s (`dispatch-not-found` — the registry row expired or was never
written), fall back to the on-disk JSONL:
`<projects-root>/<encoded-parent-cwd>/<parent-session>/subagents/agent-${TRANSCRIPT_ID}.jsonl`
(`~/.claude/projects/-home-gabe-hydra/<parent-session>/subagents/agent-${TRANSCRIPT_ID}.jsonl`).
A flagged row with `transcriptId: null` is transcript-less: record it as such
and drill from bundle signals only (not a 404 fallback). Do not let a 404
block the retro.

This is the cost bound: a clean run flags nothing and reads no transcripts. A
happy-path (merged, regression-free) dispatch is never drilled.

**Run-level drill (issue #4584).** When `bundle.runFlagged` is true (a
`crash` / `failure_backstop` run, or one carrying `crash_detail`) — typically
with ZERO flagged dispatches — drill `run.crash_detail` (`exit_code`,
`signal`, `log_tail`) plus the autopilot journal around the run's end instead
of transcripts; there are none to read for its undrillable `run-crash`
dispatches. Synthesise the crash cause (e.g. credit exhaustion, session
limit) as a finding like any other.

## 4. Synthesise findings

From the flagged transcripts + bundle signals, synthesise candidate findings.
Each finding is one of two kinds:

- **`code`** — a recurring code-level gotcha (a real bug or a brittle seam the
  run tripped on). Routed to a GitHub issue.
- **`prompt`** — a prompt-shaped fix: a skill-lesson edit, a CLAUDE.md /
  CONTEXT.md gotcha note. Routed to the single gated PR (only if it clears the
  recurrence + confidence gates).

Every finding MUST carry a stable, kebab-case **`cue`** matching the friction
store's grammar (so the same gotcha lines up across the friction patterns, the
seen-list, and the recurrence ledger), a one-line `title`, and a `confidence`
in `[0, 1]`.

## 5. Adversarial self-check (drop before emit)

Before ANY emit, adversarially challenge each finding and DROP it if:

- **Speculative** — not grounded in a transcript line, a stuck-signal, or a
  friction-pattern count. "Might be flaky" is not a finding.
- **Duplicate** — already covered by another surviving finding, OR already an
  open / recently-closed GitHub issue (live scan below), OR already in the
  persisted seen-list.

Live duplicate scan (the live half of the dedup contract):

```bash
gh issue list --repo gaberoo322/hydra --state open --json number,title \
  --jq '.[] | "\(.number): \(.title)"'
gh issue list --repo gaberoo322/hydra --state closed --json number,title,closedAt \
  --jq '[.[] | select(.closedAt > (now - 7*24*3600 | todate))] | .[] | "\(.number): \(.title)"'
```

Word-overlap > 50% with an existing title → drop (or comment on the existing
issue instead of filing a new one).

## 6. Bump recurrence, snapshot the ledgers

For every cue OBSERVED this run (whether or not it survives), bump its
cross-run recurrence count once, then snapshot both ledgers for the planner.
Write the observed cues as a JSON array to a temp file and run the ledger
subcommand; it bumps each cue once, in order, and prints the seen cues and the recurrence map:

    npx tsx scripts/retro/record-emit.ts ledger --cues-file "$CUES_FILE"

## 7. Plan the emit (pure, capped, gated)

Hand the surviving findings + the ledger snapshot to the pure planner. It caps
issues at **≤2**, the PR at **≤1**, dedups against the seen-list, and gates the
PR on recurrence ≥3 AND confidence ≥ floor:

```bash
# validateFindings(findings) → []  (hard-stop on any error)
# planEmit(findings, { seenCues: new Set(seenCues), recurrence })
#   → { issues[], pr|null, artifactOnly[], skipped[] }
```

`plan.issues` are the code gotchas to file; `plan.pr` (if non-null) is the
single prompt/doc fix to open as a gated PR; `plan.artifactOnly` + `skipped`
are recorded in the artifact, never emitted.

## 8. Emit (ONLY under --apply)

If `apply === false` (the default), PRINT the plan and STOP — no issues, no PR.

Under `--apply`:

- For each `plan.issues[]`, write the body to a temp file and run the script, which creates the issue, writes the first state through the lifecycle seam, then records the cue. A refusal exits 1 with the cue unrecorded: log it and never fall back to a direct label write. A refusal naming the `hitl-grill` lane means it is at the cap defined in `src/autopilot/turn-snapshot/board-saturation.ts` or unreadable: record the finding as held back; the cue stays unrecorded, so it returns.

      npx tsx scripts/retro/record-emit.ts issue --title "$TITLE" --body-file "$BODY_FILE" --cue "$CUE" --run-id "$RUN_ID"

- For `plan.pr` (if non-null): open a feature branch, apply the prompt/doc fix
  (skill lesson / CLAUDE.md / CONTEXT.md note), run `npm run typecheck:test`
  AND `npm test`, then `gh pr create` with `Tier:` populated from
  `GET /api/tier` and a `## Files in scope` mirror. Record the cue with
  `record-emit.ts pr --cue "$CUE" --run-id "$RUN_ID" --ref "$PR"`. This is the ONLY file-mutation path.

Caps mean at most 2 issues + 1 PR ever leave a single retro run.

## 9. Artifact (always)

Write the persisted retro artifact (issues filed, PR opened, artifact-only
notes, dropped findings + reasons, bundle errors). Under `--audit` this is the
sole output. The dashboard surface for the artifact is retro-4 (#921).

Always set `drilledStuckSignals` on the persisted artifact (issue #5029): the
`${type}:${severity}` key of EVERY entry in `bundle.stuckSignals` (not only the
novel ones): copy `bundle.stuckSignalKeys` verbatim (precomputed by the bundle
via `stuckSignalKey`, `src/autopilot/retro-projections.ts` — do not hand-compute)
— daily or weekly-override admitted, `--apply` or `--audit`. The next bundle
compares against it: `bundle.novelStuckSignals` is the subset the prior retro
had not already drilled, and `retro_run_drillable` reads that instead of
`stuckSignals` and skips signals about the live run (the fold in
`src/autopilot/turn-snapshot/afk-frontier.ts` owns that rule, with the live-run set
`LIVE_RUN_SIGNAL_TYPES` in `src/autopilot/health-signals/common.ts`), so a persistent
unchanged signal stops re-admitting the daily retro (the weekly override still
fires).

## 10. Review-findings mode (`--review`, issue #5271, ADR-0046 Decision 8)

Runs only when `parseArgs` returns `review: true` (the autopilot stamps
`prompt_args.review` on `retro_orch`; no new dispatch class). It is a second
pass over the QA review-findings store, independent of the run pass: when the
candidate run is not drillable, skip steps 2 through 9 and run this alone.
Without `--apply` print the plan and write the artifact only.

0. **Reconcile first, under `--apply` only** (`--dry-run` otherwise):
   `npx tsx scripts/qa/review-findings-reconcile.ts`. It is idempotent and
   defaults to the last 7 days. The weekly override always stamps
   `review: true`, so this runs at least weekly; it is the only feeder of the
   store until the route-time call sites land.
1. **Read** `curl -s http://localhost:4000/api/qa/review-retro` for
   `{due, candidates, arms, hotSpots, warnings}`. Arms and hot-spots come ONLY
   from `extractReviewFindingArms`; never restate its thresholds.
2. **Plan** with `planReviewEmit(arms, seen, closedAt, { rows, now })` from
   `src/qa/review-retro.ts`. `rows`: each `.row` from
   `readReviewFindingRows` in `src/redis/review-findings.ts`. `closedAt` maps each seen-entry `ref`,
   verbatim, to its `gh --json closedAt` value; omit open ones. The ladder is
   check, standard, fence; the rung is in the cue (`review:<rung>:<slug>`, the
   `REVIEW_CUE` grammar). Held slugs skip as `prior-emit-open` or
   `no-post-close-evidence`; re-record each `plan.recheck` entry with
   `record-emit.ts recheck --entries-file "$ENTRIES_FILE"` (the entries as JSON)
   so the due signal does not re-fire daily (next check in 7 days). Caps are independent of the run pass: at most **2** check issues
   (filed through § 8's create + first-state step; body names the arm, PRs, rounds and the proposed
   deterministic check) and **1** PR (a standard or fence rung).
3. **The PR.** A `standard` rung edits only `CODING_STANDARDS.md` (one new or
   edited rule with an `enforced-by:` line, plus any prunes below); a `fence`
   rung edits only a one-line fence in `CLAUDE.md`. Before `gh pr create`,
   `isReviewPrDiffAllowed(git diff --name-only origin/master)` MUST be true;
   otherwise open no PR and record the artifact note `review-pr-path-violation`.
   Run `npm run typecheck:test` AND `npm test` first. Never edit the QA
   playbook, `src/qa/fold.ts`, `src/qa/qa-verdict*.ts`,
   `src/qa/verdict-trailer.ts`, or `config/orchestrator/qa-rollout.json`.
4. **90-day prune** (standard-rung PR only): `pruneCandidates(reviewerRuleIds,
   rows, now)` lists `enforced-by: reviewer` rules no stored finding cites in
   the 90-day window. Drop any rule younger than 90 days by
   `git log --diff-filter=A` on its heading; the rest may be removed in the
   same PR. Never prune a rule with a check-path `enforced-by:`.
5. **Hot-spots** emit nothing on GitHub; `hydra-architecture-scan` reads them.
6. Record each emit with the rung cue, as in step 8.

### Target sub-pass

After the pass above, run the ladder again over the Target's findings. The two
never share arms, seen cues (`review:<rung>:target-<slug>`) or caps. Resolve
`$TARGET_GH_REPO` and `$TARGET_WS` with `scripts/target/print-target-facts.ts
--sh`, as `_fragments/target-seam-preamble.md` does; if that fails, note
`target-review: seam unresolved` in the artifact and skip this sub-pass only.

- **Reconcile** (`--dry-run` without `--apply`):
  `npx tsx scripts/qa/review-findings-reconcile.ts --repo "$TARGET_GH_REPO" --repo-root "$TARGET_WS" --origin target`.
- **Read** `curl -s 'http://localhost:4000/api/qa/review-retro?origin=target'`,
  then **plan** as above, passing `"target"` as the planner's last argument; read `closedAt` from `$TARGET_GH_REPO`.
- **Emit issues only**, on `$TARGET_GH_REPO`: one per `plan.issues` entry, plus
  one for a non-null `plan.pr` (a standard or fence rung) that quotes the exact
  rule text proposed for the Target root `CODING_STANDARDS.md`. Open no PR, run
  no prune, and edit neither orchestrator rule file from a Target arm.

      gh issue create --repo "$TARGET_GH_REPO" --label needs-triage --title "$TITLE" --body-file "$BODY_FILE"

- **Record** each created issue, and each `plan.recheck` entry, with
  `record-emit.ts recheck --entries-file "$ENTRIES_FILE"`; a new entry is
  `{cue, decision: "issue", runId, ref: <issue URL>, at}`.

## 11. Target sub-pass (run mode, once per active Target, ADR-0048 D8)

Runs after the run pass on a drillable run or a weekly override, never on a
review-only dispatch. It is the Target analogue of the run pass, folded in from
the retired Target retro skill: one loop over every `active` registry Target,
each with its own cap and its own seen cues. List the Targets with
`npx tsx scripts/retro/record-emit.ts targets` (prints `{ok, targets: [{id, repo}]}`;
exit 1 means the registry is unreadable, so note `target-pass: registry
unreadable` in the artifact and skip this section). Never loop a hand-written
list.

For each Target (its `id` is the `--target` value, its `repo` the board):

1. **Read the Target's signals.** The failure ledger is the Target repo's
   `reframe`-labelled issues since the run start, read over REST
   (`gh api -X GET repos/<repo>/issues -f labels=reframe -f state=all -f since=<run start>`),
   never `gh --json`. The friction input is the Target's own `<skill>@<id>`
   stores (`frictionStoreName`, `src/pattern-memory/friction-pattern.ts`). Deep-read
   only the failed or reframed Target dispatches' transcripts, as the transcript
   drill does.
2. **Synthesise and self-check** as the run pass does. Every finding is kind
   `code` (a Target pass opens no PR) and carries a kebab-case cue.
3. **Route each survivor by where its fix lands.** A **Target quirk** (the fix is
   in the Target repo's agent-loaded docs or code) becomes a `needs-triage` issue
   on the Target's repo. A **builder lesson** (the fix is in Hydra) becomes a
   Hydra-repo issue carrying `from-target:<id>`. Recurrence across Targets is the
   promotion signal below, never the classifier.
4. **Plan** with `planEmit` over this Target's own ledger, which prints the
   Target's seen cues as bare kebab cues:
   `npx tsx scripts/retro/record-emit.ts ledger --cues-file <cues.json> --target <id>`
   (exit 1 means the ledger failed: skip this Target). The cap is `planEmit`'s own,
   applied per Target and shared by both destinations.
5. **Emit (only under `--apply`).** One `record-emit.ts issue` call per
   `plan.issues` entry, with `--title`, `--body-file`, `--cue`, `--run-id` and
   `--target <id>`; add `--quirk` for a Target quirk. It records
   `target:<id>:<cue>` only after the filing succeeded; exit 1 leaves the cue
   unrecorded, so log it and never write a label directly.

Quirk text lives in the Target repo's agent-loaded docs, filed as that Target's
normal board issue or PR. Hydra keeps only the counting ledger; no lesson text is
stored in Redis.

## 12. Cross-Target promotion check (every invocation)

Runs last on every `hydra-retro` invocation: a drillable run, the weekly
override, or a review-only dispatch. A canonical cue past its promotion
threshold on at least two distinct Targets is builder evidence; the check files
one Hydra-repo `needs-triage` issue citing both Targets. Planning is
`planCrossTargetPromotion` (`src/pattern-memory/cross-target-promotion.ts`);
two differently worded cues merge only through the cue alias table, never by
judgement here.

Run `npx tsx scripts/retro/record-emit.ts promote --run-id <run id>`, adding
`--dry-run` unless `--apply` was given. It prints one JSON line (`candidates`,
`promoted`, `skipped`) to record in the artifact. Exit 0 is ok, 1 a refused
filing or failed ledger read (the cue stays unrecorded and is retried next run),
2 usage.

## Summary output

```
[hydra-retro] run <RUN_ID> (apply=<bool>). Flagged <N>/<M> dispatches, drilled <N> transcripts.
  Findings: <C> code, <P> prompt (after adversarial drop of <D>).
  Emitted: <I> issues (cap 2), <pr|none> PR (cap 1, recurrence-gated ≥3).
  Artifact-only: <A>. Deduped (seen-list/live): <S>.
  Target sub-pass: <T> Targets, <TI> issues. Promotion: <PC> candidates, <PI> filed.
```

## Domain context
- `~/hydra/CONTEXT.md` — canonical vocabulary
- `~/hydra/docs/adr/` — don't contradict existing ADRs
- `src/autopilot/retro-bundle.ts` — the bundle shape this skill consumes (#918)
- `scripts/ci/hydra-retro-emit.ts` — the pure caps/dedup/recurrence logic
- `src/redis/retro-seen.ts` — the seen-list + recurrence + cross-Target promotion ledger Redis seam
- `src/pattern-memory/cross-target-promotion.ts` — the pure promotion planner (§ 12)
- `src/redis/retro-artifacts.ts` — the persisted per-run retro-artifact Redis seam

@include _fragments/slot-lifecycle-hook.md
