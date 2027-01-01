# Which parts of Claw Street Bets are generic finance machinery

Ticket #6267, wayfinder map #6263. Read-only against `gaberoo322/claw-street-bets` `main` at `d4da75e` (2026-12-25); nothing there was changed. Paths below are in that repo. Line counts are non-test `.ts`/`.tsx` lines unless marked.

Extraction cost is rough: **S** = lift the files as they are; **M** = split a generic kernel from a CSB payload first; **L** = reuse the design, rewrite the code.

## Headline

CSB's reusable machinery falls into three groups.

1. **Liftable today (S).** The Sharpe and deflation statistics (189 lines, no imports) and the fill simulator's kernel (583 lines, no imports outside its directory). The second is portable as files but its rules are one venue's.
2. **Generic idea, CSB payload (M).** The Trial Ledger, the hypothesis pre-registration and admission bars, the control fleet, the candle store, the graduation ladder. None names the venue in code. Each is bound to CSB by its vocabulary: the Roster slugs, the stage names, the bar type's home, the gate file.
3. **Reuse the pattern, not the code (L).** The backtest harness, the market-data adapters and the credential fence. The harness models one bracket trade at a time on intraday bars. The other two are Coinbase code.

Two facts cut across every row:

- **There is nothing to import from.** CSB is one private Next.js app (`package.json`: `"private": true`, no workspaces). Extraction means a new package or repo, and CSB would have to be changed to consume it. CSB is mothballed, so a shared core's first consumer would be the new Target alone.
- **It is all TypeScript on Postgres and Drizzle.** A second Target in another language reuses none of it as code. That makes the open toolchain question on the map a precondition of the shared-core ticket, not a follow-up.

## Premise check (map rule 7)

The map carries "about 15,000 lines of CSB are generic", sourced to the 2026-12-28 architecture review, which says "about 15,000 lines across its fill model, backtest and experiment loop".

| Directory | Non-test lines | With co-located tests |
|---|---|---|
| `src/fill-model/` | 841 | 2,169 |
| `src/backtest/` | 2,522 | 5,963 |
| `src/experiment/` | 3,102 | 6,803 |
| **Total** | **6,465** | **14,935** |

The 15,000 figure is real but counts tests: 57% of it is test code. It is also a size, not a genericity measure, as the map already warned. The rows below put the code that is venue-free and liftable in groups 1 and 2 at roughly 7,400 non-test lines, drawn from a different set of directories than the three the review counted (it leaves out `src/graduation/`, the Trial Ledger in `src/paper/` and the statistics; it includes the harness, which is the least portable part). Whole repo: 39,037 non-test lines under `src/`.

## Inventory

Risk-critical means the path is on `riskCritical.surface` in `.hydra/manifest.json` (mirrored in `src/risk/risk-core.ts` `RISK_CRITICAL_SURFACE`).

| # | Module | What it does | Imports from CSB-specific code | Risk-critical | Cost |
|---|---|---|---|---|---|
| 1 | **Trial Ledger** — `src/paper/trial-ledger.ts` (914), `src/db/trial-ledger-store.ts` (270), table `trial_ledger` in `src/db/schema.ts` | Append-only record of every Hypothesis filed and every Strategy staged. Counts `k` for multiple-testing, always toward the larger count. Stamps each row with the gate, risk-template and fill-model versions. Pure leaf plus a Postgres port. | No venue code. Three CSB bindings: `ROSTER_SLUGS` and `ROSTER_SLUG_PATTERN` from `src/outcomes/catalog.ts` (the four launch strategies); `HypothesisDeclaration` and `hypothesisDefect` from `src/experiment/hypothesis.ts`; the `BasisCheck` type (spot-versus-futures) from `src/experiment/basis-check.ts`. The stage enum (`stage-a`, `stage-b`, `backtest`, `paper`) and the `restarted` and re-admission rules are CSB rulings written into the leaf. | Yes (file is listed by name; `schema.ts` and `drizzle/` too) | **M** |
| 2 | **Deflation statistics** — `src/graduation/sharpe-statistics.ts` (189) | Normal CDF and inverse, expected maximum Sharpe of k zero-edge trials (Bailey and López de Prado 2014), SR0, probabilistic Sharpe ratio. Fails closed with `NaN`. | None. No imports at all. One domain constant: `ANNUALISATION_DAYS = 365` (crypto trades every day; equities would use 252). | Yes (`src/graduation/`) | **S** |
| 3 | **Admission bars** — `src/experiment/admission-bars.ts` (643) | The fit-window and hold-out split, the one hold-out look, deflation over the declared grid and over earlier looks at the same window, the fixed-sample N. | Types only from the harness (`BarSource`) and the bar type; values from the Trial Ledger (`trialKey`), the Hypothesis (`deflationTrials`, `gridSize`, `holdoutNotBeforeMs`) and row 2. The 18-month and 6-month windows and the `0.5 × c` bar are constants in `ADMISSION_BARS`, set by CSB rulings. | No (`src/experiment/` is off the surface) | **M** |
| 4 | **Hypothesis pre-registration** — `src/experiment/hypothesis.ts` (348), `src/experiment/experiment-loop.ts` (473) | The declared-before-any-backtest shape, its canonical hash (the frozen-parameter protocol), and the loop budget: in-flight cap, look budget, pivot after 3 retirements, stop after 15. | `hypothesis.ts`: types from `candle-aggregate` and `strategy-interface`, plus `ROSTER_SLUG_PATTERN`. Its fields are a trading claim: Direction, Entry Order Type, stop distance, maximum hold of 10 days, funding reason. `experiment-loop.ts` imports the cost model and the Roster. | No | **M** |
| 5 | **Control statistics** — `src/backtest/control-fleet.ts` (347) | At least 200 seeded random-entry paths that inherit the candidate's risk template, run through the same harness. The zero-edge null the candidate must beat at p95. | Runs on the harness (`runBacktest`, `summarizeBacktest`), so it travels with row 8. One strategy-specific value import: `isFilteredTwin` from `src/strategy/meanrev-bbrsi-btc20w.ts`. | No | **M** (after row 8) |
| 6 | **Fill model** — `src/fill-model/` (841): `simulate-fill.ts` (367), `types.ts` (216), `fee-tier.ts` (140), `fee-tier-source.ts` (118) | The one simulator all three lanes price with: itemised maker and taker fees, slippage from walking a recorded order book, a per-side floor, bracket-order legs with the stop filling as taker. | `simulate-fill.ts` and `types.ts` import nothing outside the directory. `fee-tier.ts` imports the venue JSON guards (`src/market-data/coinbase-guards.ts`); `fee-tier-source.ts` imports monitoring. The venue is in the rules, not the imports: `FROZEN_COST_MODEL` is the Coinbase fee tier (15 and 30 bps, 3 bps floor); `STOP_LIMIT_BAND_BPS = 500` is the venue's stop-limit band; the order types are the venue's bracket. | Yes (`src/fill-model/`) | **S** to copy; **M** to make venue-neutral |
| 7 | **Cost model** — `src/experiment/cost-model.ts` (308) | Derives `c`, the round-trip cost a Hypothesis must clear, from the operator-only gate file: fees, twice the slippage floor, absolute funding over the maximum hold. Never under-states. | `isFuturesShaped` from `src/market-data/futures-products.ts` (the venue's futures codes) and the Hypothesis type. Reads `config/graduation-gate.yaml` `cost_model`. Funding per hour and the perps-versus-spot refusal are this venue's cost structure. | No | **M** |
| 8 | **Backtest harness** — `src/backtest/` (2,522): `backtest-clock.ts` (931), `parameter-sweep.ts` (762), `sweep-selection.ts` (302), `performance-readout.ts` (64), `buy-and-hold.ts` (116), plus row 5 | Replays bars in order, hands each leg to the fill model, books trades with fees and slippage itemised. Pessimistic intra-bar path, no look-ahead. Sweeps a declared grid and screens it. | `backtest-clock.ts` imports from five sibling areas: the fill model (values), `candle-windows` (the venue's granularity names), the bar type from `coinbase-public.ts`, `wholeContractsInQuantity` from `slippage-calibration.ts` (contract sizing), `formatSignalId` from `src/paper/`, `checkPerTradeRisk` and the `RiskTemplate` type from `src/risk/`, and the Strategy interface. `parameter-sweep.ts` statically imports three strategy grid files from `config/strategy-sweeps/` and the paper Roster. The engine's shape is CSB's: one bracket trade live per Strategy (a second signal is skipped as `busy`), a stop on every position, intraday bars. | No | **L** for another market shape; **M** for another bracket-trading Target |
| 9 | **Candle store** — `src/db/candle-store.ts` (221), tables `candles`, `backfill_cursors`, `candle_history_bounds` | Idempotent bar writes, resumable backfill cursor, paged reads so a long replay holds one page. | The table is generic: product, granularity, start, OHLCV as `numeric`. The adapter imports port types from the harness and from `src/market-data/` (`backfill`, `first-bar-repair`, `first-candle-probe`). `granularity` stores the venue's enum text (`ONE_MINUTE` …). | `schema.ts` and `drizzle/` are; the adapter is not | **M** |
| 10 | **Market-data access** — `src/market-data/` (4,649; 21 files) | REST and websocket adapters, backfill, bar aggregation, gap detection, order-book recording and cross-check, liquidity filter, venue status. | About half is the venue: `coinbase-public.ts` (368), `coinbase-feed.ts` (286), `live-feed.ts` (521), `book-crosscheck.ts` (681), `venue-status.ts` (196), `futures-products.ts`, `futures-rates.ts`, `coinbase-guards.ts`. Venue-free logic: `candle-aggregate.ts` (143), `gap-detector.ts` (200), `book-walk-reader.ts` (131), `universe-record.ts` (157). Two small knots tie the generic files to the venue: the `CandleBar` type lives in `coinbase-public.ts` and 20 non-test files import it from there; `candle-aggregate.ts` takes its decimal-string arithmetic from `live-feed.ts`. `MAX_BARS_PER_REQUEST = 350` in `candle-windows.ts` is a venue limit. | No | Adapters **L** (not reusable off this venue); venue-free files **S** once the bar type moves |
| 11 | **Graduation ladder** — `src/graduation/` (3,380; 13 files) | The paper Stage evaluator: a fidelity check against the Shadow Backtest with kill switches (futility, fill divergence, drawdown backstop), a replay-stable walk, a per-row gate freeze. Plus the fill-model honesty look, restart and retirement stores. | No venue code anywhere in the directory. Imports only `src/paper/` (`parseSignalId`, the Trial Ledger types). `gate-history.ts` reaches into `src/app/gates/gate-config` and a test fixture. Bound to CSB by the gate file's shape (`config/graduation-gate.yaml`, gate v4) and the Signal ID format. `studentTQuantile` sits in `fill-model-honesty.ts`, not with the other statistics. | Yes (`src/graduation/`, and the gate file) | **M** for a trading Target; not needed by a knowledge Target |
| 12 | **Credential fence** — `src/auth/venue-key.ts` (153), `src/app/health/key-scope.ts` (202), `ops/systemd/claw-street-bets-live.service` | Reads the venue key from the systemd credentials directory when one is set and from nowhere else; signs exactly one read-only request; probes what the key can do and warns on trade or transfer scope. | Wholly the venue's: the CDP host and JWT, `COINBASE_*` variable names, the `key_permissions` endpoint. No imports from other CSB code. The fence itself is mostly operations: a separate Unix user, a root-provisioned mode-0400 file, `LoadCredential=`. | Yes (`src/auth/`) | **L** as code (rewrite per venue, about 350 lines); the pattern transfers whole |

### Also generic, not named in the ticket

- **Risk checks.** `src/risk/position-risk.ts` (311) and `src/risk/daily-loss-halt.ts` (708) have no venue references; `src/risk/risk-core.ts` (99) is the surface classifier. The rest of `src/risk/` (`risk-template.ts`, `futures-sizing.ts`, `whole-book-liquidation-check.ts`, `scheduled-break-blackout.ts`, `funding-in-daily-loss-halts.ts`) is the venue's contract and margin rules.
- **Dead-man's switch and alerts.** `src/monitoring/` (2,212) is nearly venue-free and imports only `db`, `execution`, `risk` and `fill-model` types. Any Target that holds live positions needs one.
- **Order-intent state machine.** `src/execution/order-intent-status.ts` (367), `stuck-order-classifier.ts` (646), `paper-boot-disposition.ts` (281) import nothing from other areas.
- **Operator-only money files.** `config/graduation-gate.yaml`, `config/risk-template.json` and `.hydra/direction/outcomes.yaml` are on the risk surface. This is a convention the manifest already carries, so it transfers with no code.

## What a second finance Target would need

Read against the Ecosystem Vision's split (a trading Target places real orders; a knowledge Target does not).

| Row | Knowledge Target | Trading Target, same market shape | Trading Target, other market shape |
|---|---|---|---|
| 1 Trial Ledger | needs | needs | needs |
| 2 Deflation statistics | needs | needs | needs |
| 3 Admission bars, 4 Pre-registration | needs the discipline; the trading fields do not fit a non-trading claim | needs | needs, with other fields |
| 5 Control statistics | only if it backtests | needs | needs a new null |
| 6 Fill model, 7 Cost model | a cost assumption only | needs | new rules |
| 8 Backtest harness | only if it backtests | needs | new engine |
| 9 Candle store | needs if it uses price bars | needs | needs |
| 10 Market-data adapters | its own sources | reusable only on Coinbase | its own |
| 11 Graduation ladder | no | needs | needs, with other terms |
| 12 Credential fence | no (unless a paid data key) | pattern | pattern |

The smallest set every finance Target would use is rows 1 to 4: the ledger, the statistics, and the pre-registration and hold-out rules. That set is about 2,800 non-test lines, has no venue code, and is the part of CSB that encodes research honesty. Everything past it depends on what the Target trades.

## Facts for the tickets this unblocks

- **Shared finance core.** The first-extraction candidates by cost are row 2 (free), then row 1 and rows 3 and 4 after a split of generic kernel from CSB payload. The split has a clear seam in each: the Roster slug rule and the stage enum in the ledger; the trading fields in the Hypothesis; the window constants in the admission bars. Rows 6 to 8 should not be in a first core: they are one market's rules, and no second consumer exists to say which parts generalise.
- **A home for financial knowledge.** The Trial Ledger is already the shape of a research ledger: append-only, pre-registered, version-stamped, never under-counts. Its 15 retired Hypotheses live as rows in CSB's Postgres table `trial_ledger`, not in files; a cross-Target ledger would need those rows exported or the table shared. This inventory did not query the table, so the row count is the map's figure, not a measurement here.
- **No shared-package mechanism exists on either side.** CSB has no workspaces and publishes nothing; the cross-Target consumption inventory (ticket #6266) found Hydra has no provide-or-consume edge either. A shared core therefore needs both a place to live and a way to be consumed before any file moves.
- **Not verified here.** Whether the venue-free files pass their tests when lifted out (their tests import fixtures across directories); the mutation kill-rate each extracted file would carry; whether `src/graduation/` behaves under a different gate file shape. Costs above are read off imports and headers, not off a trial extraction.
