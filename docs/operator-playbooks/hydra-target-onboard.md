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

1. Dry run first: run the script with the operator's Target id and repo plus the flags its header and usage text name. The exit code's meaning is defined in the script header; read the printed plan.
2. Re-run with the apply flag once the operator agrees with the plan. Every step is idempotent, so re-run after clearing whatever the report names.
3. Relay the script's printed report and the remaining operator steps to the operator verbatim.

## Promote

After the registry PR merges, run the same script in its promote mode (named in the header). It opens the `active` PR only when the Readiness check passes; it prints any failing checks, and you relay them. The Target's allocation share is a T4 allocation PR the operator makes; never edit the allocation file.
