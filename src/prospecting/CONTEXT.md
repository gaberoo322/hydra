# `src/prospecting/` — Prospecting module map

*A module map for the deterministic Prospecting core (epic #5881). It looks only for own-capital trading apps and asks how cheaply and quickly an honest answer about the edge can be reached, before any quota is committed to a Target. Operator-invoked only; it produces swap candidates, never a Target change (ADR-0002, ADR-0013).*

## Terms

These terms are module-local, not in the root glossary, by operator decision on #5881.

- Prospect — a candidate own-capital trading app: a name, an optional description and a Trading profile. Small-business Prospects are out of scope.
- Trading profile — `{ edgeSource, instrumentClass, venue, holdingPeriod, requiredData }`. Edge source and Instrument class are closed lists with an `other` member (`EDGE_SOURCES`, `INSTRUMENT_CLASSES` in `types.ts`, the one home the zod schema, the prompts and the CLI all derive from); the other three are free text.
- Edge source — where a trading edge comes from (price pattern, volatility premium, sentiment, macro, event, carry, outcome forecast, structural arbitrage, liquidity provision, other).
- Instrument class — what is traded (equity, equity option, futures, FX, crypto, prediction market, fixed income, other).
- Listed Target — a current or past trading Target (claw-street-bets, hydra-betting) with its profile, in `target-profiles.ts`. A Hypothesis belongs to a Target (see the Target's own glossary); a Distinctness kill tells the operator to file one there.
- Lens — one of six ordered questions asked of a Prospect: Access, Distinctness, Edge, Testability, Economics, Synergy. Access, Edge, Testability and Economics are researched (`RESEARCHED_LENSES`); Distinctness and Synergy are computed from profiles. The core computes every verdict; the researcher only supplies typed, cited fields.
- Assessment — one Prospect's six lens results folded with its evidence gaps, net-edge margin, days to a verdict and Synergy score. A Prospect is killed only by a fatal Lens.
- Slate — the ranked output of `scout()`: at most three full entries plus one row for every other Prospect.
- Validation experiment — a throwaway data study of the edge: hypothesis, method, at most $100, at most 14 days, success metric and a kill criterion written in advance. No Target repo is created until it passes. Designed here, never run here.

## File ownership

| File | Owns |
|---|---|
| `index.ts` | The public surface: `scout`, `assess` and the types. Nothing else is imported from outside the directory |
| `engine.ts` | The single lens-runner, the funnel walk and Slate assembly |
| `lenses.ts` | The pure verdict rule for each Lens, `LENSES`, `RESEARCHED_LENSES`, the Testability arithmetic (`requiredTrades`, `Z_SIGNIFICANCE`, `Z_POWER`, `MAX_DAYS_TO_VERDICT`) and the constants `BANKROLL_USD` and `DAYS_PER_MONTH` |
| `target-profiles.ts` | `LISTED_TARGET_PROFILES`: pure data, no registry read |
| `evidence.ts` | The evidence rule: URL form, retrieval date within 12 calendar months, non-empty quote |
| `fold.ts` | The Assessment fold, the ranking comparator, the first-gap note and experiment validity |
| `types.ts` | Data shapes, the closed lists and the `ProspectResearcher` seam (`propose`, `investigate`) |
| `fixture-researcher.ts` | Canned researcher adapter for tests, with a call budget and call log; raw proposal JSON goes through the production proposal parser |
| `claude-researcher.ts` | The production researcher: headless `claude -p --model sonnet` through the Claude CLI Adapter, the 5% weekly-quota budget, the `hydra-prospect` attribution sentinel, and the prompts with their one per-trade unit statement (`TRADE_UNIT`). The only file here that does I/O |
| `researcher-schema.ts` | The zod contracts for researcher JSON (typed fields only, unknown keys stripped), the one trading-profile schema, and the proposal parser that drops an item with an incomplete profile |
| `render.ts` | Pure markdown for a Slate or Assessment, plus the hidden `prospect-slate-names` marker and its decoder |

## Funnel

`propose` returns up to 12 Prospects (after `exclude` and name de-duplication). Stage A runs Access, then Distinctness, on all. Stage B runs Edge on survivors. Stage C runs Testability and Economics on the top 5 survivors by pessimistic edge margin (unevidenced sorts last, ties by propose order). Synergy is computed for every Prospect at fold time. The first `fatal` verdict ends research on a Prospect; the first `budget-exhausted` ends every further call. Each researched Lens makes one `investigate` call per Prospect; nothing is asked twice, and Distinctness and Synergy never reach the researcher.

## The arithmetic

- Units — edge, round-trip cost and dispersion are per trade, as a fraction of the capital committed to that trade. `TRADE_UNIT` states it once for the Edge and Testability prompts.
- Net-edge margin — the Edge Lens records `low = grossEdge.low - roundTripCost.high` and `high = grossEdge.high - roundTripCost.low` on its result once. Testability, Economics, the fold, the ranking and the renderer read that value and never recompute it. Edge is fatal when the gross edge high bound is at or below the cost low bound.
- Required trades — `ceil(((Z_SIGNIFICANCE + Z_POWER) * dispersion / netEdge)^2)`, a one-sided 5% test at 80% power. A bound whose net edge is not positive needs infinite trades and days.
- Days to a verdict — zero when usable history already holds the required trades, else required trades over trades per day. No partial credit for shorter history. The optimistic bound (best net edge, lowest dispersion, fastest rate, most history) drives the fatal rule, so a Prospect dies only if it cannot be answered within `MAX_DAYS_TO_VERDICT` days on favourable inputs. The pessimistic bound drives ranking.
- LLM-derived signals — usable history is zero when `llmDerivedSignal` is true and `historyRecordedLive` is false: a model scoring an old post may know what happened next.
- Economics — optimistic monthly trading profit is `netEdge.high * BANKROLL_USD * tradesPerDay.high * DAYS_PER_MONTH`, compared with the cited fixed monthly cost low bound. Trades per day comes from the Testability result.
- Ranking — pessimistic edge margin descending, then pessimistic days ascending, then Synergy descending, then propose order.
- Full entry — only a Prospect whose four researched Lenses all pass and whose Testability evidence carries a valid validation experiment. Any other ranked Prospect is a row whose note names its first gap.
- Synergy — the largest count, over Listed Targets, of matching edge source, instrument class and venue. A tie-break only; never fatal and never unknown.
- Distinctness — fatal when edge source and instrument class both equal a Listed Target's. `other` never matches. `assess()` skips the Listed Target named like the pitch so the operator can calibrate on a known Target; `scout()` skips nothing.

## Traps

- **Pure core.** No fs, network, Redis, logger or child process under this directory, except `claude-researcher.ts`, the single I/O file; the clock enters only as `opts.now`. That adapter owns all I/O and the quota budget.
- **Missing evidence is a gap, never a Lens kill and never a Lens pass.** A qualitative kill (legal violation, venue restriction, no API, no named mechanism) needs at least one well-formed evidence record; a numeric kill needs every input to pass the evidence rule. Otherwise the Lens is `unknown` with a gap naming the field, and the Prospect cannot earn a full entry.
- **`scout()` never calls `assess()`.** `assess()` ignores the funnel; both share the one runner in `engine.ts`.
- **Rendering lives here, posting does not.** `render.ts` is pure; filing the `prospect-slate` issue belongs to `scripts/prospect.ts`.
- **The renderer has no clock, so it never re-derives.** It prints the margin and the days recorded on the Lens results. A new reader of either takes it from the Lens result too.
- **Economics overstates profit.** It commits the whole bankroll to every trade, which is wrong when positions overlap. That is acceptable for a fatal rule, which only needs an optimistic bound.
- **Adapter failure is `unknown`, never `pass`.** Any spawn, envelope, JSON or schema failure becomes `emptyEvidence(lens)` (owned by `lenses.ts`) plus a diagnostic, and the seam is unchanged. A proposal item with an incomplete profile is dropped and recorded as an `incomplete-profile` diagnostic; it is never a Prospect and is not excluded from later Slates.
