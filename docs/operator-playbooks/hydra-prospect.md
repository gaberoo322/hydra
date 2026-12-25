---
name: hydra-prospect
description: Operator-invoked Prospecting run. Researches candidate next-Target businesses with headless Claude web search, ranks them by pessimistic profit per unit of quota, and files the ranked Slate as one prospect-slate GitHub issue. Dry-run by default; never an autopilot class.
when_to_use: "When the operator says 'prospect', 'find the next Target', 'run a Slate' or 'assess this pitch'. Never dispatched by autopilot."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [seed]
disable-model-invocation: true
---

# Hydra Prospect: rank candidate next Targets

Prospecting asks which product would make money, and how fast we would know, before any quota is committed. It only produces candidates; promotion to a Lean Target follows ADR-0048. Vocabulary lives in `src/prospecting/CONTEXT.md`.

## Cadence

- First Slate by 2026-12-20; the operator picks an experiment by 2026-12-31.
- One refresh Slate only if no experiment has passed by 2027-02-01.
- CSB stays the Target until 2027-03-01. If no Hypothesis has been admitted to paper by then, shelve CSB and swap to the Slate winner.
- Experiments are designed here and never run here.

## Run it

1. Dry run first. This prints the Slate and writes nothing to GitHub:

   Command: `npm run prospect -- --seed "<interest or domain>"`

   `--seed` is optional and repeatable. Earlier Prospects are excluded automatically: the script reads the hidden names marker of every open and closed `prospect-slate` issue, and aborts before any research if that read fails.

2. Read the Slate. Full entries show every lens verdict, yield factor and reach comparable with its URL, retrieval date and quote, the month-6 profit range, evidence gaps and a validation experiment. Derived yields and reaches are marked; `src/prospecting/CONTEXT.md` "Derived yield and reach" gives the derivation rule. Uncited numbers are unknown and listed as gaps.

3. File it. This creates one issue labelled `prospect-slate` and `keep-open` (the second label keeps the lifecycle backstop from routing the Slate into an agent lane):

   Command: `npm run prospect -- --seed "<same seeds>" --post`

   A Slate with no Prospects is printed but never posted, and the run fails; `scripts/prospect.ts` owns that refusal.

4. Calibrate on one pitch, no GitHub writes. The revenue model is never defaulted, so it is required:

   Command: `npm run prospect -- --assess "<pitch>" --revenue-model "<model>"`

## Budget and attribution

The researcher reads the weekly meter before every call and stops when its spend cap is reached, when the meter is unreadable or on the weekly emergency stop; `src/prospecting/claude-researcher.ts` owns the meter read, the cap and the stop conditions. The Slate still ranks whatever was assessed, with a budget banner.

Every spawned session opens with the `hydra-prospect` dispatch sentinel, so its tokens appear under `hydra-prospect` in the usage route's per-skill breakdown. Check that after a live run.

## Hard cap

No autopilot class, no Redis key, no dashboard page, no new ratchet. Anything beyond this needs an operator promotion.
