---
name: hydra-prospect
description: Operator-invoked Prospecting run. Researches candidate next-Target businesses with headless Claude web search, ranks them by pessimistic profit per unit of quota, and files the ranked Slate as one prospect-slate GitHub issue. Dry-run by default; never an autopilot class.
when_to_use: "When the operator says 'prospect', 'find the next Target', 'run a Slate' or 'assess this pitch'. Never dispatched by autopilot."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [seed]
disable-model-invocation: true
---

# Hydra Prospect: rank candidate next Targets

Prospecting asks which product would make money, and how fast we would know, before any quota is committed. It only produces swap candidates: one Target per instance (ADR-0002, ADR-0013) is unchanged. Vocabulary (Prospect, Lens, Assessment, Slate, Validation experiment) lives in `src/prospecting/CONTEXT.md`.

## Cadence

- First Slate by 2026-12-20; the operator picks an experiment by 2026-12-31.
- One refresh Slate only if no experiment has passed by 2027-02-01.
- CSB stays the Target until 2027-03-01. If no Hypothesis has been admitted to paper by then, shelve CSB and swap to the Slate winner.
- Experiments are designed here and never run here.

## Run it

1. Dry run first. This prints the Slate and writes nothing to GitHub:

   Command: `npm run prospect -- --seed "<interest or domain>"`

   `--seed` is optional and repeatable. Earlier Prospects are excluded automatically: the script reads the hidden names marker of every open and closed `prospect-slate` issue, and aborts before any research if that read fails.

2. Read the Slate. Each full entry shows every lens verdict with its URL, retrieval date and quoted passage, the month-6 profit range, evidence gaps and a validation experiment. A number without a citation counts as unknown and is listed as a gap.

3. File it. This creates one issue labelled `prospect-slate` and `keep-open` (the second label keeps the lifecycle backstop from routing the Slate into an agent lane):

   Command: `npm run prospect -- --seed "<same seeds>" --post`

   A Slate with no Prospects (for example the propose call failed) is printed but never posted, and the script exits 1.

4. Calibrate on one pitch, no GitHub writes. The revenue model is never defaulted, so it is required:

   Command: `npm run prospect -- --assess "<pitch>" --revenue-model "<model>"`

## Budget and attribution

The researcher reads the weekly quota meter (`/api/usage/eligibility`, `usage.percentLast7d`) before every call and stops with `budget-exhausted` once the run has spent 5 percentage points, the meter is unreadable, or the weekly emergency stop is set. An unreadable meter also logs a `meter-unavailable` researcher diagnostic, so check the run log before reading the banner as real spend. The Slate still ranks whatever was assessed and carries a budget banner.

Every spawned session opens with the `hydra-prospect` dispatch sentinel, so its tokens appear under `hydra-prospect` in `/api/usage` `bySkillByModel`. Check that after a live run.

## Hard cap

No autopilot class, no Redis key, no dashboard page, no new ratchet. Anything beyond this needs an operator promotion.
