---
date: 2026-12-28
reviewer: claude-architect
focus: fit to the personal financial ecosystem vision
overall_score: 4.3
---

# Hydra Architecture Review — 2026-12-28

Reviewed at master `b696a3662`. Replaces the 2026-12-23 review (4.8). The scores below are judged
against a new operator vision, so they are not a like-for-like trend against 4.8.

**The vision reviewed against** (operator, 2026-12-28): Hydra builds a growing ecosystem of financial
tools for the operator's personal investing. Every Target is one focused area of finance that either
improves the system's financial knowledge or adds trading capability. Depth comes from each Target;
width comes from adding Targets when an area is worth expanding into.

## Executive summary

Hydra can already run several Targets: the registry, the allocation file, per-Target dispatch and the
onboarding scaffold have all merged (epic #6055, 21 of 23 slices; #6078 closed 2026-12-24). What it
cannot do yet is run them as an *ecosystem*. Three gaps matter most:

1. **Targets are islands.** Nothing lets one Target publish something another consumes. A knowledge
   Target is only worth building if a trading Target, or the operator, uses what it knows.
2. **Financial knowledge has no home.** Results of studies live in one Target's ledger, in a
   throwaway directory (`~/insider-cluster-study/`) or in assistant memory. Nothing counts tests
   across the ecosystem, so hold-out data can be reused without anyone noticing.
3. **Depth has no engine.** When Claw Street Bets (CSB) ran out of buildable work, its 75% share went
   idle and the orchestrator absorbed it: 90% of charged usage in the last 7 days went to Hydra
   building itself.

The written direction also contradicts the vision. `config/orchestrator/vision.md` describes a
single-Target builder, ADR-0048 makes builder capability the terminal goal, and the Prospecting
module ranks ideas by time to first dollar.

Top three:

1. Write the Ecosystem Vision and one ADR that makes the ecosystem the terminal goal.
2. Onboard Target #2 as a knowledge Target, and let its needs decide what is extracted from CSB into
   a shared finance core.
3. Spend the orchestrator line on defects that Targets surface, before self-filed standards work.

## Evidence

| Measure | Value | Source |
|---|---|---|
| Active Targets | 1 (claw-street-bets) | `config/fleet/targets.yaml` |
| Set share: orchestrator / CSB | 25% / 75% | `config/fleet/allocation.yaml` |
| Actual 7-day share: orchestrator / CSB | 90% / 10% | `/api/allocation` |
| Usage charged to no line | 28% of the 7-day total | `/api/allocation` overhead |
| Merged PRs, 7 days: Hydra / CSB | 55 / 11 | `gh pr list` |
| Merged PRs, 30 days: Hydra / CSB | 232 / 142 | `gh pr list` |
| First-review pass rate, Hydra PRs merged since 12-23 | 11 of 41 (27%); 10 more had no verdict | `QA-Verdict:` trailers |
| PRs merged without operator rescue | 31 of last 50 (62%) | `/api/builder-health` |
| CSB ready lane | 0; every path waits on an operator ruling | CSB #595 |
| CSB Experiment Loop | paused: 15 Hypotheses retired, none survived | CSB #576 |
| Hydra open issues in `hitl-grill` | 10 of 20 | board collector |
| Agent memory | planner 6 patterns, executor 0 | memory collector |

The 12-23 review measured the first-review pass rate at 33%. The pre-PR reviewer trial (#6187) merged
on 12-27, so it has not yet had time to show in this number.

## Scorecard

Plain average of eight judgement scores; 10 is world-class.

| Dimension | Score | Evidence |
|---|---|---|
| Decision loop | 5 | Fair queueing works, but with one idle Target it routes nearly everything to self-work |
| Research to action | 3 | `research_target` files nothing and escalates; the first Slate killed all 12 Prospects |
| Grounding and verification | 6 | Code checks are strong; statistical method is checked only by CSB's own code |
| Agent quality | 4 | 27% first-review pass rate |
| Autonomy | 4 | 62% of merges unrescued; CSB is wholly gated on operator rulings |
| Knowledge and learning | 3 | No store for financial findings; cross-Target lesson promotion has never had two Targets |
| Architecture fitness | 5 | Multi-Target machinery built and clean, never exercised with two Targets; no cross-Target contracts |
| Cost efficiency | 4 | 90% of charged usage on the builder; 28% unattributed |

## What already fits the vision

- **Width.** ADR-0048 gives one brain, a Target registry, operator-set shares, per-Target pause and an
  onboarding scaffold with a deterministic readiness check.
- **The two kinds of Target already exist.** A Lean Target (empty risk-critical surface) fits a
  knowledge Target. A Full Target (declared risk surface, mutation floor, money-critical fence) fits a
  trading Target. No new Target type is needed.
- **CSB holds the hardest finance machinery**, about 15,000 lines across its fill model, backtest and
  experiment loop, plus an append-only Trial Ledger, pre-registered gates, risk invariants and a
  credential fence. Its 15 retired Hypotheses are financial knowledge, not waste.
- **Operator-only files for money rules** (`outcomes.yaml`, the gate, the risk template) are an
  established pattern that a portfolio-level rule can reuse.

## Key findings

1. **The goal hierarchy points the wrong way.** ADR-0048 Decision 3 says builder capability is
   terminal and Targets are the fitness signal. The new vision says the ecosystem's usefulness to the
   operator's investing is the goal and the builder is the means. The vision file still says
   "swappable single-target builder" and calls the Target a crucible.
2. **No cross-Target dependency exists anywhere.** The Target Manifest has no field for what a Target
   provides or consumes. The lifecycle gate refuses an issue blocked by an issue in another repo
   (`src/lifecycle/gates.ts`, `blocker-cross-repo`). ADR-0048 Decision 8 shares *lessons* across
   Targets, never code, data or findings.
3. **Every trading Target would rebuild CSB's core.** The fill model, cost model, Trial Ledger,
   deflation statistics, graduation ladder and credential fence are generic, and they live in one
   repo.
4. **Tests are counted per Target, not per ecosystem.** CSB deflates a Hypothesis by earlier looks at
   its own hold-out. The insider-cluster study used up 2016–2026 equity data outside any ledger. A
   second equity Target would not know.
5. **Risk is capped per Target, not per person.** CSB's invariants bound CSB. With several trading
   Targets on one person's capital, nothing bounds total funded capital or correlated exposure.
6. **A Target that runs dry starves.** CSB's research class found nothing buildable and filed
   "Plan the next Target milestone" for the operator (CSB #595). Idle share then flowed to the
   orchestrator line, as ADR-0048 Decision 5 specifies. With N Targets, N milestone plans queue on
   one operator.
7. **The orchestrator's own work is mostly self-generated.** 55 Hydra merges in 7 days against 11 on
   the Target. All five open Hydra PRs are standards text, ratchets or skill pruning.
8. **Prospecting answers a different question.** Its Lenses rank own-capital trading ideas by edge and
   economics. It has no way to assess a knowledge Target, and its Distinctness Lens kills an idea that
   resembles an existing Target, where the new vision would deepen that Target.
9. **The verification lane is TypeScript-shaped; finance research is often Python.** The one study run
   so far was Python. The manifest's verify commands are language-neutral, but dead-code, mutation and
   test capabilities assume npm tools.
10. **Data has obligations nobody tracks.** The Sharadar price files must be deleted within 30 days of
    the paid period ending. That rule lives in a result file and in assistant memory.

## Recommended shape

Four layers. Only the last is Hydra code; finance content stays out of `src/` (ADR-0013).

- **Ecosystem direction** — one Ecosystem Vision above every Target Vision, plus two operator-only
  files: a capital and risk budget across trading Targets, and a data-source register (licence, cost,
  retention duty, which Targets use it).
- **Finance core** — one shared Target holding what at least two Targets use: the research ledger,
  the statistics, the cost and fill model, market-data access. Versioned; Targets depend on it and
  not on each other.
- **Area Targets** — knowledge Targets (Lean) and trading Targets (Full), each with a standing
  research agenda so its board refills itself.
- **Hydra** — stays domain-free. It gains: a provides/consumes declaration in the Target Manifest,
  cross-repo blockers, and the Ecosystem Vision as an input to Target research and design.

Keep one repo per Target, as ADR-0048 built it, and keep Targets coarse: an area of finance, never a
service. Published evidence on coding agents is thin and mostly from vendors, but it agrees that
agents handle changes spanning repos poorly, so the dependency graph should stay shallow.

## Recommendations

### Quick wins (under a day)

- **Rule on the two pending directions this vision overrides.** The game Target proposed on 12-23 is
  not a finance Target. The lean-startup rule (time to first dollar within 90 days, pivot until market
  fit) conflicts with building depth. Why: both are still recorded as working direction. Risk: none.
- **Re-read CSB as the first trading Target, not a failed business.** Keep it Mothballed (0% line)
  with its ledger intact; do not retire it. Why: retiring prunes worktrees and freezes the board,
  and its core is the seed of the finance core. Risk: the 2027-03-01 kill date needs a new ruling.
  Dependency: a T4 allocation PR.
- **Move the insider-cluster result into a tracked repo.** Why: it is the ecosystem's first negative
  finding and its data-deletion duty is untracked. Risk: none; no price data is committed.

### Medium efforts (1-5 days)

- **Ecosystem Vision and a goal-hierarchy ADR.** What: an operator-grilled vision file, a rewrite of
  `config/orchestrator/vision.md`, and an ADR amending ADR-0048 Decision 3 and ADR-0013. Why: research,
  design concepts and QA all read these files. Evidence: finding 1. Risk: a third reversal of the goal
  hierarchy in a year; state plainly what stays (allocation, registry, tiers). Dependency: a
  `/hydra-grill` session with the operator.
- **Onboard Target #2 as a knowledge Target.** What: the operator names the area; run
  `/hydra-target-onboard` (#6207). Why: it exercises the multi-Target code for the first time and is
  the second consumer that justifies a shared core. Evidence: allocation, lesson promotion and
  per-Target slots have only ever seen one Target. Risk: host load; each Target adds a CI runner on
  this machine. Dependency: the operator creates the repo (ADR-0005).
- **Decide the research language with Target #2.** What: allow Python for research Targets with
  pytest and a type checker in the manifest, or hold TypeScript everywhere. Why: finding 9. Risk: a
  second toolchain doubles the Target-skill surface. Recommendation: TypeScript for anything that
  trades; decide research on the first real study.
- **Orchestrator line serves Targets first.** What: within the `orchestrator` line, order issues
  carrying a `from-target:<id>` label ahead of self-filed ones, and stop review-retro and ratchet
  filing when no Target has eligible work. Why: finding 7. Risk: builder debt accrues unseen; keep the
  cleanup and architecture scans on their cooldowns. Dependency: `scripts/autopilot/decide.py` order.
- **A standing research agenda per Target.** What: a `.hydra/direction/agenda.md` of open questions,
  grilled once with the operator; `research_target` may file studies against it without a new
  milestone ruling. Why: finding 6. Risk: agents file low-value studies; cap open studies per Target.

### Strategic shifts (1-2 weeks, operator decision)

- **Extract the finance core, pulled by Target #2.** What: move into a shared Target only what both
  CSB and Target #2 need, starting with the research ledger and statistics. Why: finding 3. Risk:
  abstracting from one user gets the interface wrong, so extract nothing a second Target does not
  call. CSB's risk-critical files stay money-critical through the move. Dependency: Target #2 active.
- **Cross-Target contracts in Hydra.** What: `provides` and `consumes` in the Target Manifest, a
  derived dependency graph, cross-repo `Blocked by` accepted by the lifecycle gate, and
  `/hydra-tickets` able to file an epic whose slices sit on two boards in provider-then-consumer
  order. Why: finding 2. Risk: agents are weak at multi-repo changes; allow one provider layer only.
- **One research ledger for the ecosystem.** What: every study, in any Target, writes one row before
  it runs: claim, data and period used, pre-registered bar, verdict. Hold-out reuse is deflated across
  Targets. Why: finding 4. Risk: over-counting unrelated tests makes every bar unreachable; count per
  dataset and period. Dependency: the finance core.
- **A portfolio-level capital and risk budget.** What: one operator-only file capping total funded
  capital and each trading Target's share; every live entry reads it. Why: finding 5. Risk: none until
  a second Target trades real money, so write it before that, not now.
- **Recast Prospecting as area selection.** What: the operator names areas; the module writes a brief
  (what the area would know or trade, data needed and its cost, which Targets would use it). Keep the
  validation-experiment rule for trading ideas. Why: finding 8. Risk: scope growth in a module the
  operator capped; replace Lenses, do not add them.

## Comparison to the state of the art

Sources are thin on this exact question; most are vendor or individual posts.

- Solo and small-team quant write-ups favour one repository with a shared data and feature package
  and separate execution processes, and stress that a result must be reproducible from a commit and a
  data snapshot. Hydra's one-repo-per-Target design departs from this; a single shared core recovers
  most of the benefit.
- Vendor posts on coding agents report low success on changes that span repositories and propose a
  contract file between repos as the source of truth
  ([Qodo](https://www.qodo.ai/glossary/what-is-cross-repo-context-for-coding-agents/),
  [mabl](https://mabl.com/blog/how-we-built-a-system-for-ai-agents-to-ship-real-code-across-75-repos)).
  Neither was independently verified.
- The Deflated Sharpe Ratio takes the number of trials as a direct input
  ([Bailey and López de Prado](https://papers.ssrn.com/abstract=2460551)), which is the argument for
  one ledger across Targets. No source found covers hold-out reuse across separate projects.

## Next-review triggers

- Target #2 reaches `active`.
- The Ecosystem Vision merges.
- The orchestrator line's actual share is still above 50% two weeks after Target #2 has eligible work.
- Otherwise 2027-02-01.
