# `src/prospecting/` — Prospecting module map

*A module map for the deterministic Prospecting core (epic #5881). It asks which product would
make money, and how fast we would know, before any quota is committed to a Target. Operator-invoked
only; it produces swap candidates, never a Target change (ADR-0002, ADR-0013).*

## Terms

These five terms are module-local, not in the root glossary, by operator decision on #5881.

- Prospect — a candidate business: a name plus a free-text revenue model. Never an enum, never defaulted. A proposed Prospect also carries its comparable names (`comparableNames`, defined below); an operator pitch need not.
- Lens — one of seven ordered questions asked of a Prospect (Fragility, Hydra-fit, Demand, Reach, Yield, Run cost, Time-to-first-dollar). The core computes the verdict; the researcher only supplies typed, cited fields.
- Assessment — one Prospect's seven lens results folded with its evidence gaps, month-6 profit range and score. The fold kills a Prospect whose profit high bound is <= 0 and no Lens is fatal, attributed to the source `profit` with one of two reasons: evidenced loss (yield and reach both evidenced, cited directly or derived) or no evidenced revenue (either unevidenced, so revenue folded to $0). Reach and yield must both have run.
- Slate — the ranked output of `scout()`: at most three full entries plus one row for every other Prospect.
- Validation experiment — a designed, never-run test: hypothesis, method, at most $100, at most 14 days, success metric and a kill criterion written in advance.

## File ownership

| File | Owns |
|---|---|
| `index.ts` | The public surface: `scout`, `assess` and the types. Nothing else is imported from outside the directory |
| `engine.ts` | The single lens-runner, the funnel walk and Slate assembly |
| `lenses.ts` | The pure verdict rule for each Lens, and the one derivation of the effective yield (`effectiveYield`) and the effective reach (`effectiveReach`) with their constants `NEW_ENTRANT_SHARE` and `MIN_COMPARABLES` |
| `evidence.ts` | The evidence rule: URL form, retrieval date within 12 calendar months, non-empty quote |
| `fold.ts` | The profit fold, ranking comparator and experiment validity |
| `types.ts` | Data shapes and the `ProspectResearcher` seam (`propose`, `investigate`) |
| `fixture-researcher.ts` | Canned researcher adapter for tests, with a call budget and call log; raw proposal JSON goes through the production proposal parser |
| `claude-researcher.ts` | The production researcher: headless `claude -p --model sonnet` through the Claude CLI Adapter, the 5% weekly-quota budget, the `hydra-prospect` attribution sentinel, and the prompts with their one unit-of-reach definition (`REACH_UNIT`). The only file here that does I/O |
| `researcher-schema.ts` | The zod contracts for researcher JSON (typed fields only, unknown keys stripped, a null or malformed factor, comparable or comparable-name list read as empty for that field alone, with each malformed one reported as a discarded list), and the proposal parser that drops an ungrounded item |
| `render.ts` | Pure markdown for a Slate or Assessment, plus the hidden `prospect-slate-names` marker and its decoder |

## Funnel

`propose` returns up to 12 Prospects (after `exclude` and name de-duplication). Stage A runs Lenses 1-2 on all, stage B runs 3-5 on survivors, stage C runs 6-7 on the top 5 by provisional score. The first `fatal` verdict ends research on a Prospect; the first `budget-exhausted` ends every further call. Each Lens makes one `investigate` call per Prospect; nothing is asked twice.

## Derived yield and reach

No page states the yield or the reach of a business that does not exist yet, so the researcher cites facts that pages do state and the core does the arithmetic.

- Factor — one labelled, separately cited number in the Yield evidence (a price, a conversion rate, an ad rate). With no evidenced direct `yieldPerUnit`, a non-empty factor list in which every factor passes the evidence rule multiplies into the yield: low bounds for the low, high bounds for the high. One failing factor leaves the yield unevidenced, with a gap naming that factor's label. Factors are never negative; a signed yield (own-capital trading) is cited directly.
- Comparable — a named existing product with a cited size, in the Reach evidence (`comparables`). This is the sized sense, and the only one a reach is derived from. For an audience business with no evidenced direct `reach` and at least `MIN_COMPARABLES` evidenced comparables, the reach high bound is the smallest comparable low bound and the low bound is that times `NEW_ENTRANT_SHARE`. Fewer leaves reach unevidenced, with a gap saying so. Comparables are ignored when `needsAudience` is false, where reach is deployable capacity.
- Effective value — the yield or reach the core uses: the direct figure when it is evidenced, else the derived one, marked as derived. A direct figure always wins. Each is computed once, in `lenses.ts`, when its Lens is evaluated, and recorded on that Lens result; the Yield Lens, the profit fold, the provisional score and the renderer read the recorded value.
- Unit of reach — one person who reaches the product in a month, not a paying customer. Comparable sizes and yield factors are both stated per that unit, so a paid product's factors include a conversion rate.
- Comparable name — the bare name of an existing product that already charges money or discloses revenue, on a proposed item and the Prospect made from it (`comparableNames`). This is the named sense: no size and no citation, so it evidences nothing. It grounds a proposal and gives the Reach and Yield researchers products to start from; a name becomes a Comparable only when the Reach researcher returns it with a cited size. A dropped item reports how many distinct names it gave (`comparableCount`).
- Grounded proposal — a proposed item that gives at least `MIN_COMPARABLES` distinct comparable names. A missing, null or malformed list counts as none. The proposal parser drops an item naming fewer and keeps the rest; the production adapter records each drop as an `ungrounded-proposal` diagnostic. A dropped item is never a Prospect, so it takes no Slate row and is not excluded from later Slates.
- Discarded list — a factor, comparable or comparable-name list the researcher supplied malformed (not a list, or holding a malformed entry). It reads as empty and the rest of the answer is kept, but the loss is never silent: the parser names it and the production adapter records a `discarded-list` diagnostic. On an investigate call that counts as a degraded call, because evidence was lost; on a proposal it is recorded only. A null or absent list is the researcher saying "none" and is not a discard.

## Traps

- **Pure core.** No fs, network, Redis, logger or child process under this directory, except `claude-researcher.ts`, the single I/O file; the clock enters only as `opts.now`. That adapter owns all I/O and the quota budget.
- **Missing evidence is a gap, never a Lens kill and never a Lens pass.** An unsourced number counts as 0 for the revenue low bound and clamps profit at or below 0 when it is a cost. The fold, not a Lens, kills a Prospect whose month-6 profit high bound is <= 0 (reach and yield both run), so a revenue gap stays visible as the `no evidenced revenue` reason.
- **`scout()` never calls `assess()`.** `assess()` ignores the funnel; both share the one runner in `engine.ts`.
- **Rendering lives here, posting does not.** `render.ts` is pure; filing the `prospect-slate` issue belongs to `scripts/prospect.ts`.
- **The renderer has no clock, so it never re-derives.** It prints the effective value recorded on the Lens result; re-running the dated evidence rule there would need a clock. A new reader of the effective yield or reach takes it from the Lens result too.
- **A missing factor overstates the yield.** The core cannot tell that a paid product's factor list lacks its conversion rate; the shared unit-of-reach definition in the prompts and the factors listed on the Slate are the guard.
- **Adapter failure is `unknown`, never `pass`.** Any spawn, envelope, JSON or schema failure becomes `emptyEvidence(lens)` (owned by `lenses.ts`) plus a diagnostic, and the seam is unchanged. The one exception is a discarded list, which costs only that list.
