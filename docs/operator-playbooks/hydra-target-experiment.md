---
name: hydra-target-experiment
description: Drive the Target's experiment loop one step per dispatch by following the runbook its loop-status route names; open a normal CI-gated Target PR for any code; never admit anything to paper. Escalate mode only reconciles escalation issues.
when_to_use: "When hydra-autopilot dispatches the experiment_target class, or the operator says 'run the experiment loop'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*)
arguments: [mode]
---

# Hydra Target Experiment (one loop step per dispatch)

A pipeline slot, so at most one runs at a time. The Orchestrator holds no Target domain knowledge and no budget number (ADR-0013): the Target decides what is due and says so on its loop-status route, `$TARGET_WEB_URL/api/experiment-loop/status` (version 1: `paused`, `nextSteps`, `escalations`, `runbook`). Every procedural rule lives in the runbook that route names; this playbook is only the dispatch contract around it.

## Resolve the Target seam (run this first)

@include _fragments/target-seam-preamble.md

## mode: escalate

Run `cd "$HOME/hydra" && npx tsx scripts/target/experiment-escalations.ts reconcile` and report its JSON line verbatim. Nothing else: no ledger write, no hold-out look, no branch, no PR. It gives every reported escalation key exactly one open Target issue labelled `ready-for-human` and `experiment-loop` (which `/hydra-review` already surfaces) and closes an open one the Target stopped reporting. A non-zero exit is final for the dispatch.

## mode: step

1. **Read the status** with `curl -sf --max-time 5 "$TARGET_WEB_URL/api/experiment-loop/status"`. Stop and report if it is unreachable, not version 1, or `paused` is true. Your one step is the first entry of `nextSteps` (`ref`, `summary`).
2. **Reconcile escalations first** with the `mode: escalate` command (idempotent).
3. **Read the runbook**: `runbook` is a path relative to `$TARGET_WS`. It owns what a step is, what it may write and what it must record; apply no rule from memory.
4. **Isolate** with the canonical create-and-verify block in `_fragments/target-self-isolation-preamble.md`, naming the branch `feature/<cycle-id>-experiment_target`. The `-experiment_target` suffix is how the Turn Snapshot recognises this class's own PR, so never omit it. Every write goes through that worktree.
5. **Do the step.** Code or config on the Target goes through a normal PR using the Target's own `$TARGET_VERIFY_*` commands; CI is the merge gate. A step that only records a result through a route the runbook sanctions needs no PR.
6. **Operator-only surface guard, before EVERY push.** Intersect the diff (`git diff --name-only origin/main...HEAD`) with `$TARGET_RISK_SURFACE_JSON`. On any overlap, abort without pushing and report the overlap: gate, risk-template and invariant edits stay operator-only. The Target CI money-critical label and the merge fence are the backstop, never the primary guard.
7. **Commit and push before verifying**, then verify in the foreground.

## Never

- Approve or reject an admission packet, call a Target operator write-guarded route, or admit anything to paper. A queued admission packet reaches the operator as an escalation issue, never through this class.
- Take more than one step, or open a second PR while one of this class's PRs is open. The Turn Snapshot holds the slot until it merges, and re-dispatches a red one for fix-forward.
- Re-declare a budget number or a stop rule. The Target reports them through `nextSteps` and `escalations`.

## Final message

The step taken (`ref` plus one line), the PR opened or updated (or none), the escalation reconcile JSON line, and what you deliberately did not do.

@include _fragments/slot-lifecycle-hook.md
