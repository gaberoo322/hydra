---
name: hydra-tickets
description: AFK overlay on the upstream to-tickets base — turns a resolved plan into one parent epic plus N tracer-bullet child issues on gaberoo322/hydra (or the Target board, `target` scope), rendered deterministically through the hydra-prd renderer library. Zero AskUserQuestion.
when_to_use: "When a resolved plan or research finding needs to become tracked work, or the operator says 'ticket this'."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [scope]
compose_base: _vendor/to-tickets.md
supersedes:
  - "### 4. Quiz the user"
  - "### 5. Publish the tickets to the configured tracker"
---

# Hydra Tickets

> **Composed skill (ADR-0030 Decision 2, issue #3992).** The thin Hydra **AFK
> overlay** on the vendored upstream `to-tickets` base. Upstream supplies the
> tracer-bullet discipline — vertical slices, blocking edges, expand–contract for
> wide refactors (base steps 1–3, kept intact). This overlay supplies the Hydra
> publish contract. `hydra-prd` is the **called renderer library**
> (`scripts/ci/hydra-prd-render.ts`), never a dispatch identity.

Two base sections are **excised at compose time** by the `supersedes:` entries
above, because each is actively wrong for an AFK dispatch:

- **Base step 4, "Quiz the user"** — an iterate-until-approved loop. A
  `tickets_orch` dispatch has no operator to quiz. Per ADR-0030 Decision 3 the
  granularity gate resolves from the **artifact** instead: the resolved plan,
  design concept, or research finding named in the dispatch. **Zero
  `AskUserQuestion` calls.** If the artifact is too thin to slice confidently,
  stop and report — never invent slices to fill a quota.
- **Base step 5, "Publish…"** — upstream publishes prose bodies itself and says
  to apply `ready-for-agent` to every ticket. Both are wrong here (below).

## Child labelling rule: follow the renderer, not upstream

**Child labelling rule.** Upstream's "apply `ready-for-agent` to every ticket" is
right for the Orchestrator board (orch children are born `ready-for-agent`), but
Target children with dependencies are filed `blocked`. The authoritative rule is
`childInitialState(slice, scope)` in `scripts/ci/hydra-prd-render.ts`: follow the
renderer rather than applying upstream's blanket label.

## Publish through the renderer

Bodies are rendered by the pure library, not written free-hand, so they stay
deterministic and unit-tested (`test/hydra-prd-template.test.mts`).

1. **Build a `PrdInput`** — `title`, `problem`, `rationale`, `slices[]`, optional
   `expectedGlossaryTerms` and `sourceRef`. Each slice needs `title`,
   `whatToBuild`, `acceptanceCriteria[]`, and **`filesInScope[]`**.
   `filesInScope` is REQUIRED: the `issue-label-validation` workflow reverts
   `ready-for-agent` on an issue without a `## Files in scope` section (#396).
   List paths as **plain text, never in code spans** — every code span in a scope
   section becomes an entry and `scope-check` then fails the implementing PR.
2. **Validate before creating anything** — `validatePrdInput()`. A non-empty
   return is a HARD STOP: report the problems and create no issues. The validator
   enforces ≥3 slices (#514).
3. **Two-pass create.** Render the parent with placeholder child references and
   file it; file each child in dependency order with
   `renderChildBody()`, resolving `dependsOn` indices to the real issue numbers;
   then re-render the parent with the real numbers and update it. The two passes
   are what keep cross-references resolvable without a back-edit per child.
4. **Labels and first state** — each filing is ONE seam call, `npx tsx
   scripts/lifecycle.ts file --title <t> --body-file <path or -> [--label
   <flag>]... --actor hydra-tickets`, whose JSON `issue` field is the number.
   `--label` carries FLAG labels only: `parentLabels()` for the epic,
   `childLabels(slice)` for each child. The first lifecycle state is data
   (`parentInitialState()` / `childInitialState(slice)`): the parent takes no
   `--lane` (it lands `needs-triage`), and every child adds `--lane
   <childInitialState(slice, scope)> --reason scoped --rationale "<epic title>
   slice <i>"` (`ready-for-agent` for orch scope; see the child labelling rule
   above). `ok: false` is final; never a direct state-label write (ADR-0047
   D3/D4).
5. **Stamp the tier** — `Expected tier: N` per child from `GET /api/tier`, the
   single tier authority. Never self-classify by path.
6. **Retire the source issue** — only when the epic was filed from a `needs-tickets` source issue #S: `npx tsx scripts/lifecycle.ts advance <S> closed --close-reason "not planned" --evidence superseded-by=#<epic> --actor hydra-tickets` (`--reason` is not close evidence). A refusal is final: report the code and stop, with no retry, no `gh issue close`, no label write. Any other source state is report-only. If the source is only possibly covered by an existing issue, use `advance <S> parked --reason duplicate-candidate --rationale "<candidate #M, what is unverified>"` instead of guessing a close.

The parent body must stay parseable by `hydra-epic-close`, which sweeps an epic
closed once every referenced child is CLOSED — keep the `## Sub-issues` checklist
shape the renderer emits.

## Scope: the Orchestrator board (default) or the Target board

`scope` is `orch` (default) or `target`. Only a positional token that is exactly
`target` selects the Target; anything else leaves `orch` in force. Everything
above is the `orch` contract. In `target` scope the epic and its slices are filed
on the **Target board** (issue #5168), and four things change:

1. **Resolve the Target seam first.** Never write a Target repo literal.

@include _fragments/target-seam-preamble.md

2. **Render in Target scope.** Pass `{ kind: "target", riskSurface }` as the last
   argument of `renderChildBody()` and `childLabels()`, where `riskSurface` is
   `JSON.parse($TARGET_RISK_SURFACE_JSON)`. A slice on the risk surface then gets
   a `Money-critical: yes` line and the `money-critical` label, which the
   Target's automerge fence reads. **Skip step 5 above (`/api/tier`)**: the tier
   ladder is Orchestrator-only, and the Target derives its depth from the risk
   surface instead. `orch` scope keeps the default scope argument.
3. **Publish on `$TARGET_GH_REPO`.** Every `gh issue create` / `gh issue edit`
   carries `--repo "$TARGET_GH_REPO"` (the Target board is outside the
   Orchestrator lifecycle seam, so each filing above is a `gh issue create`, the
   lifecycle CLI calls are skipped and the deny hook allows a non-Orchestrator
   `--repo`). The parent takes
   `enhancement` only and no state. On the Target board `needs-triage` is
   `hydra-target-sweep`'s promote lane, so a triage label would queue the epic
   itself for a build.
4. **Lane labels (Target-only exception to INV-3).** On the Orchestrator board an issue is filed through `scripts/lifecycle.ts file`, which owns the lane write; the Target board is outside the seam (ADR-0047), so here — and only here — the lane label is a creation-time `--label`, which the deny hook permits solely because of `--repo "$TARGET_GH_REPO"`. Create each child with `childLabels(slice, scope)` (flags)
   plus the lane `childInitialState(slice, scope)` as a `--label`: in Target
   scope a slice with a `dependsOn` edge gets **`blocked`** instead
   of `ready-for-agent` (never bare). Its rendered
   `- Blocked by #N` lines are what `hydra-target-sweep` Step 3 reads to
   promote it to `ready-for-agent` once the blocker closes. The Target build
   picks the oldest `ready-for-agent` issue without reading blockers, so a
   blocked slice must never carry that label.

`hydra-epic-close` sweeps only the Orchestrator board, so a Target epic stays
open until the operator closes it.

## Carried forward from the excised base step 5

Two pieces of upstream guidance live in the section that is excised, and remain
binding:

- **Avoid specific file paths and code snippets in ticket prose** — they go stale
  fast. The `filesInScope` field is the structured exception.
- **A prototype snippet may be inlined** only when it encodes a decision more
  precisely than prose can (state machine, schema, type shape). Trim to the
  decision-rich parts.

**Never close or modify a parent issue** you did not create in this run.
