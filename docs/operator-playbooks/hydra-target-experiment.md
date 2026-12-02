---
name: hydra-target-experiment
description: Drive the Target's experiment loop one step per dispatch. The Target's loop-status route names the next steps and the runbook; this skill follows that runbook, opens a normal CI-gated Target PR for any code it writes, and never admits anything to paper. Escalate mode only reconciles the escalation issues.
when_to_use: "When hydra-autopilot dispatches the experiment_target class (the Target reports a loop step due, or its escalation issues have drifted), or the operator says 'run the experiment loop'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*)
arguments: [mode]
---

# Hydra Target Experiment (one loop step per dispatch)

The `experiment_target` class (issue #5829, ADR-0013) is a **pipeline slot**, so at most one of these runs at a time. The Orchestrator holds no Target domain knowledge and no budget number: the Target decides what is due and says so on `GET $TARGET_WEB_URL/api/experiment-loop/status` (version 1: `paused`, `nextSteps`, `escalations`, `runbook`). Everything procedural lives in the Target runbook that route names. This playbook is only the dispatch contract around it.

## Resolve the Target seam (run this first)

@include _fragments/target-seam-preamble.md

## Mode

The dispatch prompt names `mode: step` or `mode: escalate`.

### mode: escalate (reconcile only)

Run exactly one command and report its JSON line verbatim. No ledger write, no hold-out look, no branch, no PR.

```bash
cd "$HOME/hydra" && npx tsx scripts/target/experiment-escalations.ts reconcile
```

It makes every key in the status route's `escalations` have exactly one open Target issue labelled `ready-for-human` + `experiment-loop` (so `/hydra-review` surfaces it), and closes an open one whose key the Target no longer reports. A non-zero exit is final for this dispatch: report the JSON line and stop.

### mode: step

1. **Read the status.** `curl -sf --max-time 5 "$TARGET_WEB_URL/api/experiment-loop/status"`. If it is unreachable, not version 1, or `paused` is true, stop and report; do not guess. Take the FIRST entry of `nextSteps` as your one step (`ref`, `summary`).
2. **Reconcile escalations first** with the `mode: escalate` command above (idempotent).
3. **Read the runbook.** `runbook` is a path relative to `$TARGET_WS`; read it and follow it for the chosen step. It owns every rule about what a step is, what it may write and what it must record. Do not apply any rule from memory.
4. **Isolate.** Create the Target worktree with the canonical block in `_fragments/target-self-isolation-preamble.md`, naming the branch `feature/<cycle-id>-experiment_target` (the `-experiment_target` suffix is how the Turn Snapshot recognises this class's own PR; never omit it). Every write goes through that worktree.
5. **Do the step.** Anything that is code or config on the Target goes through a normal PR with the Target's own verify commands (`$TARGET_VERIFY_*`); CI is the merge gate. A step that only records a result through the Target's runbook-sanctioned route needs no PR.
6. **Operator-only surface guard (before EVERY push).** Intersect your diff with the Target Manifest risk surface; on ANY overlap abort without pushing and report the overlap:

   ```bash
   git diff --name-only origin/main...HEAD | jq -R . | jq -s --argjson surface "$TARGET_RISK_SURFACE_JSON" \
     '[ .[] as $f | select($surface | any(. as $s | $f | startswith($s))) | $f ]'
   ```

   A non-empty result means stop. Gate, risk-template and invariant edits stay operator-only; the Target CI money-critical label and the merge fence are the backstop, never the primary guard.
7. **Open the PR** (if you wrote code) with the Target's PR conventions, commit and push BEFORE verifying, then verify in the foreground.

## Never

- Approve or reject an admission packet, call a Target operator write-guarded route, or admit anything to paper. A queued admission packet reaches the operator as an escalation issue, never through this class.
- Start more than one step, or open a second PR while one of this class's PRs is open (the Turn Snapshot holds the slot until it merges; a red one is re-dispatched for fix-forward).
- Re-declare a budget number or a stop rule. The Target reports them through `nextSteps` and `escalations`.

## Final message

The step taken (`ref` + one line), the PR opened or updated (or "none"), the escalation reconcile JSON line, and what you deliberately did not do.

@include _fragments/slot-lifecycle-hook.md
