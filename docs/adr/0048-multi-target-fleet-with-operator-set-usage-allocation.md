---
status: accepted
---

# ADR-0048: Multi-Target Hydra: one brain, a Target registry, and operator-set usage allocation

Source: wayfinder map #5965. Each Decision names the map ticket that decided it; that ticket's
resolution comment is the primary source and holds the facts found and the options rejected.
**Supersedes ADR-0002 and ADR-0003 in full. Amends ADR-0013, ADR-0025 and ADR-0026.**

Operator direction (2026-12-07): Hydra should work on many Targets at once, so it can evolve by trial
and error across them. The operator sets each Target's share of usage in one git-tracked file and
changes it occasionally. Current Targets keep running; new ones start on demand. The point is
**builder evolution**, not raw output.

**Rollout.** These Decisions are the design; the implementation epic built from this map delivers
them slice by slice. Until the slice for a Decision merges, today's single-Target code is the running
behaviour. Do not cite this ADR to skip or pre-empt a slice, and do not "fix" single-Target code
toward this design outside the epic.

## Decision

### Decision 1: One autopilot brain; the Target is a dispatch parameter (#5968)

- One orchestrator service and one autopilot session serve every Target. There is no per-Target
  autopilot and no systemd fleet. ADR-0002's "add another unit file" argument fails the
  single-Target inventory (#5966): a fleet would rename every global surface per instance and still
  need a referee above the autopilots to split one account's quota.
- **The realm split stays.** The `_orch` and `_target` class families remain separate. Only `_target`
  dispatches carry a **Target id**. The orchestrator is not "Target #0": the `orchestrator` allocation
  line *is* the `_orch` family. The tier ladder, the Verifier Core and the `hydra-dev` /
  `hydra-target-build` split keep their shape.
- **Slots are keyed by (class, Target)** under one global concurrency cap (Decision 5). A wedged
  Target cannot hold another Target's slot. Cooldowns, class-pause and the triage, stale and blocked
  stamps become per-Target the same way.
- **Two per-Target stops.** An emergency stop is a runtime **Target pause** key, shaped like the
  class-pause key, which drains that Target's slots at once without a T4 PR. A planned wind-down is
  a 0% line in the allocation file (Decision 3).
- **Stays global:** account quota and every back-off derived from it, the global pause and emergency
  brake, the Pace Gate, the run ledger and heartbeat, the autopilot state files under `/tmp` (their
  contents become per-Target; the files are not split), the GitHub REST quota, the Verifier Core and
  the tier ladder.

### Decision 2: The Target registry is the only source of Target identity and host resources (#5972)

- **Home:** `config/fleet/targets.yaml`, **T3**, one entry per Target: id, repo, workspace, base
  branch, worktree root (default `<workspace>/.worktrees/`), optional web URL, CI runner, lifecycle
  state. It replaces the target env file and its three systemd drop-ins, the autopilot-only Target
  repo variable, `$HYDRA_CONFIG_PATH` for direction docs, the autopilot scope knob and the
  target-swap runbook. "orch-only" becomes every Target at 0%; "target-only" becomes `orchestrator`
  at its minimum.
- **Amends ADR-0026's boundary:** registry = where the Target is and what host resources it gets;
  Target Manifest = how its build and gates run. The service reads the registry; the manifest stays
  in the Target repo, read fresh.
- **Three independent controls, not one state machine.**
  - **Target lifecycle** (registry): `onboarding` (registered, never dispatched) → `active`
    (dispatchable) → `retired` (no dispatches, worktrees pruned, board left read-only; coming back
    means re-onboarding).
  - **Allocation share** (allocation file): an `active` Target at 0% is **Mothballed**; it resumes by
    setting a share above 0.
  - **Target pause** (Redis runtime key): an emergency drain, orthogonal to the other two.
- **Readiness check** gates `onboarding` → `active`. It is a deterministic script, never an agent's
  claim, and requires all five: (1) a GitHub repo and a local checkout at the registry workspace;
  (2) a valid Target Manifest; (3) a Target Vision and Target Outcomes in the Target's `.hydra/`;
  (4) a board with Hydra's label set; (5) CI with a required `test` check, branch protection,
  auto-merge, and its runner online. The brain skips a failing entry and reports why. A
  risk-critical surface is not required.
- **Direction docs move to `<target>/.hydra/direction/`** (vision, outcomes, priorities, goals), read
  fresh like the manifest. `config/direction/` and its mirror-drift check (#1791) are retired.
  `config/orchestrator/vision.md` stays.
- **Lean Target vs Full Target** is derived from the manifest, not stored: an empty risk-critical
  surface is Lean, a non-empty one is Full. Promotion is a manifest PR in the Target repo.
- **Prospecting experiments stay outside the registry and the allocation.** They charge the
  `orchestrator` line by the anchor-repo rule. A Prospect enters the registry only when promoted to a
  Lean Target, at `onboarding`.
- **Target Onboarding.** The operator creates the GitHub repo (an external-account action, ADR-0005),
  supplies secrets, and later sets the share. An operator-invoked scaffold (one script and one skill)
  does the rest: clone, manifest and `.hydra/direction/` stubs, CI workflow, board labels, branch
  protection and auto-merge, a dedicated runner, and the registry PR adding the entry as
  `onboarding`. Vision and Outcomes are grilled from the operator, never invented.
- **Host resources.** One shared helper reads every non-retired entry's worktree root for both the
  write fence and the orphan prune; their hardcoded root lists go away. A Target without a web URL is
  skipped by web health checks, its unit name stays derived as `<id>-web.service`, and a test forbids
  two Targets sharing a port. Each Target gets one dedicated CI runner (`~/actions-runner-<id>`),
  because runners are repo-scoped on a personal account.
- **Consistency (schema test).** Every non-`orchestrator` allocation key names a non-`retired`
  registry entry. An `onboarding` Target may hold a line but receives nothing; its share is idle
  share. A Target can be retired only once its line is 0% or removed, so retiring is a T4 allocation
  PR followed by a T3 registry PR.

### Decision 3: The allocation file, the orchestrator line, and the goal hierarchy (#5970)

- **`config/fleet/allocation.yaml` holds the shares and the global concurrency cap, and joins the
  Verifier Core (T4).** Only the operator edits it. Agents may *suggest* a reallocation (retro,
  digest, a `hitl-grill` issue) but never merge a change to their own share.
- **Orchestrator self-work is a required Allocation line**, `orchestrator`, with a schema-enforced
  minimum of 10 and a starting value of 25. It is steered by the same deficit dispatch as every
  Target line. There is no separate floor mechanism.
- **Supersedes ADR-0003; the goal hierarchy is reversed.** Builder capability is terminal; outcomes
  across Targets are the fitness signal that proves it. ADR-0003 rejected "capability is terminal"
  because it would lose the feedback signal. N Targets give a stronger signal than one, so that
  reason no longer holds.
- **Charge by anchor repo.** A dispatch whose anchor is on `gaberoo322/hydra` charges `orchestrator`;
  one whose anchor is on a Target board charges that Target. An orchestrator defect found during
  Target work charges `orchestrator` and carries a `from-target:<id>` provenance label.
- **Allocation overhead** is a closed list charged to no line and reported: the autopilot brain's
  own turns, wedge and stale-heartbeat recovery, runaway-subagent incidents, `hydra-target-incident`,
  and health/doctor. Interactive sessions and orphan subagents are overhead too (Decision 4).
- **The admission rule is unchanged.** Self-filed orchestrator issues still go to `hitl-grill`. The
  line limits *how much* self-work runs; admission limits *which*.

### Decision 4: Usage is measured in OTel `cost_usd`, Hydra's only usage source (#5969)

- **Unit:** summed `cost_usd` from Claude Code's OTel `api_request` log events: a **list-price usage
  unit** (Anthropic's list-price weighting, computed by Claude Code; not dollars, no coefficient table
  of ours). It replaces Quota Weight. Dispatch count, wall-clock, raw tokens and hand-kept weights
  were rejected (#5967 measured how far apart they land).
- **Charged:** autopilot dispatches only, nested children included. Shares are computed over the
  charged total. Non-Anthropic work charges 0 and is reported separately. One blended share per line;
  model-family weekly caps stay with the global quota back-off.
- **Ingest:** a logs route on the existing fail-closed OTel receiver (`src/api/otel.ts`) keeps
  `api_request` events only and dedupes on `request_id`. The beta trace-span route and its store are
  retired. Identity fields (email, account and org ids) are dropped at ingest and never stored.
  Telemetry is enabled host-wide through the user Claude settings; prompt and tool-detail logging
  stay off.
- **Target join:** when the autopilot stamps a slot or launches a signal-class dispatch, it records
  `agentId → (dispatch, Target)`. Ingest resolves each event's `agent_id` through that record, walking
  `parent_agent_id` up to the root dispatch. Unresolved events and events with no `agent_id` are
  overhead. The undercount from a process killed before its batch flushes is accepted.
- **In-flight charge:** an open dispatch charges its line `max(actual so far, rolling median for
  (class, Target))`, falling back to the class median across Targets, then to actual alone. Once it
  completes, the charge is the actual. This stops one turn from filling every slot for the same line.
- **Retired:** reap's final-context token figure, its two ledgers and their consumers; the Quota
  Weight env vars and per-category burn weights; and the transcript fold, after a one-week parity
  check once its usage views read OTel. The class-stats scoreboard moves to `cost_usd`.
- **Advisory fit report:** a periodic check of how well summed `cost_usd` tracks the OAuth
  utilization meter. It changes nothing and files nothing; a degraded fit is the operator's signal
  to revisit the unit.

### Decision 5: Allocation is weighted fair queueing over a 7-day window (#5971)

- **Window:** 7-day rolling, hard edge (matches the weekly quota window and the class-stats window).
- **No banking.** An idle line neither accrues credit nor counts as behind, so a returning Target gets
  its fair rate from the moment it has work, not a burst. No shortfall cap is needed.
- **Active line:** a line with a dispatch in flight, or eligible work that was not served this turn.
  A paused Target, a 0% line and an `onboarding` Target are never active. A line's expected share for
  a turn is its weight over the sum of active weights, so idle share flows to active lines in
  proportion. **Deficit** over the window = Σ(expected share × charged usage that turn) − Σ(the
  line's actual charges).
- **A share is a target under contention, never a ceiling.** If a slot is free, the Pace Gate admits,
  and no under-share line has eligible work, an over-share line still dispatches. This corrects
  #5970's "both a target and a cap" wording: an over-share line loses every contended slot; it is
  never blocked. The orch-realm weekly-share guard (#4161) is retired.
- **Ordering:** across lines by normalized deficit (deficit ÷ expected); within a line by
  `decide.py`'s existing class order. Allocation-overhead classes bypass both the ordering and the cap.
- **Global concurrency cap:** 8 top-level autopilot dispatches, pipeline and signal (nested children
  not counted), stored in the allocation file. Basis: today's pipeline ceiling, four times the
  measured p94 concurrency, and two per CI runner. Every active Target's dedicated runner shares this
  host, so revisit the cap when runners are added.
- **No preemption and no per-line slot reservation.** A newly active line waits for a free slot.
  **Revisit trigger:** slot-wait p95 above 30 minutes on a non-zero line for a full window
  (Decision 6 defines slot-wait). No config knob, no alert.
- **Edits** to the allocation file take effect on the first scheduler turn after merge and deploy,
  against the existing 7-day actuals: no reset, no ramp.
- **Retention:** raw `api_request` events 30 days; the per-turn active-line record 8 days; the
  in-flight median uses a 7-day lookback with a minimum sample matching class-stats.
- **Fail open.** If the OTel ledger is unreadable, empty or stalled (a dispatch recorded after the
  newest usage event has gone a grace period with no usage arriving), the scheduler keeps
  dispatching, ordering lines round-robin weighted by allocation, logs an advisory and reports "unmetered". It never
  pauses (the ADR-0032 / #4161 direction).

### Decision 6: The operator sees allocation on the Health page; the capacity floor is retired (#6053)

- **One deficit computation.** `/api/allocation` serves the ledger snapshot (lines, set and actual
  shares, deficit, metered) and the scheduler orders by the same function. Neither the endpoint nor
  the panel recomputes it.
- **Allocation panel on Health**, replacing the capacity chip, next to the cost panel. One row per
  line: set %, actual 7-day %, actual 7-day `cost_usd`, normalized deficit, in-flight top-level
  dispatches, lifecycle (Mothballed for a 0% line), pause flag. Above the table: a set-vs-actual bar
  and global-cap occupancy. A footer row shows Allocation overhead (7-day amount and % of total),
  broken down by Target where a dispatch carries a Target id. No time series in v1.
- **Unmetered:** the panel shows "unmetered since <time>" through the dashboard's shared UNKNOWN
  status treatment, greys the actual and deficit columns, and the turn snapshot carries
  `metered: false`. A dashboard alert fires only after more than 1 hour unmetered.
- **Slot-wait** (per line): time from the first turn where the line had eligible work but was held
  back only by the global cap, to the turn it was dispatched. Shown as p50 and p95 over the window.
- **The cycle-count capacity floor is retired wholesale**: both capacity modules under `src/`, both
  `/api/capacity` routes, all five writers, `metrics/orchestrator-share.txt` and its publisher. The
  turn snapshot's capacity field becomes `allocation`; Builder Health's self-improvement tile becomes
  "orchestrator line: actual vs set". Retirement lands with or after `/api/allocation`, so Health is
  never blank.
- **The `orchestrator-self-improvement-share` outcome row is deleted**, not moved; it encodes the
  superseded floor.
- **Per-Target health stays out of the allocation view.** Target-scoped panels (board, outcomes)
  gain a Target selector.

### Decision 7: Target skills take a Target id through one seam; Target rules live with the Target (#6054, #6021)

- **One skill per class**, parameterised, never per-Target copies. The Target seam
  (`scripts/target/print-target-facts.ts`) gains `--target <id>`, resolved through the registry. Every
  `_target` dispatch prompt names the id and every seam call passes it. An unknown or `retired` id
  exits 1 with nothing exportable: fail closed. An `onboarding` id resolves only for the scaffold and
  readiness path.
- **A manual run with no id** resolves to the only `active` Target when exactly one exists; otherwise
  it aborts and lists the active ids. Autopilot dispatches always pass the id.
- **Fleet-wide callers** (watchdog, branch prune, write fence, turn snapshot) iterate active registry
  entries instead of picking one.
- **Risk-critical rules are read per Target.** Every reader of the risk surface (QA verdict, mutation
  gate, design concept, risk-core check, experiment guard, reviewer commit, turn snapshot) funnels
  through the manifest-root resolver in `scripts/target/target-risk-surface.ts`. That one seam takes
  the Target id and drops its ambient workspace fallback, so a missing id fails closed. The turn
  snapshot emits the surface per Target. The manifest's mutation kill-floor is read (an env override
  stays the operator's), and the one-way-door detector is passed the dispatch Target's surface.
- **Rule homes, by kind.** Repo facts go in the Target Manifest; the base branch is derived from the
  Target checkout's `origin/HEAD` at seam time and exported, so no `main` literal remains in a
  playbook. Host facts (service, port) go in the registry. Prose rules go in the Target's own docs
  (CLAUDE.md, design ADR, domain docs), reached through the seam's Target capabilities. No per-skill
  overlay files.
- **Copied Target vocabulary in a Hydra playbook is a bug.** The playbook vocabulary guard
  (`scripts/ci/playbook-vocabulary-ratchet.ts`) is extended to catch it. The portfolio-nav rule in
  `hydra-target-qa` moves into the Target's design ADR, and QA grades against whatever design ADR the
  seam declares.
- **Amends ADR-0025:** "single-realm" means **one Target per incident run**. Each
  `hydra-target-incident` dispatch carries exactly one Target id (the post-merge watcher passes the id
  of the merge it watched) and touches only that Target's tree, never another Target's and never
  `~/hydra`. It remains Allocation overhead; the id is for routing and reporting. ADR-0025's literal
  `~/hydra-betting` realm reads as "the dispatch's Target, resolved through the registry".

### Decision 8: Cross-Target learning: where the fix lives decides (#5973)

- **Classifier:** a lesson whose fix lands in the Hydra repo is a **builder lesson** at once, even if
  one Target saw it. A lesson whose fix lands in a Target repo is a **Target quirk**. Recurrence
  across Targets is the *promotion* signal, not the classifier.
- **Quirk text lives in the Target repo's agent-loaded docs** (CLAUDE.md, CODING_STANDARDS.md),
  through a normal Target-board issue or PR. Hydra keeps only a counting ledger keyed by
  (canonical cue, Target). No lesson text in Redis; no separate lessons file.
- **Promotion:** when a canonical cue has crossed the promotion threshold on each of at least two
  distinct Targets, Hydra files one `needs-triage` builder issue on the Hydra repo citing both
  Targets' evidence. Matching is by canonical cue only. Differently worded duplicates are merged by
  adding an alias to the cue alias table in `src/pattern-memory/escalation.ts`, never by judgement at
  promotion time. Target-side rules stay until the Hydra fix merges; nothing removes them
  automatically.
- **One retro.** `hydra-retro` loops its Target sub-pass over every `active` registry Target (its own
  caps and seen-cues per Target) and then runs the promotion check. **`hydra-target-retro` is
  retired**; its pure core is folded in or deleted.
- **Friction Pattern Memory keys gain a Target dimension**, feeding the promotion ledger. Real-time
  escalation still goes to the Hydra repo.

### Decision 9: Keys that number an issue or PR carry the repo (#5966, #5973)

Design-concept, reflection and PR-link Redis keys are keyed by a bare issue or PR number, which
collides across repos. Each gains a repo qualifier at its accessor in `src/redis/`, the way the
lifecycle keys already carry the repo (ADR-0047). Existing Orchestrator keys migrate or dual-read
until drained; the accessor seam (ADR-0009, ADR-0017) is the only place that changes.

### Decision 10: Vocabulary

These terms are defined here and enter `CONTEXT.md` in the slice that lands each one's code:
**Target** (rewritten: a product Hydra builds; there are several), **Target id**, **Target pause**,
**Target Registry**, **Target lifecycle**, **Mothballed**, **Readiness check**, **Lean Target** /
**Full Target**, **Target Onboarding**, **Allocation line**, **Allocation overhead**, **Active
line**, **Deficit**, **list-price usage unit** (replaces **Quota Weight**). The **Target Manifest**
entry's env-var boundary becomes the registry boundary (Decision 2).

## Consequences

- **ADR-0013 is amended, not superseded.** Decision 1 (generality lives in the swap, never in the
  session) and Decision 4 (target-agnosticism is a defended invariant) stand. Several swaps now run
  at once, so "single-target" in its title describes each Target's specialisation, not the instance.
  Its Decision 3 reconciliation of ADR-0002 and ADR-0003 falls with them: the 25% figure survives
  only as the `orchestrator` line's starting value.
- ADR-0010 and ADR-0028 mention the 25% floor as context; read that as the `orchestrator` line.
- Adding Targets adds runner processes and CI load on one host. The cap in Decision 5 is the lever;
  moving repos into a GitHub org to share a runner pool is an account change, out of scope here.

## Out of scope

- **Adding Claude accounts or other providers for more capacity.** This ADR divides the usage Hydra
  has; buying more is an ADR-0005 external-account decision.
- **Session-general building.** ADR-0013's "generality lives in the swap" holds per Target.
