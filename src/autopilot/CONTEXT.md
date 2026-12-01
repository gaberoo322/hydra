# `src/autopilot/` — Autopilot Run module map

*A module map, not a glossary — every term lives in the root [`CONTEXT.md`](../../CONTEXT.md).*

**Read this before editing any `run*.ts` or `retro-*.ts` file in this directory.** It is the entry point the
[`CONTEXT-MAP.md`](../../CONTEXT-MAP.md) domain map points at for `src/autopilot/`.

This file maps **modules** — which file owns which slice, and how a request traverses them. The
terms **Autopilot Run** and **Autopilot Turn** are defined once in the root
[`CONTEXT.md`](../../CONTEXT.md); read those entries for what the concepts *mean*, and this file
for where they *live*. Duplicating the definitions here would create a second thing to drift.

Relevant decisions: [ADR-0006](../../docs/adr/0006-codex-cli-removed-autopilot-only.md),
[ADR-0007](../../docs/adr/0007-decision-brain-orchestration.md), [ADR-0012](../../docs/adr/0012-autopilot-is-the-single-brain.md).

## Why this file exists

The **Autopilot Run** lifecycle was extracted out of a single `runs.ts` across a series of
focused-sibling splits. Every split left its rationale in the receiving file's docblock, so the
per-file history is well recorded — but there was no document that said *which file to open first*.
The result was navigational debt, not structural debt: the modules are healthy, the map was missing.

That is deliberate. **The extraction history in those docblocks is load-bearing and must not be
deleted** — in particular the repeated "no back-compat re-export" precedent (issue #2125) is the
rule the *next* extraction out of this cluster has to follow. The history is not in the wrong form,
it was in the wrong place for a first read. This file is the first read; the docblocks stay.

## Layering

The cluster is an acyclic layered DAG. Read it bottom-up; nothing below depends on anything above.

| Layer | Files | Owns |
|---|---|---|
| Redis seams | `../redis/autopilot-runs.ts`, `../redis/dispatches.ts` | The only code that talks to Redis for run state (see **Redis Adapters** in the root glossary) |
| Pure leaves | `run-result.ts` | The `Ok`/`Err` result spine plus `errRedis` / `numberOrDefault` / `filesChangedCount`. No I/O, no intra-cluster imports — the bottom of the graph |
| | `run-lifecycle-state.ts` | `deriveLifecycleState`, `summarizeTerminationHealth`, `deriveInflightSlotSeed`, `WEDGE_AGE_THRESHOLD_S` (declared in `stale-thresholds.ts`, the one home for the named stale/wedge thresholds, re-exported here). Pure derivation over an already-loaded row |
| | `run-projections.ts` | `isPidAlive`, `fetchTurnsWithJoins`, `projectRunView`, `projectRunDigest` — turn joins and view projection |
| | `board-state.ts` | `deriveBoardState`, `glmWithheldIssueNumbers` + the `resolveOpenBlockers` I/O companion — the board-count projection served by `../api/autopilot-board.ts` (extracted from that route file in #3505) |
| | `work-projections.ts` | The eight pure /work + hitl-grill projections (`deriveWorkLane` … `compareHitlGrillRows`) served by the same route (extracted from it in #4408, mirroring #3505) |
| Turn Snapshot | `turn-snapshot/` | The typed **Turn Snapshot** collectors that replaced `scripts/autopilot/collect-state.sh` ([ADR-0043](../../docs/adr/0043-turn-snapshot-is-a-typed-ts-module-collect-state-is-strangled.md); the script and its kv wire were deleted in #4934). `collector.ts` (`CollectorOutcome`, `Classified`), `github-port.ts` (`TurnSnapshotGithub`, the narrow typed `gh` port over `../github/gh.ts`, repo via `../github/repo.ts`), one module per collector family (`pr-gate.ts` — split into the strict-DAG leaves `pr-gate-inputs.ts` → `pr-gate-classify.ts` (the pure exported `classifyPrGate`) → `pr-gate-recheck.ts` (host-port QA fan-outs) over `json-values.ts`, #5750 —, `picks.ts`, `orch-board.ts`, `target-*.ts`, `passthrough.ts`, `remaining.ts`, …), `json-snapshot.ts` (the document builder and the only validator: per-field repair on emit, the **all-degraded snapshot**); no py/jq compat files (#5084). `pr-gate.ts`'s required-check verdict is the shared `../github/check-rollup.ts` fold (`started-only` order, `isRed` + `isSettled`) over the required set from `../github/prs.ts`'s parser; ADR-0043 D4's wire-parity constraint pins the port's `gh` argv (the goldens record `ghCalls`), not a private fold. Run per turn by the thin CLI `scripts/autopilot/turn-snapshot.ts`; schema `../schemas/turn-snapshot.ts`; read back only through `scripts/autopilot/turn_snapshot.py`, a store-only accessor that fails loud in replay mode (`HYDRA_AUTOPILOT_SNAPSHOT_REPLAY`, #5083); the replay contract in `test/turn-snapshot-json.test.mts` is the only guard that every read `decide.py` makes on a path the replay corpus reaches names a signal the schema emits (#5085); no barrel. Golden files: `test/fixtures/turn-snapshot/`, `test/fixtures/turn-snapshot-parity/` |
| Sweep | `sweep-reader.ts` | The dead-pid sweeper and the readers that pair a load with it (below) |
| Retro bundle | `retro-projections.ts` | The pure projections behind the per-run retro bundle — the `RetroDispatch` type, dispatch-bucket classification (`projectDispatches`, `flagDispatchesForDrill`, `bucketOf`), and cross-run cycle-id dedup + the PROVISIONAL→CONFIRMED confirmation protocol (`dedupByCanonicalCycleId`, `collectProvisionalCycleIds`, `confirmDrillableCycleIds`), and stuck-signal novelty vs the prior retro artifact (`stuckSignalKey`, `novelStuckSignals`; #5029). Issue #3090 split this into three leaves behind a re-export relay; issue #4574 folded them back — the leaves never gained dedicated tests and nothing but this cluster consumed them. |
| | `retro-enrichment.ts` | The per-cycle dispatch enrichment join (`enrichDispatchesWithCycleData`) — three-source terminal-record chain (durable outcome record → cycle-metrics sidecar → cycle-hash) + the confirm-or-drop / dedup / crash-term-reason backfill transforms (issue #3055) |
| | `retro-bundle.ts` | `assembleRetroBundle` — the never-throw, read-only assembler that fans out every sub-source (run record, outcomes, reflections, stuck-signals, recs, friction, cross-run trend) and composes the bundle |
| | `turn-row.ts` | The **Turn Row** module (#5444) — the one place that knows the shape of a stored turn member: `StoredTurn` + `serializeTurnMember` (write), `parseTurnRow` / `parseTurnRows` / `readRunTurns` (typed read; tolerance rule: null only for non-object JSON or a missing integer `turn_n`, any other bad field reads as absent), the shared per-field guards `sanitizeParentExceptions` / `sanitizeTurnObservabilityFields`, and the dispatch-facet resolvers `resolveDispatchClass` / `resolveCycleIdCandidate`. Reaches Redis only via `listAutopilotRunTurnsDesc` |
| I/O coordinators | `runs.ts` | **Write path only** — `startRun` / `endRun` / `recordTurn` |
| | `run-reads.ts` | Composite read path — `getCurrentLifecycle`, `getCurrentRun`, `getRun`, `getRunRow`, `listRuns`, `readInflightSlotSeed`, `getRunDispatchClasses` |
| | `cycle-close.ts` | `recordCycle` — cycle-record close-out and its metrics fan-out |
| | `dispatch-pr-link.ts` | `recordDispatchPr` — links a dispatch to its PR |
| | `outcome-record.ts` | Dispatch-outcome attribution records (see the name-collision warning below) |
| Routes / aggregators | `../api/autopilot-*.ts`, `../aggregators/*` | HTTP surface and dashboard rollups |
| Brain-side dispatch description (outside `src/`) | `../../scripts/autopilot/decide_base.py`, `../../scripts/autopilot/render-dispatch.py` | `decide_base.py` owns the **Dispatch Intent** kinds, the `make_dispatch` writer and the intent-only accessors (`dispatch_anchor`, `dispatch_resume_branch`, `dispatch_pr`); `render-dispatch.py` is the pure renderer of (intent, playbook text) and refuses a bespoke slot's action that carries no intent. `prompt_args` is now only the signal classes' argument bag plus the slot-generic escalation keys. Term defined in `CONTEXT.md`. |
| Brain-side state (outside `src/`) | `../../scripts/autopilot/run_ledger.py` | The **Run Ledger**. Nothing in `src/` depends on it. (a) `GET /api/autopilot/inflight-slots` (`readInflightSlotSeed`) is the orchestrator -> ledger SEED direction that `bootstrap.sh`'s `run_ledger.py seed` consumes, not a TS read of the ledger; (b) the only TS reads of the document are two read-only identity peeks, `log.ts` `readCurrentRunIdFromState` (run_id) and `../watchdog/ports.ts` `parseStatePid` (pid, run_id); (c) no TS code writes it |

There are no cycles, and no dead modules — every file above has live production callers. `runs.ts`
having a single caller is not a smell: it is the write path behind exactly one route, which is what
a write path should look like.

## The traversals

The write path, the read path, and the retro path are separate journeys through this directory.
Knowing which one you are on tells you which file to open.

**Write** — `POST /api/autopilot/run-start` · `/turn` · `/run-end`
→ `../api/autopilot-lifecycle.ts` → `runs.ts` → `../redis/autopilot-runs.ts`

**Read** — API routes and dashboard aggregators
→ `run-reads.ts` → `sweep-reader.ts` → `run-projections.ts` / `run-lifecycle-state.ts`

**Retro** — `GET /autopilot/runs/:runId/retro`
→ `../api/autopilot-runs.ts` → `retro-bundle.ts` (fan-out + composition) → `retro-enrichment.ts`
(per-cycle join) → `retro-projections.ts` (pure derivation). The retro cluster has exactly one
production consumer — that route — and its layers are strictly linear; nothing else in `src/`
imports the inner files directly.

The read path is not passive: `sweep-reader.ts` **writes** when it sweeps. `sweepRunIfDead` promotes
a `running` row whose pid is dead to `killed`/`crash` at read time, and `readAndSweepAutopilotRun` /
`readLifecycleState` / `sweepLoadedRow` are the composed readers that pair a Redis load with that
sweep so callers stop replicating the dance inline. The sweep is idempotent — a terminal row is
never re-swept.

Consequence worth internalising: **the dead-pid sweeper is not in `runs.ts`.** `runs.ts` is the write
path and nothing else. Callers that need a swept row must go through `sweep-reader.ts`, and any row
passed to `deriveLifecycleState` must already have been swept.

## Navigational traps

Three things in this directory reliably mislead a reader who greps by name.

### 1. Two unrelated files named `outcome-record.ts`

`src/autopilot/outcome-record.ts` and `src/reflections/outcome-record.ts` share a basename, sit
inside the same concept, and mean different things by the word "outcome". They have zero overlapping
exports, zero import edge between them, no shared store, and neither is barrelled. They were
extracted weeks apart (#3323 and #3321).

| | `src/autopilot/outcome-record.ts` | `src/reflections/outcome-record.ts` |
|---|---|---|
| "Outcome" means | merged / failed / unaccounted — **attribution instrumentation** | the **free-text failure narrative** for the next retry |
| Exports | `resolveDispatchTokens`, `writeDispatchOutcomeRecord`, `upgradeDispatchOutcomeRecord`, `AutopilotDispatchOutcomesFacade`, `OutcomeRecordDeps` | `recordReflectionOutcome`, `RecordReflectionOutcomeResult` |
| Writes to | `../redis/dispatch-outcomes.ts`, feeding `class-stats-math.ts` and outcome-attribution estimation | `recordAnchorReflection` → `../redis/reflections.ts` (the #193 retry-correctness invariant) |
| Sole caller | `cycle-close.ts` | `../api/autopilot-lifecycle.ts` |

This is harmless to the compiler and a live trap for humans and agents — the architecture scan that
prompted this document listed one of the two and missed the other, i.e. an automated reader fell
into exactly the ambiguity it was reporting. **Check the directory, not just the filename.**

### 2. `RUN_TTL_SECONDS` lives in a file whose name does not advertise TTL

The shared 7-day run TTL is exported from `sweep-reader.ts`, not from `runs.ts` and not from a
constants file. It is imported by `runs.ts`, `recommendation-engine.ts` and
`../api/now-recommendations.ts`. It sits with the sweeper because the sweeper is what writes with
it. If you are looking for the run TTL, it is in `sweep-reader.ts`.

### 3. One import edge points *upward* out of `src/reflections/`

`src/reflections/outcome-record.ts` imports `errRedis` / `Ok` / `Err` from `autopilot/run-result.ts`
and the `ReflectionRecordBody` type from `autopilot/schemas.ts`. That is the one edge crossing this
directory boundary in that direction, and it is why `run-result.ts` has importers outside
`src/autopilot/`. Keep it in mind before "tidying" `run-result.ts`'s export surface.

## Conventions for changes here

- **No barrel.** `src/autopilot/` has no `index.ts` and should not gain one. A barrel adds a runtime
  re-export edge across the live control plane and churns call sites for no behaviour gain, and a
  docblock on a barrel is only reachable by someone who already knew to open it. This file is
  reachable from `CONTEXT-MAP.md`, which is where agents are told to start.
- **Follow the no-back-compat-re-export precedent** (#2125) on any further extraction: move the
  symbol and update callers; do not leave a re-export shim behind.
- **Redis only through `src/redis/<domain>.ts`** — enforced by `scripts/ci/redis-seam-check.ts`.
- **Never throw from the lifecycle paths** — return the `Ok`/`Err` result objects from
  `run-result.ts` and let the caller decide how to report.
- **Update this file when you add or move a module here.** A file that is not in the table above is
  invisible to the next reader, which is the failure this document exists to prevent.
- **Do not re-split `retro-projections.ts` on line count alone** (the anti-oscillation rule, issue
  #4574). The retro-projection lineage is extract (#1952) → de-relay (#2341) → split (#3090) →
  re-fold (#4574); both post-split behaviour changes (#3738, #3834) edited every leaf in lockstep,
  so the seam never isolated change. A split is warranted only when a second production caller
  needs just one of its two concerns (dispatch classification vs cross-run cycle identity) in
  isolation.
