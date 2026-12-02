---
name: hydra-autopilot
description: Event-driven autonomous decision loop that orchestrates all Hydra work in one Claude Code session via decide.py, executing typed action plans unattended for hours per run.
when_to_use: "When the operator says 'autopilot' or 'autonomous mode', or a scheduled launch fires."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*) Agent(*)
disable-model-invocation: true
reference_files: [_fragments/hydra-autopilot-class-wiring.md, _fragments/hydra-autopilot-phase6-ops.md, _fragments/hydra-autopilot-ops-reference.md, _fragments/hydra-autopilot-dispatch-reference.md, _fragments/hydra-autopilot-operator-guide.md]
---

# Hydra Autopilot

HYDRA_AUTOPILOT_PLAYBOOK_SCHEMA: 2

Event-driven autonomous decision loop. The model is a thin Agent-tool-caller;
the policy lives in `scripts/autopilot/decide.py` (the **L2 decision brain**).

> **Schema-version handshake (issue #434).** The grep-able marker above
> (`HYDRA_AUTOPILOT_PLAYBOOK_SCHEMA: 2`) must match the
> `limits.schema_version` value seeded by `bootstrap.sh` from the Run Ledger
> (`scripts/autopilot/run_ledger.py`, issue #5072). Phase 0 below
> verifies this and aborts on mismatch. Bumping the schema requires
> editing both this marker AND `SCHEMA_VERSION` (the `limits.schema_version`
> default) in `scripts/autopilot/run_ledger.py` in the same commit, then running
> `scripts/sync-skills.sh` so the installed skill mirror is refreshed.
>
> **Carry-forward (issue #5073).** `bootstrap.sh` seeds `state.json` via
> `run_ledger.py seed --carry-from <prior state> --mirror`; the ledger's single
> `carry_forward()` decides what survives a Pace Gate relaunch. The carried
> `signal_last_fired` set is derived from `classes.json` (`cooldownSeconds` >
> the 900s Pace Gate interval, minus the re-armed `discover_target`, plus the
> `research_target` re-fire stamp) — adding a long-cooldown signal class needs no
> bootstrap edit. Redis continuity (host reboot) is the ledger's second adapter.
>
> **One parser, one writer (issue #5075).** `run_ledger.py` is the only file under
> `scripts/autopilot/` that parses or writes `state.json`: Python callers use
> `load` / `read_prior` / `persist`, bash callers use `run_ledger.py get|project`
> (`--prior` for a possibly-dead run's document). A slot record is the declared
> `SLOT_FIELDS` shape (`run_ledger.py slot-fields`).

**Authoritative references — read these instead of this playbook when you
need to know what the autopilot will do:**

- Decision logic: `scripts/autopilot/decide.py` (the `decide()` function and
  its docstring own the policy)
- Merge policy: `decide.py:should_auto_merge.__doc__`
- Failure self-heal table: `scripts/autopilot/self_heal.py` docstring
- Runtime invariants: `scripts/autopilot/assert_invariants.py` (IDs and their meaning: the `assert_invariants.py` module docstring)
- Architecture rationale: [ADR-0007](../adr/0007-decision-brain-orchestration.md)

**On-demand files (siblings of this SKILL.md).** None is needed to run an
ordinary turn. Read the one a trigger names, when it fires — and read the
section, not the whole file:

| File | Read it when |
|---|---|
| `hydra-autopilot-dispatch-reference.md` | the first dispatch of a class this session (its protocol section); any `wayfinder_orch` dispatch; a `fable`-routed dispatch dies instantly; a question about resume queueing, the `qa_target` hold, the isolation verdicts, or why a preamble block is worded as it is |
| `hydra-autopilot-class-wiring.md` | a class's cooldown, saturation guard, scope or cadence is in question |
| `hydra-autopilot-phase6-ops.md` | the cycle-record write, the register handoff on auto-merge, the token-surrogate write |
| `hydra-autopilot-ops-reference.md` | troubleshooting, termination and baton-pass detail, the slot-event schema |
| `hydra-autopilot-operator-guide.md` | operator-facing material: invocation, Pace Gate scheduling, the stop levers, inspecting a run, the quota budget |

## Loop

Each tick:

1. **Wake** on TaskNotification, Monitor board-change, or a 15-min heartbeat.
2. **Events** — write `events.json` (default `/tmp/hydra-autopilot-events.json`): a JSON **list** of typed events (`{"type": "completion" | "qa-verdict" | "signal", ...}`); `[]` — or no file at all — when there are none. Build every `qa-verdict` event with `bash scripts/autopilot/qa-verdict-event.sh <PR> <TIER>` (see "Building `qa-verdict` events" below). Every `completion` event carries the harness notification's usage fields verbatim (`total_tokens`, `tool_uses`, `duration_ms`) plus `notice` (the first line of the result) - transcription only; `decide.py` reads them (#5323). Raw `hydra:autopilot:slot-events` rows (`{"id", "fields": {"event": ...}}` — what the Turn Snapshot carries as its `slot_events` blob) belong on `state.slot_events`, not on the events lane; `turn.sh` puts them there.
3. **Turn** — `bash scripts/autopilot/turn.sh events.json` (issue #4831) — Phases 1–4 as ONE command: the JSON Turn Snapshot (ADR-0043, #4934: `turn-snapshot.ts` runs every collector in one process and validates the document on emit, degrading an invalid field to its conservative value with a marker; cursor from `state.slot_events_last_id`) → `turn_snapshot.py apply` (stores it on `state.turn_snapshot` — the only form `decide.py` reads, through `scripts/autopilot/turn_snapshot.py` — and copies the verbatim blobs `usage_eligibility`, `emergency_brake`, `target_risk_surface`, `class_stats`, `candidate_exclusions`, `slot_events` + `slot_events_last_id` onto state; the document is stored as emitted — the TS emitter is its only validator (#5083); an emit that failed is replaced by `turn-snapshot.ts --all-degraded`, the **all-degraded snapshot** — nothing available, every producer cap saturated, `health_fail` raised — and when node cannot run even that, or the document is unreadable, by a marker document with no signals that reads the same way — so the turn still plans, conservatively) → `decide.py decide state.json candidates.json events.json` → `plan.json` (default `/tmp/hydra-autopilot-plan.json`) → `assert_invariants.py plan.json state.json`. It prints one plan summary line (`turn`, `actions` without the sentinel, `reasons`) and one usage line; read those, never re-run the pieces by hand. **Exit 0 = execute the plan. Any other exit = do NOT execute**: 1 means the invariants rejected the plan, 2 means a phase could not run (no state — bootstrap first; the snapshot could not be applied to state), anything else is `decide.py`'s own exit (its stderr tail is echoed). Never hand-edit `state.turn_snapshot`; a missing `candidates.json` is created as `{"candidates": []}` (ADR-0031). `decide.py`'s CLI bumps `state.turn` by one and persists it atomically BEFORE calling `decide()` — the bump is a `main()` side-effect; `decide()` itself stays pure. **Events-shape contract (issue #4213):** `decide()` normalises the events argument once, at its top, before any rule reads it — a bare list and the `{"events": [...], "last_id": ...}` wrapper are equivalent (the wrapper is unwrapped by the same helper the `state.slot_events` lane uses); non-dict entries are dropped with `events-entry-skipped:<n>`; raw stream rows that land on the events lane are re-homed onto `state.slot_events` (dedup by `id`, reason `events-stream-entries-rehomed:<n>`) so the one `subagent_stop` projection frees the slot either way; an unreadable or unparseable `events.json` logs one stderr line and yields a plan carrying `events-malformed-ignored` — never a traceback, never a lost plan. The turn is still consumed (the bump stays before `decide()`, per #1769). `state.json` / `candidates.json` keep failing hard.
4. **Read the summary.** The plan is at `plan.json`; the two summary lines are the whole of what step 5 needs (action `type`/`slot`/`skill`/`intent` — a bespoke slot's Dispatch Intent — or `prompt_args` — a signal class's argument bag — plus `isolation`/`worktreeBranch` per dispatch). Open `plan.json` only for a field the summary does not carry (`dispatchSentinel`).
5. **Execute** each action in the plan via the right tool (table below).
5a. **`python3 scripts/autopilot/heartbeat.py --last-action=<type>`** — write the per-turn heartbeat line. `<type>` is the `type` of the LAST action executed in step 5 (or `wait` / `(none)` if the plan was a no-op). MUST run on every iteration, even when the plan only contained a `wait` — file mtime is the operator's liveness signal (issue #435). `turn.sh` back-fills the PRIOR turn's row at the start of the next turn (idempotent; such rows carry `heartbeat-backfilled-by-turn.sh`), so a skipped 5a costs timing fidelity, not the row; bootstrap's heartbeat makes no turn POST (#5488).
6. **Re-enter step 1.** No inline reasoning between steps.

> **`state.turn` is owned by the decide.py CLI (issue #1769).** One bump per
> `decide` invocation, persisted atomically before `decide()` runs, so the
> plan's `turn` stamp equals the persisted state.json `turn` by construction
> and the heartbeat's strict plan-freshness equality (#1732/#1735) always
> holds. The session MUST NOT write `turn` — neither an explicit increment
> nor a whole-file rewrite of state.json from a stale snapshot (run 69442b4c
> hit a session-improvised increment racing the heartbeat, which zeroed
> turns 2–9's action ledgers run-wide). Session-side state updates (slots,
> dispatches, tokens, signals) are targeted field edits only. A violation
> surfaces loudly as a `plan-stale-skipped: ... exact off-by-one ...` reason
> in the turn record.

### Building `qa-verdict` events (issues #4737, #4738)

`bash scripts/autopilot/qa-verdict-event.sh <PR> <TIER>` prints one event
(issue #4831); the session appends it to `events.json` in step 2, one per PR
whose latest `QA-Verdict:` trailer it acts on: right after a `qa_orch` reap.
A PR still waiting on CI is NOT tracked in session memory: the Turn Snapshot's
`orch_qa_verdict_recheck` signal (issue #5052) re-runs this same script on
every turn for each open, non-draft, unarmed PR whose required checks are
settled green, and `decide.py` feeds the entries through the same sweep. A
session event for a PR wins over its recheck entry. `<TIER>` is the PR
body's `Tier:` line. **Every field comes from the QA merge guard and the shared
required-check helpers, never from memory or a hand-parsed comment** — the
script is the recipe below, verbatim (its `ci-state` / `qa-verdict-event`
blocks are pinned to this fence by `test/autopilot-turn-runner.test.mts`, and
required-check state comes from the `qa-verdict` CLI's `checks` phase, #5080). The
recipe stays here as the documented contract; do not re-type it by hand:

```bash
# $PR = the PR number; $TIER = its tier (the PR body's `Tier:` line).
# Guard exit: 0 allowed, 1 denied, 2 bad args. The JSON is on stdout for 0/1.
GUARD_JSON=$(node --experimental-strip-types scripts/ci/qa-merge-guard.ts --pr "$PR" --repo gaberoo322/hydra)
GUARD_JSON=${GUARD_JSON:-null}
# Required-check state via the qa-verdict CLI's `checks` phase (issue #5080)
# — the same fetch+fold hydra-qa's verdict uses (step 5), now one engine call.
# A failed or degraded read (checks null, or required contexts / rollup
# unreadable) yields CI_JSON=null, and the event's verdict holds PENDING
# (fail-closed).
# >>> ci-state
_OUT=$(printf '{"pr":%s}' "$PR" | node --no-warnings --experimental-strip-types scripts/ci/qa-verdict.ts checks) || _OUT=""
CI_JSON=$(printf '%s' "$_OUT" | jq -c 'if .checks == null or ((.degraded // []) | length) > 0 then null else {red, requiredPending} end' 2>/dev/null)
[ -n "$CI_JSON" ] || CI_JSON=null
# <<< ci-state
# >>> qa-verdict-event
jq -nc --argjson pr "$PR" --argjson tier "$TIER" --argjson guard "$GUARD_JSON" --argjson ci "$CI_JSON" '
  ($guard.verdict // "") as $v
  | {type: "qa-verdict", pr_number: $pr, tier: $tier,
     verdict: (if ($v | startswith("FAIL")) then "FAIL"
               elif ($v == "PASS" or $v == "PASS-pending-CI") and $ci != null then
                 (if ($ci.red | length) > 0 then "FAIL"
                  elif $ci.requiredPending > 0 then "PENDING"
                  else "PASS" end)
               else "PENDING" end),
     verdict_sha: ($guard.verdictSha // "unknown"), head_sha: ($guard.headSha // ""),
     verdict_at_head: ($guard.verdictAtHead // false)}'
# <<< qa-verdict-event
```

- **`verdict`:** a `PASS` or `PASS-pending-CI` trailer becomes `"PASS"` once
  every required check is green, `"PENDING"` while one is still pending, and
  `"FAIL"` if one went red. QA never re-runs to promote `PASS-pending-CI`, so
  the Turn Snapshot's per-turn recheck (`reasons`: `qa-recheck:#N`) is what
  lands those PRs, even in a later run. A `FAIL*` trailer
  is always `"FAIL"`. An unreadable guard or CI read is `"PENDING"` (fail
  closed).
- **`verdict_sha` / `head_sha` / `verdict_at_head`** are the guard's
  `verdictSha` / `headSha` / `verdictAtHead`. `verdict_at_head` is the ONE
  computation of "the latest trailer's sha binds the head" (TS
  `qaVerdictShaMatches`, `src/qa/verdict-trailer.ts`); `decide.py` reads it and
  never re-derives the sha-prefix rule. A stale PASS keeps its mismatched SHAs
  and `verdict_at_head: false`, so it holds visibly as `hold:#N:stale-verdict`.
  An event WITHOUT the three fields gets only the QA-verdict-PASS auto-merge check; an
  event with the SHAs but no `verdict_at_head` is treated as stale (fail
  closed), so never omit them.

## Class taxonomy (7 pipeline slots + 15 signal classes)

The class table is DATA, not prose (issue #4592). Every row — class, skill,
stage, model, ticket-type routing, cooldown, scope — lives in
`scripts/autopilot/classes.json`; `decide.py` and `src/taxonomy/classes.ts`
parse the same columns and both fail loud on a malformed row, so a drifted
edit cannot pass its loader test. To READ the table, do not re-derive it from
any playbook prose:

- **Rendered:** `/docs/cat/classes` on the dashboard — generated by
  `scripts/docs/inventories/classes.ts` into `docs/generated/classes.json`
  (`npm run docs:inventories` after an edit; the drift test pins it), grouped
  by lifecycle stage, every class linked to its skill view.
- **Rationale:** each row's `notes` column carries the per-class rationale
  (issue refs and protocol pointers); the model reasoning is in the dispatch
  reference's Model routing rationale.

The one structural fact the table cannot carry — which classes are pipeline
slots vs signal classes — is the section title above and the slot semantics
below. Pipeline slots: `dev_orch` (implement), `qa_orch` (review),
`research_orch`, `dev_target`, `qa_target`, `research_target`,
`experiment_target` (drives the Target's experiment loop, see below),
`design_concept_orch` (spec); everything else is a signal class.

> **One-lineage stage bindings (ADR-0030 Decision 2; ADR-0035 supersedes the spec-stage base).** The three code-writing pipeline stages compose against the *same* vendored upstream Pocock skills the operator runs interactively (lineage home `docs/operator-playbooks/_vendor/`, ADR-0030 Decision 4 / Option C): the **implement** stage (`dev_orch` → `hydra-dev`) rides `_vendor/implement.md`, the **review** stage (`qa_orch` → `hydra-qa`) rides `_vendor/code-review.md`, and the **spec** stage (`design_concept_orch` → `hydra-grill`) composes on NO upstream base. The `decide.py` `make_dispatch` string literals (`hydra-dev` / `hydra-qa` / `hydra-grill`) **stay live and unchanged** — they are the class rows that *select* these composed stages, not a second inline copy of the pattern. The grill-before-build sequencing (the #628 gate; post-#3711 `dev_orch` yields **per-anchor** rather than board-wide — see the Signal wiring table) is a documentation/lineage rebind here, **not** a change to that `decide.py` gate.

Every other class is a **signal class** — same rows in the same file, with the
cooldown / saturation-guard / scope wiring carried by each row's `notes`
column and the sibling wiring doc (CONTEXT POINTER below). `wayfinder_orch`'s
ticket-type → skill routing is resolved by `decide.py` (step 7) from its Dispatch
Intent — see its dispatch section.

> **CONTEXT POINTER:** the class → skill table, with each class's cadence, caps and dispatch notes (the `notes` column), lives in `scripts/autopilot/classes.json` (rendered: `docs/generated/classes.json`). Read a class's row there the first time you dispatch that class in a session. The two dispatch-time overrides (`wayfinder_orch`, `qa_target`) are in THIS file, below.

> **CONTEXT POINTER:** per-class wiring details (cooldowns, saturation guards, scope, cadence) for `scout_orch`, `dev_target` cost-cap backstop, `architecture_orch`, `retro_orch`, `cleanup_orch`, and `design_concept_orch` live in `hydra-autopilot-class-wiring.md` (sibling of this SKILL.md). The authoritative source for dispatch policy is `decide.py`.

Pipeline slots: at most one subagent per slot in flight. Signal classes
track only their last-fired timestamp under `signal_last_fired` — no
slot semantics, just cooldowns. The scope filter (`limits.scope`) is an
**exclusion mask** (`orch-only` / `target-only` / `all`); `health` is
the only scope-agnostic class. See `decide.py:scope_excluded()`.

**Zero-yield back-off ladder (issue #4999).** A class whose only trigger is
an idle board (`discover_target` on `target_backfill_idle`) can re-fire
forever while its dispatches file nothing — the board stays idle, the signal
stays true, and the always-on per-run re-arm defeats the class cooldown
across pace-gate relaunches (measured: ~73k tokens every 30 min, 0 filed).
`decide.py` keeps a per-class ladder in `state.zero_yield_backoff.<class> =
{streak, last_fired}`: streak 0-2 → base behaviour, 3-5 consecutive zero-yield
fires → 4h between fires, 6+ → 24h (equal to `BACKFILL_STARVATION_FLOOR_SEC`,
so the class is never fully dark). The streak increments only on a real
dispatch (plan-time stamp), resets only on POSITIVE non-idle evidence
(`needs_triage_target` /
`target_board_work_available` — a degraded board read HOLDS the ladder, and a pass
that files something resets it on the next snapshot with no output parsing),
and survives relaunches via the Run Ledger's file-only carry-forward
(`run_ledger.carry_forward`). Suppressed turns surface as their own
`dispatch_decision` cooldown reason (`zero-yield back-off (#4999): streak=N,
Ns remaining`) plus a `plan.debug.<class>_backoff` payload. `discover_target`
and `cleanup_target` (#5051; same idle signal and reset set, the 1h cooldown
still ANDs with the ladder) are enrolled (`ZERO_YIELD_BACKOFF_CLASSES` —
enrolling a sibling is a new table row + a read branch or membership in an
existing one). `research_target` is
deliberately not enrolled: its own 6h re-fire is within budget. `decide.py` is authoritative.

## `experiment_target` (issue #5829)

A Target-scope **pipeline slot** (single-flight, `self` isolation, skill
`hydra-target-experiment`) that drives the Target's experiment loop one step per
dispatch. It holds no Target domain knowledge and no budget number (ADR-0013):
the Turn Snapshot's `target-experiment` collector reads the Target's
`GET /api/experiment-loop/status` (version 1: `paused`, `nextSteps`,
`escalations`, `runbook`) and emits two signals, both false when that read fails
or is not version 1 (fail closed):

- `experiment_target_due`: false while the Target reports the loop paused or lists
  no next step, and while the class's own PR (head branch ending
  `-experiment_target`) is open and not red; true when that PR is red (fix forward
  first) or a step is due. The slot dispatches `TargetExperimentDue(mode="step")`.
- `experiment_target_escalation_drift`: the Target's reported escalation keys and
  the open Target issues labelled `ready-for-human` + `experiment-loop` (body marker
  `<!-- hydra-experiment-escalation key=<key> -->`) disagree in either direction.
  With nothing due (including paused) the slot dispatches `mode="escalate"`, which
  only runs `scripts/target/experiment-escalations.ts reconcile`. Those issues
  reach the operator through `/hydra-review`'s existing `ready-for-human` lane.

Priority sits right after `dev_target` (behind `qa_orch` / `qa_target` /
`dev_target`); the re-fire guard is `PIPELINE_REFIRE_SEC["experiment_target"]` =
30 min (env `HYDRA_EXPERIMENT_TARGET_REFIRE_SEC`), a back-to-back guard only,
because the Target's own budget is the real bound. The 2-in-flight cap limits
*starting* a Hypothesis, never advancing one: the Target simply lists no start
step at the cap. The class is shed with `research_target` at the 60% 5h tier and
never admits anything to paper.

## Action-to-tool table

| Action type | Tool the model invokes |
|---|---|
| `dispatch` | **Render first: `python3 scripts/autopilot/render-dispatch.py <slot> [--notes-file <md>]` (issue #4833)** — it prints `{skill, model, isolation, description, prompt}`; pass those four fields straight to `Agent(run_in_background=True, isolation=<isolation or omitted>, model=<model or omitted>, description=<description>, prompt=<prompt>)`, then stamp the slot (below). **Dispatch order (ADR-0047 D4, #5418): render → `python3 scripts/autopilot/stamp-slot.py claim <slot>` → (exit 0 only) `Agent(...)` → `stamp-slot.py <slot> <agentId> <model>`**; `claim` opens the dispatcher's lifecycle claim for a pinned dev-role dispatch (it skips, exit 0, unpinned / Target / non-dev / signal slots), and on exit 1 (`claim-held`, `parked:*`, `advance-refused`, `redis-failed`) you spawn no Agent, stamp no slot, journal `run_ledger.py parent-exception … unrouted-refusal --detail <code>`, and continue with the rest of the plan; exit 2 (unreadable state/plan, usage) is a script-error: spawn no Agent, stamp nothing, journal it the same way with `--detail script-error`. If the `Agent(...)` call itself fails AFTER a successful claim, nothing stamps the slot so reap can never release it: run `npx tsx scripts/lifecycle.ts release --dispatch <action.worktreeBranch> --outcome released --actor autopilot` yourself (otherwise the next turn's claim hits `claim-held` until the 2h stale arm). The renderer reads the preamble fences in THIS file and the `model` column of `scripts/autopilot/classes.json` at render time and applies every rule in the rest of this row — sentinel, guard variant by `action.isolation`, the class's forbidden-ending block, the `CYCLE_ID` / `TARGET_WT_BASE` line, the mandatory sentences each bespoke slot's Dispatch Intent selects (pinned anchor, resume, forward-fix contract, `pr_ref`, wayfinder claim + resolution protocol), the `escalate_model` hint and the Fable pre-resolution. Put what only the session knows (lane heads, SHAs, warnings) in the notes file; never re-type a preamble block. A PreToolUse guard (`scripts/claude-hooks/agent-dispatch-prompt-guard.sh`, issue #5143) denies an unattended parent's `Agent` call whose prompt is (or starts with) a bare `PLACEHOLDER` / unexpanded `$(`, or has no `## Task` heading, or an empty / placeholder-only `## Task` section; on that deny, re-run the renderer and pass its `prompt` verbatim. The rest of this row documents what the renderer produces: `Agent(run_in_background=True, isolation="worktree", model=<resolved>, ...)` — **resolve `<model>` from the action's `slot` (the dispatch class) via the `model` column of `scripts/autopilot/classes.json` and pass it to the `Agent` call** (issue #1093). A class whose `model` is `inherit` → omit `model`, inheriting the parent session. `decide.py` stays pure: it emits no model field; the model lever is that classes.json column, keyed off the `slot`/class the action already carries. **Then stamp the slot — `python3 scripts/autopilot/stamp-slot.py <slot> <agentId> <model>` (issue #4831)**, where `<agentId>` is the bare hash the `Agent` tool returned (`reap.py` keys the completion on it) and `<model>` is the alias actually passed (`inherit` when omitted). It reads everything else off the plan action for that `slot` (`skill`, `worktreeBranch`, `isolation`, the intent's anchor, `prompt_args.attempt`) and writes `state.slots.<slot>` = `{skill, task_id, started, started_epoch, branch, worktreeBranch, dispatch_id, model, turn, attempt, isolation, anchor?}` (a signal class: `signal_last_fired[<slot>]` only), bumps `dispatches`, and appends the run-log line through `dispatch.sh log`. Never hand-write a slot: a hand stamp that omitted `branch`/`anchor` is why `reap.py` carries a Redis recovery fallback. The action carries `worktreeBranch` (stamped by `decide.py:_synthesize_worktree_branch`; issue #527) so the dashboard's slice-4 "Watch stream" cross-link can scope `/agents/stream?agent=<branch>`. The action ALSO carries `dispatchSentinel` (issue #692) — a hidden HTML comment of the form `<!-- hydra-dispatch v1 skill=… dispatchId=… runId=… -->`. **Prepend `action.dispatchSentinel` verbatim, on its own line, to the FIRST user message of the Agent prompt** (before the worktree-guard preamble). The project-scoped `SessionStart` hook (`scripts/hooks/session-start-capture.sh`, registered in `~/hydra/.claude/settings.json`) scrapes that sentinel from the session transcript and registers the subagent session into `hydra:dispatches:subagent:*` so every live session is recoverable to `(skill, dispatchId, runId, startedAt)`. When `decide.py` does not emit `dispatchSentinel` (a dispatch with no `skill`), skip the prepend — the session simply won't auto-register. **Isolation is read from `action.isolation` (issues #3889, #4476):** `decide.py` stamps `isolation` (`"worktree"` | `"self"`) on every dispatch action from its `TARGET_ISOLATION` policy. Pass `isolation="worktree"` iff `action.isolation == "worktree"`; OMIT it iff `action.isolation == "self"`; an action lacking the field → `"worktree"` (fail-safe). A `self` class is a Target-scope class whose playbook mutates the Target tree: the harness's worktree isolation only covers the orchestrator repo (`~/hydra`), and because the Target workspace (`$TARGET_WS`) is a sibling repo, a pinned session is refused every git mutation against it (#3889: Step 0.6's `worktree add` failed 2/2). A `self` class isolates itself in a Target worktree nested under `$TARGET_APP_DIR/.worktrees/` (issue #4177 — relocated off `/dev/shm` to eliminate the reach-back node_modules symlink hazard, #4175), and the installed `worktree-write-fence.sh` PreToolUse hook provides the ghost-write protection `isolation="worktree"` plays for the harness-isolated classes. The per-class verdict table lives in the self-isolated-class carve-out below. The preamble follows the same split (issues #4178, #4476): for a `self` dispatch prepend the **self-isolation variant** of the worktree-guard preamble (`_fragments/target-self-isolation-preamble.md`, see the Worktree-guard preamble section) — NOT the default block, whose `cwd == /home/gabe/hydra → ABORT` line false-aborts a dispatch whose expected launch cwd is exactly that. `dev_target` ALSO carries its OWN dev_target forbidden-ending preamble variant (issue #4196): append that variant (see the Worktree-guard preamble section) immediately after the self-isolation worktree-guard block — never the `dev_orch` block, which bans the Agent tool outright and would contradict `hydra-target-build`'s own delegated-mode contract. **`qa_orch` exception:** append the `qa_orch` forbidden-ending preamble variant (issue #4272; see the Worktree-guard preamble section) instead of the `dev_orch` block — it prohibits the same end-turn-on-a-child hazard but, unlike `dev_orch`'s flat ban, permits the blocking (`run_in_background: false`) reviewer spawns `hydra-qa` step 7's fan-out requires. |
| `auto-merge` | `Bash` → `node --experimental-strip-types scripts/ci/qa-merge.ts --pr N --repo gaberoo322/hydra` (the merge effector: runs the QA merge guard, then merges or arms); on a non-zero exit skip and log its `reason` (never override). On exit 0, a SINGLE `POST /api/holdback/pending {prNumber, tier, cycleId}` register call (see Phase 6). **No self-approve prefix** — every agent shares the `gaberoo322` identity and GitHub 422s a self-approval, so chaining an approval before the merge (an approval chained before the merge) short-circuits and silently skips the merge-enable, leaving green PRs to pile up for admin-merge (reference_qa_cannot_self_approve / #848; hydra-qa removed the same trap via #974). There is no approving-review branch-protection gate — CI required-status-checks are the merge gate — so approval is a no-op regardless. Guarded by `test/autopilot-auto-merge-no-self-approve.test.mts`. The handler does NOT itself enroll the holdback or write the merged cycle-record — it only ARMS or merges the PR; the in-process merge-completion watcher (`src/scheduler/chores/holdback-merge-watch.ts`, issue #2623) fires both merge-coupled follow-ups once the merge lands. |
| `route-prs-to-review` | `Bash` → emitted only while the operator-only **emergency brake** (issue #744) is engaged, IN PLACE OF every `auto-merge` action. The model routes the action's `pr_numbers` to the `/hydra-review` pickup set: for each apply the review label (`gh pr edit <pr> --repo gaberoo322/hydra --add-label <review label>`) so `/hydra-review` surfaces them. The action carries `pr_numbers` (sorted, de-duplicated; may be empty — the sweep set the brake displaces, #5323): label exactly that list and never enumerate PRs yourself. Because the brake suppresses all `auto-merge`, no PR auto-merges this turn; the operator clears the brake via `hydra brake off` once the incident is resolved. The autopilot NEVER engages or disengages the brake — there is no such action type. |
| `apply-operator-approved` | Retired — `decide.py` never emits it (every PR auto-merges once its tier's verification depth passes, ADR-0015); if one ever appears, take no action and journal it. |
| `update-branch` | `Bash` → `gh api -X PUT "/repos/gaberoo322/hydra/pulls/${PR_NUMBER}/update-branch" -f expected_head_sha="${HEAD_SHA}"` (the `expected_head_sha` binding is load-bearing — it makes a rebase on a moved head fail 422 instead of racing; `HEAD_SHA` is `gh pr view N --json headRefOid --jq .headRefOid`, per the /hydra-pr-rebase playbook the flow mirrors). Emitted ONLY by the PR-gate rule (issue #4240) for BEHIND PRs that are quiescent (the Turn Snapshot pr-gate collector filters on a 5400s `updatedAt` window — an actively-pushed PR never races a rebase), **capped at two per turn, oldest first** (lowest PR number first) so a post-merge-wave behind backlog drains over successive turns instead of one GitHub-mutation burst. |
| `surface-pr` | `Bash` → four steps, in this order. (1) Flag the PR: `gh pr edit <pr_number> --repo gaberoo322/hydra --add-label ready-for-human` (the one PR-label route the state-label hook allows). (2) One `gh pr comment <pr_number> --body` carrying the action's `reason` verbatim so the operator queue shows WHY the PR is parked, not just that it is. (3) Only when the action carries `closing_issue`, park the ISSUE: `npx tsx scripts/lifecycle.ts advance <closing_issue> parked --reason off-list-escalation --rationale "PR #<pr_number> dirty; conflict fix-forward spent" --actor autopilot` (no `--from`; the seam's transition table decides). A non-zero exit is final: journal it once as `unrouted-refusal` (see the Run Ledger bullet) and never fall back to `gh api` / `gh issue edit` or re-run the advance. (4) Then ONE issue comment naming the PR and the park outcome (parked, or the refusal code). **Never pass the PR number to `scripts/lifecycle.ts`** — only the closing issue goes through the seam, for every cause. Emitted only by the PR-gate rule (issue #4240) with `cause: dirty` (merge conflict — `update-branch` 422s on these; surfaced only after the one `conflict-fix-attempted` fix-forward is spent or the anchor is ambiguous, issue #4807), `cause: unchecked` (zero check-runs past the grace window with a healthy trigger arm — CI never started). **The label is the idempotency key**: the pr-gate collector excludes `ready-for-human`-labelled PRs from the dirty/unchecked buckets (and from the provenance-agnostic dev-resume pick and its `orch_prs_red_resume` cap scope, #5058) at read time, so a surfaced PR is never re-surfaced next turn. Per-PR blast radius by design — a repo-wide trigger outage holds with a named reason (`hold:ci-trigger-stale`) instead of flooding the queue. |
| `reap` | `Bash` → `./scripts/autopilot/reap.py completion ...` (an action carrying `instant_death: true` also passes `--notice "<action.notice>"` and, when present, `--dispatch-model <action.dispatch_model>`: `reap.py` itself reports the line to `POST /api/usage/session-block`, best-effort — the parent never POSTs it; the same plan already carries the opus replay dispatch) (also fires `dispatch.sh cycle-record` for `hydra-dev` / `hydra-target-build`; see Phase 6) |
| `terminate` | `Bash` → `./scripts/autopilot/drain.sh` → Phase 7. The decide CLI has already POSTed the clean run-end for this cause (issue #1352) — drain (always) + digest (skipped for cause `context_compaction`, see Phase 7 below, issue #3787) are all that remain. **In an unattended run the session then ENDS, whatever the cause — never run `bootstrap.sh` again in this session (it refuses, issue #4825).** If children are still running, dispatch nothing more: reap each one as its completion arrives, then end. The pace gate admits the next run with a fresh context. **After `terminate` you run ONLY drain / Phase 7 (plus those reaps) — never the merge effector outside a plan `auto-merge` action (#5144).** A terminating turn's plan already carries an `auto-merge` (before `terminate`) for every PASS it was fed. A PASS that lands after `terminate` is armed by the next run's QA-verdict recheck (#5052), not by you. |
| `wait` | sleep N; re-enter loop. Only emitted while slots are in flight (busy-wait nap) or after a non-dispatch housekeeping turn — a wait-only turn with zero occupied slots emits `terminate` (cause `idle`) instead, because a print-mode session exits on its final message and the wait would never be honoured (issue #1352). **Handoff baton-pass (issue #1903):** a `wait` while slots ARE occupied may be the LAST message of this print-mode turn. The parent does NOT POST anything for that (#5323): the ExecStopPost reap backstop is the sole writer and derives `cause=handoff` from a clean exit with `state.json.slots_occupied > 0`, so the baton-pass is never mis-stamped `interrupted`. |
| `wait_or_reap` | `Bash` → `./scripts/autopilot/reap.py wait-or-reap <slot> <task_id>`, once per emitted action, same turn (issue #5282). It checks the child transcript mtime (live = no-op; dead or missing = forced reap with tokens from the transcript). Never hand-compose find/stat/jq or curl `/api/metrics/tokens`. |
| `wait-for-api` | `curl --retry`; re-enter loop |

### Per-class model routing (issue #1093)

Background `Agent`-dispatched subagents inherit the **parent autopilot
session's model** (the operator's saved default model)
unless the dispatch passes an explicit `model`.
Skill frontmatter is NOT a sufficient lever — a background dispatch ignores the
skill's declared model and inherits the parent. So the `dispatch` action-to-tool
row resolves `model` from the action's `slot` (the class) by READING the class
row's `model` column and passes it to the `Agent` call. `decide.py` is **pure
and emits no model field** (the README "Subagent Routing" design principle):
the column lives in `scripts/autopilot/classes.json`, not in `decide()`.

Why each class sits on its tier — the stakes × frequency rule, the Fable
entitlement checks, the evidence behind `dev_orch` on Sonnet, and a per-class
rationale — is in `hydra-autopilot-dispatch-reference.md` § Model routing
rationale.

**Resolve the model by READING the table, not this prose** (issue #4592) — the
class row's `model` column in `scripts/autopilot/classes.json`:

```bash
CLASSES_JSON="${HYDRA_ROOT:-$HOME/hydra}/scripts/autopilot/classes.json"
MODEL="$(jq -r --arg c "$SLOT" \
  '.classes[] | select(.name == $c) | .model // empty' \
  "$CLASSES_JSON")" || echo "WARN model-lookup-failed: cannot read $CLASSES_JSON" >&2
```

- `MODEL` resolves to `fable` / `sonnet` / `haiku` / `opus` → pass
  `model="$MODEL"` to the `Agent` call. Use the harness's model alias so the
  operator's plan resolves the concrete version.
- `MODEL` is `inherit`, empty (no such row — e.g. an unknown `slot`), or
  the read itself failed → OMIT the `model` kwarg and inherit the parent
  session, the conservative default.

Nothing the old hand-maintained table carried is lost: every row's **model
rationale** now lives in that row's `notes` column in the same file (the
`dev_orch` demotion evidence above, the money-critical Fable re-promotions, the
omit-model judgment classes' Haiku-premature-exit reasoning), and the rendered
table — every class, stage, model, ticket-type routing — is `/docs/cat/classes`
(generated into `docs/generated/classes.json`).

`scripts/autopilot/render-dispatch.py` reads that `model` column at render
time (issues #4833, #4592) — the same single source the jq lookup above
describes, so a rendered dispatch can never drift from this prose. Change a
row's `model` in `scripts/autopilot/classes.json` and every rendered dispatch
follows; a value the renderer cannot read fails the render loudly (exit 2),
and `test/autopilot-render-dispatch.test.mts` pins the parsed column against
the class taxonomy.

**Fable out-of-weekly-credits pre-resolution (issue #4585).** Before EVERY
`Agent(...)` dispatch, check
`state.usage_eligibility.admission.modelFallbackReason` (the Turn Snapshot carries the
whole eligibility verdict as its `usage_eligibility` blob; the admission verdict
decides the launch model once, #5103 — `render-dispatch.py` reads
`admission.launchModel` instead of date-comparing the raw
`reasons.fableExhaustedUntil`). While that reason is set (the flag instant is in
the FUTURE), resolve every `fable` the routing stack would pick — the
class row's `model` column, a `prompt_args.escalate_model` hint — to the **fallback model** (`admission.launchModel`: `opus`, or
`HYDRA_AUTOPILOT_FALLBACK_MODEL` when the server env sets it — the same rule the
pace-gate's exec branch applies to the PARENT session from its own unit's pair) BEFORE the `Agent` call,
and name the substituted model in the dispatch log
(`model-fallback: fable->opus reason=out-of-credits` on the first substituted
dispatch of the turn). The flag is a REDIRECT, never a stop: `.allow` stays
true and the class still runs — on the other model. When the instant passes
(fail-safe: absent, past, or unparseable → resolve from the column as usual), the
next `fable` dispatch re-probes the real quota; a 0-token 429 in <0.5s is the
cheap signal that the flag should re-arm. `inherit-parent` rows need no rule
of their own: while the flag is live the pace-gate launches the parent itself
on the fallback, so inheritance lands there without a hint.

**Cascade-routing escalation override (issue #3274).** When a `dispatch` action
carries `prompt_args.escalate_model` (a model alias — `decide.py` re-dispatching,
at a stronger tier, a class that just `no_op`'d or `failed`), three things are
MANDATORY for that ONE dispatch:

1. Pass `model=action.prompt_args.escalate_model` to the `Agent` call,
   overriding the class's static default. `decide.py` emits only this hint,
   never a concrete `model` field.
2. Stamp the attempt onto the new slot — `stamp-slot.py` does this from
   `action.prompt_args.attempt` (issue #4831; the field it writes is
   `slot["attempt"]`) — so a second failure reads `attempt >= max_attempts`
   and never triggers a THIRD dispatch. Pass the escalated alias as its
   `<model>` argument so the slot records what actually ran.
3. **Deposit the escalation provenance (issue #3284)** before, or right
   alongside, the `Agent(...)` call, passing the escalated slot's **task_id
   explicitly** (the `worktree-agent-<HASH>` suffix `reap.py` keys the
   completion on). Without the deposit `escalationAttempt` / `escalatedModel`
   land permanently null on the cycle record:

```bash
# scripts/reflection-deposit.sh is a worktree-relative helper; resolve it from
# the repo root so a mid-turn `cd` can't lose it. Substitute the values from the
# dispatch action's prompt_args (escalate_model / attempt / prior_attempt_status)
# and the escalated slot's task_id.
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || printf '%s' "$PWD")"
bash "$REPO_ROOT/scripts/reflection-deposit.sh" escalation \
  "<skill_of_escalated_class>" "<escalated_task_id>" \
  "<prompt_args.escalate_model>" "<prompt_args.attempt>" \
  "<prompt_args.prior_attempt_status>"
```

A dispatch with no `escalate_model` key resolves `model` from the static map
and never runs the deposit. Why each step exists (the max-attempts cap, the
reap-side read path, what the helper refuses to write) is in
`hydra-autopilot-dispatch-reference.md` § Cascade-routing escalation.

### `dev_orch` dispatch — honour a pinned anchor (issue #3711)

`dev_orch` normally dispatches **unpinned** — `hydra-dev` picks its own issue off
the orch board (#458). But when a design concept is pending for some *other*
anchor, `decide.py` emits a `Fresh(anchor="issue-<N>")` Dispatch Intent: the pre-resolved
grill-clear anchor from `orch_dev_ready_anchor`.

**When the `Fresh` intent carries an anchor you MUST name that issue in the dispatch
prompt** ("Invoke the `hydra-dev` skill on **issue #N**" — the form the parent
flow already accepts: *"If `$issue_number` provided, use it."*). The pin is the
safety half of the per-anchor gate, not a hint: `hydra-dev` otherwise
self-selects via an unguarded `gh issue list --label ready-for-agent … | .[0]`
with no design-concept check in its path, so an unpinned dispatch could land on
the very anchor being grilled this turn — the grill-before-dev violation #628
exists to prevent. A `Fresh` intent with no anchor → today's self-selection.

**A second, independent source of a pinned anchor: draining
`state.dev_resume_pending` (issue #3866).** `reap.py` appends a resume record
here when a PRIOR `dev_orch` completion opened no PR for its anchor (the
no-PR-stall backstop — see "Reap-side backstop" below); the `dev_orch`
selector in `decide.py` drains this queue BEFORE the grill-gate/self-select
logic above, so it can pin a dispatch even when the anchor's issue is no
longer labelled `ready-for-agent` (it was relabelled `needs-dev-resume`) and
`orch_work_available` is otherwise false. Such an action carries
a `ResumeBranch` intent (anchor + the stalled worktree branch) or, when no branch
is known, a `ResumeSalvage` intent (anchor only). **For either resume kind, say so in the dispatch prompt** — e.g. *"This anchor stalled on an earlier dispatch
without a PR (branch `<resume_branch>`, if given). Before implementing from
scratch, check whether that branch still exists (`git ls-remote origin
<resume_branch>`) and continue from it if so — do not silently redo already-
committed work."* This is a fresh subagent, not a literal resumed session (a
completed dispatch's live agent handle is not something `decide.py` can act
on), but reusing the branch avoids re-paying the tokens already spent on the
committed portion of the prior attempt.

> **CONTEXT POINTER:** how a resume gets queued and survives a relaunch — the reap-side no-PR-stall backstop (issue #3866) and durable dev resume (issue #4518), including the label-derived no-PR pin `orch_dev_resume_nopr_anchor` and its seam-enforced `dev-nopr-resume` cap (#5318) — lives in `hydra-autopilot-dispatch-reference.md` § dev_orch resume internals (sibling of this SKILL.md). One rule from it applies at dispatch time: every forward-fix dispatch from the `orch_dev_resume_pick` pin (the `ForwardFix*` intent kinds in `render-dispatch.py`) — ANY provenance since issue #5058 — carries the forward-fix contract below verbatim; the attempt cap applies only to its red-CI arm.

**Reap-strand follow-up.** When reap logs `dev_pr_closes_anchor anchor=issue-<N> relabelled=False` for a `dev_orch` completion whose closing PR `<M>` is OPEN, fire the one caller-side edge: `npx tsx scripts/lifecycle.ts advance <N> needs-qa --from ready-for-agent --evidence pr=<M> --rationale "<one line>" --actor autopilot`. Reap's own promotion pins `--from in-progress`, so an anchor never claimed into `in-progress` is refused `from-mismatch`: report it, never retry. The session never scans the board for `ready-for-agent` issues with open PRs; the hourly reconcile `pr-covered` arm owns every other one. Two or more open closing PRs, or a draft-only cover, means no write: report `has-open-pr: ambiguous PR #A #B` / `has-open-pr: draft PR #M` under Needs operator attention. Any exit 1 leaves the label as is and is journalled `python3 scripts/autopilot/run_ledger.py parent-exception "$STATE" unrouted-refusal --source parent --detail <code>`; never fall back to `gh issue edit` / `gh api .../labels`.

**Red-PR forward-fix dispatch contract (issues #4460, #5058).** When the
`dev_orch` selector's dispatch action carries
a `ForwardFixRed`, `ForwardFixConflict` or `ForwardFixConflictWithFail` intent (anchor + PR + branch,
emitted for an open PR of ANY provenance whose closing issue is `needs-dev-resume`
or that is stranded red on a required check — see the provenance-agnostic
`orch_dev_resume_pick` signal, produced by the Turn Snapshot `pr-gate` collector), the dispatch
prompt MUST carry this contract verbatim. The target is NOT a fresh
implementation: a PR already exists and the work is to make its required
checks pass AND resolve the blocking findings of its latest QA FAIL.

1. **Stay on the harness branch.** Work in the dispatched worktree, then
   `git fetch origin <resume_branch> && git reset --hard FETCH_HEAD` — the
   forward-fix continues the PR's exact head, never a rebase or a new branch.
   NEVER `gh pr create`: the PR exists; a second PR duplicates the anchor.
   NEVER remove the `glm-authored` label (or any provenance label) — provenance
   is display / telemetry the retro surfaces read (no selector gates on it since #5058).
2. **Read the failure before fixing it.** For a CI-required-check failure,
   `gh run view <run-id> --log-failed` for the failing run (find the run id via
   `gh pr checks <pr> --json` or the PR's checks UI). For a QA-FAIL bounce
   (`needs-dev-resume` applied by hydra-qa's QA-FAIL bounce path), the finding list is
   the `### Findings` table in the latest hydra-qa comment on the PR
   containing `### Findings` whose own trailing `QA-Verdict` sha matches the
   `sha=` in the anchor issue's latest `QA-Verdict: FAIL pr=<pr>` trailer
   (`gh issue view <anchor> --json comments`; the PR's comments via
   `gh pr view <pr> --json comments`) — hydra-qa posts FAILs as comments,
   never a review (#4746); a later non-Findings hydra-qa comment is not the
   finding list, and the trailer names the round. Green required checks do NOT complete a QA-FAIL
   forward-fix: push a commit resolving every blocking finding, or rebut a
   wrong finding by name in the step-5 comment — "no code change needed" is
   never the outcome while the latest verdict is FAIL (#4849). Fix the named defect, not a neighbouring one. A blocking (medium/high) finding whose fix changes behaviour (executable code under `src/`, `scripts/`, `dashboard/src/` or `.github/` — judged by what changed: prompt or doc text needs no test, even when it lives under `scripts/`) is resolved ONLY by a commit that ALSO adds or extends a test that is red without the fix, AND adds or cites a test pinning the nearest sibling shape that must keep its old verdict; a rebutted finding, a PR-body finding, or a docs/prompt-only finding needs no test.
3. **Push to the SAME branch:** `git push origin HEAD:<resume_branch>`. The
   existing PR's CI re-runs on the push.
4. **Design-concept-reconcile failure specifically:** the gate reads the PR
   body captured at push time (webhook snapshot). Correct the body FIRST via
   `npx tsx scripts/pr-body-edit.ts <pr> --body-file <file>` (guarded: refuses an empty body or lost `Closes #N`), THEN push the fix commit — a push
   that lands before the body edit replays the stale body and re-fails the
   check (bit #4242 twice).
5. **Verify in the foreground** (`npm test`, `npm run typecheck` AND `npm run typecheck:test`, before the push that is meant to be final), commit, push — the same commit-before-verify discipline as any dev dispatch: commit and push first, verify, push again once green. When done, post exactly ONE comment on the PR naming what was fixed and which required check(s) or QA finding(s) the fix targets, plus any finding you rebutted and why, naming both tests (the red-without-the-fix test and the sibling-shape pin) for each QA-FAIL finding fixed with a code change — none for a rebutted finding or a CI-only fix. Do not relabel the
   anchor issue by hand — reap's needs-qa promotion advances it when
   the closing PR is confirmed.

The cap (red-CI arm only): the lifecycle seam's `red-ci-forward-fix` cap
(ADR-0047 D6, #5318) counts the `forward-fix` claims opened per PR and parks the
closing issue at the third claim, so there is no autopilot-side counter and no
`surface-pr` exhaustion arm; a parked issue drops out of the resume pick. The
`needs-dev-resume` arm is uncapped: the label is its idempotency key.

**Conflict fix-forward delta (issue #4807).** This is the `orch_dirty_forward_fix` pin with no QA FAIL pending at the head: first apply `conflict-fix-attempted` to the PR via `gh api repos/gaberoo322/hydra/issues/<pr>/labels -f 'labels[]=conflict-fix-attempted'` (never `gh pr edit`), then carry the contract above with step 1's reset kept and: merge `origin/master` into the head (NEVER rebase, force-push or `gh pr create`); keep both sides' intent; regenerate `npm run docs:inventories`; run targeted tests + `typecheck` + `typecheck:test`; push to the SAME branch; do NOT address review findings. An unresolvable conflict ends with no push and one PR comment naming the paths; never remove the marker.

**Two-phase conflict fix-forward delta (issue #5253).** A QA FAIL is pending at the PR's pre-merge head: carry the contract above in this order: (a) apply `conflict-fix-attempted` to the PR via `gh api repos/gaberoo322/hydra/issues/<pr>/labels -f 'labels[]=conflict-fix-attempted'` (never `gh pr edit`); (b) reset to the PR head per step 1; (c) merge `origin/master` into the head (NEVER rebase, force-push or `gh pr create`), keep both sides' intent, regenerate `npm run docs:inventories`, commit and push the merge to the SAME branch; (d) only then carry steps 2-5 on the merged head, taking the finding list from the `### Findings` comment whose trailing `QA-Verdict` sha matches the pre-merge head's FAIL trailer — finding work never happens on an unmerged head. An unresolvable conflict ends with no push, one PR comment naming the paths and no finding work; never remove the marker.

The renderer (`scripts/autopilot/render-dispatch.py`) appends the matching delta itself: the two-phase arm when the Turn Snapshot's `orch_dirty_forward_fix_fail_pr` equals the pinned PR (qa-merge-guard reports a FAIL-family verdict at the PR's current head; computed by the pr-gate collector once per turn for the dirty pick only, fail-closed to conflict-only), otherwise the conflict-only arm. Do not hand-append either delta.

**Ordering the unpinned pick — the standing work ranking (issue #3981).** Nothing
in the loop orders `ready-for-agent` issues — `hydra-dev`'s self-selection takes
whatever the API returns first — so the ranking is applied **here, in the
dispatch prompt**.

When more than one `ready-for-agent` issue is eligible and none is pinned, break
the tie in this order (from `config/orchestrator/vision.md` § Trade-offs):

1. **Maintainability** — refactors, test coverage, dead-code removal, silent-catch
   audits, module splits.
2. **Operator surface** — the dashboard and the observability it renders
   (`dashboard/`, the read APIs that feed it, digest/alerting legibility).
3. **Throughput** — new capability.

This is a **tie-break, not a quota**: it orders work that already advances a
Decision Vector and never promotes work that advances none. It does not override a
pinned anchor, an unblock-count ordering where one applies, or an explicit
operator steer. If the top-ranked eligible issue is blocked or lacks a
`## Files in scope` section, fall through to the next — do not relabel to force it.

### `wayfinder_orch` dispatch — ticket-type → skill (issue #3351, epic #3350, ADR-0029)

`wayfinder_orch` is the single AFK working class for **wayfinder maps** (open
issues labelled `wayfinder:map`). `decide.py` fires it on the pre-resolved
`wayfinder_orch_frontier` signal (the Turn Snapshot `wayfinder-frontier` collector owns the native GraphQL
frontier enumeration — `decide.py` stays pure), emitting a `dispatch` action
whose Dispatch Intent (`WayfinderResearch` / `WayfinderTask`) carries the
pre-resolved **`ticket`** (`issue-<N>`); the intent kind IS the ticket type, and
`decide.py` step 7 resolves the action's `skill` from it. `render-dispatch.py`
prints the skill and the task text; there is no dispatcher-side skill lookup.

- A `research` ticket gets its body enriched with codebase + web findings; a
  `task` ticket gets implemented in a worktree with a PR whose body ends
  `Closes #<N>`.

Only these two AFK-typed tickets ever reach here — the HITL types
(`wayfinder:grilling`, `wayfinder:prototype`) route to the interactive
`/wayfinder`, never to autopilot (the off-radar rule: `wayfinder:*` tickets carry
no standard lifecycle labels, so the ordinary sweeps stay blind; this frontier
signal is their ONLY AFK dispatch path). The `model` kwarg resolves through the
same dispatch-row jq read as every other class (#1093 — real
authoring/judgment, so this row does not ride a low tier).

**Claim protocol (issue #3354, ADR-0029 Decision 2) — the worker MUST claim the
ticket FIRST.** Before it does any work, the dispatched worker self-assigns the
frontier ticket:

```bash
gh issue edit <N> --repo gaberoo322/hydra --add-assignee @me
```

This claim feeds both saturation guards (≤2 workers globally, ≤1 per map);
skipping it makes them inert, so it is step 0 of every `wayfinder_orch`
dispatch. The dispatch prompt MUST also carry the **resolution protocol** —
resolution comment, close the ticket, append to the map's
`## Decisions so far`. Read both, in full, from
`hydra-autopilot-dispatch-reference.md` § wayfinder_orch (sibling of this
SKILL.md) before the first `wayfinder_orch` dispatch of a session.

### Parent exceptions — journal what only you did (issue #5323)

Every turn where the parent did something other than execute the plan is a
typed **parent-exception** on the Run Ledger. `turn.sh` journals its own
(`invariant-reject`, `script-error`); you journal the rest, ONLY through
`python3 scripts/autopilot/run_ledger.py parent-exception "$STATE" <cause> --source parent --detail "<one line>"` (never by editing `state.json`):

- `notes-steer` - you passed a non-empty `--notes-file` to `render-dispatch.py`.
- `defect-filed` - you filed a `hitl-grill` defect (detail `#<N>`).
- `script-error` - a Phase-5 script (`render-dispatch.py`, `stamp-slot.py`, `reap.py`, a binding's `gh` call) exited non-zero.
- `unrouted-refusal` - a `scripts/lifecycle.ts` call exited refused with a reason no plan action routes (detail = the reason code).

The journal call is best-effort; its failure never changes what you do next.

### A `fable`-routed dispatch that dies instantly

A `fable`-routed dispatch — a static map row, an `inherit-parent` class under
a Fable parent, or an `escalate_model` hint — that ends in under a second
with 0 tokens and 0 tool uses did not run. **You do not detect or replay
this (#5323):** `decide.py` recognises it from the `completion` event, emits
the identical dispatch with `escalate_model: opus` in the SAME plan (at most
once per original), and marks the `reap` action `instant_death: true` so
`reap.py` reports the notice. Your only duty is mechanical transcription:
every `completion` event carries the harness notification's `total_tokens`,
`tool_uses` and `duration_ms` verbatim plus `notice` (the first line of the
result). The exhaustion flag's lifetime and the check to run before
re-promoting a class to Fable are in `hydra-autopilot-dispatch-reference.md`
§ Fable fallbacks (sibling of this SKILL.md).

### `qa_target` dispatch — pass the pre-resolved PR ref (issue #4576)

`qa_target` dispatches **hydra-target-qa**, the purpose-built Target QA skill
(classes.json's row has always named it) — never `hydra-qa`, which has no
target-scope path. The action carries a Dispatch Intent (`TargetReviewPr` when the Turn Snapshot
pre-resolved the head needs-qa Target PR, with its PR ref and head; otherwise
unpinned). **When the intent names a PR ref, the rendered prompt names that PR** ("Invoke the `hydra-target-qa` skill
on Target PR `<url>`") — it is the skill's `pr_ref` argument. Absent → dispatch
unpinned; hydra-target-qa's own step 1 resolves the PR the current Target build
opened.

`decide.py` holds `qa_target` for a turn when the needs-qa PR was opened by a
`dev_target` dispatch that is still running (issue #4653; the plan names it).
Detail: `hydra-autopilot-dispatch-reference.md` § qa_target.

## Phases (one-line each — full prose lives in code)

- **Phase 0** — `bootstrap.sh "$@"` seeds the Run Ledger (default path `/tmp/hydra-autopilot-state.json`, resolved by `run_ledger.py path`; slash args via `args-parse.sh`), then the **schema-version handshake** (see below) runs before any other phase
- **Phases 1 → 4 as one command** — `turn.sh events.json` (issue #4831): JSON Turn Snapshot → `turn_snapshot.py apply` (stored as emitted; a failed emit is replaced by `turn-snapshot.ts --all-degraded`) → the Phase 1.5 stale-recovery pass → `decide.py` → `assert_invariants.py`, then the plan + usage summary. The per-phase lines below say what it runs.
- **Phase 1** — `turn-snapshot.ts` emits the typed Turn Snapshot (ADR-0043, #4934), validated on emit by `src/schemas/turn-snapshot.ts` alone; the accessor `turn_snapshot.py` is store-only (#5083), and the replay contract in `test/turn-snapshot-json.test.mts` (#5085) is the only guard on the signals `decide.py` reads
- **Phase 1.5** — `turn.sh` runs `recover-stale.sh stale_in_progress <N...> stale_blocked <M...>` itself (#5344) once per turn, after the snapshot is stored and before `decide.py`, from the snapshot's `orch_stale_in_progress_items` / `orch_stale_blocked_items` read via `turn_snapshot.py stale-recovery` (anchors of occupied slots excluded — the reap paths own those). Fail-open (never changes the exit code or plan; script under `timeout`, output on stderr); skipped in replay mode unless `HYDRA_AUTOPILOT_RECOVER_STALE` overrides the path. Caveat: a `/hydra-epic-sprint` slice looks stranded, so it is reached only when the operator keeps the autopilot live during a sprint
- **Phase 3** — `decide.py decide state.json cands.json events.json` returns the plan (`events.json` = typed-event list; the `{"events": [...]}` wrapper is tolerated; a malformed file yields a plan carrying `events-malformed-ignored`, never a crash — #4213)
- **Phase 4** — `assert_invariants.py plan.json state.json`
- **Phase 5** — model executes each action via the table above
- **Phase 6** — cycle-record write (#430) + sleep until next event or 15-min heartbeat

> **CONTEXT POINTER:** full Phase 6 implementation contracts (cycle-record write, register handoff on auto-merge, token-surrogate write) live in `hydra-autopilot-phase6-ops.md` (sibling of this SKILL.md).

- **Phase 7** — `drain.sh` (always) + `hydra-digest` dispatch for cause in `{budget, quota, wall_clock, idle, failure_backstop}` (`quota` is issue #3867's spend cap — a genuine run boundary, same as `budget`). SKIPPED when cause is `context_compaction` (issue #3787, periodic restart not a run boundary) — dispatching a costed digest every ~8-turn restart would multiply that cost and fragment the summary. The restart only sheds context if the SESSION ends: an unattended session never re-bootstraps in place (issue #4825).

## Phase 0 schema-version handshake (issue #434)

After `bootstrap.sh` exits successfully, but BEFORE invoking Phase 1
(the Turn Snapshot), the model MUST verify the playbook's expected
schema matches the schema bootstrap wrote:

```bash
PLAYBOOK_SCHEMA=$(grep -oP '^HYDRA_AUTOPILOT_PLAYBOOK_SCHEMA:\s*\K[0-9]+' \
  docs/operator-playbooks/hydra-autopilot.md)
STATE_SCHEMA=$(python3 scripts/autopilot/run_ledger.py get "$(python3 scripts/autopilot/run_ledger.py path)" limits.schema_version --default 1)

if [ -z "$PLAYBOOK_SCHEMA" ]; then
  echo "[autopilot] FATAL: playbook missing HYDRA_AUTOPILOT_PLAYBOOK_SCHEMA marker; run scripts/sync-skills.sh"
  exit 1
fi
if [ "$PLAYBOOK_SCHEMA" != "$STATE_SCHEMA" ]; then
  echo "[autopilot] FATAL: schema mismatch (playbook expects v${PLAYBOOK_SCHEMA}, state.json v${STATE_SCHEMA}; run scripts/sync-skills.sh)"
  exit 1
fi
echo "[autopilot] schema handshake OK (v${PLAYBOOK_SCHEMA})"
```

## Termination

`decide.py` emits a `terminate` action when the token budget, wall-clock limit, or failure backstop trips, when the **quota-percent budget** trips (`quota`, issue #3867 — see below), when the turn count reaches the periodic session-restart cadence (`context_compaction`, issue #3787 — default every 8 Autopilot Turns via `state.limits.context_compaction_turns`, cuts the parent session's own prompt-cache re-read cost), or when the turn is wait-only with zero occupied slots (handoff baton-pass). Full termination conditions and the handoff baton-pass contract (issue #1903) are in `hydra-autopilot-ops-reference.md` (sibling of this SKILL.md).

> **CONTEXT POINTER:** the quota-percent budget (what it measures, its two knobs, baseline capture, window-reset handling) and the workless-board backoff stamped on an idle exit live in `hydra-autopilot-operator-guide.md` § Termination limits (sibling of this SKILL.md).

## Worktree-guard preamble (REQUIRED for code-writing dispatches)

There are TWO variants of this preamble, and the plan action's `isolation`
field decides which one a dispatch carries (issues #4178, #4476). For every
dispatch whose action carries `isolation: "worktree"` (launched with harness
`isolation="worktree"` — `dev_orch`, `qa_orch`, the read-only Target classes,
and the rest) the **default variant** below applies unchanged. For every
dispatch whose action carries `isolation: "self"` (see the self-isolated-class
carve-out below), the **self-isolation variant** **replaces the default block
entirely — never compose both**: the default's `cwd == /home/gabe/hydra →
ABORT` line and a launch without `isolation="worktree"` (so cwd IS
`/home/gabe/hydra`) are mutually exclusive gates, and a compliant subagent
handed both aborted at its first tool call 100% of the time (run 84b070ff;
third confirmed recurrence 6320c46f, 2026-08-31; ~46k tokens per occurrence,
zero deliverable). The invariant that actually binds a self-isolated class is
*never mutate either main checkout*, not *your cwd must be a worktree* — the
variant asserts the former.

`scripts/autopilot/render-dispatch.py` reads the fenced blocks in this section
(and the self-isolation fragment's) at render time and places exactly one guard
block and exactly one forbidden-ending block in every dispatch prompt (issue
#4833) — edit the fence here and every rendered prompt follows; never paste a
block by hand.

Default variant — every harness-worktree-isolated code-writing class:

```
## CRITICAL SAFETY RULE — READ FIRST
Run `pwd` and `git rev-parse --git-dir` first.
- Worktree path AND `.git/worktrees/...` gitdir → proceed.
- cwd == `/home/gabe/hydra` (or `/home/gabe/hydra-betting`) → ABORT.
No fallback. No `git checkout` in the main tree.
```

Self-isolation variant — REPLACES the block above for every `isolation: "self"`
dispatch (prepend the fenced CRITICAL SAFETY RULE block from this shared
fragment; the create+verify block it points at is the same one
hydra-target-build Step 0.6 runs):

@include _fragments/target-self-isolation-preamble.md

**`dev_orch` dispatches carry a SECOND required preamble block — the
forbidden-ending rule (issue #3866), unchanged.** Append verbatim, immediately
after the worktree-guard preamble above, for every `dev_orch` dispatch. As of
issue #4272, `qa_orch` and `dev_target` each carry their OWN forbidden-ending
preamble variant (the `qa_orch` blocking-fan-out variant, appended after the
`dev_target` block further down; the `dev_target` delegated-mode variant,
immediately below this one) and never this block. Every
code-writing dispatch class carries EXACTLY ONE forbidden-ending block, chosen
by class — never this block composed with either variant:

```
## NEVER END WAITING — deliverable or terminal state, always (issue #3866)
This is an UNATTENDED dispatch. Nothing resumes you after your final message —
reap.py records your session's end as a completion the instant it happens,
whatever you did or didn't finish. NEVER end your turn waiting on CI, a
monitor, or a background process ("I'll wait for the test run to finish",
"standing by for the re-check"). Either poll to a terminal state in the
FOREGROUND, or your final message reports one of: a PR is open (dev_orch) / a
verdict was posted (qa_orch), OR a hard blocker via ## Friction Report. There
is no third option.

You MUST do this work yourself, in THIS session. Do NOT delegate the skill
invocation to a nested background agent (`Agent(run_in_background=true)`) and
end your turn waiting on it — a background child does not keep you alive, and
reap.py will record your session as a completion with no PR the moment you go
quiet. Do NOT use the Agent tool at all. Search with Grep/Glob/Read yourself,
inline, in THIS session. There is no sub-agent that keeps you alive.

A backgrounded Bash process and an armed Monitor are the same class of handle
as a background Agent: neither keeps this session alive. Ending your turn with
a test run (or any command) still running in the background, or with a
Monitor armed to notify you later, is exactly the forbidden ending above —
reap.py records completion the instant you go quiet, whatever is still
running or armed.

Commit and push your work to the branch BEFORE running verification (`npm
test`, `npm run typecheck`), not after. Verification gates whether the PR
merges, not whether the work survives — the hourly worktree-orphan-prune
destroys anything still uncommitted when a session stalls.
```

**`dev_target` dispatches carry their OWN forbidden-ending preamble variant
(issue #4196) — ADDITIVE to the self-isolation worktree-guard variant above,
never a replacement for it.** Append verbatim, immediately after the
self-isolation worktree-guard variant, for every `dev_target` dispatch (the
other self-isolated classes carry no delegated-mode child, so this variant is
`dev_target`-only). Unlike the `dev_orch` block above, this variant does NOT
ban the Agent tool outright: `hydra-target-build` must spawn a delegated
build child (issue #1782). What it forbids is going quiet while that child is
still running:

```
## NEVER END WAITING — dev_target delegated-mode variant (issue #4196)
This is an UNATTENDED dispatch. Nothing resumes you after your final message —
reap.py records your session's end as a completion the instant it happens,
whatever the delegated child did or didn't finish. `hydra-target-build`'s
delegated mode PERMITS spawning `Agent(run_in_background=true)` for the build
child itself (Step 2) — that is NOT the forbidden ending. The forbidden ending
is spawning the child and then going quiet, or narrating a future action
("I'll relay its summary once it completes", "the armed Monitor will notify
me", "I'll stop polling and wait for the notification") instead of watching it
happen now, in THIS turn.

A Monitor cannot resume a reaped session, and neither can a plain "I'll wait"
message: arming one and ending your turn is functionally identical to ending
on the background child itself — nothing wakes this session back up, so the
wait never ends and reap.py records a completion with zero deliverable. After
spawning the delegated build child, poll it to a terminal state in the
FOREGROUND — repeated status checks with a bounded interval between them, in
THIS session, never a backgrounded Bash process and never an armed Monitor —
then report exactly one of: a PR is open, or a hard blocker via
## Friction Report. "The child is still running" is never itself the final
message, and if a notification wakes you while the child is STILL not done,
re-arming the wait and ending your turn again is the same forbidden ending
repeated, not progress — keep polling in the foreground instead.

Commit and push your work to the branch BEFORE running verification (`npm
test`, `npm run typecheck`), not after — same rule as `dev_orch`/`qa_orch`.
Verification gates whether the PR merges, not whether the work survives.

Your final report is not verification. State only what you directly observed
in THIS session — a `gh pr view` showing `MERGED`, a CI run you polled to
green — never assert a push, a green run, or a merge you did not just watch
happen. A prior dev_target dispatch reported "committed, and pushed... CI went
green... merged" for a commit that in fact sat unpushed in the local worktree
the whole time; a separate dispatch found and recovered it.
```

**The self-isolated-class carve-out.** Which classes are `self` is data, not
prose: read `action.isolation`, which `decide.py` stamps on every dispatch
from its `TARGET_ISOLATION` policy. A `self` class creates and verifies its
own Target worktree before its first Target mutation and carries the
self-isolation variant above — never the default block. The per-class verdict
table and the reason harness isolation cannot cover the Target repo are in
`hydra-autopilot-dispatch-reference.md` § Self-isolated classes (sibling of
this SKILL.md).

**`qa_orch` dispatches carry their OWN forbidden-ending preamble variant
(issue #4272) — the hazard-scoped rewrite, not the `dev_orch` flat ban above.**
`hydra-qa` step 7's reviewer fan-out needs blocking (`run_in_background:
false`) Agent spawns, which cannot outlive the turn. Under the flat ban a
`qa_orch` dispatch skipped that fan-out and reviewed both axes inline.

Append verbatim, immediately after the worktree-guard preamble above, for
every `qa_orch` dispatch — REPLACING the `dev_orch` block above, never
composed with it and never with the `dev_target` forbidden-ending variant either:

```
## NEVER END WAITING — qa_orch blocking-fan-out variant (issue #4272)
This is an UNATTENDED dispatch. Nothing resumes you after your final message —
reap.py records your session's end as a completion the instant it happens,
whatever you did or didn't finish. NEVER end your turn waiting on CI, a
monitor, or a background process. Either poll to a terminal state in the
FOREGROUND, or your final message reports one of: a verdict was posted, OR
hydra-qa's own pre-verdict exit was executed (step 7.5 incomplete fan-out /
step 6.6 defer, with `needs-qa` left in place), OR a hard blocker via
## Friction Report. There is no fourth option.

Do NOT spawn a background agent (`Agent(run_in_background: true)`) for ANY
purpose — not to run the skill, not to search, not to "explore first" — and
NEVER end your turn with any child still running. A background child does not
keep you alive, and it cannot outlive your worktree: run 793fa896 spawned 9
background children and quit; the hourly orphan-prune reaped the parent
worktree and every child died with it — ~790k tokens, zero verdicts.

You MAY spawn reviewer sub-agents ONLY where hydra-qa step 7 directs, ONLY
with `run_in_background: false`, and ONLY all in one message. That spawn is
BLOCKING — the message cannot return, and your turn cannot end, until every
reviewer has returned — so it is mechanically incapable of the forbidden
ending, the same safety class as a foreground Bash call. That is the ONLY
permitted Agent use. Everything else you do yourself, inline, in THIS session,
with Grep/Glob/Read. Then run step 7.5: if any reviewer came back empty, post
the incomplete-fan-out comment and exit — never aggregate a partial set.

A backgrounded Bash process and an armed Monitor are the same class of handle
as a background Agent: neither keeps this session alive. Ending your turn with
any command still running in the background, or with a Monitor armed to
notify you later, is exactly the forbidden ending above.

Post the verdict and execute its step-10 routing BEFORE any optional follow-on
work (step 11 lesson capture) — the posted verdict is the deliverable that
survives a reap; nothing after it does.
```

> **CONTEXT POINTER:** the incidents behind each preamble block and variant, and the companion PreToolUse write-fence, are in `hydra-autopilot-dispatch-reference.md` § Preamble rationale (sibling of this SKILL.md). Read it before proposing a change to any block above.

## Inspecting a run

`bash scripts/autopilot/status.sh` prints the heartbeat with a wedge verdict,
the compact state and the log tail. The individual probes, the per-turn
heartbeat format and the wedge decision rule are in
`hydra-autopilot-operator-guide.md` § Inspecting a run (sibling of this
SKILL.md).

## Invocation

The skill runs as `/hydra-autopilot`, launched by the operator or by the Pace
Gate (`hydra-pace-gate.timer`, ADR-0021) — a usage-paced admission
controller, not a fixed schedule. Both paths obey the same token and
wall-clock budgets. Slash-args and env overrides, the Pace Gate's admission
rules and install steps, and the two stop levers are in
`hydra-autopilot-operator-guide.md` § Invocation (sibling of this SKILL.md).

## Slot lifecycle events (issue #509)

Subagent slot accounting is event-driven: `SubagentStop` and `Notification` hooks XADD events onto `hydra:autopilot:slot-events`; the Turn Snapshot's `slot-events` collector drains it each turn; `decide.py` translates `subagent_stop` events into completions and appends failures to `state.failure_log`. A silent-wedge wall-clock fallback (`subagent_max_wall_seconds=3600`) covers hook failures. Full event schema, turn-consumption detail, env overrides, and best-effort guarantees are in `hydra-autopilot-ops-reference.md` (sibling of this SKILL.md).

### Adding a signal (ADR-0043, #4934)

A signal is a typed field of the Turn Snapshot. Adding one touches exactly three places — its collector, its zod key and its `decide.py` policy; there is no promotion table, no wiring fragment and no second wire to keep in step:

1. **Its collector** — produce the value in the owning collector under `src/autopilot/turn-snapshot/` (or a new one, registered in `scripts/autopilot/turn-snapshot.ts`) and map it in `json-snapshot.ts`; pin it in the collector's `test/turn-snapshot-*.test.mts` suite and regenerate the JSON goldens (`UPDATE_TURN_SNAPSHOT_JSON_GOLDEN=1`).
2. **Its zod key** — add it to `SignalsSchema` in `src/schemas/turn-snapshot.ts` with its **all-degraded value** in `ALL_DEGRADED_SIGNALS`: the conservative reading, `false`/`0`/`null`/`""`/`[]` (what an absent key reads as) or `true` for a fault / cap flag. A flag is `true` there IFF its name ends `_fail`, `_degraded` or `_saturated`: the accessor reads a signal-less marker document by that suffix (`test/turn-snapshot-json.test.mts` enforces it).
3. **The `decide.py` policy** — read it through the accessor (`ts.signal_present` / `ts.scalar` / `ts.text` / …, `scripts/autopilot/turn_snapshot.py`) and pin the rule in the decide tests.

The replay contract in `test/turn-snapshot-json.test.mts` (#5085) is the only guard: `decide()` replays every TS-emitted document with `HYDRA_AUTOPILOT_SNAPSHOT_REPLAY` set, so a read the replay corpus reaches fails loud when it names a signal the schema does not emit, and a schema key no replay reads needs an observability-only rationale. Values no rule gates on belong in the snapshot's `observability` section, not in `signals`.

> **CONTEXT POINTER:** troubleshooting quick-look (wrong dispatch, burned class, wedge, stale heartbeat), cross-run Redis mirror, termination baton-pass detail, slot lifecycle event schema + env overrides, and merge-rate stabilization history (2026-05 → 2026-06) live in `hydra-autopilot-ops-reference.md` (sibling of this SKILL.md).

## Self-filed work — the admission rule (operator directive 2026-08-19)

**When you discover a defect in Hydra's own machinery, you file it as `hitl-grill`, never as `ready-for-agent`.**

File it through the lifecycle seam in two hops: flag labels only at `gh issue create`, `advance <N> needs-triage` (the first-state rule), then `advance <N> hitl-grill --reason scope-negotiation --rationale "<one line>"`.

You may file freely — noticing defects is valuable and nothing here discourages it.
What you may NOT do is promote your own finding into the dispatch queue. Only the
operator moves an issue from `hitl-grill` to `ready-for-agent`. The `/work` inbox
and the `/hydra-hitl-grill` skill are where they do it (`/hydra-review` ignores the lane).

Applies to every issue you file about the orchestrator itself: autopilot loop bugs,
CI/test-harness defects, gate false-positives, dashboard faults, cost-accounting
gaps, drainer routing, watchdog behaviour. It applies whether the defect surfaced
from a reaped dispatch, a failed check, your own tick, or a subagent's report.

Three carve-outs, all narrow:

1. **`needs-triage` for a wedge** — the stale-heartbeat recovery path keeps filing
   `needs-triage` with the run-log tail. Unchanged.
2. **hydra-grill's gate-fail handoff, posted on the anchor issue** — a `## hydra-grill
   handoff` comment plus the `hitl-grill` move through the lifecycle seam (ADR-0034 §8.1) is a design-concept
   escalation on the anchor issue itself, not an issue you are promoting. Unchanged.
3. **Runaway-subagent issues (#395)** — a hard-cap breach is an incident, not a
   proposal. Unchanged.

Target-scope work is unaffected: `dev_target` anchors come from the Target board,
which you do not author.

Why this rule exists — the measured churn it cut — is in
`hydra-autopilot-operator-guide.md` § The admission rule (sibling of this
SKILL.md). Read it before proposing to relax the rule.

## Safety rules

1. NEVER modify the orchestrator working tree (`~/hydra`) or the Target workspace (`$TARGET_WS`, from the Target facts seam) directly.
2. Worktree-guard preamble is mandatory for every code-writing dispatch — the default variant for `dev_orch` and every other class whose plan action carries `isolation: "worktree"`, the self-isolation variant (`_fragments/target-self-isolation-preamble.md`) for every class whose action carries `isolation: "self"` (never the default: its cwd-ABORT clause false-aborts a class launched without `isolation="worktree"`, issues #4178/#4476).
3. One subagent per pipeline slot.
4. Token budget is a hard cap; subagent caps (#395) bound a single misbehaving subagent.
5. `hydra-architect` is operator-only.
6. Phase 7 is the only path to the end-of-run digest (idempotent shutdown).
7. Self-filed orchestrator defects are filed `hitl-grill`, never `ready-for-agent` — see the admission rule above. Only the operator promotes.
8. The forbidden-ending preamble (issue #3866) is class-selected, exactly one block per code-writing dispatch: `dev_orch` gets the flat Agent-tool ban, `qa_orch` gets the blocking-fan-out variant (issue #4272), `dev_target` gets the delegated-mode variant (issue #4196) — never two of these composed on the same dispatch.
