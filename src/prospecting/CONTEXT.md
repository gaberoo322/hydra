# `src/prospecting/` — Prospecting module map

*A module map for the deterministic Prospecting core (epic #5881). It asks which product would
make money, and how fast we would know, before any quota is committed to a Target. Operator-invoked
only; it produces swap candidates, never a Target change (ADR-0002, ADR-0013).*

## Terms

These five terms are module-local, not in the root glossary, by operator decision on #5881.

- **Prospect** — a candidate business: a name plus a free-text revenue model. Never an enum, never defaulted.
- **Lens** — one of seven ordered questions asked of a Prospect (Fragility, Hydra-fit, Demand, Reach, Yield, Run cost, Time-to-first-dollar). The core computes the verdict; the researcher only supplies typed, cited fields.
- **Assessment** — one Prospect's seven lens results folded with its evidence gaps, month-6 profit range and score.
- **Slate** — the ranked output of `scout()`: at most three full entries plus one row for every other Prospect.
- **Validation experiment** — a designed, never-run test: hypothesis, method, at most $100, at most 14 days, success metric and a kill criterion written in advance.

## File ownership

| File | Owns |
|---|---|
| `index.ts` | The public surface: `scout`, `assess` and the types. Nothing else is imported from outside the directory |
| `engine.ts` | The single lens-runner, the funnel walk and Slate assembly |
| `lenses.ts` | The pure verdict rule for each Lens |
| `evidence.ts` | The evidence rule: URL form, retrieval date within 12 calendar months, non-empty quote |
| `fold.ts` | The profit fold, ranking comparator and experiment validity |
| `types.ts` | Data shapes and the `ProspectResearcher` seam (`propose`, `investigate`) |
| `fixture-researcher.ts` | Canned researcher adapter for tests, with a call budget and call log |

## Funnel

`propose` returns up to 12 Prospects (after `exclude` and name de-duplication). Stage A runs Lenses 1-2 on all, stage B runs 3-5 on survivors, stage C runs 6-7 on the top 5 by provisional score. The first `fatal` verdict ends research on a Prospect; the first `budget-exhausted` ends every further call.

## Traps

- **Pure core.** No fs, network, Redis, logger or child process under this directory; the clock enters only as `opts.now`. The production researcher adapter (#5879) owns all I/O and the quota budget.
- **Missing evidence is a gap, never a kill and never a pass.** An unsourced number counts as 0 for the revenue low bound and clamps profit at or below 0 when it is a cost.
- **`scout()` never calls `assess()`.** `assess()` ignores the funnel; both share the one runner in `engine.ts`.
- **No rendering or posting here.** Markdown and the `prospect-slate` issue belong to #5879.
