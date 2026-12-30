---
status: accepted
---

# ADR-0046: Two-pass code factory: implement makes it work, the reviewer makes it good

Source: wayfinder map #5182 (Matt Pocock, "Fixing the PR Bottleneck"), whose twelve decision tickets
(#5183-#5193, #5216, #5222) are each a primary source for one Decision below. Baselines at filing time:
09-28 QA audit (1.55 rounds/PR, 35% first FAIL, ~185k tokens/review) and the 10-01 throughput audit
(quota-bound, not CI-bound). Goal: fewer review rounds and dev-resume dispatches, fewer tokens per
merged PR, higher code quality, **without weakening any required gate**. Re-measure; do not trust
those numbers (slice S0 does).

## Decision

### Decision 1 — Two passes: the implementer makes it work, the reviewer makes it good and commits

`dev_orch` is asked only to make the change work. Coding standards are reviewer-only (Decision 3).
The QA reviewer may **commit** fixes to the PR branch, but only the fixes in Decision 2. Research
(#5183, #5192) bounds the win: in-place fixing removes 8% (docs/baseline/PR-body) to 16% (+tests) of
FAIL rounds; 64% of FAIL rounds carry an implementer-only blocker. Deterministic checks beat reviewer
authority for PR-body drift, baseline regen and missing pins.

**Amendment 2026-12-25 (#6187): pre-PR review trial.** A concurrent-control trial lets `dev_orch` hand its
committed diff to one fresh, blocking reviewer sub-agent before the PR opens, with the Standards and Spec packet
`hydra-qa` uses. The trial is switched by `pre-pr-review: off|trial` in `config/orchestrator/qa-rollout.json`
(missing or malformed = off; it ships off; the flip is an operator-merged PR). Under `trial`, an even issue number
is the trial arm and an odd one the control arm (one home: `src/qa/pre-pr-trial.ts`). The implementer fixes what
it accepts, then opens the PR; it records the arm in a `Pre-PR-Review:` PR-body line. The pre-PR review is never a
QA pass and no required gate changes. The trial ends when each arm has the exported count of merged PRs
(`scripts/qa/pre-pr-trial-report.ts` says so). Keep it only if the trial arm's first-review pass rate meets the
report's threshold and its tokens per merged PR, pre-PR review included, are no higher than the control's;
otherwise the switch goes off and the code is removed.

### Decision 2 — Reviewer commit contract (#5184)

- Classes A (non-executable docs, PR body, baselines) and B (tests) only. Never production code,
  never T4 / Verifier Core, never a one-way or unknown-door PR. No provenance rule.
- All-or-nothing per round: a round fully fixable in A/B becomes PASS at the new head; otherwise
  commit nothing.
- Every reviewer commit carries a `QA-Fix:` trailer and the PASS carries `qa-fixes=`. A T3 sibling
  workflow `qa-fix-proof` verifies it (path allowlist; new tests fail at the merge-base by
  assertion) and `qa-merge-guard` requires it green. Edit the PR body before pushing; never
  force-push. #5036 (forward-fix without a guard test) is independent.

**Amendment 2026-12-05 — Target reviewer commits (#5835).** The Target lane commits low findings only,
in Markdown files only, never on the Target Manifest's Risk-Critical Surface (re-checked on the diff
before the push), and never the Target's root `CODING_STANDARDS.md`, `.hydra/` or `.github/`, nor `CLAUDE.md` or `AGENTS.md` at any depth
nor any `.claude/` path (they steer agents and a reviewer commit gets no second review). It is
decided after the full verdict fold, only on a PASS, and is verdict-neutral: it never narrows depth or
turns a FAIL into a PASS. The commit carries `QA-Fix: A` and the PASS trailer carries `qa-fixes=`; the
Target has no `qa-fix-proof` workflow, so the proof is the finish-time path re-classification. The one
`reviewer-commits` switch gates both lanes: flipping it to `A` or `A+B` also enables Target commits.

### Decision 3 — One reviewer-only standards file (#5185, #5186, #5189, #5222)

- Root `CODING_STANDARDS.md`, sectioned by area, stable rule IDs, is the full catalog. CLAUDE.md
  keeps one-line fences only for rules whose breach needs production-code rework; reviewer-fixable
  test-authoring rules and other-role prose leave CLAUDE.md.
- It is inlined into the Standards packet (absorbing hydra-qa's hardcoded checks; Fowler stays
  vendored; Spec never sees it). The Target uses its own repo's root file via a repo-agnostic loader.
- A required test enforces a ratchet, a ~2,000-word ceiling and `enforced-by:` / fence-ID integrity;
  CLAUDE.md is ratcheted too. Retro routes code-shaped lessons here by the ladder
  **check > standard > fence**.
- § Tests: five `STD-TEST-*` rules (RUN-THE-CODE, PIN-PHRASE, NO-TAUTOLOGY, CAN-FAIL, OWN-FEATURE;
  dashboard JSX pins are a named exception). § Design: only `STD-DESIGN-TWO-ADAPTERS`, `-NO-REIMPLEMENT`,
  `-DEEPEN`; existing-module depth and cross-module seams stay `architecture_orch`'s. Design findings
  default low; medium only for a must-stay-in-sync re-implemented rule.

**Amendment 2026-12-25 (#6187):** during the pre-PR review trial the trial-arm implementer still never carries the
catalog: the reviewer sub-agent reads the Standards packet, the implementer reads only the findings it returns.
Decision 1's amendment holds the switch, the arm rule and the end and keep conditions.

### Decision 4 — Test quality: one deterministic check, the rest standards (#5188, #5189)

A required `test-source-read-ratchet` test gates test reads of code paths against a kind-tagged
fixture (grandfathered rows only shrink). The mutation gate counts unparseable mutants as `skipped`
(removes the ~28.7% free kills); it was advisory when this decision was written — superseded by the
2026-11-20 amendment below, which turns blocking on. The 20 runnable structure-sensitive pins convert in ~4 cluster issues;
`docs/generated/` inventories drop `"line"` fields.

**Amendment — blocking mutation gate on at T3 floor 50 (2026-11-20, issue #5273).** Operator
decision after 37 complete in-budget verdicts (min 50, median 78): `ci.yml` now passes
the blocking switch (default on; a repo variable set to `0` pauses it) and the T3/T4 floor is 50.
Timed-out and no-signal verdicts stay non-blocking. Ratchet the floor up from the observed distribution.

### Decision 5 — Review depth is set by reversibility, not tier alone (#5190, #5191)

- One-way = revert plus redeploy does not restore the world: persistent state, external side effects,
  breaking the way back, out-of-repo contracts. Detected as escalate-only
  max(content-based detector, required `Merge danger:` PR field, reviewer). A mismatch is a medium
  finding; detector gaps go to retro.
- Floor is ADR-0015's Standards+Spec pair; nothing goes below it. Two-way T3 code drops from
  adversarial to the pair; one-way or unknown code goes adversarial at every tier; non-code stays
  single unless the detector fires. A pair reviewer's one-way call tops up to 4 reviewers in the same
  round and is logged as a detector gap (not a finding). One-way gets a class way-back checklist
  (a "no" is medium). Fold and verdict logic (`qa-verdict.ts`) are untouched: code that narrows or
  demotes findings is a fail-open magnet (#4734/#4735).
- The axis never lowers depth below the tier floor and never applies inside Verifier Core.

### Decision 6 — Rollout order and switches (#5216)

Two switches, `two-way-pair: off|shadow|on` and `reviewer-commits: off|A|A+B`, live in one
git-tracked config file; missing = off; the cohort script's trip overrides to off at read time. Only
depth *reduction* is switched; fan-out increases ship ungated. The pair runs a zero-token shadow first
(adversarial still decides; an A-pair-only counterfactual fold counts B-only medium/high "pair-miss"
events; graduate after ~20 two-way T3 PRs with none). Reviewer commits skip shadow and stage A, then
A+B (after the assertion-failure proof and ~10 clean class-A fixes). Guard: a deterministic 14-day
escaped-defect cohort comparison; fail-safe trips after 30 or more pair PRs (shadow PRs do not count;
the cohort starts at the `on` flip). Depth-lowering flips are operator-merged `ready-for-human` items.
Slice order: S0 measurement+baseline, S1 detector, S2 `Merge danger:` field, S3 config+trip, then the
independent pair (P1-P3) and commit (C1-C3) tracks.

**Amendment 2026-12-01 (epic #5792, #5795):** the two-way pair is retired. One switch remains,
`reviewer-commits: off|A|A+B`, in `config/orchestrator/qa-rollout.json`; missing or malformed = off. There is
no cohort trip and no cohort baseline; stage flips are operator-merged PRs. Fan-out depth under the
reversibility axis only ever escalates.

### Decision 7 — Playbook plumbing moves into scripts (#5187)

About 55% of hydra-qa.md is deterministic plumbing. Five script contracts (preflight, packet, fold,
route, poll) cut the loaded playbook ~63%. `deep-qa-gate.yml` imports `hasFreshDeepQaPass` from
`qa-verdict.ts` and the `qa-merge-guard-callsites` tests pin step 10's call sites: those exports and
call sites are frozen.

### Decision 8 — The review-findings retro (#5193)

A zero-token extractor (new `review-findings` Redis seam; rows appended by QA's route step, weekly
reconcile from GitHub trailers) plus a `hydra-retro` review-findings mode that `retro_orch` dispatches
on a Redis-only `review_retro_due` signal; no new class. Arms count distinct PRs: a rule or file on 3+
PRs in 30 days, the same rule or file in 3+ rounds of one PR, any medium/high pair-miss, 2+ same-class
detector gaps. Mechanical emit: the `architecture_orch` hot-spot feed (3+ low design follow-ups per
file in 30 days) (no cohort-trip emit). Review mode emits at most 2 `needs-triage` check
issues and 1 PR limited to `CODING_STANDARDS.md` (incl. 90-day prune) or production-code fences; it
never edits QA prompts, the fold, `qa-verdict.ts` or rollout config. Cues are namespaced `review:` in
`retro-seen`; re-trip only after the emit closes, climbing one rung of the ladder. A re-trip also
requires the arm to fire again on findings recorded after that close, and only rule arms climb past
`check`.

## Alternatives considered

- **Let the reviewer fix production code or demote findings.** Rejected: fail-open magnet (#4734/#4735),
  and 64% of FAIL rounds need the implementer anyway.
- **Move all of CLAUDE.md's standards out.** Rejected: extraction saves only ~8-13%; fences stay where
  breach needs prod-code rework. The 2.7k-word pitfalls section is a separate lever (#5218).
- **Turn on `MUTATION_GATE_BLOCKING` now.** Deferred until ~30 `src/` PRs of validity-fixed kill rates. (Superseded by the Decision 4 amendment: turned on 2026-11-20, #5273.)
- **Third-party review services.** Out of scope; Hydra already builds its own.
