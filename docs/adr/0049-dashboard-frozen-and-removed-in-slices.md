---
status: accepted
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

- No new dashboard pages, panels or controls. A dashboard change is allowed only where a required
  check would otherwise fail (a dependency audit, a build break, a test that reads a dashboard file).
- The Allocation panel on the Health page (#6181, merged) is the last dashboard feature.
- A feature that would have been a panel is delivered as an artifact (the digest artifact, #6094, is
  the precedent) or as a skill/CLI read of the same API route.

### Decision 2: What ADR-0034 loses, and what it keeps

Superseded:

- The five-journey page set and the page contracts (its sections 1 to 3), the `/docs` page as a
  rendered view (section 10's page, not its generated catalogue), and the dashboard-render rules that
  hang off them (the trust contract, ambient-threshold rules and confirmation tiers apply to a UI
  that is no longer being built).
- The parity rule (section 9): the requirement that an API route have a dashboard home or an explicit
  machine-facing entry. See Decision 3 for what replaces it until the rule is deleted.

Kept:

- **The generated route catalogue** (`docs/generated/routes.json`) and its drift guard
  (ADR-0034 section 10, ADR-0024). It is the canonical API surface record.
- **The REST API.** Skills, scripts, the autopilot, `bin/hydra` and the Turn Snapshot call it,
  including the board routes `/hydra-hitl-grill` uses. Only a route whose sole caller is the
  dashboard is a removal candidate, and only in the slice that removes its dashboard.
- **The operator-action registry and the attention composer** as data. Their `terminal-skill`
  recommendations feed `hydra-review` and the Operator Channel brief. Only the `in-dashboard` action
  kind is frozen (no new entries).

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

1. **Artifacts** for the views the operator chooses to keep (the keep list comes from the inventory).
2. **The parity rule and the dashboard-only routes**: delete the parity pins, the registry's
   `in-dashboard` kind, and every route listed as dashboard-only in the inventory, one deletion per
   route family, each re-checking for a caller the inventory's method could not see.
3. **`dashboard/` itself**: the directory, the static-file serving and SPA fallback in `src/api.ts`,
   the dashboard build and its step in `scripts/deploy.sh`, the `dashboard-build` CI job, the
   dashboard entries in the tier classifier and `CONTEXT-MAP.md`. This slice edits Verifier Core
   workflow files, so it is **T4** and needs the deep-QA pass.

A slice never starts before the previous slice's artifacts are live: removing a view whose question
has no replacement is a regression, not a cleanup.
