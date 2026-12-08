# Single-Target assumption inventory

Resolves the wayfinder ticket "Inventory every single-Target assumption in Hydra" (#5966) on the map "multi-Target Hydra with operator-set usage allocation" (#5965). It records facts and a per-Target / global classification. Design choices belong to the map's grilling tickets.

Snapshot: `origin/master` at `6ad245fa7`, 2026-12-07. Host facts (systemd units, installed hooks, `~/claw-street-bets`) were read on the production host the same day.

Classes used: **LEAK** (wrong today, with one Target), **PER** (must become per-Target), **GLOBAL** (stays one per Hydra), **HIST** (historical mention, no behaviour). Effort: **S** (one small PR), **M** (one module family), **L** (cross-cutting, several PRs).

## Headline findings

1. **The biggest problem is not the `hydra-betting` count. It is that identity is one ambient value.** `src/target-config.ts` returns one string per fact, read from one env file (`~/.config/hydra/target.env`). No dispatch, slot, signal, route or state key carries a Target id. The only discriminator in the system is the binary realm `orch | target`.
2. **The Target swap to Claw Street Bets (CSB) left live leaks.** The worktree write fence does not protect the CSB checkout at all (verified, see §1).
3. **"No Redis key is Target-keyed" is true in effect, but the premise needs two corrections.** The lifecycle journal and claim keys are already repo-keyed, although only the Orchestrator repo is ever written. And several keys are keyed by a bare issue or PR number, so two repos already share one keyspace (§4).
4. **The coupling ratchet cannot see the current Target.** `HARD_LITERALS` (`scripts/ci/target-coupling-check.ts:100`) lists only the two `hydra-betting` spellings, and it scans neither `dashboard/` nor `scripts/claude-hooks/`.

## 1. Live leaks (LEAK): broken today, fix regardless of this map

| # | Where | What is wrong | Effort |
|---|---|---|---|
| L1 | `scripts/claude-hooks/worktree-write-fence.sh:84,113` (installed copy is identical) | `WORKTREE_ROOTS` and `MAIN_TREE_ROOTS` name only `hydra` and `hydra-betting`. Feeding the hook a Write to `/home/gabe/claw-street-bets/README.md` returns exit 0 from both a CSB worktree and an orch worktree; the orch main-tree control returns exit 2. `hydra-target-build.md:104` still says this hook fences Target ghost-writes. | S |
| L2 | `src/worktree-orphan.ts:352` | Startup and chore reclaim is scoped to `<workspace>/web/.worktrees/`. CSB declares `appSubdir: ""`, so its worktrees sit in `<workspace>/.worktrees/` and are never in scope. | S |
| L3 | `scripts/audit-ghost-writes.py:48-66` | Worktree prefixes, main-tree roots and transcript directory are `hydra-betting` paths, so CSB ghost writes are not audited. | S |
| L4 | `dashboard/src/lib/versions-format.ts:359` | `SCOPE_REPO.target` is `gaberoo322/hydra-betting`, so Target release-note issue links open the retired repo. | S |
| L5 | `dashboard/src/components/{PipelineSnapshot,RunView,TurnTimeline}.jsx`, `pages/now-console/RunDetailDrawer.jsx` | PR links are built against `gaberoo322/hydra` only. A Target PR number links to an unrelated Orchestrator PR. | S |
| L6 | `scripts/ci/scope-check.ts:154` | `isTargetRepoPath` matches only `hydra-betting`. (`hydra-prd-render.ts:196` was already extended to take the current name, #5168.) | S |
| L7 | `config/direction/{vision,priorities,outcomes}` vs `~/claw-street-bets/direction/` | All three mirrored files differ from the Target's copies; `priorities.md` still says the repo does not exist. The drift check compares only `priorities.md` and `roadmap.md` (`src/autopilot/turn-snapshot/passthrough.ts:268`), and `roadmap.md` is absent from the mirror. | S |
| L8 | `config/orchestrator/vision.md:3` | Names `hydra-betting` as the current Target. | S |

L1 is the one with safety weight: CSB is money-critical, and `dev_target` runs without harness worktree isolation.

## 2. `hydra-betting` hits, re-verified

The map's counts hold as file counts: **12 files in `src/`, 22 in `scripts/`**. They are not 34 leaks.

| Group | Files | Class |
|---|---|---|
| `src/` comments and doc strings | 11 of 12 (`board-labels`, `host-probe/probe`, three `wiring-liveness*` chores, `schemas/{autopilot-board,liveness}`, `target-board-labels`, `target-config` doc comments, `target/risk-critical`, `versions/read-versions`) | HIST. `config/direction/liveness.yaml` has an empty `entries:` list, so the wiring-liveness probes of `hydra-betting` routes are inert. |
| `src/worktree-orphan.ts` | 1 of 12 | LEAK (L2) |
| `scripts/` behaviour | `worktree-write-fence.sh`, `audit-ghost-writes.py`, `scope-check.ts` | LEAK (L1, L3, L6) |
| `scripts/ci` gate fixtures | `target-coupling-check.ts`, its baseline, `hydra-prd-render.ts` | Intentional legacy-name matching |
| Remaining `scripts/` | `classes.json` notes, `decide.py`, `reap_ghrefs.py`, `reap_stall.py`, `branch-prune.sh`, `gh-label-delete-guard.sh`, `operator-notify.ts`, `reap-stale-test-procs.sh`, `sync-target-gate.sh`, `hydra-target-wire-or-retire-emit.ts`, `target-risk-core-check.ts`, `target/{mutation-check,print-target-facts,target-design-concept,target-qa-verdict,target-retro}.ts` | HIST |
| Outside those two trees | `dashboard` (L4), `config/orchestrator/vision.md` (L8), `config/devops.md` (no reader found), `config/direction/priorities.md` (salvage notes), `config/glm/drainer-settings.json` (comment), `hydra-autopilot.md:604` (the safety rule names the retired checkout: LEAK, S) | mixed |

## 3. Identity seam: `src/target-config.ts`

Eleven `src/` modules and seven `scripts/` modules import it (the ticket's "16" does not match this snapshot).

| Consumer | Class | Note | Effort |
|---|---|---|---|
| `target-config.ts` itself, `print-target-facts.ts`, `_fragments/target-seam-preamble.md` | PER | The one place to add a Target argument. Every playbook resolves identity through the preamble with no argument. `getTargetWorktreePrefix()` has no caller. | M |
| `src/target/manifest.ts` (`loadManifest(rootDir)`) | already PER | Takes a root; reads fresh. | none |
| `api/autopilot-board.ts` (`?scope=target`), `api/design-concepts.ts` (`dc.scope`), `target/board-move.ts`, `attention/target.ts` | PER | Need a Target id on the request or artifact; the scope enum cannot name which Target. | M |
| `autopilot/pr-lifecycle-bridge.ts` | PER | Already loops over a repo list; extend the list. | S |
| `health/fan-out.ts`, `versions/project-list.ts`, `index.ts` (startup prune) | PER | `project-list` already returns an array. | S each |
| `metrics/publish.ts` | PER | Samples one `/api/outcomes`. CSB metric paths are already prefixed `metrics/csb/`. | M |
| `scheduler/chores/{wiring-liveness-output,worktree-orphan-prune}.ts` | PER | Loop over Targets. | S each |
| `scripts/autopilot/turn-snapshot.ts`, `ci/qa-merge.ts`, `qa/reviewer-commit.ts`, `target/{experiment-escalations,post-merge-health,target-risk-surface}.ts` | PER | Pass the dispatch's Target through. | M |

## 4. Redis keys

| Keys | Class | Note | Effort |
|---|---|---|---|
| `hydra:design-concept:{issue-N}` and its index | **PER, collides now** | `normalizeAnchorRef` drops the repo. Orch issue N and Target issue N share one hash; `scope` is a field, not part of the key. | M |
| `hydra:reflections:{issue-N}`, `hydra:reflections:by-file:{path}` | **PER, collides now** | Target builds set `ANCHOR_REF="issue-${ANCHOR_NUM}"`. File paths such as `src/index.ts` also repeat across repos. | M |
| `hydra:autopilot:pr:{prNumber}`, `prs:index` | PER | Bare PR number. | M |
| `hydra:memory:{agent}:patterns` | PER or GLOBAL (map ticket #5973) | `classes.json` gives `dev_orch` and `dev_target` the same `executor` agent, so Orchestrator and Target lessons already mix. | M |
| `hydra:friction:{skill}:patterns`, `hydra:retro:{seen,recurrence}` | PER or GLOBAL (#5973) | Skill names separate realms, not Targets. | M |
| `hydra:lifecycle:{journal,claim,cap-events,hold-exits,reconcile}:{repo}…` | already PER-shaped | `src/lifecycle/seam-deps.ts:261` always passes the Orchestrator repo; Target boards do not use the seam. | none for keys |
| `hydra:review-findings:rows` | PER | Rows carry `origin: orchestrator \| target`, not a repo. | S |
| `hydra:autopilot:class-pause:{class}` | PER | Pausing `experiment_target` would pause it for every Target. | S |
| Cycle, task, metrics, dispatch-outcome, attribution and holdback keys | PER dimension needed in the record | Keyed by cycle id or commit SHA, so no collision. Attribution is ticket #5967. | with #5967 |
| `hydra:autopilot:{paused,emergency-brake,session-blocked-until,model-exhausted-until,workless-until,post-quota-until,runs*,slot-events,pace-gate:last-tick,launch-flow}`, `hydra:metrics:{tokens,usage-snapshot,oauth-usage,github-api}:*`, `hydra:scheduler:*`, `hydra:scout:*`, `hydra:dispatches:*`, streams | GLOBAL | One account, one host, one brain. `workless-until` stays global only if it means "no Target and no orch work". | none |
| `hydra:backlog:items`, `hydra:backlog:lane:*` | HIST | Declared in `keys.ts`; no caller of the builders found in `src/` or `scripts/` (ADR-0031). | none |

## 5. Autopilot (`scripts/autopilot/`, `src/autopilot/turn-snapshot/`)

| Assumption | Class | Effort |
|---|---|---|
| `classes.json`: nine `_target` classes (plus `health`, scope `both`). A row is a class, not a class-for-a-Target. | Rows GLOBAL; the Target becomes a dispatch parameter or the slots multiply (#5968) | L |
| `state.slots` holds one slot per pipeline class, so one `dev_target`, one `qa_target`, one `research_target`, one `experiment_target` in flight in total. | PER (#5968) | L |
| About 35 flat `target_*` state and signal names (`target_wip_saturated`, `target_needs_qa_pr_ref`, `target_risk_surface`, `target_builder_*`, `target_resume_*`, …) read by `decide.py` and `decide_selectors/`. | PER | L |
| `target_{triage,stale,blocked}_item_stamps` keyed by bare issue number; `signal_last_fired` keyed by class, so a Target class cooldown is shared. | PER | M |
| Turn Snapshot builds one Target GitHub port, workspace, facts and experiment-status read (`turn-snapshot.ts` `productionTargetDeps`). | PER: run the Target collectors once per Target; GitHub REST quota is global | L |
| `reap_ghrefs.py` resolves `TARGET_REPO` once at import; `reap_stall.py` uses it. | PER: take the repo from the slot | M |
| `TARGET_WIP_LIMIT = 3` (`target-wip.py`, `target-board.ts`) | PER limit, with a possible GLOBAL ceiling | S |
| `decide.py` `TARGET_ISOLATION` (per class); `self` mode exists because the harness only isolates `~/hydra`. | GLOBAL | none |
| `HYDRA_AUTOPILOT_SCOPE=all \| orch-only \| target-only` | GLOBAL as a realm switch; per-Target stop needs the allocation file | S |
| `experiment_target` needs the Target's `/api/experiment-loop` route. | PER capability gate | S |
| Pace gate, admission, usage tracking, heartbeat | GLOBAL | none |

## 6. Playbooks and generated skills

Identity is mostly clean: the Target playbooks use `$TARGET_*` from the preamble. The assumptions are that the preamble takes no argument, and these:

| Where | Class | Effort |
|---|---|---|
| `target-seam-preamble.md` and the dispatch prompt carry no Target id. | PER | M |
| `hydra-target-discover.md:87` caches test output in `/tmp/hydra-target-test-cache.txt` for an hour. A second Target would read the first one's result. | PER | S |
| `hydra-target-build.md`, its preflight fragment, `hydra-target-research.md` and `hydra-wire-or-retire.md` read `~/hydra/config/direction/{vision,priorities}.md`. | PER: read `$TARGET_WS/direction/` | M |
| `hydra-target-incident` is single-realm (ADR-0025). | map "Not yet specified" | M |

## 7. `config/direction/` readers

| Reader | File | Class | Effort |
|---|---|---|---|
| `src/outcomes.ts` and its consumers (`api/outcomes`, `aggregators/outcome-trends`, holdback, cycle-completed reactor, wiring-liveness outcomes) | `outcomes.yaml` | PER for Target outcomes, GLOBAL for builder outcomes. One file holds both `orchestrator-self-improvement-share` and `csb-*`. Holdback must know which Target's metrics guard a merge. | L |
| `src/metrics/publish.ts` | `outcomes.yaml` | PER | M |
| `src/api/recommendations.ts`, `api/config-io.ts`, `turn-snapshot/passthrough.ts`, docs inventories | `priorities.md` and siblings | PER (move to each Target's repo) | M |
| `src/project-goals.ts`, `src/config/roadmap.ts` | `goals.md`, `roadmap.md` | Neither file exists in the mirror | S |
| `wiring-liveness-timer.ts`, `ci/wiring-caller-check.ts` | `liveness.yaml` | PER | S |
| `architecture-review.md` (architect, research, discover playbooks) | | GLOBAL (Orchestrator self) | none |
| `proposal-policy.md`, `tech-preferences.md` | | Decide with the registry (#5972) | S |

CSB already carries `.hydra/manifest.json` and `direction/{vision,priorities,roadmap,outcomes}`. The direction docs sit at the repo root, not under `.hydra/` as the map's working recommendation proposes.

## 8. systemd, host and temp files

| Item | Class | Effort |
|---|---|---|
| `hydra-orchestrator`, `hydra-autopilot`, `hydra-pace-gate` (drop-in `target.conf`) and `hydra-branch-prune` load the one `~/.config/hydra/target.env`. | PER: replace with a registry | M |
| `target.env` sets the workspace twice (`HYDRA_PROJECT_WORKSPACE` and `HYDRA_TARGET_REPO`); the code honours both, in different places. | Collapse before adding a dimension | S |
| `<name>-web.service` naming convention (`getTargetServiceName`) | PER, already name-derived | none |
| `claw-street-bets-*` units and `github-actions-runner-csb` | already PER | none |
| `hydra-betting-*` units remain installed | HIST host residue | S |
| Web port in `HYDRA_TARGET_WEB_URL` (default `:3334`) | PER: port allocation in the registry | S |
| `/tmp/hydra-autopilot-{state,plan,events,snapshot,candidates}.json`, `heartbeat.txt`, `nightly.log`, `failures.jsonl` | GLOBAL under one brain. Their contents are what must become per-Target (§5). A per-Target fleet would need all of them suffixed. | none / M |
| `/tmp/hydra-target-qa-commit-$PR_NUM-$HEAD_SHA` | Safe in practice (SHA in the name) | none |
| `/tmp/hydra-target-test-cache.txt` | PER (§6) | S |

## What this means for the map

- **Must stay global:** account quota and every back-off derived from it, pause and brake switches, the pace gate, run ledger, heartbeat, the Verifier Core and tier ladder, GitHub REST quota.
- **Must become per-Target:** identity resolution, autopilot slots/signals/stamps, issue- and PR-numbered Redis keys, outcomes and direction docs, scheduler chores that touch the workspace, host paths and ports.
- **Cheapest first step, independent of every open decision:** fix §1, then derive the fence roots and ratchet literals from `target-config` / the future registry so the next Target cannot repeat them.
- **Hardest part:** §5. The slot and signal model is singular by shape, which is the substance of ticket #5968.
- **Method limit:** this inventory comes from name, env-var, key-builder and import searches plus reading the hits. An assumption expressed with none of those (for example a single-Target premise in prose or in a numeric tuning) can be missing.
