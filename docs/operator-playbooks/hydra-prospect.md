---
name: hydra-prospect
description: Operator-invoked Prospecting run. Researches candidate own-capital trading apps with headless Claude web search, ranks them by pessimistic edge margin over cost and by how fast an honest answer about the edge can be reached, and files the ranked Slate as one prospect-slate GitHub issue. Dry-run by default; never an autopilot class.
when_to_use: "When the operator says 'prospect', 'find the next Target', 'run a Slate' or 'assess this pitch'. Never dispatched by autopilot."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [seed]
disable-model-invocation: true
---

# Hydra Prospect: rank candidate next Targets

Prospecting looks only for trading apps that trade the operator's own capital, and asks how cheaply and quickly an honest answer about the edge can be reached before any quota is committed. It only produces candidates; promotion to a Lean Target follows ADR-0048. Vocabulary lives in `src/prospecting/CONTEXT.md`.

## Run it

1. Dry run first. This prints the Slate and writes nothing to GitHub:

   Command: `npm run prospect -- --seed "<interest or domain>"`

   `--seed` is optional and repeatable. Earlier Prospects are excluded automatically: the script reads the hidden names marker of every open and closed `prospect-slate` issue, and aborts before any research if that read fails.

2. Read the Slate. Full entries show the trading profile, the edge, round-trip cost, net margin, required trades and days to a verdict, every lens verdict with its URL, retrieval date and quote, evidence gaps and a validation experiment. A Prospect with an unevidenced Edge or Testability is ranked but never a full entry; its row names the gap. `src/prospecting/CONTEXT.md` "The arithmetic" gives every rule.

3. File it. This creates one issue labelled `prospect-slate` and `keep-open` (the second label keeps the lifecycle backstop from routing the Slate into an agent lane):

   Command: `npm run prospect -- --seed "<same seeds>" --post`

   A Slate with no Prospects is printed but never posted, and the run fails (`scripts/prospect.ts`).

4. Calibrate on one pitch, no GitHub writes. The trading profile is never defaulted, so all five fields are required; a missing or invalid one is refused by flag name before any research starts. Name the pitch after a listed Target to calibrate on it: that Target's own profile is skipped in Distinctness.

   Command: `npm run prospect -- --assess "<pitch>" --edge-source <s> --instrument-class <c> --venue "<v>" --holding-period "<p>" --required-data "<d>"`

   `--edge-source` and `--instrument-class` take the closed lists in `src/prospecting/types.ts`.

## Validation experiment

Each full entry carries a throwaway data study of the edge, with a kill criterion written in advance. Experiments are designed here and never run here. No Target repo is created until the study passes.

## Synergy rules

- Each Target is its own repo with its own execution code, risk code, credentials and funded account.
- Targets may share signals as optional, timestamped, append-only feeds. A Target must pass its own gate without another Target's feed.
- Shared statistics code is extracted from claw-street-bets only when a second trading Target starts.

## Budget and attribution

The researcher reads the weekly meter before every call and stops on a spent budget, an unreadable meter or the weekly emergency stop (`src/prospecting/claude-researcher.ts` owns the cap). The Slate still ranks whatever was assessed, with a budget banner.

Every spawned session opens with the `hydra-dispatch` sentinel for `hydra-prospect`, so its tokens appear under `hydra-prospect` in the usage per-skill breakdown. Check that after a live run.

## Hard cap

No autopilot class, no Redis key, no dashboard page, no new ratchet. Anything beyond this needs an operator promotion.
