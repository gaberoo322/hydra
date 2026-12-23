---
date: 2026-12-23
reviewer: claude-architect
focus: general
overall_score: 4.8
---

# Hydra Architecture Review — 2026-12-23

Readable version with chart: https://claude.ai/artifact/QvBf5HKfDyvfGAhZ4mKpQ5
Reviewed at master `7c88562d1`. Replaces the 2026-08-19 review (4.1).

## Executive summary

Hydra is no longer short of quota: the week ending 2026-12-23 used 68% of it. It is short of work
agents may pick up, and of PRs that pass review. Safety is sound: no regressions in the last 50
recorded cycles, and late review rounds still catch high-severity defects.

Top three:

1. Move the reviewers' checks ahead of the PR (first-review pass rate 33%, was 74% the week before).
2. Turn on the usage ledger; `/api/allocation` is live but unmetered.
3. Pick the next Target by 2026-12-31, then onboard it.

## Scorecard

Plain average of eight judgement scores; 10 is world-class.

| Dimension | Score | Evidence |
|---|---|---|
| Decision loop | 5 | Last 50 autopilot runs: 25 with no dispatch, none recorded a merge |
| Research to action | 4 | 16 of 37 open issues in `hitl-grill`; 1 ready for an agent |
| Grounding and verification | 6 | No regressions in 50 cycles; `advisory-checks` red since 2026-12-18 |
| Agent quality | 4 | 33% first-review pass rate since 2026-12-13; PR #6113 failed 10 rounds |
| Autonomy | 4 | All 5 open PRs failed review at least 3 times; #6113 needed an operator override |
| Knowledge and learning | 5 | 14 of 36 retro findings filed since 2026-11-23 still open |
| Architecture fitness | 6 | Multi-Target work lands in clean slices; five merge metrics contradict each other |
| Cost efficiency | 4 | Cost per dispatch unknown; autopilot parent uses 21% of weekly tokens |

## Key findings

1. **Review rounds are the main bottleneck.** 48 reviewed PRs merged since 2026-12-13 averaged 2.4
   rounds (1.4 the week before). The five open PRs hold 29 FAILs and no PASS. 76 `dev_orch`
   dispatches in 7 days against 26 merged Orchestrator PRs. Of 225 high or medium findings, 102 (45%)
   cite five rules: STD-BASELINE-EDIT-ROWS 27, STD-TEST-RUN-THE-CODE 26, STD-TEST-CAN-FAIL 20,
   STD-DESIGN-NO-REIMPLEMENT 15, STD-PLAYBOOK-CURRENT-BEHAVIOUR 14. Spec mismatches are 98. Do not
   relax the reviewers: 6 of 33 FAILs at round 4 or later were high severity. PRs of up to 100
   changed lines pass first time 81% of the time; every larger band passes 28-43%.
2. **Allocation has no usage data.** `metered: false`, `ledger-empty`. The ingest route answers 503
   (no key in the service) and the host exports no telemetry. #6139 deleted the older cost join, so
   cost per class is null. The #6072 parity week cannot start.
3. **The autopilot wakes to an empty board.** 40 of 50 runs on 2026-12-22 and 23 ended idle. The
   parent used 239M of 1,145M weekly tokens; `hydra-dev` used 267M.
4. **Five metrics disagree about merges.** `class-stats` 70 of 76 dispatches; `ops-collect` 88%;
   `scheduler/status` 6%; `cost-per-merged-pr` 16 PRs in 30 days (GitHub: at least 200);
   `builder-health` 0% autonomy, because agents merge under the operator's GitHub login.
5. **Red checks are normal.** 0 of the last 60 `advisory-checks` runs succeeded; the never-throw
   scan does not recognise an `await` that a guard helper already catches (#6184). 8 of the last 40 master CI runs failed,
   4 since 2026-12-16 from the timing test in #6175.
6. **Hydra still mostly builds itself.** Of 156 merges since 2026-12-01, roughly 40 were multi-Target
   work and 55 ratchets, standards text or cleanup (classified by title). The Target is winding down;
   Slate #6150 has two Prospects, both with a negative pessimistic bound.

## Recommendations

Tracking as of 2026-12-23: the usage ledger was enabled (22:30 UTC) and #6175 merged in #6178. Filed:
#6184 (never-throw scan), #6185 (back-off), #6186 (merge metrics). Awaiting an operator decision:
#6187 (pre-PR review), #6188 (retro queue), #6189 (builder outcomes), #6190 (dashboard removal), and a
comment on #6078 (second Target).

### Quick wins (under a day)

- **Enable the usage ledger.** Operator step: `HYDRA_OTEL_INGEST_KEY` in `/etc/hydra/otel.env`, the
  exporter block from `docs/reference.md` in `~/.claude/settings.json`, service restart. Risk: low.
- **Teach `scripts/ci/never-throw-scan.ts` about guard helpers.** Risk: a helper that does not catch must
  still be reported.
- **Fix the write-fence timing test (#6175)** with a baseline measured in the same run. Risk: too
  loose a margin hides a real slowdown.
- **Lengthen the back-off when runs keep finding nothing.** It is a fixed 45 minutes today
  (`src/redis/workless-hint.ts`). Risk: signal classes starve, so cap the window.

### Medium efforts (1-5 days)

- **Review before the PR opens.** `hydra-dev` hands its diff to a fresh reviewer with the `hydra-qa`
  Standards and Spec packet. Trial on 20 PRs; keep only if first-pass yield clears 60%. Risk: tokens.
  Dependency: an ADR-0046 amendment, because standards review is reviewer-only today.
- **Count merges with the existing read predicates.** `class-stats` and `ops-collect` count every
  completed dispatch as merged; `cost-per-merged-pr` divides 30 days of tokens by at most 7 days of
  merges. Risk: a lower `dev_orch` rate could trip its throttling threshold.
- **Limit the retro queue.** Stop filing at ten open findings; batch them in `/hydra-review`. Risk:
  dropped findings. Dependency: operator agrees the limit.

### Strategic shifts (1-2 weeks, operator decision)

- **Second Target ahead of further allocation work.** Check whether #6078 truly needs #6068 and
  #6074. Risk: brief unweighted ordering. Dependency: the #5880 pick, due 2026-12-31.
- **Measure the builder by results.** Replace `orchestrator-self-improvement-share` with review
  rounds and operator actions per merge. Risk: gamed by smaller PRs, so read with merge volume.
- **Retire the dashboard in slices.** The operator no longer uses it. Risk: the CI job removal is T4.

## Comparison to the state of the art

- [Anthropic](https://anthropic.com/engineering/harness-design-long-running-apps) keeps a separate
  evaluator but moved to one pass at the end with a stronger model.
- [Cursor](https://cursor.com/blog/self-driving-codebases) removed its central integrator as a
  bottleneck and accepts a small error rate. Hydra deploys from master, so its gate should stay.
- [OpenHands](https://openhands.dev/blog/20260506-the-verification-stack) scores a run before code is
  pushed, which supports reviewing before the PR opens.
- [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988) (abstract read) found context files do not
  generally improve success and add over 20% to cost.

## Next-review triggers

- The second Target reaches `active`.
- First-pass yield stays under 40% two weeks after the pre-PR review trial starts.
- The usage ledger has seven full days of data.
- Otherwise 2027-02-01, ahead of the 2027-03-01 Claw Street Bets kill date.
