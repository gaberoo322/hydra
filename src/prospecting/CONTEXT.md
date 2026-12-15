# `src/prospecting/` — Prospecting module map

*A module map for the deterministic Prospecting core (epic #5881). It asks which product would
make money, and how fast we would know, before any quota is committed to a Target. Operator-invoked
only; it produces swap candidates, never a Target change (ADR-0002, ADR-0013).*

## Terms

These five terms are module-local, not in the root glossary, by operator decision on #5881.

- Prospect — a candidate business: a name plus a free-text revenue model. Never an enum, never defaulted.
- Lens — one of seven ordered questions asked of a Prospect (Fragility, Hydra-fit, Demand, Reach, Yield, Run cost, Time-to-first-dollar). The core computes the verdict; the researcher only supplies typed, cited fields.
- Assessment — one Prospect's seven lens results folded with its evidence gaps, month-6 profit range and score. The fold kills a Prospect whose profit high bound is <= 0 and no Lens is fatal, attributed to the source `profit` with one of two reasons: evidenced loss (yield and reach both evidenced) or no evidenced revenue (either unevidenced, so revenue folded to $0). Reach and yield must both have run.
- Slate — the ranked output of `scout()`: at most three full entries plus one row for every other Prospect.
- Validation experiment — a designed, never-run test: hypothesis, method, at most $100, at most 14 days, success metric and a kill criterion written in advance.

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
| `claude-researcher.ts` | The production researcher: headless `claude -p --model sonnet` through the Claude CLI Adapter, the 5% weekly-quota budget, and the `hydra-prospect` attribution sentinel. The only file here that does I/O |
| `researcher-schema.ts` | The zod contracts for researcher JSON (typed fields only, unknown keys stripped) |
| `render.ts` | Pure markdown for a Slate or Assessment, plus the hidden `prospect-slate-names` marker and its decoder |

## Funnel

`propose` returns up to 12 Prospects (after `exclude` and name de-duplication). Stage A runs Lenses 1-2 on all, stage B runs 3-5 on survivors, stage C runs 6-7 on the top 5 by provisional score. The first `fatal` verdict ends research on a Prospect; the first `budget-exhausted` ends every further call.

## Traps

- **Pure core.** No fs, network, Redis, logger or child process under this directory, except `claude-researcher.ts`, the single I/O file; the clock enters only as `opts.now`. That adapter owns all I/O and the quota budget.
- **Missing evidence is a gap, never a Lens kill and never a Lens pass.** An unsourced number counts as 0 for the revenue low bound and clamps profit at or below 0 when it is a cost. The fold, not a Lens, kills a Prospect whose month-6 profit high bound is <= 0 (reach and yield both run), so a revenue gap stays visible as the `no evidenced revenue` reason.
- **`scout()` never calls `assess()`.** `assess()` ignores the funnel; both share the one runner in `engine.ts`.
- **Rendering lives here, posting does not.** `render.ts` is pure; filing the `prospect-slate` issue belongs to `scripts/prospect.ts`.
- **Adapter failure is `unknown`, never `pass`.** Any spawn, envelope, JSON or schema failure becomes `emptyEvidence(lens)` (owned by `lenses.ts`) plus a diagnostic, and the seam is unchanged.
