---
status: accepted (supersedes ADR-0034 in part: its pages and its parity rule)
---

# ADR-0049: The dashboard is frozen now and removed in slices, kept views first replaced by artifacts

Source: operator ruling via `/hydra-hitl-grill`, 2026-12-23, on issue #6190 (from the 2026-12-23
architecture review). The operator said on 2026-12-14 that they work through the Claude app and no
longer open the dashboard. The measured cost of keeping it: `dashboard/src` is about 17,500 lines of
JavaScript, TypeScript and CSS with its own dependency tree, CI build job and deploy step, and the
parity rule makes every new API route pay for a UI home nobody opens.

**Supersedes ADR-0034 in part** (its pages and its parity rule; the list is Decision 2). Everything
else in ADR-0034 stays in force.

**Rollout.** This ADR is the first slice and deletes nothing. The view-by-view evidence is in
[`docs/research/dashboard-removal-inventory.md`](../research/dashboard-removal-inventory.md). Removal
slices are filed as an epic only after the operator has chosen the kept views from that inventory
(a `hitl-grill` follow-up carries the proposed keep list). Until a slice merges, the running
behaviour is unchanged. Do not delete dashboard code, routes or the parity pins outside the epic.

## Decision

### Decision 1: The dashboard is frozen

- No new dashboard feature, page, panel or control, and no new dashboard consumer of an API route.
  A `dashboard/` edit is allowed only where a required check would otherwise fail (a build break, a
  security advisory, a test pinned to a dashboard file).
- The Allocation panel on the Health page (#6181, merged) is the last dashboard feature.
- A feature that would have been a panel is delivered as an artifact (the digest artifact, #6094, is
  the precedent) or as a skill/CLI read of the same API route.

### Decision 2: What ADR-0034 loses, and what it keeps

Superseded:

- **ADR-0034 sections 1 to 7**: the five-journey page set, the page contracts, what dies, the
  threshold and trust rules, auth as a precondition and the action-confirmation tiers. They govern a
  UI that is no longer being built.
- **Section 9, the parity contract, as a requirement on new work**: that a route have a dashboard
  home or an explicit machine-facing entry. Decision 3 says what replaces it until the pins are
  deleted.
- **Section 8's dashboard rendering** only (the six-bucket feed as a page, the registry's
  `in-dashboard` controls). Its data stays, below.

Kept:

- **Section 10's generated route catalogue** (`docs/generated/routes.json`, built by the
  `docs:inventories` pipeline) and its drift guard (ADR-0024). It is the canonical API surface record.
  The rendered `/docs` page goes with the dashboard; the files it renders stay.
- **The REST API.** Skills, scripts, the autopilot, `bin/hydra` and the Turn Snapshot call it,
  including the board routes `/hydra-hitl-grill` uses. Only a route whose sole caller is the
  dashboard is a removal candidate, and only in the slice that removes its dashboard.
- **Section 8's operator-action registry and attention composer** as data. `hydra-review` and the
  Operator Channel read them (`src/operator-channel/channel.ts`,
  `docs/operator-playbooks/hydra-review.md`). Only the `in-dashboard` action kind is frozen (no new
  entries).

### Decision 3: What a new route does about the parity pins until they are removed

- A new route is classified as machine-facing: it gets an entry in the machine-read or machine-write
  set of `src/operator-actions/parity.ts`, with the value naming the real non-dashboard caller. That
  is the existing way to satisfy the parity test, so a new route is never blocked by a UI home that
  will not be built.
- A new route does not enter the homed-reads set and does not get an `in-dashboard` registry action.
- A route with no caller at all is not merged (ADR-0024 section 3), as before.
- Review enforces the two prohibitions above from now on. The removal slice that deletes the parity
  rule replaces the review rule with a test.

### Decision 4: Slice order

Four slices, in this order. Only the first is delivered by this ADR's PR; no later slice is filed
here.

1. **This slice**: this ADR, the freeze, and the inventory in
   [`docs/research/dashboard-removal-inventory.md`](../research/dashboard-removal-inventory.md).
2. **Artifacts** for the views the operator keeps (the keep list comes from the inventory; a
   follow-up `hitl-grill` issue carries the proposed one).
3. **The parity rule and the dashboard-only routes**: delete the parity rungs and their pins, the
   registry's `in-dashboard` kind, and the routes the inventory lists as dashboard-only, one route
   family per deletion, each re-checking for a caller the inventory's method could not see.
4. **`dashboard/` itself**: the directory, the static-file serving and SPA fallback in `src/api.ts`,
   the dashboard build and its step in `scripts/deploy.sh`, the `dashboard-build` CI job, and the
   dashboard entries in the tier classifier and `CONTEXT-MAP.md`. This slice edits Verifier Core
   workflow files, so it is **T4** and needs the deep-QA pass. It goes last.

A slice never starts before the previous slice's artifacts are live: removing a view whose question
has no replacement is a regression, not a cleanup.
