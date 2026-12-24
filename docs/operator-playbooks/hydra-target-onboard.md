---
name: hydra-target-onboard
description: Operator-invoked Target Onboarding. Grills the operator for the new Target's Vision and Outcomes, then runs the onboarding script that scaffolds the repo, runner, board and registry entry. Dry-run first; never an autopilot class.
when_to_use: "When the operator says 'onboard a target', 'add a second target' or 'promote the target'. Never dispatched by autopilot."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Write(*)
arguments: [id, repo]
---

# Hydra Target Onboard

Target Onboarding is ADR-0048 Decision 2. The script `scripts/target/onboard-target.ts` owns every step, the mode flags and the step list; read its header before running it. This skill owns only the conversation.

## Preconditions

Ask the operator to confirm both before anything runs. If either is missing, stop: both are external-account actions (ADR-0005) that only the operator performs.

- The GitHub repo exists.
- Any secrets the Target needs are supplied.

## Vision and Outcomes

Vision and Outcomes are the operator's, never yours. Grill the operator one question at a time (the `grilling` skill) until each is written down. Write them to private temp files (`mktemp`), never into the repo, and pass them to the script by flag. Outcomes must name at least one outcome in the shape `src/outcomes.ts` loads. If the operator cannot yet say, leave the flag off: the script reports that step as pending and writes nothing.

Ask for the Target's verify commands (install, test, typecheck, build, app subdirectory, optional lint). Never guess one.

## Run

1. Dry run: `npx tsx scripts/target/onboard-target.ts --id "$ID" --repo "$REPO" <flags>`. Non-zero exit means a step still has work to do; read the printed plan.
2. Re-run with `--apply` once the operator agrees with the plan. Non-zero exit means a step failed or is pending (for example a scaffold PR on the Target repo awaiting merge); re-run after clearing it, because every step is idempotent.
3. Relay the script's printed report and the remaining operator steps to the operator verbatim.

## Promote

After the registry PR merges, run the same script with `--promote --id "$ID"`. It opens the `active` PR only when the Readiness check passes; a non-zero exit prints the failing checks, and you relay them. The Target's allocation share is a T4 allocation PR the operator makes; never edit the allocation file.
