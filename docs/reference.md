# Hydra Reference

On-demand reference material. Not loaded automatically — read when needed.

For module roles and file structure, explore `src/` directly — static inventories rot faster than code changes. Every table-shaped inventory (Redis keys, streams, routes, config, env vars, tier paths, dispatch classes, units and scripts) is **generated** under `docs/generated/` and drift-guarded in CI; this file keeps only the per-subsystem narrative those tables cannot carry.

## Redis Keys

Generated: see `docs/generated/redis-keys.json`. Keys are typed behind the Redis Adapters (`src/redis/*.ts`, ADR-0009); the inventory lists each family's pattern, accessors and serving routes.

## Event Bus

Generated: see `docs/generated/streams.json`. The Redis Streams event bus lives in `src/event-bus.ts` and fans out over WebSocket to dashboard clients; consumer groups and retention are rows of that inventory.

## API Endpoints (port 4000, all under /api)

Generated: see `docs/generated/routes.json`. Routes are split into domain sub-routers in `src/api/` (each exports a `create*Router(eventBus?)` factory) and classified by `src/operator-actions/parity.ts` (ADR-0034 §9); `POST /kill` and `POST /research/start` were retired under ADR-0024 §3 (issue #4638). The operator work queue is `GET /api/autopilot/work-queue`, a projection over GitHub-board issues (`src/autopilot/work-projections.ts`); the Redis anchor-queue lists were retired (ADR-0031 / ADR-0036) and their readers removed (#5570).

## Target Outcomes (issue #241, ADR-0003 + ADR-0015)

The active Target's `.hydra/direction/outcomes.yaml` (read fresh through the Target Registry, `src/target/direction.ts`) declares the structured contract between target vision (prose) and orchestrator behavior (code). Loader: `src/outcomes.ts`. API: `GET /api/outcomes`.

**Schema (per outcome):**

| Field | Required | Type | Notes |
|---|---|---|---|
| `name` | yes | string | Unique identifier; lowercase + dashes |
| `kind` | yes | `leading` \| `terminal` | `leading` = usable inside Tier-2 5-cycle holdback windows; `terminal` = ultimate goal, too slow for holdback |
| `direction` | yes | `up` \| `down` | Favorable direction for the value |
| `source` | yes | `file` | Adapter dispatch in `getOutcomeValue`. `file` is the only implemented source (#933); a non-`file` value fails schema validation |
| `query` | yes | string | Source-specific lookup (for `file`: a path resolved against `HYDRA_ROOT` holding a single numeric value) |
| `baseline` | yes | number | Starting reference |
| `target` | yes | number | Goal value |
| `noise_epsilon` | no (default 0) | number | Absolute change below this is treated as no-move |
| `attribution_window_ms` | no | number | Per-metric attribution-window duration in ms (#2632); omit ⇒ the recorder's conservative default. Only meaningful for `leading` |
| `holdback` | no (default `include`) | `include` \| `exclude` | `exclude` marks a leading outcome as market-driven / display-only: still read, trended and attributed, but never drives an Outcome Holdback revert (#4413). Inert on `terminal` outcomes, which are never holdback-eligible. Replaces the retired hardcoded name set in `src/holdback-policy.ts` |

(The `stuckness_threshold_cycles` field was removed in ADR-0010 along with the detector it fed.)

**Source adapters:** `file` is the only implemented source (reads a number from a path resolved against `HYDRA_ROOT`). The earlier `api`, `prometheus`, and `sql` arms were unimplemented stubs (logged + returned `null`); they were removed in #933 — a single real adapter is a hypothetical seam, not a real one (LANGUAGE.md), so the `OutcomeSource` union was narrowed to `file` and a non-`file` `source:` now fails schema validation. The dispatch switch re-opens for a genuine reason the day a second source lands (see the `FUTURE SOURCES` note in `src/outcomes.ts`). The YAML parse (comment stripping + scalar coercion + document walk) lives in its own Module `src/outcomes-yaml.ts` with its own test surface (`test/outcomes-yaml.test.mts`), separate from `validateOutcome`'s outcome-specific rules.

**Error handling:** `loadOutcomes()` never throws. Returns `{ ok: false, errors: string[] }` on parse / schema violations. Missing file is `{ ok: true, outcomes: [] }` so projects start with no outcomes declared without crashing.

**Dependency chain:** Foundational for ADR-0004 work-order — #244 (Tier-2 outcome holdback) imports `loadOutcomes` and `getOutcomeValue`.

## Workless back-off (issue #6185)

An autopilot run that ends idle with zero dispatches stamps a workless window that lengthens with each consecutive empty exit, up to a ceiling. The window rule is `worklessWindowSec` in `src/redis/workless-hint.ts`; the ceiling is overridden by `HYDRA_WORKLESS_BACKOFF_CEILING_SEC` (default and parse rule: `worklessBackoffCeilingSec` in the same file). The consecutive-empty-exit counter is the `hydra:autopilot:workless-streak` row of `docs/generated/redis-keys.json`; it is bumped from `endRun` in `src/autopilot/runs.ts`. A verified move of an issue into `ready-for-agent` clears both the hint and the streak: the lifecycle seam calls `clearWorklessOnReady` (`src/lifecycle/seam.ts`) from `advance` and `operatorAdvance`, bound in `defaultSeamDeps` to `clearWorklessBackoff` (`src/redis/workless-hint.ts`).

## Class pause (issue #5936)

An operator-only, durable pause for one dispatch class. The pausable set is closed (`PAUSABLE_CLASSES` in `src/autopilot/control-schemas.ts`); its only member is `experiment_target`, and any other class answers 400 `class-not-pausable`. The record is one Redis JSON blob at `hydra:autopilot:class-pause:<class>` (`{paused, reason, since}`, no TTL; absent means not paused). It is independent of the Autopilot pause and the emergency brake, and nothing but the route below writes it.

```bash
# pause (a reason is required, at most 500 characters)
curl -s -X POST http://localhost:4000/api/autopilot/class-pause/experiment_target \
  -H 'content-type: application/json' -d '{"paused":true,"reason":"<why>"}'
# read
curl -s http://localhost:4000/api/autopilot/class-pause/experiment_target
# unpause
curl -s -X POST http://localhost:4000/api/autopilot/class-pause/experiment_target \
  -H 'content-type: application/json' -d '{"paused":false}'
```

While paused, the class gets no new dispatch in either mode; a running subagent finishes and its open Target PR is left as it is. The Turn Snapshot shows the signal `experiment_target_operator_paused` and `observability.experiment_target_pause`. A failed pause read closes the class for that turn (degraded field `operatorPause`), and a corrupt stored record reads as paused.

Per Target: add `?target=<target id>` to any of the three calls and the pause is that Target's own, at `hydra:autopilot:class-pause:<class>:<target id>` (#6067). A Target's read is paused when its own key OR the class-wide key is set, so a class-wide pause already in Redis keeps holding every Target. `experiment_target_operator_paused` in `targets[<id>].signals` is that Target's own answer.

## Target pause (issue #6067)

An operator-only, durable pause for one **Target** (CONTEXT.md "Target pause", ADR-0048 Decision 1). The record is one Redis JSON blob at `hydra:autopilot:target-pause:<target id>` (the class-pause shape; no TTL; absent means not paused), owned by `src/redis/target-pause.ts`. Nothing but the route below writes it. Pausing an id that is not a non-retired registry entry is a 400 (the registry's failure code); clearing is accepted for any well-formed id so a pause can always be lifted.

```bash
# pause (a reason is required, at most 500 characters)
curl -s -X POST http://localhost:4000/api/autopilot/target-pause/<target id> \
  -H 'content-type: application/json' -d '{"paused":true,"reason":"<why>"}'
# read
curl -s http://localhost:4000/api/autopilot/target-pause/<target id>
# unpause
curl -s -X POST http://localhost:4000/api/autopilot/target-pause/<target id> \
  -H 'content-type: application/json' -d '{"paused":false}'
```

The Turn Snapshot carries it as `targets[<id>].paused`; a read that cannot be trusted is `paused: true` plus a degraded marker for that Target, and a corrupt stored record reads as paused. The `decide.py` normaliser reads an absent or non-boolean `paused` as true.

## Target identity

Every Target's name, repo, workspace, base branch, web URL and CI runner come from its entry in the Target Registry, `config/fleet/targets.yaml` (reader `src/target-registry.ts`, ADR-0048). No environment variable names a Target. A caller with a Target id uses `lookupTarget(id)`; a fleet scan uses `listActiveTargets()`.

`src/target-config.ts` serves callers that name no Target. `getTargetWebUrl()` answers for the single `active` entry and throws `TargetUnresolvedError` (`err.code` `target-unresolved`, the registry's own code in `err.registryCode`) when there is none, when several are active, or when the registry does not load. Never default around that error: a guessed Target is another Target's service.

`HYDRA_TARGET_REGISTRY_PATH` points the reader at another registry file; tests use it. `HYDRA_TARGET_NAME`, `HYDRA_PROJECT_WORKSPACE`, `HYDRA_TARGET_GITHUB_REPO`, `HYDRA_TARGET_WEB_URL`, `HYDRA_TARGET_REPO` and `HYDRA_CONFIG_PATH` are retired: nothing reads them, set or unset. The `TARGET_*` names a playbook uses are shell variables that the seam preamble exports for that run.

To start, stop or change a Target, see [`docs/target-swap-runbook.md`](./target-swap-runbook.md).

## Target worktree lifecycle (issue #2115 / #2465 / #3136 / #4177)

A code-writing dispatch into the Target (`hydra-target-build`) runs in a fresh worktree under the Target's registry worktree root (`config/fleet/targets.yaml`; relocated off `/dev/shm/hydra-worktrees/` in issue #4177 — see below), on a branch named `feature/claude-cycle-<timestamp>`. On a **clean** finish the harness removes the worktree and the branch is deleted. When a dispatch **crashes or exits uncleanly**, the worktree dir *and* its `.git/worktrees/<id>` registry entry survive with the feature branch still checked out — and because git refuses `git branch -D` on a branch a registered worktree still holds, that stale branch cannot be reclaimed until its worktree is removed.

**Why `web/.worktrees/`, not `/dev/shm` (issue #4177, prevention half of #4175):** the prior `/dev/shm/hydra-worktrees/` location had no `node_modules` ancestor, so a per-worktree `npm ci` install (~975M RAM per concurrent worktree) or, worse, a reach-back symlink straight at `~/hydra-betting/web/node_modules` was needed. On 2026-08-19 that symlink let a destructive install step inside a worktree wipe the main checkout's real `node_modules`, taking down six money-critical Target services for ~70 minutes (issue #4175). Nesting the worktree under `~/hydra-betting/web/` instead lets Node's upward module-resolution walk find the real `web/node_modules` as an ancestor with **no symlink and no per-worktree install** — the walk is a resolver *read*, so a destructive `rm -rf node_modules/` inside the worktree only ever targets a local path that was never created there, and has nothing to destroy. `~/hydra-betting/.worktrees/` (not nested under `web/`) would NOT work — the walk from `<wt>/web/src` never reaches `~/hydra-betting/web/node_modules` unless `.worktrees` sits directly inside `web/`.

Two reclaim paths remove those orphans, both delegating to the one pure classifier + orchestration in `src/worktree-orphan.ts` (`classifyOrphanWorktree` / `pruneFleetTargetWorktrees`, which scans each non-retired Target of `config/fleet/targets.yaml` once and fails closed on a registry load failure):

| Path | When | Where |
|---|---|---|
| Startup prune | Once per process boot, before the stale-branch sweep | `src/index.ts` |
| Hourly housekeeping chore | Every housekeeping tick (`worktree-orphan-prune`) | `src/scheduler/chores/worktree-orphan-prune.ts` |

The hourly chore (issue #3136) is the backstop for orphans created *between* restarts — a mid-cycle crash whose worktree only crosses the 6h age floor hours later would otherwise survive until the next boot and fail the branch-cleanup path on every tick. Both paths apply the **same never-touch-first liveness discipline**: a worktree is reclaimed ONLY when it is not the main tree, not the current branch, inside that Target's registry worktree root, not held by a **live** agent PID (`kill -0` probe; an invalid/unknown PID is treated as live), and past the **6h age floor** (`DEFAULT_WORKTREE_MIN_AGE_SECONDS`) — so an in-flight dispatch that has not yet written its lock file is never destroyed. The reclaim is idempotent (a second run over an already-clean set is a no-op) and never-throwing. Triggered cleanups surface on the `[Housekeeping]`/`[Hydra]` log channel (a clean tick is silent). Worktrees **outside** a Target's registry worktree root are deliberately left for the broader `hydra-branch-prune` skill's multi-pass GC.

## Ratchet-tighten chore (issue #5775, epic #5772)

A ceiling Ratchet measuring below its committed baseline passes with a hint, so baselines drift above the tree. The daily `ratchet-tighten` housekeeping chore (`src/scheduler/chores/ratchet-tighten.ts`) lowers them: in a fresh detached worktree off `origin/master` it runs `npx tsx scripts/ci/ratchets-tighten.ts --json` and, when the result's `files` list is non-empty, opens ONE PR from the fixed head branch `hydra/ratchet-tighten` (label `skip-changelog`, never merged by the chore) or force-pushes a fresh commit to the open one. The exit code is not the success signal (exit 2 is steady state in a fresh worktree); the parsed `files` list is. An independent path guard requires the worktree's changed set to equal the written files, sit inside the reported ceiling baselines and contain no `isVerifierCore` path, else the outcome is `refused` and nothing is pushed. Outcomes: `opened`, `updated`, `unchanged` (open PR already byte-identical), `no-slack`, `refused`, `failed`. The run takes ~90s, so the chore's work thunk launches it detached behind a single-flight latch; the cadence stamp (`hydra:housekeeping:ratchet-tighten:last-run`) is written when the run settles, whatever the outcome.

## Modification Tiers (issue #243, ADR-0001 + ADR-0004 + ADR-0015)

Every PR is classified by blast radius on the monotonic ladder **T1 (shallowest) → T4 (deepest)** based on the files it touches; required verification depth ascends with the tier (ADR-0015 replaced the old "who merges this" framing with "how much verification it must clear", and renamed the deepest tier from *Untouchable Core* to *Verifier Core*). The classifier (`src/tier-classifier.ts`) is invoked by the `tier-gate` CI job and exposed at `GET /api/tier?files=a,b,c`. The per-tier path lists are generated — see `docs/generated/tier-paths.json`.

| Tier | Required verification depth |
|---|---|
| **T1 — Prompt-shaped** | CI green + QA PASS, then auto-merge |
| **T2 — Skill / verification** | CI green + QA PASS, then auto-merge; **Outcome Holdback** (post-merge watch + auto-revert if Target Outcomes regress) |
| **T3 — Core `src/` + demoted infra** | CI green + QA PASS (adversarial reviewer, raised mutation floor, scope-clean), then auto-merge |
| **T4 — Verifier Core** | CI green + the SHA-bound `Verifier-Core deep-QA: PASS @ <sha>` marker, verified by the base-ref `deep-qa-gate` required check (the Live-Gate Invariant, ADR-0020). The 7 Verifier Core files; the operator is reached only through an exhausted remediation loop (a 2nd failed deep-QA pass) |

Every tier auto-merges once it clears its depth: tier names verification depth, not merge authority (ADR-0015).

**Multi-file PRs:** the highest tier wins (most verification / scrutiny).

**Verifier Core list (`VERIFIER_CORE_PATHS` / `isVerifierCore` in `src/untouchable.ts`):** `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `.github/workflows/deep-qa-gate.yml`, `scripts/tier-classify.ts`, `src/tier-classifier.ts`, `src/untouchable.ts`, `config/fleet/allocation.yaml`. History: ADR-0015 (#737) and ADR-0020 (#847); `config/fleet/allocation.yaml` is listed for authority rather than verification. The pre-#383 entries `src/gate.ts` / `src/verification.ts` / `src/post-merge.ts` / `src/control-loop.ts` / `src/redis-adapter.ts` no longer exist (removed with the codex cut-over, ADR-0006). "Untouchable Core" is the retired name for the Verifier Core.

**The `operator-approved` label:** the #744 emergency brake — a manual operator override, no longer a merge requirement. It is not what gates T4; the Deep-QA PASS marker is. GitHub doesn't enforce per-user labels natively, so the convention is that only the operator account (gaberoo322) applies it.

**Extending the T2 list:** add a path to `TIER_2_PREFIXES` or `TIER_2_FILES` in `src/tier-classifier.ts`. Note: `src/tier-classifier.ts` is itself a Verifier Core (T4) file, so the change clears the deep-QA marker.

**Adding a Verifier Core path:** modify `VERIFIER_CORE_PATHS` in `src/untouchable.ts`. Same self-protection — the file is in its own list.

**CLI wrapper:** `npx tsx scripts/tier-classify.ts <file1> <file2> ...` prints JSON `{tier, reason, files, operatorApproved, perFile}`. The legacy `--operator-approved` flag is accepted as a no-op and the exit code no longer encodes the tier. Accepts piped input (`gh pr diff --name-only N | npx tsx scripts/tier-classify.ts`).

## Outcome Holdback — Post-merge Regression Check (issue #786, ADR-0004 step 4)

T2, T3 and T4 merges are enrolled in an **Outcome Holdback** (issue #741): the orchestrator watches the **leading** Target Outcomes (declared in the Target's `.hydra/direction/outcomes.yaml`, kind `leading`) for a tier-aware window after the merge. If any leading outcome regresses unfavorably past its `noise_epsilon` vs the pre-merge baseline, the commit is **auto-reverted** via a `git revert` PR.

**This is the autopilot-only producer, not an in-process watcher.** The original in-process timer-watcher (with its `src/post-merge.ts` / `src/control-loop.ts` wiring and its tier-2 kill-switch key) was **deleted in the ADR-0006 codex cut-over** and is gone. The replacement is the **hydra-qa Post-merge Regression Check** (`docs/operator-playbooks/hydra-qa.md` → "Post-merge Regression Check"): request-scoped work the autopilot poll loop dispatches *after* a merge — no timer, no sampler, no long-lived loop (reintroducing one is the orphaned-recorder failure mode that retired the stuckness detector, ADR-0010). Holdback is read-only with respect to merge; its only action is to open a revert PR.

Implementation seam:
- `src/holdback.ts` — request-scoped producer: `enrollHoldback` (snapshot baseline), `checkHoldback` (sample, detect regression, enforce cap, emit events, return a `decision`), `reportRevertFailed`.
- `src/holdback-policy.ts` — the pure enrollment policy: which tiers enroll, the tier-aware watch window, and `isHoldbackEligibleOutcome`.
- `src/redis/holdback.ts` — typed Redis accessor for the per-merge baseline + per-day revert counter (ADR-0009 seam).
- `src/outcome-regression.ts` — `snapshotLeadingOutcomesChecked` / `detectRegressions` helpers (leading-only, null = no-data, `ok: false` = Outcomes unreadable).
- `src/api/holdback.ts` — `POST /api/holdback/{enroll,check,revert-failed,pending}` and `GET /api/holdback/enrolments`, the HTTP surface the playbook drives.
- `src/operator-channel/route-event.ts` — the consumer of the holdback.* events: `holdback.revert_failed` is a Page, the others are Morning Brief items (ADR-0045).

### Redis state

The per-merge baseline (`hydra:holdback:baseline:{commitSha}`, default 14d TTL) and the per-UTC-day revert counter (`hydra:holdback:reverts:{date}`, 7d TTL) are rows of `docs/generated/redis-keys.json`.

### Events

Published on `STREAMS.NOTIFICATIONS` (routed by `src/operator-channel/route-event.ts` to the Operator Channel):

- `holdback.reverted` — a leading outcome regressed and the revert was warranted. Payload: `{commitSha, prNumber, regressedOutcomes}`.
- `holdback.cap-reached` — per-day revert cap hit; the regression was surfaced but the revert suppressed. Payload: `{commitSha, prNumber, regressedOutcomes}`.
- `holdback.revert_failed` — the playbook's `git revert` / PR-open failed after a warranted revert. Payload: `{commitSha, reason}`.

### Tunables (named, env-overridable — ADR-0005)

Defaults live in `src/holdback-policy.ts` (windows), `src/redis/holdback.ts` (cap, TTL) and `src/outcome-regression.ts` (cycle length); documented in the Target's `.hydra/direction/outcomes.yaml`:

- `HYDRA_HOLDBACK_WINDOW_CYCLES` (default 5) — the T2 floor of the tier-aware watch window; `HYDRA_HOLDBACK_WINDOW_CYCLES_T3` (default 7) and `HYDRA_HOLDBACK_WINDOW_CYCLES_T4` (default 10) carry it up the ladder, clamped monotonic.
- `HYDRA_HOLDBACK_MAX_REVERTS_PER_DAY` (default 3) — global per-UTC-day revert cap.
- `HYDRA_HOLDBACK_BASELINE_TTL_SECONDS` (default 14d) — baseline-record TTL.
- `HYDRA_HOLDBACK_CYCLE_MS` (default 1h) — wall-clock per cycle, used to decide when a window has elapsed.

### Behavior guarantees

- **Terminal outcomes are excluded.** Only `kind: leading` outcomes drive the holdback decision — terminal outcomes are too slow for the window (ADR-0004; `outcomes.yaml` schema comment).
- **Adapter outages are no-data, not regressions.** A null reading on either side of the comparison never counts as a regression ("no false revert").
- **Enroll only fires when at least one leading outcome adapter returned data.** An all-null baseline makes every future regression unknowable, so such a merge sits as "no signal" rather than a false holdback.
- **Regression = unfavorable move past epsilon.** A favorable move, or a move within `noise_epsilon`, is not a regression.
- **Per-day revert cap precedes any revert.** Once the cap is reached the producer emits `holdback.cap-reached` and suppresses further reverts for the UTC day. The cap counter fails closed on a Redis error (treats the cap as reached) — a runaway revert loop is far more expensive than missing one revert.

### Scope (recap)

T1 (prompt-shaped) merges are never enrolled; T2, T3 and T4 always are, with the window deepening by tier (issue #741, building on the #786 T2 floor).

## Builder-health lifecycle fields (issue #5324, ADR-0047 Decision 9)

`GET /api/builder-health` carries three flat `Metric|null` slots from `src/aggregators/lifecycle-health.ts` (plus the two below from `autonomy-rate.ts`), each degrading to `null` independently (a dark tile, never a fabricated 0): `parentExceptionRate` (exception turns / turns, by cause — read from the `parent_exceptions` mirror `heartbeat.py` posts on each `POST /api/autopilot/turn` for turn_n and turn_n-1, de-duplicated on `(run_id, turn, cause, ts_epoch)`; live window bounded by the 7d run TTL), `firstPassQaYield` (from `QA-Verdict:` trailers only, one paginated `repos/<repo>/issues/comments?since=` read), and `parkRatePerArm` (parks / claims opened per cap arm). Park rate reads one write-time per-repo cap-events index (a ZSET scored by ts with a 30d trim; key builder `capEventsIndexKey` in `src/redis/lifecycle-journal.ts`), written in the same `MULTI` as the journal append it mirrors (the `hold-exits` mechanism: `appendLifecycleEntry` indexes every cap park / claim-opened unconditionally; its selector now carries only `holdExit`). `reviewRoundsPerMergedPr` and `operatorRescuesPerMergedPr` (#6189) come from the same dispatch→PR walk that yields `autonomyRate`: each reports `mean` (null, never 0, when `population` is 0), `total`, `population`, `mergedPrs` (merge volume, the same number in both), `unreadable`, `window`, `windowDays` and `baseline`; review rounds adds `unreviewed` (merged PRs with no `QA-Verdict:` trailer, never averaged in as 0), rescues adds `byKind`. A merged PR whose evidence cannot be read is excluded from both means and is non-autonomous with reason `rescue-evidence-unavailable`. Recorded baselines live in `config/orchestrator/builder-health-baselines.json`; the parent-exception baseline is accumulated by the re-runnable `npx tsx scripts/lifecycle-parent-exception-baseline.ts [--ledger /tmp/hydra-autopilot-state.json]`, which merges per-run rows keyed by `run_id` and records the real covered span.

## Claude Code telemetry ingest (issue #6058, ADR-0048 Decision 4)

`POST /api/otel/v1/logs` (`src/api/otel.ts`) is the only OTel ingest route. It is fail-closed: unset `HYDRA_OTEL_INGEST_KEY` answers 503 and a missing or wrong `x-hydra-otel-key` header answers 401, both before the body is parsed. It keeps only `api_request` log events and stores an allow-listed row (request id, event time, model, the four token counts, cost in USD micros, agent id, parent agent id) through `src/redis/otel-usage.ts`. Rows are deduped on request id and expire 30 days after their event day; identity attributes (email, user, account, organization, session ids) are never read.

Applying the block below is an operator step on the host; the repo never writes it. Put it in the host-wide user settings (`~/.claude/settings.json`) so every dispatch session exports:

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://localhost:4000/api/otel/v1/logs",
    "OTEL_EXPORTER_OTLP_LOGS_HEADERS": "x-hydra-otel-key=<ingest-key-placeholder>"
  }
}
```

Leave every `OTEL_LOG_*` content switch unset (user prompts, tool details, tool content and raw API bodies stay off), and configure no metrics or traces exporter.

## Allocation deficit (issue #6065, ADR-0048 Decisions 5-6)

`GET /api/allocation` (`src/api/allocation.ts`) serves the one allocation object, always with HTTP 200 (a degraded read is `metered: false` plus an `unmeteredReason`). It takes no query parameters. `src/allocation/snapshot.ts` reads the inputs and `src/allocation/deficit.ts` computes the object; the Turn Snapshot's `allocation` field carries the same body unchanged. `POST /api/allocation/turns` takes `{ activeLines: string[], slotWaits?: { line, waitMs }[] }` and records the lines active this turn plus the slot-wait samples the turn closed (a line's wait before the global concurrency cap admitted it); the server stamps the turn time. Its caller is `main()` in `scripts/autopilot/decide.py`, once per turn that ran under the cap and did not terminate. Samples live in a sibling per-UTC-day hash with the same expiry, and each line in the object carries `slotWaitP50Ms` / `slotWaitP95Ms` (nearest rank over the 7-day window, `null` with no samples). `inFlight` is populated whenever the usage read succeeded, including while `metered` is false, so the cap can bind before the ledger fills. A dispatch is in flight only while its `hydra:dispatches:subagent:*` row exists and the autopilot run that launched it is live: the run's lifecycle (`src/autopilot/run-lifecycle-state.ts`) reads `running` and its per-turn heartbeat is younger than `WATCHDOG_SUBAGENT_SHIELD_CEILING_S` (`src/autopilot/stale-thresholds.ts`). Otherwise its usage is charged as settled; a row with no run id is not in flight, and a failed dispatch or run read is logged and counts nothing as in flight. A dispatch class flagged `allocationOverhead` in `scripts/autopilot/classes.json` is Allocation overhead: charged to no line and never held by the cap. The per-turn record is one hash per UTC day (field = turn time in epoch ms, value = JSON list of line ids) written and read only through `src/redis/allocation.ts`, and expires 8 days after the end of the turn's UTC day.

**Dispatching under the cap (#6068).** `scripts/autopilot/decide_allocation.py` owns the arithmetic; `decide.py` applies it when the Turn Snapshot carries a usable `allocation` and a `targets` map, and otherwise plans as if there were no cap. The dispatch rules first run on a copy of state to learn what would dispatch. The free slots go to the lines furthest behind (by share of what is in flight while unmetered), and every other class is refused at admission with gate `concurrency_cap`. A Target whose line is at 0% or missing is refused with `line_mothballed`. Both are `dispatch_decision` outcome `budget`. An unusable or unmetered allocation adds one `allocation-unusable:<reason>` or `allocation-unmetered:<reason>` entry to `plan.reasons` and never pauses. `plan.debug.allocation` holds the turn's cap, free slots, line order, admitted and held slot keys, active lines and closed slot-waits. A turn that only held work waits a heartbeat; it is not an idle drain. Open slot-waits live in the Run Ledger field `allocation_slot_wait` (line -> epoch seconds it was first held) and carry across a relaunch.

A ledger that stopped filling while dispatches ran is the unmetered reason `ledger-stalled`: some dispatch record is newer than the newest usage event and older than `LEDGER_STALL_AFTER_MS` (`src/allocation/deficit.ts`). An idle system with no newer dispatch stays metered however old its last event is.

The assembler adds three fields the deficit function does not compute. Each Target line carries `paused`, its Target pause (`null` when the read failed); the orchestrator line has none. `unmeteredSinceMs` is when the current unmetered episode was first observed, or `null` when metered, not yet observed or unreadable. `inFlightKnown` is false when a read behind the in-flight counts failed: `inFlight` stays a number and reads 0 then, so the scheduler fails open while the panel shows it as unknown. The heartbeat tick (`src/scheduler/tick-unmetered-alert.ts`) is the only writer of that episode (`hydra:allocation:unmetered`): it opens one on the first unmetered tick, publishes one `allocation:unmetered` event (a dashboard alert plus a Morning Brief line, never a page) once the episode passes `UNMETERED_ALERT_AFTER_MS`, and closes it on the first metered tick. The start is that first observation and never `lastUsageMs`, so an outage that began earlier is dated from the first tick that saw it. The dashboard's Allocation panel on Health and Builder Health's orchestrator-line tile read this route and take every line's share and deficit from it; the only figures computed on the client are overhead's percentage of the total and the slots in use.

## GitHub API rate-limit handling (issue #3137)

All `gh`/`git` invocations funnel through the **GitHub CLI Adapter** (`src/github/exec.ts` + `gh.ts`). Rate-limit handling lives on that seam.

**Quota expectations.** The orchestrator authenticates `gh` with a subscription-backed token, so it draws on GitHub's per-user quotas:

| Pool | Endpoint shape | Limit |
|---|---|---|
| REST `core` | `gh api repos/.../pulls/<n>` (the `viewPr` default, issue #968) | 5,000 requests/hour, per user |
| GraphQL | `gh pr view --json`, `gh issue list --json` (legacy `viewPr` opt-out) | 5,000 points/hour, per user — a running autopilot drains this pool first |
| Secondary / abuse | any burst of concurrent or rapid-fire mutations | undocumented dynamic limit; delivered as HTTP 403 "secondary rate limit" |

Primary limits reset hourly; secondary limits are dynamic. A rate-limit response is always **HTTP 403** (not 429) and carries a structured `rate_limit_error` body.

**Detection.** `classifyFailure` (in `exec.ts`) maps a rate-limit stderr to the `gh-rate-limited` `HydraErrorCode` — matched **before** the generic 403 auth check so it is not mis-classified as `gh-auth-failed`. The matcher (`isRateLimitStderr`) recognizes the primary limit (`API rate limit exceeded`), the secondary/abuse limit (`secondary rate limit`), and the JSON `rate_limit_error` token.

**Adaptive backoff.** On a `gh-rate-limited` result, `gh.ts` arms an exponential-backoff gate persisted in Redis (`hydra:metrics:github-api:rate-limit-backoff`, `src/redis/oauth-backoff.ts`): base 30s, doubling per consecutive failure, capped at ~15min, 24h TTL. It is the `gh`-API sibling of the OAuth-meter ladder (issue #2840) — persisted so it survives a `systemctl restart`, fail-open (a Redis outage degrades to no gate), and hydrate-clamped (a stale/hostile `nextAttemptMs` can never park calls longer than a freshly-armed max backoff). A successful `gh` call clears the gate so recovery resets the ladder. Every rate-limit hit emits a structured `console.error` warning naming the consecutive-failure count and the next-attempt instant, so a sustained limit surfaces in `journalctl` instead of being a silent retry storm.

**KNOWN CLI CONSTRAINT (why suggested-fix items #1/#2 are only partially met).** The `gh` CLI does **not** surface the raw HTTP response headers, so `x-ratelimit-remaining` / `x-ratelimit-reset` are **not readable** from a `gh` invocation. Consequences:
- The exact quota-reset instant cannot be read — the backoff is therefore keyed off the structured `rate_limit_error` classification (which IS reliably present), not off `x-ratelimit-reset`. This is the correct-and-implementable design given the CLI boundary.
- The "warn when quota drops below 20%" health check (which needs `x-ratelimit-remaining`) is **not implementable via the CLI** and is deferred. A future path is to reserve one `gh api rate_limit` probe (whose JSON body — distinct from the abstracted headers — does report `remaining`/`reset`) and surface that into `/api/health`; that is a follow-up, not this change.

## Model Tiers

The orchestrator no longer routes per-call models — model selection is the harness's job. Claude Code dispatches subagents on whichever model the operator's subscription chooses, and each dispatch class pins its model in `scripts/autopilot/classes.json`. Generated: see `docs/generated/classes.json` for the per-class model column. Tiers are for accounting/limits visibility only; quota accounting flows through the **Cost** module and **Subscription Usage Tracker** (see `CONTEXT.md`), and the legacy dollar-denominated daily-spend surrogate was retired (see `docs/historical/`).

## Learning System (operational)

Conceptual definitions live in `CONTEXT.md` (**Pattern Memory**, **Reflections**). This is the operational detail.

**Redis-native. Two tiers:**

> The former primary tier — an OpenViking session per dispatch, committed at
> close to extract patterns as searchable embeddings — is **RETIRED**
> (ADR-0033). Its module (`ov-session.ts`) and every `.commit()` caller were
> already gone before the retirement, so this section described a capability
> that no longer existed; the learning system is Redis-native with no fallback
> relationship to anything.

1. **Redis patterns:** consolidated patterns in `hydra:memory:{agent}:patterns` with hit counts. At `PROMOTION_THRESHOLD` (3, exported from `src/pattern-memory/constants.ts`) a pattern is promoted — promotion only stamps `promoted` / `promotedAt` on the Redis pattern record (the lesson-file write and the `to-*.md` feedback files were retired with the codex cut-over, ADR-0006) — and a `meta-friction` GitHub issue is opened (issue #512). Stale one-offs pruned after 14 days.
2. **Episodic reflections:** on subagent failure, a structured reflection is stored in `hydra:reflections:{repo}#{ref}` (7-day TTL; repo-qualified so two repos never collide, a legacy unqualified key stays readable for the Orchestrator repo until it expires); re-injected when the same anchor/file is retried.

**Cue taxonomy (issue #524)** — two QA cues, split because they describe different things. The per-cue threshold table is `CUE_ESCALATION_THRESHOLDS` in `src/pattern-memory/cue-policy.ts`:
- `acceptance-criterion-unmet` — true defect; escalates to a GitHub issue at its (high) per-cue threshold.
- `acceptance-criterion-deferred` — only verifiable post-deploy/runtime/by-operator (metadata, not a defect); threshold 20+, and it is metadata-only (`isMetadataCue`). Migrate pre-split entries with `bash scripts/cleanup/reclassify-deferred-acs.sh --apply`.

## Config (`~/hydra/config/`) — git-tracked

Generated: see `docs/generated/config.json` (every file under `config/`, with its section and readers; `unread: true` rows have no live reader). Operator edits these (or uses the dashboard):

- `config/orchestrator/vision.md` — **orchestrator-self** vision (trade-offs when ambiguous)
- `config/orchestrator/architecture-review.md`, `config/orchestrator/liveness.yaml` — orchestrator-level review and wiring-liveness manifest
- `config/research/` — research agent configs (director, domain/technical/market researchers, strategist)

Target direction docs (vision, outcomes, priorities, roadmap, goals) live in each Target's `.hydra/direction/`, not here. The legacy `config/*.md` agent personality files (`architect.md`, `builder.md`, …) are still on disk but have no reader; they and the retired `config/feedback/to-*.md` files date from the codex cut-over — see `docs/historical/`. Runtime state is all in Redis (see **Redis Keys** above).

## Backups

Generated: see `docs/generated/units-scripts.json` for the backup timers, services and scripts. Two nightly systemd timers copy the stateful stores off their docker volumes onto the SATA SSD at `/mnt/hydra-ssd/backups/` — a device physically distinct from the docker volumes, so a `docker volume rm`, a compose-recreate gone wrong, or volume corruption no longer loses the data. The orchestrator's Redis dump (`scripts/redis-backup.sh`, daily 03:15) and the hydra-betting Postgres dump (host-only, daily 03:00) each keep a 7-day retention window (`find -mtime +7 -delete`), fail loud on empty/errored output (rm-on-fail, exit 1, `[…] FAILED` on stderr), print a `[…] OK: <file> (<size>)` line on success, and route `OnFailure=hydra-notify-failure@%n` to the shared Operator Channel notify template (instance-parameterized `%i`, zero edits per new unit). Since ADR-0045 D2 (issue #5046) that template runs `scripts/operator-notify.ts` (subcommand `service-failed --unit %i`) under `/usr/bin/node --experimental-strip-types`: a SIGTERM / exit 143 stop never pages, only orchestrator / autopilot / tunnel / backup units page (every other unit lands in the Morning Brief), and the same CLI (`report` / `resolve`) is what the watchdog's alarm blocks call — no bash or unit file talks to the Bot API directly (enforced by `scripts/ci/telegram-seam-check.ts`).

**What is in-repo vs. host state.** The Redis backup is fully repo-tracked and deploy-installed (issue #4604): `scripts/redis-backup.sh` plus `scripts/systemd/hydra-redis-backup.{service,timer}` live in the repo, and `scripts/deploy.sh` installs the units (`install -D` into `~/.config/systemd/user/`), the script copy (`~/.local/bin/hydra-redis-backup.sh`), and `enable --now`s the timer — the same convergent shape as the watchdog / test-proc-reaper / GLM-drainer timers, idempotent on re-deploy. The Postgres sibling stays host-only (script at `~/.local/bin/hydra-pg-backup.sh`, units under `~/.config/systemd/user/`, installed by hand): one hand-installed timer is exactly how the Redis backup silently went uninstalled for months, so new timers ship tracked + deploy-installed. Deploy also seeds a first dump when no `hydra-redis-*.rdb.gz` newer than 36h exists (`systemctl --user start --no-block`): the seed never blocks or fails the deploy — a failed seed pages via the unit's `OnFailure=` template instead.

**Detection when it breaks.** The watchdog's `run_redis_backup_freshness` block (`scripts/hydra-watchdog.sh`) flags a missing or stale dump (default threshold 36h — one daily cadence plus a late-run margin), alerts once per staleness episode onto `hydra:notifications`, and logs when the timer is not enabled; `/hydra-doctor`'s Timer Health loop covers the timer and prints the newest backup file + age.

**Redis backup mechanism.** `scripts/redis-backup.sh` fires `BGSAVE` inside `hydra-redis-1`, then polls `INFO persistence` until the save has genuinely LANDED — `rdb_last_save_time` advanced past the pre-snapshot value **and** `rdb_bgsave_in_progress==0` **and** `rdb_last_bgsave_status==ok` (30s bounded, fail-loud on timeout or `err`) — before `docker cp`-ing `/data/dump.rdb` out of the volume (no sudo on `/var/lib/docker`) and gzipping it. This never races an in-flight or failed save and never copies a stale up-to-900s auto-RDB. RDB (`BGSAVE` + `dump.rdb`) was chosen over copying the AOF `appendonlydir/` because a single self-consistent `dump.rdb` is a simpler, atomic restore artifact than the multi-file `base + incr + manifest` layout (which can be captured mid-rewrite). The script refuses to run (exit 1) when `/mnt/hydra-ssd/backups` does not exist — an unmounted SSD must not silently turn into a backup tree on the root filesystem.

**Restore procedure (Redis).** Because the orchestrator's Redis runs with `appendonly yes`, dropping a `dump.rdb` back into the volume is **not** sufficient on its own — on startup Redis prefers the AOF over the RDB, so a naive `dump.rdb` swap silently loads the *old* AOF, not the restored snapshot. Account for that load-precedence caveat:

```bash
# 1. Stop the writers so nothing races the restore.
systemctl --user stop hydra-orchestrator.service
docker stop hydra-redis-1

# 2. Decompress the chosen snapshot.
gunzip -k /mnt/hydra-ssd/backups/redis/hydra-redis-<ts>.rdb.gz   # -> hydra-redis-<ts>.rdb

# 3. Put it back as /data/dump.rdb inside the volume (container stopped).
docker cp /mnt/hydra-ssd/backups/redis/hydra-redis-<ts>.rdb hydra-redis-1:/data/dump.rdb

# 4. AOF-vs-RDB load precedence — remove the stale AOF dir so the RDB is the
#    only durable source on startup, then start normally. Redis loads
#    /data/dump.rdb (no AOF to prefer) and rebuilds the AOF from it on step 5.
#    The container is already stopped from step 1, so operate on the volume.
#
#    Do NOT try `CONFIG SET appendonly no` + `docker restart` instead: CONFIG
#    SET is an ephemeral runtime change never written back to redis.conf, so the
#    restart re-reads `appendonly yes`, finds the old appendonlydir/, and
#    silently loads the STALE AOF — dump.rdb is never consulted. Removing the
#    AOF dir while the container is stopped is the only reliable path.
docker run --rm -v hydra_redis-data:/data busybox rm -rf /data/appendonlydir
docker start hydra-redis-1                                            # loads dump.rdb (no AOF present)
docker exec hydra-redis-1 redis-cli BGREWRITEAOF                      # rebuild the AOF from the loaded dataset

# 5. Verify the keyspace, then bring the orchestrator back.
docker exec hydra-redis-1 redis-cli DBSIZE
systemctl --user start hydra-orchestrator.service
curl -s http://localhost:4000/api/health
```

Off-BOX shipping (gaming PC via Tailscale, cloud object storage) is deliberately out of scope — it needs an external destination + credentials, which is ADR-0005 operator-escalation territory. The on-box second-disk copy captures the volume-loss failure mode today; off-box is a separate operator decision.

## Deploy recipe

Runs automatically on merge to master via a self-hosted GitHub Actions runner on this server; the steps live in `scripts/deploy.sh` (see `docs/generated/ci-gates.json` and `docs/generated/units-scripts.json` for the CI jobs and units around it). In order: fast-forward pull, `npm ci`, `scripts/sync-skills.sh` (regenerate `~/.claude/skills/` from playbooks — fails fast on non-zero exit; introduced in #433 after the 2026-05-15 silent-wedge incident), the dashboard build, a service restart, then a `/api/health` check.

**Operator setup (one-time):** `bash scripts/setup-git-hooks.sh` installs an opt-in `post-merge` hook that re-runs `scripts/sync-skills.sh` when a `git pull` brings in `docs/operator-playbooks/*.md` changes. Remove with `--remove`.

**Subagent session-id capture hooks (issue #692 + #2406):** the subagent-dispatch registry `hydra:dispatches:subagent:{sessionId}` (24h TTL, indexed at `hydra:dispatches:subagent:index`) is populated by **two** triggers that both scrape the hidden `<!-- hydra-dispatch v1 skill=… dispatchId=… runId=… -->` sentinel from a session's transcript and POST it to `POST /api/dispatches/subagent`, making a live session recoverable to `(skill, dispatchId, runId, startedAt)`. Both share one grammar source-of-truth, `scripts/hooks/extract-dispatch-sentinel.sh` (sourced, not executed):

- **`SessionStart` hook** (`scripts/hooks/session-start-capture.sh`, registered in the project-scoped `~/hydra/.claude/settings.json`) — fires for **top-level** sessions (the operator running `claude`, or the autopilot parent). No install step; Claude Code loads project settings automatically inside `~/hydra`.
- **`PostToolUse` hook** (`scripts/autopilot/hooks/on-subagent-tool-call.sh`, registered per-skill via the sibling `<skill>.settings.json` that `sync-skills.sh` syncs) — fires **inside** Agent-tool subagent children, which `SessionStart` structurally never reaches (#2406 root cause: the registry was empty for every Agent-tool dispatch). It registers on the first tool call, guarded by a once-per-session marker under `${HYDRA_DISPATCH_REGISTER_MARKER_DIR:-/tmp}` so the scrape+POST runs once per session (the registry write is idempotent regardless). This trigger is decoupled from the offline usage-attribution work (#2401/#2402): they share only the sentinel grammar, never a mechanism, and the registration introduces no registry dependency into `src/cost/*`.

Sessions without the sentinel (a human running `claude`) silently no-op. Both hooks are best-effort: a Redis/HTTP outage, missing sentinel, missing transcript, or missing `jq` logs to stderr and exits 0 without ever blocking the session or the tool call; re-registering the same session is an idempotent no-op. Smoke-test: `redis-cli zrange hydra:dispatches:subagent:index 0 -1 WITHSCORES` should show a fresh entry within ~5s of the autopilot dispatching a `hydra-dev` subagent.

**Emergency manual deploy:** `./scripts/deploy.sh`. Never deploy by restarting the service without building the dashboard first — Express serves the dashboard build output, so stale builds mean stale UI.

## Playbook reference check (issue #5499)

`test/playbook-reference-check.test.mts` (required `npm test` suite) runs `scripts/ci/playbook-reference-check.ts` over every operator playbook and fragment. Five kinds of cite must resolve: a repo path (file or code-span directory), an HTTP API route (against `docs/generated/routes.json`), an `npm run` script (against `package.json`), an ADR number (against `docs/generated/adrs.json`; a cite of an ADR the inventory marks superseded fails as `superseded-adr`), and a code symbol attributed to a file by an attribution phrase (the identifier must appear in that file). A failure names the playbook, the cite kind and the reference (no line number: grep the playbook for the reference).

- **Fix a failure** by correcting the cite. If the cite is an illustration, mark the line `ref-check: example` or wrap a block in `ref-check: example-start` / `ref-check: example-end` (syntax: `docs/operator-playbooks/_fragments/README.md`).
- **Baseline** — `scripts/ci/playbook-reference-baseline.json` holds the dead cites that predate the check, as a sorted JSON array of `<playbook>\t<kind> <ref>` strings. It is shrink-only: a new dead cite fails, and so does a baseline entry that now resolves. Failure advice comes from `scripts/ci/ratchet.ts`; lower the baseline with `npx tsx scripts/ci/playbook-reference-check.ts --write-baseline` (`--allow-grow` only for reviewed growth, with a `Baseline-raise:` line). `--files` is retired.
- **Not checked** — the scanner's header comment is the authority; `docs/operator-playbooks/_fragments/README.md` summarises it for playbook authors.

## Playbook vocabulary ratchet (issue #5500)

`scripts/ci/playbook-vocabulary-ratchet.ts`, run by `test/playbook-vocabulary-ratchet.test.mts` in the required suite, enforces the mechanical part of the playbook authoring standard (the `STD-PLAYBOOK-*` rules in `CODING_STANDARDS.md`). It counts the shape entries in the script per playbook and fragment: status and history phrases, file-and-line-number cites into source files, hardcoded Target names (detection delegated to `scripts/ci/target-coupling-check.ts`), and the retired terms `CONTEXT.md` lists under `_Avoid_` (parsed at run time). `scripts/ci/playbook-vocabulary-baseline.json` is a sorted `{"<playbook>\t<shape>": n}` object. Failure advice comes from `scripts/ci/ratchet.ts` and names the row and counts (diff the playbook against master to find the hit); `--shape` is retired. A count above its baseline fails; a count below fails until `npx tsx scripts/ci/playbook-vocabulary-ratchet.ts --write-baseline` lowers it (`--allow-grow` only for reviewed growth, with a `Baseline-raise:` line). A line starting `Historical:` is exempt; the exemption covers that physical line only, so a hard-wrapped note's continuation lines are counted. The sibling duplicate ratchet (`scripts/ci/playbook-duplicate-ratchet.ts`, baseline `scripts/ci/playbook-duplicate-baseline.json`, a sorted `{playbook: spans}` object) counts passages shared verbatim between playbook sources; fix by moving the passage into a `_fragments/` file and `@include`-ing it.

## Pitfall mechanisms

Full original text of the CLAUDE.md "Common Pitfalls" bullets that were condensed to a rule plus pointer (issue #5218). CLAUDE.md carries the fence; this section carries the mechanism and incident history.

- **`pgrep -f "<pattern>"` / `pkill -f` match the *caller's own* command line — an `until ! pgrep -f …` wait never exits, and `pkill -f` kills your own shell**: a one-liner that waits on (or kills) a process by name necessarily *contains* that name, and the `-f` form matches the full command line of every process — including the `zsh -c` running the loop. So `until ! pgrep -f "test-force-exit"; do sleep 45; done` finds itself, concludes the runner is still alive, and spins forever (three such shells sat ~11h in one session). The trap is silent: no error, negligible CPU, and the loop reads as correct. Measured directly — with **no** matching process alive, `pgrep -f "sentinel-…"` still returned a PID: its own. The `pkill -f` variant is worse: it terminates the shell issuing it (observed as a bare `exit 144` with the cleanup step's output truncated). **Fix:** break the self-match with a bracketed character class — `pgrep -f "[t]est-force-exit"` — which matches a real process's cmdline but not the literal pattern text sitting in the caller's own; verified in-repo that the bracketed form still finds the genuine process while dropping the self-match. Or match the binary (`pgrep -x node`) rather than a flag string. Same family as the `$status` trap above: a shell construct silently inverting a poll loop's condition. **Compounding hazard:** don't pair such a wait with a file guard on a worktree that may be pruned (`until [ -s test-debug.tap ] && ! pgrep …`) — the hourly worktree-orphan-prune deletes the file's directory, so that clause can never become true either, and the loop ends up immortal for two independent reasons at once.

- **A `$VAR` inside a single-quoted heredoc (`<<'EOF'`) stays literal — by design**: the skill templates (`hydra-dev`, `hydra-discover`, `hydra-research`, …) write PR bodies with a *single-quoted* delimiter (`gh pr create --body-file /dev/stdin <<'EOF' … EOF`) **on purpose** — quoting the delimiter suppresses ALL `$var` / `$(...)` expansion in the body as a shell-injection-safety measure. So `$CYCLE_ID` (or any branch-name var) inside that body lands as the literal text `$CYCLE_ID`, not its value (bit a retro/PR-create cycle). This is NOT a subshell-scoping issue — the var is perfectly in scope; the quoted delimiter is deliberately refusing to expand it. **Fix:** pass the value into the body literally — inline the already-resolved string, or build the body with `printf` / `jq --arg name "$CYCLE_ID" …` and feed *that* into the heredoc. **Do NOT "fix" this by switching to an unquoted `<<EOF`** — that re-enables `$var`/`$(...)` expansion and reintroduces the exact shell-injection vulnerability the single-quoting exists to prevent.

- **Single-file test run: prefer `npm run test:file -- test/<name>.test.mts`**: it wraps the same `--experimental-strip-types --test --test-force-exit` runner *and* routes through `scripts/test/redis-db-launch.mjs`, so a one-file run gets the same per-run Redis DB isolation as `npm test` — a bare `node --test …` skips that and re-exposes the cross-run keyspace-wipe flake class (#1676). It also accepts several files. It is additionally the ONLY single-file path available to a fenced GLM drainer session, whose allow-list deliberately grants `npm run:*` but never bare `node`/`npx` (a general interpreter would defeat the credential fence — see `config/glm/drainer-settings.json`). The raw form below still works when you need to hand-tune runner flags. **Never `--import tsx`**: `node --import tsx --test …` fails `ERR_MODULE_NOT_FOUND: Cannot find package 'tsx'` inside `.claude/worktrees/*` and `/dev/shm` worktrees, because `tsx` is a global install absent from the worktree's `node_modules`. (`npx tsx -e` still works — it resolves the global bin; only the `--import tsx` loader hook trips. **Caveat:** `npx tsx -e` transpiles to CJS, so a *top-level* `await` fails `ERR: Top-level await is currently not supported with the "cjs" output format` — wrap async work in an IIFE or a `.then()` chain, e.g. `(async () => { … process.exit(0); })().catch(e => { console.error(e); process.exit(1); });`. The retro/recurrence Redis shims in this repo already use that pattern.)

- **`--experimental-strip-types` rejects TS constructor parameter properties**: the `npm test` runner (`node --experimental-strip-types`) throws `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` on `constructor(private readonly x: T)` — strip-types does type *erasure* only, not the field-emitting transform that parameter properties need. `tsc`/`typecheck` **pass** (they run the full transform), so the break surfaces only at test time, and the buffered `npm test` footer hides the SyntaxError (re-run one file with `node --experimental-strip-types --test --test-force-exit test/<name>.test.mts` to see it). **Fix:** in any `src/` class exercised by a test, declare fields explicitly and assign in the constructor body — never a parameter property in the signature. Tell hydra-dev dispatches this when they add classes. (Same strip-types family as the single-file-test-run pitfall above; bit #2228/PR #2233.)

- **`/dev/shm` worktrees have no `node_modules`** — symlink immediately after `git worktree add`: worktrees under `~/hydra/.claude/worktrees/` find `node_modules` through Node's upward directory walk (ancestor `/home/gabe/hydra/node_modules`), but a `/dev/shm/hydra-worktrees/` worktree has no such ancestor — `npm test` / `npm run typecheck` / `npx tsx` fail with `ERR_MODULE_NOT_FOUND` (~128 test mis-fails that look like code regressions but aren't). Fix: `ln -sfn /home/gabe/hydra/node_modules "$WT/node_modules"` right after worktree creation. Two follow-on hazards: (a) `git worktree move` does NOT carry the symlink — re-create it after any move; (b) `.gitignore`'s `node_modules/` trailing-slash pattern matches directories not symlinks, so `git add -A` stages the symlink as a tracked file — always run `git reset -q -- node_modules` before committing. **This symlink fix is `~/hydra` (orchestrator) only — never apply it to a hydra-betting (Target) worktree.** A `/dev/shm` hydra-betting worktree symlinked straight at `/home/gabe/hydra-betting/web/node_modules` was exactly the 2026-08-19 incident (issue #4175): a destructive install step inside the worktree reached back through the link and wiped the main checkout's real `node_modules`, taking down six money-critical Target services for ~70 minutes. The structural fix (issue #4177) is different for hydra-betting: `hydra-target-build`'s Step 0.6 now creates `$TARGET_WT` nested under `~/hydra-betting/web/.worktrees/<cycle-id>` — NOT `/dev/shm` — so the SAME upward-walk mechanism this bullet describes finds the real `~/hydra-betting/web/node_modules` as an ancestor with no symlink at all (and no per-worktree `npm ci` either). The walk is safe because it is a resolver *read*; a destructive `rm -rf node_modules/` inside the worktree only ever targets a *local* path, and since neither an install nor a symlink ever creates one there, it has nothing to destroy.

- **`npm test` buffers the reporter — a `not ok` failure shows the count, not the failing test name**: the default runner streams a TAP summary, so a red run tells you *how many* failed without naming *which*. Don't grep the buffered stdout — re-run `npm run test:debug`, which adds a `--test-reporter=tap --test-reporter-destination=test-debug.tap` sink (the launcher's `--pools` mode runs a serial and a parallel child; each reporter destination is written per pool and re-merged, #5199); then read the `not ok` lines (and their `# Subtest:` names) out of `test-debug.tap`. That is the fast path from "something failed" to the exact `test/<name>.test.mts` + subtest to fix.

- **Two-pool test run (#5199)**: `npm test` / `test:debug` pass `--pools` to `scripts/test/redis-db-launch.mjs`, which splits the shell-expanded file list using pools computed at run time (#5779): `resolvePools()` in `scripts/test/test-pools.mjs` runs the static Redis-marker + hazard scan once per run (default-serial: Redis-touching files are listed nowhere and run serial), and `test/fixtures/test-pools.json` holds only human `serialPinned` overrides (`{ "serialPinned": { "test/x.test.mts": "reason" } }`; any other key, or a pin for a missing file, fails the launcher before any child spawns). A new test file needs no manifest edit; `node scripts/test/test-pools.mjs` prints the computed pools. The parallel child's stdout is buffered and appended after both exit; per-pool TAP footers are withheld and one summed footer is emitted last; `HYDRA_TEST_PARALLEL_CONCURRENCY` (default 4) tunes it. `test:file` stays single-child. The scan judges code only (whole-line comments and `import type`/`export type ... from` statements are ignored, #5275); after any `npm test`, `node scripts/test/test-durations.mjs [--top N] [--pool serial|parallel]` ranks files by wall time from `.suite-count-capture.ndjson` (read-only).
- **A COUNT-arm `SUITE-COUNT GATE` verdict means the RESULT STREAM was truncated, NOT that tests were skipped — your verification held — but the FILE-SET verdict is a real failure that hard-fails the required `test` job (#4020, #4137, #4141)**: `--test-force-exit` is required (without it a child holding a long-lived ioredis handle never exits and `--test-concurrency=1` blocks behind it), but the PARENT `process.exit()`s before draining the child's per-test reporter events, so the TAP footer under-reports. **The tests themselves run to completion** (#4137, measured: in-file execution markers all appeared while TAP under-reported; a planted failing assertion still exited 1 on 27 of 27 runs). So a COUNT shortfall is a **reporting artifact** — never treat it as "part of the suite didn't verify", never let it justify weakening a gate. There is no committed per-file manifest: expected counts are computed **at run time** by `scanExpectedCounts` in `scripts/test/suite-count-check.mjs`, a static scan of the top-level `describe(`/`test(` calls in each test file the run names (immune to truncation; `STATIC_COUNT_OVERRIDES` holds hand-verified corrections for data-dependent files). Two arms: the FILE-SET arm (#4141; `fileCoverageDiff`) is pure set membership between the `test/*.test.mts` files **on disk** and the shell-expanded list the runner was told to run — reads no capture, counts nothing, no timing, so truncation cannot reach it — and its exit bypasses `isGateBlocking()`. The COUNT arm streams a per-entry capture (via `suite-count-check.mjs`'s reporter mode) and compares per-file top-level counts against the scanned expectation after the child exits; isolated retries run only under `SUITE_COUNT_GATE_BLOCKING=1` — advisory mode never spawns them (their `node --test` fan-out OOM-killed an already-green required `test` job, exit 137, while the parent `npm test` sat alive waiting on the phase: #4292, the #4043 recurrence). FOUR verdicts — one BLOCKING, three advisory. (1) `SUITE-COUNT GATE FAILED - N TEST FILE(S) ON DISK WERE NOT RUN` (#4141) — **BLOCKING**: a test file on disk is absent from the run's file list (glob/runner-config change). It fires only on a full-suite run (`HYDRA_FULL_SUITE=1`, set solely by `package.json`'s `test` script — `npm test`; neither `npm run test:file --` nor `npm run test:debug` sets it, so those can never trip it) and exits `code === 0 ? 1 : code` — reddening an otherwise-green run, never masking a genuine failure (the arm's own tooling failures stay WARN). A red `test` job with `# fail 0` is this verdict until proven otherwise (PR #4233). A deliberate delete or rename removes the file from disk and glob together, so it never fires on a legitimate change, and a new file needs no edit anywhere (the former `RAN BUT ARE NOT BASELINED` verdict is impossible by construction). (2) `SUITE-COUNT GATE FAILED` — a PARTIAL shortfall: measured, came up short — the truncation artifact — **advisory**. (3) `SUITE-COUNT GATE INCONCLUSIVE` (#4137) — the retry never completed, nothing was measured — **advisory**. (4) `SUITE-COUNT GATE FAILED — FILE NEVER RAN` (#4141) — an in-run file with ZERO entries; reported separately because "observed 0" reads differently, but **also advisory**: #4141's first attempt (PR #4152) made it blocking on a tail-drop theory production falsified within hours (`test/design-concept-reconcile-check.test.mts`: `expected 2, observed 0` — the RUN's undrained tail can swallow a whole small file, not just a per-FILE tail). The count arm never caught its motivating case anyway: `npm test` passes a **shell-expanded** `test/*.test.mts`, so a dropped file vanishes from `testFiles` too and `compareCapture` never inspects it — the hole the FILE-SET arm closes. The three COUNT verdicts gate their exit on `isGateBlocking()` (defaults false; nothing sets `SUITE_COUNT_GATE_BLOCKING`; the setter workflow was deleted in #4133); the FILE-SET verdict bypasses that flag and hard-fails the required `test` job. A fifth, BLOCKING, non-count verdict (#5335): `TOP-LEVEL FAILURE — <file>: <name>` fires when the capture holds a top-level `ok:false` (non-`todo`) row while the runner exited 0 (e.g. a `describe` that throws at definition time) — truncation can only drop capture rows, never fabricate a not-ok one, so it has no truncation false positive; it consults no expected counts, ignores `isGateBlocking()`, and promotes exit 0 to 1 via `resolveVerdict` (a non-zero code is never masked). No COUNT-based verdict can be promoted to blocking while `--test-force-exit` is on (#4062); the FILE-SET verdict blocks precisely because it consults no reporter output. The separate suite-total floor (`test/fixtures/suite-total-baseline.json`, ADR-0038) moves only on deliberate lowering.

- **Friction cue fragmentation defeats auto-escalation — use the canonical `worktree-write-fence-desync` cue for ALL write-fence/anchor failures**: the five historical cue spellings (`worktree-write-fence-blocks-entered-worktree`, `edit-tool-ghost-writes-to-main-checkout-not-worktree`, `edit-resolved-to-main-checkout-needs-worktree-path`, `enterworktree-pinned-agent-write-fence-mismatch`, `enterworktree-anchor-desync-blocks-write-tool`) accumulated ~135 hits without crossing the auto-escalation threshold because they fragmented across lexically-distinct cues. The explicit alias table in `src/pattern-memory/escalation.ts` (`CUE_ALIAS_TABLE`) now maps all five to `worktree-write-fence-desync` at the `recordPattern` ingestion point. When emitting friction about a worktree write-fence failure, use `worktree-write-fence-desync` directly — it is the canonical cue the pattern store keys on. When adding a NEW high-recurrence friction cluster that the fuzzy-match algorithm (0.6 overlap threshold in `cue-matcher.ts`) doesn't naturally consolidate, add it to `CUE_ALIAS_TABLE` in `escalation.ts` (issue #2527).

- **`design-concept-reconcile` reads the PR body from the webhook payload captured AT PUSH TIME, not live state — order `git push` and `gh pr edit` so the LAST push happens after the body is already correct**: fixing quote-mismatch / unparseable-assertion violations by editing the PR body via `gh pr edit` alone, then re-running the failed check, replays the ORIGINAL (broken) body every time — the gate's own error message says "push a commit" but doesn't warn that `push` *before* `gh pr edit` in the same turn still captures the stale body, because the `synchronize` webhook fires (and CI starts) off the push, independent of a body edit that lands microseconds later. Bit twice in one PR (#4242): fixing the body via `gh pr edit` and pushing an unrelated follow-up commit in the same breath still replayed the pre-edit body, because the push landed first. Fix: after any `gh pr edit` that corrects the reconciliation section, push ONE MORE commit (even a trivial one, e.g. a comment/doc touch) so the triggering `synchronize` event's payload snapshot carries the corrected body.
