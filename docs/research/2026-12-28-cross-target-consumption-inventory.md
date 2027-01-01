# What stops one Target consuming another Target's output today

Ticket #6266, wayfinder map #6263. Read against `origin/master` at `b696a3662`. Verdicts: **blocks** (refuses or cannot express it), **tolerates** (works if the operator wires it by hand), **silent** (no code or doc takes a position).

## Headline

Nothing in Hydra models a Target-to-Target dependency, and the code is not hostile to one. The single active refusal is on cross-repo *blocker refs* on issues. Everything else is silent: a Target is a self-contained row in the registry, and every dispatch carries exactly one Target id. A consumer Target can today only depend on a producer's output as an ordinary external artifact (a package, a file, an HTTP endpoint) that the operator arranges outside Hydra.

## Inventory

| # | Area | Verdict | Evidence |
|---|------|---------|----------|
| 1 | Target Manifest schema | **silent** (cannot express) | `src/schemas/target-manifest.ts`: `TargetManifestSchema` is `.strict()` with exactly `version`, `verify`, `riskCritical`. No `provides` / `consumes` key; an unknown key fails validation, so adding one is a schema change, not a free-form edit. |
| 2 | Target Registry entry | **silent** | `src/schemas/target-registry.ts` `TargetEntrySchema` (strict): `id`, `repo`, `workspace`, `baseBranch`, `worktreeRoot?`, `webUrl?`, `ciRunner`, `lifecycle`. Cross-entry rules are only unique id and unique web port. No edge between entries. |
| 3 | Lifecycle gate, cross-repo blocker | **blocks** | `src/lifecycle/gates.ts` `gateUnblocked` returns `fail("blocker-cross-repo")` when `hasCrossRepoBlockerRef(body)` (`src/github/blockers.ts`: a blocker-bearing line containing `owner/repo#N`). `findClearedBlockedIssues` in the same file holds the issue instead of promoting it. The comment gives the reason: the ref would be resolved against the wrong repo. So a Target issue "Blocked by other-owner/other-target#12" is parked forever. |
| 4 | Target board blocker handling | **tolerates, same-repo only** | `docs/operator-playbooks/hydra-tickets.md` (Target scope step 4): a slice with `dependsOn` is filed `blocked` and its `- Blocked by #N` lines are what `hydra-target-sweep` Step 3 reads to promote it. `#N` resolves on `$TARGET_GH_REPO`. The Target board sits outside the lifecycle seam (ADR-0047), so row 3's gate does not run there; whether the sweep's resolver refuses a cross-repo ref was **not verified** here. |
| 5 | `/hydra-tickets target` | **blocks** (one board per epic) | Step 3: every `gh issue create/edit` carries `--repo "$TARGET_GH_REPO"`, one repo per invocation. An epic whose slices span two Targets must be filed as two epics by hand; the `dependsOn` edge cannot name a slice on the other board. |
| 6 | Design-concept and QA packets | **silent** | `scripts/target/target-design-concept.ts` `resolveTargetFlags` takes one `--target <id>` through `resolveCliTarget`; the artifact is built from that Target's workspace, direction docs and manifest. QA grades against "whatever design ADR the seam declares" (ADR-0048 Decision 7). No input carries a second Target's contract or output shape, so a consumer's QA cannot check it against the producer. |
| 7 | Write fence and worktree roots | **blocks cross-writes, tolerates reads** | `scripts/claude-hooks/worktree-write-fence.sh` reads `target-roots` (paired `TARGET_WORKSPACE` / `TARGET_WORKTREE_ROOT` per Target) and denies Edit/Write that resolve into a Target main checkout outside its worktree root. `src/target/worktree-root.ts` puts worktrees at `<workspace>/<appSubdir>/.worktrees/<id>`. A dispatch for Target A therefore cannot edit Target B's tree. ADR-0048 Decision 7 states the same for incident runs: "never another Target's". Reading B's checkout is not fenced. |
| 8 | CI runners | **tolerates** | `ciRunner` is one registered runner name per Target (`config/fleet/targets.yaml`). The runner builds that repo's own checkout; nothing in CI fetches a sibling Target. A consumer's CI needs the producer's output published somewhere it can reach (registry package, release asset, URL). |
| 9 | Dependency-aware dispatch | **silent across Targets** | Dependency awareness is the issue-body `Blocked by #N` text (`src/github/blockers.ts`; `scripts/autopilot/decide.py` consumes it). It is per-board and per-issue. ADR-0048 Decision 2 keys slots by (class, Target); a wedged Target cannot hold another's slot, so no code path makes Target B wait for Target A. |
| 10 | Fleet and allocation | **silent** | ADR-0048 Decision 3: `config/fleet/allocation.yaml` is a percentage line per Target plus the `orchestrator` line; no coupling between lines. Idle share goes by Decision 5, not by dependency. |
| 11 | Cross-Target learning | **only cross-Target channel that exists** | ADR-0048 Decision 8 and `src/pattern-memory/cross-target-promotion.ts`: a counting ledger keyed (canonical cue, Target) that files a builder issue on the Hydra repo when two Targets hit one cue. It carries friction cues, never artifacts or data, and it points at Hydra, not at a Target. |
| 12 | Target coupling guard | **blocks Hydra-side finance code** | `scripts/ci/target-coupling-check.ts` and the playbook vocabulary ratchet enforce ADR-0013 (no Target vocabulary in `src/`). Any contract mechanism must be domain-free. |

## What the missing pieces are, in order of how directly they block consumption

1. **No place to declare an edge.** Rows 1 and 2: both strict schemas reject a `provides` / `consumes` key, and the registry has no inter-entry relation.
2. **No way to order or hold work across Targets.** Rows 3, 4, 5, 9: a cross-repo blocker is refused on the Orchestrator board, and the Target board has no tested cross-repo path.
3. **No shared verification of the contract.** Row 6: neither side's QA sees the other's shape.

## Not blocked today (a consumer can already do these)

- Depend on a producer's published artifact by version, through the consumer's own package manager or an HTTP endpoint, since CI and the fence never look at sibling repos (rows 7, 8).
- Read a producer's checkout, as the fence does not restrict reads (row 7).

## Open points for the grilling tickets

- #6270 (contracts) decides where the edge lives. Rows 1 and 2 are the two candidate homes; row 3 shows what an edge must not do (a bare `owner/repo#N` blocker is refused on purpose).
- Row 4's cross-repo behaviour on the Target board should be tested before relying on it.
- The fence reads (row 7) are unrestricted; a contract design may want to keep that.
