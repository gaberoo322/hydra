# Dashboard removal inventory

Evidence for [ADR-0049](../adr/0049-dashboard-frozen-and-removed-in-slices.md). Slice 1 of the
dashboard removal: **nothing is deleted** by this document. The verdict column is **decided**: the operator chose the
kept views on #6240 (2026-12-29), and the removal epic is #6292.

Date: 2026-12-25. Every command below ran at master `cbe0f2e9b`. Re-measure before acting on any number.
Every verdict is **decided** (operator ruling on #6240, 2026-12-29); the measured data below is as of that date and is not re-measured here.

## Scale

- `dashboard/src` is about 17,500 lines (JavaScript, TypeScript, CSS), with its own
  `package.json`, lockfile, CI job (`dashboard-build` in `.github/workflows/ci.yml`) and deploy step.
- Express serves `dashboard/dist` and a single-page-app fallback (`src/api.ts`).
- Seven page files plus the `/docs` section are routed (`dashboard/src/App.jsx`). Four retired deep
  links (`/outcomes`, `/explore`, `/explore/:tab`, `/autopilot/:runId`) only redirect.

## Method

- **Pages and panels.** Every route in `dashboard/src/App.jsx`, then each page's imported panels
  (`dashboard/src/pages/*.jsx`, `dashboard/src/components/pages/*`).
- **Routes a view reads or writes.** The homed-read table and the `in-dashboard` registry actions
  in `src/operator-actions/parity.ts` and `src/operator-actions/registry.ts`. Those are the only
  routes classified as having a dashboard home, so the dashboard-only set is a subset of them.
- **Other callers of each route.** Searched roots: `scripts/`, `bin/`, `.github/`,
  `docs/operator-playbooks/` (the skills are generated from these), `config/` and `evals/`, plus the
  Turn Snapshot's HTTP reads (`src/autopilot/turn-snapshot`). The commands, per route:
  ```bash
  # route with no parameter: the exact path, not followed by another path character
  grep -rlE '<path>($|[^A-Za-z0-9_/:{-])' scripts bin .github docs/operator-playbooks config evals
  # route with a parameter: the text before the first parameter, then a slash
  grep -rlE '<text-before-first-param>/' scripts bin .github docs/operator-playbooks config evals
  # bin/hydra calls routes by relative path, so the /api prefix is dropped there
  grep -nF '"<path-without-/api>' bin/hydra
  # looser second pass for every route left with no caller: the first three path segments, as a literal
  grep -rlF '<first-three-segments>' scripts bin .github docs/operator-playbooks config evals
  ```
  Matches in other `src/` files were read as comments, key names or in-process uses, not HTTP
  callers, and are not counted; the Turn Snapshot reads (`/health`, `/allocation`,
  `/scheduler/status`, `/cycle/status`, `/recommendations`, `/autopilot/board-state`,
  `/autopilot/runs`, `/autopilot/runs/:runId/retro`) were added by hand.
- **Derivation of the route scope.** Start from the rows of `docs/generated/routes.json` with a
  non-empty `consumers` array (66 of 138 rows: the GETs a dashboard file reads), then add the 17
  write routes the operator-action registry gives an `in-dashboard` control (the dashboard calls
  those through the registry, so they carry no `consumers` row). Subtract every route with a
  non-dashboard caller found by the commands above. What is left is either **dashboard-only** (no
  caller found by either pass) or **unverified** (the strict pass found nothing, but the loose pass
  matched a sibling route, so a caller could exist that the literal scan cannot attribute).
- **Known blind spots.** A caller that builds the URL from a variable, a caller outside this
  repository, and the operator's own `curl` history are invisible to this method. A prefix match can
  also over-count (`/api/design-concepts/...` shares a prefix across routes). So "dashboard-only"
  means "no caller found", and slice 2 re-checks each route before deleting it.

## Pages

One row per page file under `dashboard/src/pages`. A page's verdict is the strongest verdict among
its panels, in the order artifact, already covered, drop: it says whether anything on the page needs
a replacement before the page goes.

| Page | Route | Question it answers | Routes read or written | Verdict |
|---|---|---|---|---|
| `Today.jsx` | `/` | What needs me, and what happened overnight? | the attention feed and `today/*` reads, `usage`, `versions` | artifact |
| `Health.jsx` | `/health` | Is the machine healthy, and what is it spending? | health, allocation, cost, alerts reads | artifact |
| `Work.jsx` | `/work` | What is on the board, and what waits for me? | board, class-state, design-concept, holdback reads; board, pause, approve writes | already covered |
| `Runs.jsx` | `/runs` | What ran recently, and what recurs? | `autopilot/runs`, `explore/*`, `attribution` | already covered |
| `Autopilot.jsx` | `/runs/:runId` | What happened in this run? | `autopilot/runs/:runId` and its `/log`, `/journal`, `/retro` | already covered |
| `DispatchTranscript.jsx` | `/dispatch/:dispatchId/transcript` | What did this subagent do? | `dispatches/:dispatchId/transcript` | drop |
| `Builder.jsx` | `/builder` | Is the builder getting better? | `builder-health`, `autopilot/class-stats`, `outcomes*`, `metrics/*`, `architecture` | artifact |
| `pages/now-console/*` | `/now` | Is the autopilot running, stopped or stuck? | `autopilot/*` status reads, `now/*`, `usage/eligibility` | already covered |
| `pages/now-pixel/*` | none (state helper for `/now`) | none | none | drop |
| `pages/docs/*` | `/docs/*` | What is this system and what can it do? | none (renders bundled files) | drop |

## Panels

Verdicts (decided, #6240): **drop** (nobody needs the question answered), **artifact** (replace with an artifact
before removal), **already covered** (something else answers it today). A note after the verdict
never changes it. "Other caller" is from the method above.

### `/` Today (`pages/Today.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Attention feed (`today/AttentionFeed.jsx`) | What needs me, in drain order, with a recommended action? | `GET /api/attention/feed` | none | `hydra-review` works the same buckets from the registry's CLI table (ADR-0034 section 8.2); no other read of the ranked feed | artifact |
| Overnight banner, week model mix | What happened overnight; which models ran? | `GET /api/today/summary`, `GET /api/usage` | `scripts/ops-collect.ts`, pace gate | digest artifact (#6094) | already covered |
| Stuck items (`today/StuckItems.jsx`) | Which items are stuck? | `GET /api/today/stuck` | none | the attention feed's rows (artifact above); GitHub board labels | drop |
| Recent merges (`today/RecentMerges.jsx`) | What merged recently? | `GET /api/today/merges` | `scripts/ops-collect.ts` | digest artifact (#6094) | already covered |
| New Target findings (`today/NewTargetFindings.jsx`) | What did discovery file? | `GET /api/today/findings` | none | GitHub issue list | drop |
| Lessons overnight (`today/LessonsOvernight.jsx`) | Which lessons landed overnight? | `GET /api/today/lessons-overnight` | none | digest artifact (#6094) | drop |
| Versions (`components/Versions.jsx`) | Which SHA is deployed? | `GET /api/versions` | `scripts/ci/stamp-version.sh` | watchdog deploy-drift check | already covered |

### `/health` Health (`pages/Health.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Service strip (`health/ServiceStrip.jsx`) | Are the services up? | `GET /api/now/service-strip`, `GET /api/scheduler/status` | `bin/hydra`, Turn Snapshot (scheduler status) | `hydra scheduler status` and `hydra health` (`bin/hydra`), watchdog | already covered |
| Deep health and deploy axes (`health/DeployAxes.jsx`) | Is the deploy current and the system healthy? | `GET /api/health`, `GET /api/health/deep` | `bin/hydra`, `scripts/deploy.sh`, CI | the same routes via CLI and watchdog | already covered |
| Allocation panel (`health/AllocationPanel.jsx`) | Are Targets getting their allocated share? | `GET /api/allocation` | Turn Snapshot | none for the operator's view | artifact |
| Cost panel, usage half (`health/CostPanel.jsx`) | How much quota is used, and what burns it? | `GET /api/metrics/cost`, `cost-by-class`, `GET /api/now/cost-burn`, `GET /api/outcomes/quota` | `cost` and `cost-by-class`: `scripts/ops-collect.ts`, playbook | none | artifact |
| Cost panel, efficiency half | What does a merged PR cost; what is the efficiency by outcome? | `GET /api/metrics/cost-per-merged-pr`, `cost-efficiency`, `cost-by-outcome` | none | none | drop |
| Alerts panel (`health/AlertsPanel.jsx`) | What alerts are open; dismiss one | `GET /api/alerts`, writes `alerts/{id}/dismiss`, `alerts/dismiss-all` | `hydra alerts ls\|dismiss-all` (`bin/hydra`) | Operator Channel pages the same events | already covered |
| Delivery health | Is the Operator Channel delivering? | `GET /api/operator-channel/delivery-health` | none | `GET /api/health/deep` | drop |

### `/work` Work (`pages/Work.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Board state (`work/BoardState.jsx`) | How many issues sit in each lane? | `GET /api/autopilot/board-state`, `GET /api/autopilot/work-queue` | Turn Snapshot (board-state only) | `gh`, Turn Snapshot | already covered |
| Hitl-grill lane (`work/HitlGrillLane.jsx`) | Which parked ideas wait for me? | `GET /api/autopilot/hitl-grill` | `/hydra-hitl-grill` playbook | the skill itself | already covered |
| Class state and controls (`work/ClassStatePanel.jsx`) | Which classes are paused; pause, resume, brake | `GET /api/autopilot/class-state`, `GET /api/operator-actions`, writes `autopilot/paused`, `emergency-brake`, `board/*`, `holdback/enroll` | `bin/hydra`, `decide.py`, playbooks (the writes) | `hydra brake on\|off` (`bin/hydra`); the class pause is the operator's `curl` | drop (the write routes stay; they have callers) |
| Design-concept queue (`work/DesignConceptQueue.jsx`) | Which design concepts await approval; approve | `GET /api/design-concepts*`, write `design-concepts/.../approve` | `scripts/autopilot/grill-artifact.sh`, grill playbook | grill skill | already covered |
| Holdback enrolment (`work/HoldbackEnrolState.jsx`) | Which PRs are enrolled in Outcome Holdback? | `GET /api/holdback/enrolments` | none | `holdback-merge-watch` chore automates enrolment | drop |
| Anchor rationale (`work/AnchorRationale.jsx`) | Why were anchors picked? | `GET /api/metrics/anchor-distribution` | none | none | drop |

### `/runs` Runs and `/runs/:runId` run detail (`pages/Runs.jsx`, `pages/Autopilot.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Runs list (`runs/RunsList.jsx`), active dispatches | What ran recently; what runs now? | `GET /api/autopilot/runs`, `GET /api/now/active-dispatches`, `GET /api/attribution` | `hydra-retro` and `hydra-discover` playbooks, Turn Snapshot (`runs`) | retro bundle | already covered |
| Friction panel, behavior gallery | Which friction cues recur? | `GET /api/explore/friction`, `GET /api/explore/behavior`, `GET /api/learning/friction-patterns` | none | `hydra-retro` | drop |
| Run detail (`RunView.jsx`, `HistoryTable.jsx`, `LogsSection.jsx`, `runs/RunRetroBundle.jsx`) | What happened in this run: turns, log, journal, retro bundle | `GET /api/autopilot/runs/:runId`, `/log`, `/journal`, `/retro` | `hydra-retro`, `hydra-discover` playbooks | the retro skill reads the same routes | already covered |

### `/dispatch/:dispatchId/transcript` (`pages/DispatchTranscript.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Transcript viewer | What did this subagent do? | `GET /api/dispatches/:dispatchId/transcript` | `scripts/hooks/*`, `scripts/autopilot/reap.py` (matched by the scan) | the JSONL transcript on disk | drop (no replacement artifact; the route stays and `docs/operator-playbooks/hydra-review.md` prints the route instead of the page URL) |

### `/builder` Builder (`pages/Builder.jsx`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Builder health (`outcomes/BuilderHealth.jsx`), class yield (`builder/ClassYield.jsx`) | Is the builder getting better: yield per class, review rounds, rescues? | `GET /api/builder-health`, `GET /api/autopilot/class-stats` | `config/orchestrator/architecture-review.md`, `decide.py` | none for the trend | artifact (ADR-0048 makes builder capability the terminal goal; the precondition is met: #6189 redefined the metric, merged in #6242) |
| Declared outcomes, outcome cards, lessons trend (`builder/DeclaredOutcomes.jsx`, `outcomes/*`, `explore/LessonsTab.jsx`) | Are declared outcomes moving; which lessons exist? | `GET /api/outcomes`, `/outcomes/trends`, `/outcomes/lessons`, `GET /api/explore/lessons` | none | none | drop |
| Quality gates, unclassified residue, impact ranking, feed calibration, design-concept green light (`builder/*`) | Per-gate pass rate; what is unclassified; which changes moved outcomes? | `GET /api/metrics/quality-gates`, `/unclassified`, `GET /api/attribution/impact`, `GET /api/attention/counts`, `GET /api/design-concepts/snapshots` | none | none | drop |
| Tangled modules (`builder/TangledModules.jsx`) | Where is the architecture tangled? | `GET /api/architecture` | `scripts/ops-collect.ts` | `hydra-architecture-scan` files it as issues | already covered |

### `/now` Now (`pages/now-console/*`, `pages/now-pixel/*`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Status verdict, strip, stop banner, stuck signals, usage panel | Is the autopilot running, stopped or stuck; how much quota is left? | `GET /api/autopilot/runs/current`, `/paused`, `/idle-diagnostics`, `/inflight-slots`, `GET /api/now/autopilot-tick`, `/autopilot-health`, `GET /api/usage/eligibility` | `bin/hydra`, `decide.py`, playbooks, pace gate | Turn Snapshot, `hydra scheduler status` | already covered |
| Run history strip, run detail drawer, retro panel | What did recent runs and retros find? | `GET /api/autopilot/runs`, `GET /api/autopilot/retros` | retro playbook (runs); none (`retros`) | `hydra-retro` | already covered |
| Recommendations panel | What does the system recommend; dismiss or mute | `GET /api/now/recommendations`, writes `now/recommendations/{id}/dismiss`, `mute-class` | none (`bin/hydra` and Turn Snapshot read `/recommendations`, a different route) | `bin/hydra` and Turn Snapshot | drop |
| `now-pixel` state helper | none (a helper module, not a panel) | none | none | not applicable | drop |

### `/docs` Docs (`pages/docs/*`)

| Panel | Question it answers | Routes read | Other caller | Covered by | Verdict |
|---|---|---|---|---|---|
| Docs reader, generated catalogues, ADR reader, routes catalogue | What is this system and what can it do? | none (it renders files built into the bundle from `docs/generated/` and the docs corpus) | not applicable | the files themselves, which agents read directly | drop (`docs/generated/` stays; ADR-0049 Decision 2) |

## Links that point at a dashboard page

Search: `grep -rnIE` for `localhost:4000/<page>`, the production hostname plus `<page>`, and a bare
`/work`, `/runs`, `/builder`, `/now`, `/dispatch` over `README.md`, `CLAUDE.md`, `CONTEXT.md`,
`CONTEXT-MAP.md`, `docs/reference.md`, `docs/operator-playbooks/`, `src/operator-channel/`,
`src/operator-actions/`, `scripts/operator-notify.ts`, `scripts/digest-artifact.ts` and `config/`.

| Source | Page it targets | Kind |
|---|---|---|
| `docs/operator-playbooks/hydra-review.md` (the transcript line) | `/dispatch/<sessionId>/transcript` | a URL the playbook prints for the operator |
| `docs/operator-playbooks/hydra-grill.md`, `hydra-autopilot.md` (prose) | `/work` queue and inbox | prose naming the page, not a URL |
| `README.md` (the sidebar sentence) | `/`, `/health`, `/work`, `/runs`, `/builder`, `/now`, `/docs` | prose naming sidebar labels |
| `docs/generated/routes.json` `home` field | `/health` (14 rows), `/now` (13), `/builder` (11), `/` (11), `/work` (8), `/runs` (5) | 62 of 138 rows point at a dashboard page; the field is generated and would need a new meaning or removal in slice 2 |
| `src/operator-actions/registry.ts` (comments) | `/work`, `/health`, `/now` | comments naming where a control lives; no runtime link |
| Operator Channel messages and the Morning Brief (`src/operator-channel/`, `scripts/operator-notify.ts`) | none found | they write dashboard alerts but carry no page link; the alert store is also readable by `hydra alerts ls` |
| `CLAUDE.md`, `docs/reference.md`, `CONTEXT.md`, `CONTEXT-MAP.md`, `scripts/digest-artifact.ts`, `config/` | none found | no dashboard page link beyond the `dashboard/` area row |

The retired-route redirects in `dashboard/src/App.jsx` exist for bookmarks and chat references and go
with the dashboard. Not searched: links the operator saved outside the repository.

## Routes

The counts come from the method above. The scope is the 83 routes that
`src/operator-actions/parity.ts` and the operator-action registry give a dashboard home (66 reads and
17 write routes). Every other route in `docs/generated/routes.json` is machine-facing or retired and
is not a removal candidate.

### Dashboard-only routes (39)

Zero callers found outside the dashboard by the method above. These are the removal candidates for slice 2; each is re-checked for a caller the method cannot see before it is deleted.

| Route | Dashboard consumer |
|---|---|
| `GET /api/attention/feed` | `components/pages/today/AttentionFeed.jsx` |
| `GET /api/attention/counts` | `components/pages/builder/FeedCalibration.jsx` |
| `GET /api/attribution/impact` | `components/pages/builder/ImpactRanking.jsx` |
| `GET /api/autopilot/work-queue` | `components/pages/work/BoardState.jsx` |
| `GET /api/autopilot/idle-diagnostics` | `pages/now-console/StatusStrip.jsx` |
| `GET /api/autopilot/retros` | `pages/now-console/RetroPanel.jsx` |
| `GET /api/autopilot/class-state` | `components/pages/work/ClassStatePanel.jsx` |
| `GET /api/design-concepts/snapshots` | `components/pages/builder/DesignConceptGreenLight.jsx` |
| `GET /api/holdback/enrolments` | `components/pages/work/HoldbackEnrolState.jsx` |
| `GET /api/explore/friction` | `components/pages/runs/FrictionPanel.jsx` |
| `GET /api/explore/behavior` | `components/pages/runs/BehaviorGallery.jsx` |
| `GET /api/explore/lessons` | `components/pages/explore/LessonsTab.jsx` |
| `GET /api/metrics/cost-per-merged-pr` | `components/pages/health/CostPanel.jsx` |
| `GET /api/metrics/cost-efficiency` | `components/pages/health/CostPanel.jsx` |
| `GET /api/metrics/cost-by-outcome` | `components/pages/health/CostPanel.jsx` |
| `GET /api/metrics/quality-gates` | `components/pages/builder/QualityGates.jsx` |
| `GET /api/metrics/anchor-distribution` | `components/pages/work/AnchorRationale.jsx` |
| `GET /api/metrics/unclassified` | `components/pages/builder/UnclassifiedResidue.jsx` |
| `GET /api/now/service-strip` | `components/pages/health/ServiceStrip.jsx` |
| `GET /api/now/autopilot-tick` | `pages/now-console/NowConsole.jsx` |
| `GET /api/now/active-dispatches` | `pages/Runs.jsx` |
| `GET /api/now/cost-burn` | `components/pages/health/CostPanel.jsx` |
| `GET /api/now/autopilot-health` | `pages/now-console/StuckSignals.jsx` |
| `GET /api/now/recommendations` | `pages/now-console/RecommendationsPanel.jsx` |
| `GET /api/operator-actions` | `components/pages/work/ClassStatePanel.jsx` |
| `GET /api/operator-channel/delivery-health` | `pages/Health.jsx` |
| `GET /api/outcomes/trends` | `components/pages/outcomes/OutcomeCards.jsx` |
| `GET /api/outcomes/lessons` | `components/pages/outcomes/LessonsTrend.jsx` |
| `GET /api/outcomes/quota` | `components/pages/health/CostPanel.jsx` |
| `GET /api/outcomes` | `components/pages/builder/DeclaredOutcomes.jsx` |
| `GET /api/learning/friction-patterns` | `components/pages/runs/FrictionPanel.jsx` |
| `GET /api/taxonomy/classes` | `hooks/useTaxonomy.js` |
| `GET /api/targets` | `hooks/useTargets.js` |
| `GET /api/today/stuck` | `components/pages/today/StuckItems.jsx` |
| `GET /api/today/findings` | `components/pages/today/NewTargetFindings.jsx` |
| `GET /api/today/lessons-overnight` | `components/pages/today/LessonsOvernight.jsx` |
| `write /api/operator-channel/brief/send` | operator-action registry (`in-dashboard`) |
| `write /api/now/recommendations/{id}/dismiss` | operator-action registry (`in-dashboard`) |
| `write /api/now/recommendations/mute-class` | operator-action registry (`in-dashboard`) |

### Unverified routes (2)

The strict pass found no caller, but the loose pass matched a sibling route (`/api/autopilot/board/*` in playbooks; `/alerts` in `bin/hydra`), so a caller that builds its URL from a variable cannot be ruled out. Not listed as dashboard-only until someone checks.

| Route | Dashboard consumer |
|---|---|
| `write /api/autopilot/board/reopen` | operator-action registry (`in-dashboard`) |
| `write /api/alerts/{id}/dismiss` | operator-action registry (`in-dashboard`) |

### Routes with a non-dashboard caller (42)

These stay. The caller column is the first caller found, not an exhaustive list.

| Route | Dashboard consumer | Non-dashboard caller |
|---|---|---|
| `GET /api/alerts` | `components/pages/health/AlertsPanel.jsx` | `scripts/tool-currency-check.ts`, `scripts/ops-collect-logic.ts` |
| `GET /api/allocation` | `components/pages/health/AllocationPanel.jsx` | `Turn Snapshot (src/autopilot/turn-snapshot)` |
| `GET /api/architecture` | `components/pages/builder/TangledModules.jsx` | `scripts/ops-collect-logic.ts`, `scripts/ops-collect.ts` |
| `GET /api/attribution` | `pages/Runs.jsx` | `scripts/ci/never-throw-baseline.json`, `config/orchestrator/architecture-review.md` |
| `GET /api/autopilot/board-state` | `components/pages/work/BoardState.jsx` | `docs/operator-playbooks/_fragments/hydra-dev-parent-flow.md`, `Turn Snapshot (src/autopilot/turn-snapshot)` |
| `GET /api/autopilot/hitl-grill` | `components/pages/work/HitlGrillLane.jsx` | `docs/operator-playbooks/hydra-hitl-grill.md` |
| `GET /api/autopilot/paused` | `pages/now-console/NowConsole.jsx` | `docs/operator-playbooks/hydra-epic-sprint.md`, `docs/operator-playbooks/_fragments/hydra-autopilot-operator-guide.md` |
| `GET /api/autopilot/runs/:runId/log` | `components/LogsSection.jsx` | `docs/operator-playbooks/hydra-discover.md`, `docs/operator-playbooks/hydra-retro.md` |
| `GET /api/autopilot/runs/:runId/journal` | `components/LogsSection.jsx` | `docs/operator-playbooks/hydra-discover.md`, `docs/operator-playbooks/hydra-retro.md` |
| `GET /api/autopilot/runs` | `components/pages/runs/RunsList.jsx` | `docs/operator-playbooks/hydra-discover.md`, `docs/operator-playbooks/_fragments/hydra-autopilot-class-wiring.md` |
| `GET /api/autopilot/inflight-slots` | `pages/now-console/StatusStrip.jsx` | `scripts/autopilot/bootstrap.sh`, `scripts/autopilot/run_ledger.py` |
| `GET /api/autopilot/runs/current` | `pages/now-console/NowConsole.jsx` | `docs/operator-playbooks/hydra-retro.md` |
| `GET /api/autopilot/runs/:runId/retro` | `components/pages/runs/RunRetroBundle.jsx` | `docs/operator-playbooks/hydra-discover.md`, `docs/operator-playbooks/hydra-retro.md` |
| `GET /api/autopilot/runs/:runId` | `pages/now-console/RunDetailDrawer.jsx` | `docs/operator-playbooks/hydra-discover.md`, `docs/operator-playbooks/hydra-retro.md` |
| `GET /api/builder-health` | `components/pages/outcomes/BuilderHealth.jsx` | `config/orchestrator/architecture-review.md` |
| `GET /api/autopilot/class-stats` | `components/pages/builder/ClassYield.jsx` | `scripts/autopilot/decide.py` |
| `GET /api/design-concepts` | `components/pages/work/DesignConceptQueue.jsx` | `scripts/autopilot/grill-artifact.sh`, `docs/operator-playbooks/hydra-grill.md` |
| `GET /api/design-concepts/:anchorRef` | `components/pages/work/DesignConceptQueue.jsx` | `scripts/ci/design-concept-reconcile-run.ts`, `scripts/ci/qa-catch-rate.ts` |
| `GET /api/design-concepts/:anchorRef/approve-preconditions` | `components/pages/work/DesignConceptQueue.jsx` | `scripts/ci/design-concept-reconcile-run.ts`, `scripts/ci/qa-catch-rate.ts` |
| `GET /api/dispatches/:dispatchId/transcript` | `pages/DispatchTranscript.jsx` | `scripts/hooks/extract-dispatch-sentinel.sh`, `scripts/hooks/session-start-capture.sh` |
| `GET /api/health` | `pages/Health.jsx` | `scripts/ci/wait-for-health.sh`, `scripts/ci/github-seam-check.ts` |
| `GET /api/health/deep` | `pages/Health.jsx` | `scripts/target/post-merge-health.ts`, `docs/operator-playbooks/hydra-discover.md` |
| `GET /api/metrics/cost` | `components/pages/health/CostPanel.jsx` | `docs/operator-playbooks/_fragments/hydra-autopilot-phase6-ops.md` |
| `GET /api/metrics/cost-by-class` | `components/pages/health/CostPanel.jsx` | `scripts/ops-collect-logic.ts`, `scripts/ops-collect.ts` |
| `GET /api/scheduler/status` | `components/pages/health/ServiceStrip.jsx` | `scripts/ops-collect-logic.ts`, `scripts/ops-collect.ts` |
| `GET /api/today/summary` | `pages/Today.jsx` | `scripts/ops-collect-logic.ts`, `scripts/ops-collect.ts` |
| `GET /api/today/merges` | `components/pages/today/RecentMerges.jsx` | `scripts/ops-collect-logic.ts`, `scripts/ops-collect.ts` |
| `GET /api/usage` | `pages/Today.jsx` | `scripts/autopilot/bootstrap.sh` |
| `GET /api/usage/eligibility` | `pages/now-console/UsagePanel.jsx` | `scripts/deploy.sh`, `scripts/systemd/hydra-pace-gate.timer` |
| `GET /api/versions` | `components/Versions.jsx` | `scripts/ci/stamp-version.sh` |
| `write /api/autopilot/board/promote` | registry (`in-dashboard`) | `docs/operator-playbooks/hydra-hitl-grill.md`, `docs/operator-playbooks/hydra-review.md` |
| `write /api/autopilot/board/relabel` | registry (`in-dashboard`) | `docs/operator-playbooks/hydra-review.md` |
| `write /api/autopilot/board/close` | registry (`in-dashboard`) | `docs/operator-playbooks/hydra-hitl-grill.md` |
| `write /api/holdback/enroll` | registry (`in-dashboard`) | `docs/operator-playbooks/_fragments/hydra-qa-reference.md` |
| `write /api/autopilot/paused` | registry (`in-dashboard`) | `docs/operator-playbooks/hydra-epic-sprint.md`, `docs/operator-playbooks/_fragments/hydra-autopilot-operator-guide.md` |
| `write /api/autopilot/emergency-brake` | registry (`in-dashboard`) | `scripts/autopilot/decide.py` |
| `write /api/alerts/dismiss-all` | registry (`in-dashboard`) | `bin/hydra` |
| `write /api/scheduler/stop` | registry (`in-dashboard`) | `bin/hydra` |
| `write /api/scheduler/start` | registry (`in-dashboard`) | `bin/hydra` |
| `write /api/maintenance/housekeeping` | registry (`in-dashboard`) | `scripts/deploy.sh`, `scripts/housekeeping.sh` |
| `write /api/design-concepts/{id}/approve` | registry (`in-dashboard`) | `scripts/ci/design-concept-reconcile-run.ts`, `scripts/ci/qa-catch-rate.ts` |
| `write /api/design-concepts/issue-{number}/approve` | registry (`in-dashboard`) | `scripts/autopilot/grill-artifact.sh` |

## Keep list (decided)

The operator decided this list on #6240 (2026-12-29). The rows with the verdict `artifact`, replaced
before removal; the removal epic is #6292, filed in the slice order of ADR-0049 Decision 4:

1. **Attention feed** (what needs me, in drain order). No other surface ranks it.
2. **Allocation** (each Target's share against its allocation).
3. **Usage against quota** (the cost panel's usage half; the efficiency half drops).
4. **Builder health trend** (yield per class, review rounds, rescues). The precondition is met:
   #6189 redefined the metric (merged in #6242).

Everything else is `drop` or `already covered`. The transcript page gets no replacement artifact: the
route stays and `docs/operator-playbooks/hydra-review.md` prints the route.
