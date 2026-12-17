---
name: hydra-target-cleanup
description: Non-interactive two-phase dead-code pass over the Target — a knip-driven demote-only dead-export sweep that files self-checking ready-for-agent backlog items, plus a wiring-ledger phase that files needs-triage wire-or-retire items for stalled modules. Dry-run by default.
when_to_use: "When the Target backlog is idle, or the operator says 'target cleanup scan' or 'sweep target dead code'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [apply]
---

# Hydra Target Cleanup (headless demote-only dead-export sweep)

## Resolve the Target seam (run this first)

@include _fragments/target-seam-preamble.md

`hydra-target-cleanup` is the **Target mirror of `/hydra-cleanup`**: a non-interactive, deterministic dead-code detector for **`$TARGET_WS`**. It runs `knip` over `$TARGET_APP_DIR`, filters the findings down to the **demote-only** class the Target's own policy authorises, and files each surviving file as a **GitHub issue on `$TARGET_GH_REPO`** (ADR-0031 — the Target tracker is now the GitHub-Issues board, exactly like the orch sweep, not the retired Redis backlog) whose acceptance criterion is self-checking: *"drop the `export` keyword AND `npm test` / `npm run typecheck` / the Target's dead-code check (`$TARGET_CAP_DEADCODE_CHECK`) still pass with a tightened baseline"*. Filing is `gh issue create --repo $TARGET_GH_REPO`, deduped by a lexical `gh issue list --search` against the open board (ADR-0031 Decision 5 — lexical, not the retired OpenViking (retired, ADR-0033) semantic dedup).

It is **step 2 of the Target dead-code cleanup plan** (step 1 — the Target's dead-code ratchet + policy). The Target accumulates dead exports structurally: Hydra builds modules with tests first and wires them into runtime later, so knip-with-tests-as-usage findings are the high-confidence, mechanically-verifiable backlog this skill drains.

## Capability gate (issue #5498 — run before Step 1)

This skill assumes the Target ships a dead-code ratchet. The seam preamble
reports whether it does: `$TARGET_CAP_DEADCODE_CHECK` / `$TARGET_CAP_DEADCODE_UPDATE`
(the Target's npm script names), `$TARGET_CAP_DEADCODE_BASELINE` (baseline path
relative to `$TARGET_WS`) and, for the wire-or-retire phase,
`$TARGET_CAP_WIRING_LEDGER` + `$TARGET_CAP_WIRING_LEDGER_GENERATOR`. Each phase
branches on its own capability and prints an explicit skip when it is absent:

```bash
DEMOTE_PHASE=1; WIRE_PHASE=1
if [ -z "$TARGET_CAP_DEADCODE_CHECK" ] || [ -z "$TARGET_CAP_DEADCODE_UPDATE" ]; then
  DEMOTE_PHASE=0
  echo "demote-emit phase: skipped (Target declares no dead-code check/baseline-update script)"
fi
if [ -z "$TARGET_CAP_KNIP_CONFIG" ]; then
  DEMOTE_PHASE=0
  echo "knip: skipped (Target carries no knip config)"
fi
if [ -z "$TARGET_CAP_WIRING_LEDGER" ] && [ -z "$TARGET_CAP_WIRING_LEDGER_GENERATOR" ]; then
  WIRE_PHASE=0
  echo "wire-or-retire phase: skipped (Target declares no wiring ledger or generator)"
fi
```

Run Steps 1-2 only when `DEMOTE_PHASE=1` and section 3.5 only when `WIRE_PHASE=1`. A skipped phase files nothing and the run continues with the other phase; when
both are skipped the run reports both lines and exits cleanly.

## How this differs from `/hydra-cleanup` (the orch sweep)

| | `/hydra-cleanup` (orch) | `/hydra-target-cleanup` (this skill) |
|---|---|---|
| Surface | `~/hydra` | `$TARGET_APP_DIR` |
| Findings sink | GitHub issues (`gaberoo322/hydra`) | GitHub issues (`$TARGET_GH_REPO`) via `gh issue create` (labels `cleanup-scan` + `ready-for-agent`) — ADR-0031 |
| Fix classes emitted | demote AND delete (classified per finding) | **demote ONLY** — delete-class and whole-file findings are dropped and deferred to the wire-or-retire phase |
| Grace period | none | **45-day wiring grace, 90-day introduction ceiling** (the Target's own cleanup policy, when `$TARGET_CAP_AGENT_INSTRUCTIONS` names one): a finding defers only when its file is BOTH touched within 45 days AND introduced within 90 days (issue #3727 — the ceiling makes the gate monotonic, since a relocation/docs/cleanup commit can reset the touch clock but never the introduction date) |
| Item granularity | one issue per finding | **one backlog item per FILE** (all demote-class symbols batched) — near-identical per-symbol titles would collide in the lexical title dedup, and the picker ships one small PR per file anyway |
| Picked up by | `hydra-dev` | `hydra-target-build` (a normal `dev_target` pickup) |

Everything else mirrors the orch sweep deliberately: deterministic detection (knip's output, never the model's guess), a deterministic emit runner (never a hand-rolled loop — the #1449 lesson), an identity-keyed dedup against the open board, a per-run cap, and a saturation back-stop.

## Why demote-only is safe (and the Target policy that gates it)

A Target's agent-instruction file (`$TARGET_CAP_AGENT_INSTRUCTIONS`, when present — read it, never assume its rule numbering) may forbid ad-hoc cleanup commits with a carve-out for a commit that cites a dead-code finding in code untouched for 45+ days and is scoped to the finding, and may mark some source areas demote-only. This skill emits only work that satisfies such a carve-out by construction, whatever the Target declares:

- `classifyExportFix()` (shared with the orch sweep) keeps a finding only when the symbol is **still referenced within its own file** — so dropping the `export` keyword compiles by construction and changes no behavior.
- knip runs with tests-as-usage, so an emitted symbol has **no importer anywhere, not even a test** — demoting it cannot break the suite.
- The Target's dead-code ratchet (`$TARGET_CAP_DEADCODE_CHECK`, CI-gated) pins each demote: the picked-up PR tightens the baseline at `$TARGET_CAP_DEADCODE_BASELINE`, so the improvement is locked in.

## What this skill is NOT

- **NOT a code-writer.** It never edits the Target, never opens a PR. The actual demote is a later `hydra-target-build` pickup of the backlog item it files.
- **NOT a deleter.** It emits zero deletions — not of exports, not of files, not in any Target area, not anywhere. Delete-class export findings are counted in the report and deferred; module-level retirements only ever happen downstream of a wire-or-retire decision item that triage explicitly resolved to RETIRE (and `ready-for-human` when intent is unclear).
- **NOT interactive.** Zero `AskUserQuestion` calls.
- **NOT a heuristic pass.** Findings are whatever `knip` reports; the classification is `classifyExportFix()` on the symbol's own source. Never file a "this looks dead" finding the tool didn't report.

## When NOT to run this

- **Board saturated**: more than 10 open board issues carrying the `cleanup-scan` label (any open state). The emit runner checks this itself (a lexical `gh issue list --search` count); the autopilot's `target_cleanup_board_saturated` signal suppresses the dispatch upstream.
- **From inside a `dev_orch` / `dev_target` subagent** — those work a single item and must not produce sibling work.
- **When the orchestrator API (port 4000) is down** — the runner aborts rather than emit without dedup/saturation inputs (fail closed).

## Process

One pass: detect → filter → emit → report, then exit.

### 1. Detect (deterministic — knip in the Target)

Sync the scan base to the current Target base branch first (the #1318 stale-base lesson, applied to the Target):

Shell state does NOT persist across Bash tool calls, so each block below re-resolves the Target seam itself instead of relying on a variable exported by an earlier block (issue #4939: an empty `$TARGET_WS` made `cd ""` a silent no-op, the fetch ran in `~/hydra`, and the agent then "corrected" `~/hydra`'s `origin` to the Target repo). Never run `git remote set-url|add|remove` — if `origin` looks wrong, the seam var is empty: re-run the seam preamble in THIS Bash call.

```bash
TARGET_ID='<the Target id, the value of TARGET_NAME from the seam preamble>'
_target_seam_sh="$(cd "$HOME/hydra" && npx tsx scripts/target/print-target-facts.ts --sh --target "${TARGET_ID:?bind TARGET_ID to the Target id from the seam preamble}")" \
  || { echo "hydra-target-cleanup: target seam unresolved — aborting" >&2; exit 1; }
eval "$_target_seam_sh"; unset _target_seam_sh
cd "${TARGET_WS:?unset - re-run the seam preamble in this Bash call}" \
  && git fetch origin "${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}" \
  || { echo "hydra-target-cleanup: fetch of the base branch failed — aborting (cannot guarantee a current scan base)"; exit 1; }
git -C "${TARGET_WS:?unset - re-run the seam preamble in this Bash call}" merge-base --is-ancestor "origin/${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}" HEAD \
  || git -C "${TARGET_WS:?unset - re-run the seam preamble in this Bash call}" merge --ff-only "origin/${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}" \
  || { echo "hydra-target-cleanup: working tree not fast-forwardable onto the base branch — aborting (stale/diverged base)"; exit 1; }
```

Then run knip in the Target's app workspace (knip is a Target devDependency; its committed config is `$TARGET_CAP_KNIP_CONFIG`, relative to `$TARGET_WS` — when empty the knip step is a real skip, not a run against defaults):

```bash
TARGET_ID='<the Target id, the value of TARGET_NAME from the seam preamble>'
_target_seam_sh="$(cd "$HOME/hydra" && npx tsx scripts/target/print-target-facts.ts --sh --target "${TARGET_ID:?bind TARGET_ID to the Target id from the seam preamble}")" \
  || { echo "hydra-target-cleanup: target seam unresolved — aborting" >&2; exit 1; }
eval "$_target_seam_sh"; unset _target_seam_sh
if [ -n "$TARGET_CAP_KNIP_CONFIG" ]; then
  cd "${TARGET_APP_DIR:?unset - re-run the seam preamble in this Bash call}" \
    && npx knip --reporter json --no-exit-code > /tmp/knip-target-report.json 2>/dev/null || true
else
  echo "knip: skipped (Target carries no knip config) — demote-emit phase files nothing"
fi
```

If knip is not installed, print a one-line hint (`npm ci` in `$TARGET_APP_DIR`) and exit cleanly — do NOT fall back to a heuristic scan.

**The emit runner refuses a stale report (issue #1766 — report-staleness guard, made lane-symmetric by issue #4523).** The Step 2 runner checks `/tmp/knip-target-report.json`'s mtime and **aborts** (non-zero exit, with a re-run instruction) when the report is older than 60 minutes (`KNIP_REPORT_MAX_AGE_MS`, shared with the Orchestrator lane via `scripts/ci/hydra-knip-source.ts`). A report older than one scan cadence cannot be trusted to reflect `origin/$TARGET_BASE_BRANCH`; always run `knip` freshly (after the Step 1 fetch + fast-forward) in the same pass as the emit — the same #1766 dup-wave signature the Orchestrator lane already guards against.

### 2–3. Filter + emit — run the deterministic runner, do NOT hand-roll a loop

```bash
# Dry-run (prints the plan: every title + body + drop reasons, files nothing):
npx tsx scripts/ci/hydra-target-cleanup-emit.ts /tmp/knip-target-report.json

# Apply (files one cleanup-scan + ready-for-agent GitHub issue per file on the target repo):
npx tsx scripts/ci/hydra-target-cleanup-emit.ts /tmp/knip-target-report.json --apply
```

**Target resolution (issue #4902 — same seam as the wire-or-retire runner's #4553).** The runner resolves the workspace, app dir and findings repo itself, lazily at CLI time through `scripts/target/print-target-facts.ts` (the target-config seam, ADR-0048) — the same resolution the seam preamble above exports. Nothing Target-identity-shaped is hardcoded: a manifest failure degrades the app dir to the bare workspace and the run then drops every finding (fail closed) rather than file against a guessed path or repo. Knip report paths stay app-relative exactly as knip emits them; the runner joins them onto repo-relative form with the one shared `toRepoRelative(appSubdir, path)` rule for the age probe, the source read and every rendered body alike.

The runner (`planTargetCleanupEmit()`, pure + tested) owns the whole pipeline:

1. **Validate** (blank-title guard, shared `validateFinding()`).
2. **Demote-only filter**: whole-file findings, test/`.d.ts` paths, delete-class exports (no in-file reference), and unknown-source findings are all dropped. Only `classifyExportFix() === "demote"` survives.
3. **Wiring-grace gate (introduction-anchored, issue #3727)**: a widened `git log --follow --format=%ct%x1f%h%x1f%s` probe in the Target yields last-touch days, introduction days, and the last-touch commit's short SHA + subject. Unknown last-touch age → dropped (fail closed, unchanged). Otherwise, dropped as grace ONLY when `lastTouchDays < 45` **AND** (`introDays` unknown **or** `introDays < 90`) — the drop reason names the intro age and the resetting commit for audit. Because introduction only ever grows, no later commit of any intent (relocation, docs, cleanup) can push the deferral back.
4. **Group per file**, dedup per file against the open `cleanup-scan` board (identity = the path parsed from the canonical title; the board read is a lexical `gh issue list --search` on `$TARGET_GH_REPO`, ADR-0031 Decision 5/6 — REST-first, never `gh --json`/GraphQL), cap at 8 files per run, largest demote batch first.
5. **Render** title + body from the same group in one pass (the #1449/#1005 drift guard) and file via `gh issue create --repo $TARGET_GH_REPO --label cleanup-scan --label ready-for-agent`.

Every emitted item carries labels **`cleanup-scan` + `ready-for-agent`** (the label is the saturation/dedup count seam; the routing is the confidence decision — the acceptance check is deterministic, so no triage gate is needed) and instructs the picker to: demote each listed symbol, run `npm test` + `npm run typecheck`, run the Target's baseline-update script (`$TARGET_CAP_DEADCODE_UPDATE`), and commit with the scan citation the Target's cleanup policy requires.

### 3.5 Wire-or-retire decision items (the judgment phase — step 4 of the plan)

After the demote emit, run the second deterministic emitter. Its input is the Target's **committed wiring-status ledger** (`$TARGET_CAP_WIRING_LEDGER`, relative to `$TARGET_WS`, generated Target-side by its `$TARGET_CAP_WIRING_LEDGER_GENERATOR` script). Never regenerate the ledger from this skill: the scan must not mutate the Target's working tree; staleness is handled by each item's verify-first step plus dedup.

When the capability gate reported the wiring phase skipped, do not run the emitter below. The emitter additionally re-checks the Target itself and prints its own skip line (`Target declares no wiring ledger ... nothing filed`) when neither a ledger nor a generator exists.

```bash
# Dry-run (prints the plan, files nothing):
npx tsx scripts/ci/hydra-target-wire-or-retire-emit.ts

# Apply (files one needs-triage wire-or-retire decision issue per module on the target repo):
npx tsx scripts/ci/hydra-target-wire-or-retire-emit.ts --apply
```

The runner (`planWireOrRetireEmit()`, pure + tested) keeps only ledger rows with status `wire-or-retire` (modules past the 45-day grace with no runtime importer — `awaiting-wiring` and `protected-provider` rows are never eligible), dedups per module against open `wire-or-retire`-labelled issues (lexical `gh issue list --search` on the Target repo), caps at **3 per run** (oldest last-touched first; saturation back-stop at 5 open items), and files each via `gh issue create --repo $TARGET_GH_REPO --label needs-triage --label wire-or-retire`, rendering title + body from the same row.

**Confidence routing — this is the judgment half of the gate.** Where a demote is mechanically verifiable (→ `ready-for-agent`), wire-vs-retire is an *opinion*: the module was built with intent that either stalled or died, and deciding which requires recovering that intent. So these items file with **`needs-triage` + `wire-or-retire`** labels (mirroring how `hydra-architecture-scan` routes judgment candidates on the orch side), and `hydra-wire-or-retire` (autonomous) / `/hydra-review` (operator, per-Target drain) resolve them off the board. The issue body carries the three-way decision protocol for the resolver or operator: **(a) WIRE** — intent live → relabel `ready-for-agent` with a concrete wiring task; **(b) RETIRE** — intent gone → relabel `ready-for-agent` with a retirement task citing the scan (the Target's cleanup policy); **(c) UNCLEAR** — relabel `ready-for-human` and stop. **Ambiguity never resolves to deletion** (fail closed); nothing is deleted while an issue carries `wire-or-retire` + `needs-triage`.

**Pairing invariant (this is additive, not a swap).** This emit path is the only place `wire-or-retire` is ever added, and it is always added *together with* `needs-triage` in the same `gh issue create` call above — never onto an item that lacks `needs-triage`, and never as a lane of its own. Once filed, the pair is inert to every board writer except `hydra-wire-or-retire`: `hydra-target-sweep`'s triage step explicitly exempts any `wire-or-retire`-carrying item from its auto-promote test rather than stripping `needs-triage` off it (`docs/operator-playbooks/hydra-target-sweep.md` Step 2), and `hydra-wire-or-retire`'s own work-finding query requires co-presence of both labels (`docs/operator-playbooks/hydra-wire-or-retire.md`), so only this resolver can retire the pairing.

### 4. Report

<!-- ref-check: example-start -->
```
hydra-target-cleanup-emit — Target ($TARGET_APP_DIR) — <ISO> — apply
knip raw findings:   441
After filter+dedup:  8 file-items to emit (cap 8)
Dropped findings:    433
• cleanup(target): demote `SomeExportedSymbol` +6 more in src/lib/example-client.ts  [7 demote(s), file 51d old]
...
dropped 210: delete-class (no in-file reference) — deferred to wire-or-retire
dropped 180: within the 45-day wiring grace period (...)
```
<!-- ref-check: example-end -->

## Rules

- **Zero `AskUserQuestion`.**
- **Demote-only.** This skill never emits a deletion of any kind. Some Targets mark areas demote-only in their own policy file; this sweep treats the whole Target that way.
- **45-day wiring grace with a 90-day introduction ceiling, fail closed (issue #3727).** Unknown last-touch age is never swept. A file only defers on grace when BOTH recently touched AND young by introduction (unknown introduction still defers) — this makes the gate monotonic against relocation/docs/cleanup commits that reset only the last-touch date.
- **Deterministic detection + emit.** knip's report through the tested runner — never a hand-rolled loop, never a model guess.
- **GitHub Issues, not Redis (ADR-0031).** The Target's tracker is the GitHub-Issues board on `$TARGET_GH_REPO`; items are filed with `gh issue create` and dedup/saturation reads use lexical `gh issue list --search` (REST-first, never `gh --json`/GraphQL).
- **Saturation back-stop**: emit nothing above 10 open `cleanup-scan` items. **Dedup per file** against the open board.
- **Dry-run default.** Only `--apply` files items. **One pass**, then exit.

## Manual smoke test

```bash
/hydra-target-cleanup            # dry-run: runs knip in the Target, prints the plan
/hydra-target-cleanup --apply    # files ready-for-agent backlog items
```

Expected: demote-class findings batch one-item-per-file with the symbol-led title; delete-class/whole-file/young/unknown findings appear only in the drop summary; re-running `--apply` files nothing new for paths already open (file-keyed dedup); a saturated board (>10 open `cleanup-scan` items) emits nothing. Pinned in `test/hydra-target-cleanup-emit.test.mts`.

## Files

- `docs/operator-playbooks/hydra-target-cleanup.md` — this playbook (source of truth; the skill is generated by `scripts/sync-skills.sh`).
- `scripts/ci/hydra-target-cleanup-emit.ts` — the demote-phase emit runner: `planTargetCleanupEmit()` (pure) + the thin fs/git/`gh` wrapper (files `cleanup-scan` + `ready-for-agent` issues on `$TARGET_GH_REPO`).
- `scripts/ci/hydra-target-wire-or-retire-emit.ts` — the judgment-phase emit runner: `planWireOrRetireEmit()` (pure, ledger-driven) + the thin fs/`gh` wrapper; files `needs-triage` + `wire-or-retire` issues on `$TARGET_GH_REPO`.
- `test/hydra-target-wire-or-retire-emit.test.mts` — ledger parse, eligibility (only wire-or-retire rows), dedup, cap, decision-protocol rendering, fail-closed ambiguity.
- `scripts/ci/hydra-cleanup-render.ts` — shared pure helpers (`parseKnipReport`, `validateFinding`, `classifyExportFix`).
- `scripts/ci/hydra-knip-source.ts` — the shared knip-report source loader (issue #4523): `loadKnipReport()` (exists → staleness → parse, Result-shaped, never throws) + `KNIP_REPORT_MAX_AGE_MS`. Shared with `scripts/ci/hydra-cleanup-emit.ts` (Orchestrator) so the #1766 staleness guard is lane-symmetric.
- `test/hydra-target-cleanup-emit.test.mts` — demote-only filter, grace gate, per-file batching, dedup, cap, title/body coherence, title diversity.
- `scripts/autopilot/decide.py` — the `cleanup_target` signal class + selector that dispatches this skill.
- The Turn Snapshot collectors (`src/autopilot/turn-snapshot/`) — emit `target_backfill_idle` + `target_cleanup_board_saturated`.
- `$TARGET_CAP_AGENT_INSTRUCTIONS` (relative to `$TARGET_WS`, when present) — the Target policy this sweep enforces (its cleanup carve-out, demote-only areas, and dead-code ratchet section). When empty, the Target declares no policy file: this sweep stays demote-only regardless.

## Tier

Tier 3 (autopilot wiring in `scripts/autopilot/` + a new `scripts/ci/` runner; no Verifier Core change; no runtime dependency change). The backlog items this skill emits are each picked up by `hydra-target-build` under the Target's own CI gate (test + typecheck + deadcode ratchet).

## Dispatch wiring

Dispatched by the autopilot `cleanup_target` signal class on the
`target_backfill_idle` signal, suppressed first by the
`target_cleanup_board_saturated` signal.
