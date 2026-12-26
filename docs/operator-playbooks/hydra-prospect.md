---
name: hydra-prospect
description: Operator-invoked Prospecting run. Researches own-capital trading app candidates with headless Claude web search, ranks them by edge margin over cost and days to an honest answer, and files the Slate as one prospect-slate issue. Dry-run by default; never an autopilot class.
when_to_use: "When the operator says 'prospect', 'find the next Target', 'run a Slate' or 'assess this pitch'. Never dispatched by autopilot."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [seed]
disable-model-invocation: true
---

# Hydra Prospect: rank candidate next Targets

Prospecting looks only for trading apps that trade the operator's own capital. It only produces candidates; promotion to a Lean Target follows ADR-0048. Vocabulary and every rule live in `src/prospecting/CONTEXT.md`.

## Run it

1. Dry run first. This prints the Slate and writes nothing to GitHub:

   Command: `npm run prospect -- --seed "<interest or domain>"`

   `--seed` is optional and repeatable. Earlier Prospects are excluded automatically; the script aborts before any research if it cannot read earlier `prospect-slate` issues.

2. Read the Slate. A full entry shows the trading profile, the edge, cost and required-trade figures, every lens verdict with its citation, evidence gaps and a validation experiment. A Prospect with an unevidenced Edge or Testability is ranked but never a full entry; its row names the gap.

3. File it. This creates one issue labelled `prospect-slate` and `keep-open` (the second label keeps the lifecycle backstop from routing it to an agent lane):

   Command: `npm run prospect -- --seed "<same seeds>" --post`

   A Slate with no Prospects is never posted, and the run fails.

4. Calibrate on one pitch, no GitHub writes. All five profile fields are required, and a missing one is refused by flag name. Name the pitch after a listed Target to calibrate on it:

   Command: `npm run prospect -- --assess "<pitch>" --edge-source <s> --instrument-class <c> --venue "<v>" --holding-period "<p>" --required-data "<d>"`

## Validation experiment

A throwaway data study of the edge with a kill criterion written in advance. Designed here, never run here. No Target repo is created until it passes.

## Synergy rules

- Each Target is its own repo with its own execution code, risk code, credentials and funded account.
- Targets may share signals as optional, timestamped, append-only feeds. A Target must pass its own gate without another Target's feed.
- Shared statistics code is extracted from claw-street-bets only when a second trading Target starts.

## Budget and attribution

The researcher reads the weekly meter before every call and stops on a spent budget (`src/prospecting/claude-researcher.ts` owns the cap). Every spawned session opens with the `hydra-prospect` dispatch sentinel, so its tokens appear under `hydra-prospect` in the usage per-skill breakdown.

## Hard cap

No autopilot class, no Redis key, no dashboard page, no new ratchet.
