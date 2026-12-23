---
name: hydra-target-experiment
description: Drive the Target's experiment loop one step per dispatch by following the runbook its loop-status route names; open a normal CI-gated Target PR for any code; never admit anything to paper. Escalate mode only reconciles escalation issues.
when_to_use: "When hydra-autopilot dispatches the experiment_target class, or the operator says 'run the experiment loop'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*)
arguments: [mode]
---

# Hydra Target Experiment (one loop step per dispatch)

A single-flight pipeline slot. The Orchestrator holds no Target domain knowledge and no budget number (ADR-0013): the Target decides what is due and says so on its loop-status route, `$TARGET_WEB_URL/api/experiment-loop/status` (version 1: `paused`, `nextSteps`, `escalations`, `runbook`). The runbook that route names owns procedure.

## Resolve the Target seam (run this first)

@include _fragments/target-seam-preamble.md

## mode: escalate

Run `cd "$HOME/hydra" && npx tsx scripts/target/experiment-escalations.ts reconcile` and report its JSON line verbatim. Nothing else: no ledger write, no branch, no PR. It keeps exactly one open `ready-for-human` + `experiment-loop` Target issue per reported escalation key and closes one the Target stopped reporting. A non-zero exit is final for the dispatch.

## mode: step

1. **Reconcile escalations** (`mode: escalate`); report a failure and continue.
2. **Read the status** with `curl -sf --max-time 5 "$TARGET_WEB_URL/api/experiment-loop/status"`. Stop and report here only if it says `paused: true`; an unreachable or non-version-1 status never blocks the repair.
3. **Fix a red own PR forward.** If an open Target PR with head suffix `EXPERIMENT_BRANCH_SUFFIX` in `src/autopilot/turn-snapshot/target-experiment.ts` fails required checks: **Isolate** with `$TARGET_WT_BASE` = `origin/<that head>`, fix, **Commit, guard, push** to `<that head>`, **Reconcile again**, and stop.
4. **Pick the step.** Stop if the status was unusable. Take the first `nextSteps` entry.
5. **Read the runbook**: `runbook` is a path relative to `$TARGET_WS`. It owns what a step is, writes and records.
6. **Isolate** with the canonical create-and-verify block in `_fragments/target-self-isolation-preamble.md`, naming the branch `feature/<cycle-id>-experiment_target` (the suffix is how the Turn Snapshot recognises this class's PR; never omit it). Write only there.
7. **Do the step.** Code or config goes through a normal PR using the Target's `$TARGET_VERIFY_*` commands; CI is the merge gate. Runbook-sanctioned result recording needs no PR.
8. **Commit, guard, push**, then verify in the foreground.
9. **Reconcile again** (`mode: escalate`), filing any new escalation this session.

## Commit, guard, push

**Operator-only surface guard, before EVERY push.** Commit first, then run `cd "$HOME/hydra" && npx tsx scripts/target/experiment-surface-guard.ts --target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}" --repo "${TARGET_WT:?}" && git -C "${TARGET_WT:?}" push origin "HEAD:<head branch>"`. On `dirty-tree`, commit or remove leftovers and rerun. Otherwise abort without pushing and report: gate, risk-template and invariant edits stay operator-only.

## Never

- Approve or reject an admission packet, call a Target operator write-guarded route, or admit anything to paper. A queued admission packet reaches the operator as an escalation issue.
- Take more than one step, or open a second PR while one of this class's PRs is open.
- Re-declare a budget number or a stop rule. The Target reports them through `nextSteps` and `escalations`.

## Final message

The step taken (`ref` plus one line), the PR opened or updated (or none), the reconcile JSON line, and what you deliberately did not do.

@include _fragments/slot-lifecycle-hook.md
