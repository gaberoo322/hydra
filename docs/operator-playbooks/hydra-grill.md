---
name: hydra-grill
description: Produce a design-concept artifact for a Hydra anchor by running a Q&A loop against CONTEXT.md, ADRs, and research, sub-dispatching the prototype skill for hard logic questions and emitting a handoff doc for unresolvable gaps.
when_to_use: "When a design concept is needed before implementation, the operator says 'grill issue #N', or an issue is labelled needs-design-concept."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*) Edit(*) Write(*) Agent(*)
arguments: [anchor, scope]
---

# Hydra Grill

Produce a **design-concept artifact** for a Hydra anchor before any code-writing
dispatch. Adapts Matt Pocock's upstream `grill-with-docs` to operate against
Hydra's own vocabulary — `CONTEXT.md`, ADRs under `docs/adr/`, and the
anchor issue's body and comments.

This skill produces the artifact for the design-concept gate. The artifact
lands in Redis via `POST /api/design-concepts` and is consumed by:

- the dispatch gate: `gateDispatch` in `src/lifecycle/gates.ts` refuses to
  dispatch a `needs-design-concept` anchor without an approved fresh artifact,
  and `scripts/autopilot/decide_selectors/dev.py` yields while
  `orch_pending_grill_anchor` is set;
- the `hydra-qa` two-axis review (Spec axis).

**Consumer-side shape (ADR-0008).** `GET /api/design-concepts/:anchorRef`
returns a **flat** body: the artifact fields (`anchorRef`, `scope`,
`invariants`, `qaTrace`, `modulesTouched`, ...) at the **top level**, plus a
single `gate` sub-object. There is **no `.concept` envelope** — consumers read
`.invariants` / `.scope` / `.gate` directly, never `.concept.*`. Probing for a
`.concept` field returns `undefined`.

The skill is dispatched by the autopilot (`design_concept_orch`) and is also
invocable on demand by the operator.

@include _fragments/lifecycle-seam-writes.md

## Read these first

- [ADR-0008](../adr/0008-design-concept-gate.md) — the artifact schema and gate
  semantics. Authoritative — if this prose disagrees with the ADR, follow the
  ADR.
- [`src/design-concept.ts`](../../src/design-concept.ts) —
  `gateCheck()` is the only definition of "what the gate will accept".
- [`CONTEXT.md`](../../CONTEXT.md) — the ubiquitous-language glossary.
- Upstream skills (read these for the Q&A discipline, not the wiring): the
  installed plugin ids `mattpocock-skills:grilling` and
  `mattpocock-skills:prototype`; `grill-with-docs` and `grill-me` are not
  exposed as skills — read their `SKILL.md` under
  `~/.claude/plugins/cache/claude-plugins-official/mattpocock-skills/*/skills/`
  (`engineering/grill-with-docs`, `productivity/grill-me`).

## Inputs

```
arguments: [anchor, scope]
```

- `anchor` — GitHub issue number (e.g. `439`) or an arbitrary anchor reference
  string. Used verbatim as the Redis key (`hydra:design-concept:{anchor}`).
- `scope` — `orch` or `target`. ONLY a second positional token that is exactly
  `orch` or `target` selects the scope; anything else — omitted, or a flag
  such as `--afk` — leaves the default
  `orch` in force. `--afk` is not an argument of this skill, and interactive vs
  non-interactive mode is never chosen positionally: it follows from the session
  (operator-interactive vs dispatched). The autopilot passes the scope explicitly.

The skill loader substitutes the named arguments into the rendered skill text
wherever a dollar-prefixed `anchor` or `scope` token appears, so this playbook
never uses those two tokens as shell or jq placeholders: the load-context step
names the `scope` argument in prose, and the write-the-artifact step's jq binding
deliberately does not reuse the argument's own name. Uppercase shell variables (`$ANCHOR`, `$SCOPE`)
and jq names that do not collide with an argument (`$anchorRef`,
`$glossaryTerms`, …) render verbatim and are used freely.

## Hard caps (non-negotiable)

| Budget | Limit | Why |
|---|---|---|
| Q&A wall-clock | 30 min | Pocock skill convention; bounds operator-invoked runs. |
| Q&A tokens | 30k | Per-session token cap from the issue body. |
| Prototype wall-clock | 5 min | Issue body — prototype is throwaway evidence. |
| Prototype tokens | 50k | Issue body — separate from the Q&A budget. |
| Q&A turn count | min 6, max 30 | Schema-min from `gateCheck()` rule 5; ADR-0008 hard cap. |

On cap-hit, the skill **yields partial state** (writes what it has, marks
`status: 'draft'`, and ends) rather than retrying or looping.

## Process

### Step 1 — Worktree-guard preamble (REQUIRED for the prototype sub-dispatch)

`hydra-grill` itself is read-mostly + API-write — it does not need worktree
isolation in its parent context. The prototype sub-dispatch DOES
need it: the dispatched `prototype` child writes throwaway code under
`/tmp/hydra-prototype-<anchor>/`. Verbatim block to inject into the child prompt:

```
## CRITICAL SAFETY RULE — READ FIRST
Run `pwd` and `git rev-parse --git-dir` first.
- Worktree path AND `.git/worktrees/...` gitdir → proceed.
- cwd == `/home/gabe/hydra` (or the Target checkout `$TARGET_WS`) → ABORT.
No fallback. No `git checkout` in the main tree.
```

The parent context also verifies it is NOT mutating the main tree before
any prototype sub-dispatch:

```bash
PARENT_BRANCH=$(git -C ~/hydra rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)
PARENT_DIR=$(git -C ~/hydra rev-parse --git-dir 2>/dev/null || echo unknown)
# The parent skill must NOT write to the main hydra tree; prototype sandbox
# is always under /tmp/hydra-prototype-<anchor>.
```

### Step 2 — Load context

Four sources, read in order. Stop early as soon as enough material exists to
seed the Q&A loop; do not exhaust all four when the first two are sufficient.

The READ scope depends on the `scope` argument (`orch` or `target`):

- `scope=orch` → orchestrator vocabulary: `~/hydra/CONTEXT.md` + `~/hydra/docs/adr/`.
- `scope=target` → target's multi-context vocabulary (see the Target glossaries section below). Do NOT read `~/hydra/CONTEXT.md` for target anchors — the orchestrator's glossary describes the orchestrator, not the target.

**Resolve ONE `REPO` from the scope argument, before anything below.** The
anchor issue number lives on the artifact's own repo — `orch` →
`gaberoo322/hydra`; `target` → `TARGET_GH_REPO` from the same
`target-config.ts` seam the server's `getTargetGithubRepo()` reads (ADR-0013).
Shell state does not persist across Bash tool calls, so re-run this snippet in
every Bash call that uses `$REPO` (the issue-body read and the escalation):

```bash
SCOPE="${SCOPE:?unset - set SCOPE to the scope argument (orch|target)}"
if [ "$SCOPE" = "target" ]; then
  eval "$(cd ~/hydra && npx tsx scripts/target/print-target-facts.ts --sh)" \
    || { echo "hydra-grill: target seam unresolved — aborting" >&2; exit 1; }
  REPO="${TARGET_GH_REPO:?unset - target seam did not export TARGET_GH_REPO}"
else
  REPO="gaberoo322/hydra"
fi
```

1. **`CONTEXT.md`** (scope=orch) / **target glossaries** (scope=target — see the Target glossaries section).
   Extracts go into `glossaryTerms` only when the term is actually referenced
   by the issue body or comes up during the Q&A loop. Do not stuff the entire
   glossary into `glossaryTerms` — the artifact is a record of what *this*
   design grounded in.

2. **ADRs** (scope=orch: `~/hydra/docs/adr/`; scope=target: see the Target glossaries section).
   Start with the ones the issue body references by number or title. Then
   grep for any ADR mentioning a module path the change is likely to touch.

3. **Research** — there is no research-report API route; research findings
   live in the anchor issue's body and comments. Nothing to fetch.

4. **Issue body**:
   ```bash
   gh issue view "$ANCHOR" --repo "$REPO" --json title,body,labels
   ```

5. **Prior-work search** — optional, only when the Q&A loop surfaces a
   "have we done this before?" question. Use `gh issue list --search` or
   probe-search.

### Step 2.5 — Premise verdict

Before the Q&A loop, classify the anchor's premise against master: **live**, **shipped-by-closing-PR**, **superseded**, or **refs-only**. Post a `## hydra-grill premise check — <verdict>` comment citing the evidence before any close; write no artifact when nothing is left to design. Comments use `--repo "$REPO"` (re-resolved per Step 2). Closes apply only when scope=orch and fire only from `ready-for-agent`, always through `npx tsx scripts/lifecycle.ts advance <N> closed --actor hydra-grill`; for scope=target report the verdict and write no state:

- shipped-by-closing-PR: `--evidence pr=<M>`, M MERGED and its body closes #N.
- superseded: `--close-reason "not planned" --evidence superseded-by=#<M>`, only when M demonstrably covers every acceptance criterion; a merged PR that closes a DIFFERENT issue is this shape, never `pr=`. If uncertain: `advance <N> parked --actor hydra-grill --reason duplicate-candidate --rationale "<candidate #M, what is unverified>"`.
- refs-only (merged PR has `Refs #N`, no closing reference): write NO state; post one comment whose first line is exactly `merged-no-closing-ref: PR #<M>` and repeat it under the run summary's **Needs operator attention**. The operator closes via `POST /autopilot/board/close`.

`--reason` is not close evidence. Any refusal (`evidence-required:pr`, `evidence-required:superseded-by`, `pr-does-not-close-issue`, `pr-not-merged`, `illegal-transition`) is final: report the code and stop (`pr-does-not-close-issue` and `pr-not-merged` are the refs-only verdict: post the `merged-no-closing-ref` comment above); never retry with other evidence, edit a merged PR body, or use `gh issue close` or a label write. Any other observed state is report-only.

#### Target glossaries — multi-context layout (scope=target only)

The Target checkout is `$TARGET_WS`, exported by the seam snippet in the load-context step (never
spell its path). It uses a multi-context layout with one `CONTEXT.md` per context
plus a root `CONTEXT-MAP.md` index. Read lazily, not eagerly: exhaustive reads are
wasted tokens when the issue only touches one context.

1. **Always** read `$TARGET_WS/CONTEXT-MAP.md` (the index).
2. **Always** read `$TARGET_WS/docs/agents/domain.md`, the agent-facing contract
   documenting both the READ layout and the WRITE protocol that
   `hydra-target-build` follows downstream. The Q&A loop must respect both.
3. Identify which contexts the issue touches by grepping the context names
   from CONTEXT-MAP against the issue body. If no context is named, leave
   `modulesTouched[]` to be filled by the Q&A loop and ask the operator to
   name them.
4. For each identified context, read its `CONTEXT.md` (the path is in
   CONTEXT-MAP). Some contexts are stubs marked _"to be grilled"_: proceed
   silently if the file is sparse, but record the gap in `glossaryGaps` if a term
   you need is missing.
5. **System-wide ADRs**: list `$TARGET_WS/docs/adr/` (index only; load specific
   files when the issue body or Q&A loop references them).
6. **Context-scoped ADRs**: for each identified context, list its `docs/adr/` if
   it exists. Absence is fine.

The artifact's `glossaryTerms[i]` entries should record the *source path*
of the term so downstream reviewers can navigate back to it.

### Step 3 — Q&A loop

At least 6 questions (`gateCheck()` rule 5), capped at 30 (ADR-0008 hard
cap). Each question must close a branch of the design tree. Ask **one at a
time**; do not batch. Each `qaTrace[i]` entry pairs the question with the
agent's resolved answer — not a stream of options.

**Ask one question at a time — and know why (upstream `grilling` v1.1).**
Asking multiple questions at once is bewildering: the operator can only hold
one open branch in their head, and a batched question gets a batched (and
therefore shallow) answer. Resolve each branch fully before opening the next.

**Facts vs decisions — do not grill yourself (upstream `grilling` v1.1).**
Separate the two kinds of open question before you ask anything:

- **Facts** — anything answerable by *reading the codebase, `CONTEXT.md`, the
  ADRs, or the research report*. Resolve these yourself by exploring; **never**
  spend a Q&A turn asking the operator (or, in the autopilot path, asking
  yourself) a question you can answer from the sources loaded above. Filling
  `modulesTouched[].depthClassification` from the loaded sources
  is a fact, not a decision.
- **Decisions** — anything that requires a *choice the sources don't settle*
  (which alternative to take, what invariant to commit to, whether to break an
  interface). These belong to the operator: present each with a recommended
  answer and wait. In the non-interactive autopilot path, an unresolved
  decision is a `glossaryGaps` / handoff escalation, not a guess.

This distinction is the fix for the "the skill grills itself by re-exploring
the codebase as if it were the operator" failure mode (pronounced on Fable):
facts get *explored*, decisions get *asked*.

**Mandatory topics** (each one populates a specific artifact field):

| Question theme | Field populated |
|---|---|
| Which modules will this touch? | `modulesTouched[].path` |
| For each module: deep or shallow? | `modulesTouched[].depthClassification` |
| Does the change extend or break the module's public interface? | `modulesTouched[].interfaceImpact` |
| What invariants must hold after the change? | `invariants` |
| What alternatives were considered and rejected? | `rejectedAlternatives` |
| Are there terms in the issue not in `CONTEXT.md`? | `glossaryGaps` (see glossary-gap handling) |

The "deep or shallow?" classification uses the deep-module vocabulary
(`mattpocock-skills:codebase-design`). A clearly shallow module (thin pass-through, no decisions of its
own) should be flagged; a deep one (carries policy, has invariants) is the
opposite signal.

When prose alone cannot resolve a question about a state machine, schema
shape, reducer, or any other small piece of logic — escalate to the
prototype sub-dispatch rather than guessing.

### Step 4 — Prototype sub-dispatch (LOGIC branch)

Only when a Q&A turn surfaces a question that prose can't resolve and that
a tiny piece of code can.

1. Create the sandbox path under `/tmp/hydra-prototype-<anchor>` (NOT under
   `~/hydra`). The path includes the anchor reference so concurrent
   grilling sessions for different anchors don't collide.
2. Invoke the upstream `prototype` skill (LOGIC branch) with a single
   clear question statement. The dispatched child receives the worktree-
   guard preamble above.
3. Capture the smallest snippet that encodes the decision (state machine,
   reducer, schema, type shape). Inline it as `prototypes[i]` in the
   artifact with `branch: 'logic'`.
4. **Delete the sandbox** after capture:
   ```bash
   rm -rf "/tmp/hydra-prototype-${anchor}"
   ```
   Prototypes are throwaway evidence — they live in the artifact, never
   on disk and never in the repo. The skill MUST `rm -rf` the sandbox on
   both success and failure paths.
5. **Hard cap**: 5 min wall-clock, 50k tokens for the sub-dispatch. On
   cap-hit, capture whatever partial state the prototype produced (or
   empty-string the snippet) and continue to the next question.

The hydra-grill parent does not write the prototype code itself — the
upstream `prototype` skill is the only thing that touches the sandbox.
This keeps the throwaway code out of any agent context that might later
be tempted to copy it into `src/`.

### Step 5 — Glossary-gap handling

For each candidate gap surfaced in the Q&A loop:

1. **Alias detection**: grep the codebase + `CONTEXT.md` for similar-but-
   not-identical terms. If a clean match exists (e.g. the issue says
   "anchor candidate" but `CONTEXT.md` has "Anchor"), the rewrite path is
   to use the canonical term and drop the entry from `glossaryGaps`.
   Optionally, leave a one-line comment on the issue suggesting the
   canonical phrasing.

2. **Genuinely new term**: file a separate PR proposing the addition to
   the relevant glossary. The PR must be labelled `ubiquitous-language`.
   Reference the PR URL in the artifact body so the gate-fail reasons
   cite something actionable.

   **Where the PR lands depends on scope:**
   - `scope=orch` → PR against `gaberoo322/hydra`, updating
     `~/hydra/CONTEXT.md`.
   - `scope=target` → PR against the Target repo (`$TARGET_GH_REPO`), updating
     either the context's own `CONTEXT.md` (term scoped to one context) or the
     `CONTEXT-MAP.md` relationships section (cross-context term). New ADRs go
     under the Target's `docs/adr/` (cross-context) or the context's own
     `docs/adr/` (scoped). The per-context CONTEXT.md is glossary-only.

   **Gate behaviour**: the gate fails closed on any non-empty
   `glossaryGaps` (per `gateCheck()` rule 1). There is no whitelist escape
   hatch: a grilling session that surfaces genuinely-new terms WILL
   escalate to handoff.
   That is intentional — the operator either lands the `CONTEXT.md` PR or
   invokes the override.

### Step 6 — Glossary-purity audit

While loading `CONTEXT.md`, watch for entries that violate the
"glossary-only" rule:

- Implementation details (file paths, function names, code snippets).
- `(planned)` placeholders that never landed.
- Multi-paragraph explanations that belong in an ADR, not the glossary.

Each finding becomes a `glossary-purity` entry on a separate
`ubiquitous-language` PR — do not bundle it into the design-concept
artifact or into the gap-fix PR. CONTEXT.md is glossary-only;
the purity audit is read-only from this skill's perspective.

This step is opportunistic — if no findings surface, skip it. Do not
generate findings for the sake of having any.

### Step 7 — Write the artifact

**Confirmation gate (upstream `grilling` v1.1).** Do not write/approve the
artifact until shared understanding is confirmed. Writing the artifact is the
"enact" step here — an approved artifact unblocks `dev_orch` / `dev_target`
dispatch — so the grill must not slide straight from the last Q&A answer into
persisting an artifact without a confirmation beat.

- **Operator-interactive runs** — summarise the resolved design (modules,
  invariants, rejected alternatives) back in one short recap and get explicit
  confirmation before the POST. If the operator amends, loop back to the Q&A loop.
- **Autopilot (non-interactive) runs** — there is no operator to confirm, so
  the automated stand-in is the content gate below (`contentGateCheck()` —
  ADR-0008 rules 1-6, the half of the gate a fresh draft CAN pass): it is
  the shared-understanding gate. Never hand-wave past a gate FAIL by
  approving anyway (Safety rule 3); an unconfirmable design escalates via
  handoff.

POST the full body to `/api/design-concepts`. The store computes
`createdAt` and `artifactHash` server-side; the skill MUST NOT supply
either field.

Use the helper at `scripts/autopilot/grill-artifact.sh`:

```bash
# Compose the body in a temp file. Order of fields doesn't matter to
# the API, but matters to artifactHash determinism (canonical-JSON
# encoding inside design-concept.ts sorts keys). The scope binds under
# the jq name `scopeArg` — NOT under the argument's own name:
# the skill loader substitutes named frontmatter arguments into the
# rendered text, so a jq binding named `scope` would be spliced with
# whatever the caller passed as the second positional token.
BODY_PATH=$(mktemp -t hydra-grill-XXXXXX.json)
jq -n \
  --arg anchorRef "$ANCHOR" \
  --arg scopeArg "$SCOPE" \
  --argjson glossaryTerms "$GLOSSARY_TERMS_JSON" \
  --argjson glossaryGaps "$GLOSSARY_GAPS_JSON" \
  --argjson modulesTouched "$MODULES_TOUCHED_JSON" \
  --argjson invariants "$INVARIANTS_JSON" \
  --argjson rejectedAlternatives "$REJECTED_JSON" \
  --argjson qaTrace "$QA_TRACE_JSON" \
  --argjson prototypes "$PROTOTYPES_JSON" \
  '{
    anchorRef: $anchorRef,
    scope: $scopeArg,
    glossaryTerms: $glossaryTerms,
    glossaryGaps: $glossaryGaps,
    modulesTouched: $modulesTouched,
    invariants: $invariants,
    rejectedAlternatives: $rejectedAlternatives,
    qaTrace: $qaTrace,
    prototypes: $prototypes
  }' > "$BODY_PATH"

bash scripts/autopilot/grill-artifact.sh write "$BODY_PATH"
rm -f "$BODY_PATH"
```

The response is the persisted artifact including the server-computed
`artifactHash`. Save it; the next step uses it.

### Step 8 — Content-gate → auto-approve → full-gate confirm OR escalate

A freshly-written artifact is always `status: 'draft'`, and the full
gate's rule 7 requires `status === 'approved'` — so running the FULL gate
before approving can never take its success branch; a
gate-then-approve sequence is structurally dead. The reachable sequence
checks the CONTENT rules (ADR-0008 rules 1-6) first, approves, then
CONFIRMS with the full gate (rules 1-7):

Artifacts are stored per repo, so the read, approve and gate calls name the
artifact's repo: re-run the `REPO` snippet from the load-context step in this
Bash call first (it resolves the Target repo for scope=target), and every
`grill-artifact.sh` call below passes `--repo "$REPO"`. A scope=target read
without it returns 404 rather than guessing across repos.

```bash
GATE_CONFIRMED=false
if bash scripts/autopilot/grill-artifact.sh content-gate "$ANCHOR" --repo "$REPO"; then
  # Content rules 1-6 pass → auto-approve. approveDesignConcept is
  # unconditional at the persistence layer (it does not re-check the
  # rules), so the content-gate verdict above is the ONLY thing standing
  # between a draft and 'approved' — never call approve without a
  # content-gate pass (Safety rule 3).
  bash scripts/autopilot/grill-artifact.sh approve "$ANCHOR" "auto-gate" --repo "$REPO"
  # Full-gate confirm: rule 7 can only pass now that status is approved.
  bash scripts/autopilot/grill-artifact.sh gate "$ANCHOR" --repo "$REPO" && GATE_CONFIRMED=true
fi

if [ "$GATE_CONFIRMED" != "true" ]; then
  # Gate fail → write a structured handoff comment directly on the anchor
  # issue, do NOT retry. If the approve step already ran (content-gate
  # passed but the full-gate confirm failed — only the freshness race is
  # plausible), the handoff MUST note the artifact is
  # approved-but-unconfirmed.
  GATE_REASONS=$(bash scripts/autopilot/grill-artifact.sh gate "$ANCHOR" --repo "$REPO" 2>/dev/null || true)
  # Compose and post the "## hydra-grill handoff" comment — see below.
fi
```

`grill-artifact.sh content-gate` / `gate` exit 0 iff the named gate
passes; otherwise they print the reasons and exit 1. `content-gate`
evaluates rules 1-6 against the draft; `gate` evaluates all 7 against
the stored artifact. The skill MUST trust the helper's verdict — re-
inferring "is this approvable?" from the artifact body in prose has been
the failure mode the design-concept gate exists to prevent. In
particular, do NOT reorder the sequence back to gate-then-approve and do
NOT skip the content-gate: the first is unreachable by construction, and
the second would make `approve` a rubber stamp with no rule enforcement
at all.

**Auto-approve** (content-gate ok, then full-gate confirm ok) writes
`approvedBy: 'auto-gate'`, and the dispatch gate accepts the artifact.

**Escalate** (gate fail) writes a structured handoff comment directly on the
anchor issue — no dated queue issue is created (ADR-0034 §8.1). The handoff:

1. Is posted as a comment on the anchor issue itself (`gh issue comment
   <anchorNum>`), where `<anchorNum>` is `$ANCHOR` with any `issue-` prefix
   stripped, plus a move of that same issue to `hitl-grill` through the
   lifecycle seam (`npx tsx scripts/lifecycle.ts advance <anchorNum> hitl-grill
   --reason design-decision ...`; a design gap is not an ADR-0005 reason, so
   `ready-for-human` would be refused). Never removes
   `ready-for-agent` by hand, never adds any other label, never mutates the
   artifact's status.
2. Always starts with the exact heading `## hydra-grill handoff` — never
   freeform prose. The body carries: the anchorRef, the server-computed
   artifactHash, every gate reason verbatim, a one-paragraph "what was
   explored" summary, and the recommended next step (an interactive
   `/hydra-grill <N> orch` re-run to resolve the open questions). If `approve` already ran but the full-gate
   confirm failed, the comment says "approved-but-unconfirmed".
3. References the artifact's `anchorRef` and `artifactHash` so the
   operator can pull the draft from Redis to continue from.

**Post to the artifact's own repo (`$REPO`, resolved in the load-context step).** `GET
/design-concepts/:anchorRef/approve-preconditions` reads the handoff comment
from the Target repo when `dc.scope === 'target'`, so a handoff posted to the orchestrator repo can
never turn the /work queue's hash line ✓ for a target-scope draft.

Concrete invocation (parent-context bash; re-run the `REPO` snippet from the
load-context step in this Bash call first):

```bash
ANCHOR_NUM="${ANCHOR#issue-}"
HANDOFF_BODY=$(cat <<EOF
## hydra-grill handoff

- anchorRef: ${ANCHOR}
- artifactHash: ${ARTIFACT_HASH}
- gate reasons:
${GATE_REASONS}

What was explored: <one-paragraph summary of the Q&A loop's coverage>.

Next step: re-run \`/hydra-grill ${ANCHOR_NUM} ${SCOPE}\` interactively once the
open questions are resolved.
EOF
)
gh issue comment "$ANCHOR_NUM" --repo "$REPO" --body "$HANDOFF_BODY"
npx tsx scripts/lifecycle.ts advance "$ANCHOR_NUM" hitl-grill --reason design-decision \
  --rationale "grill handoff; artifact ${ARTIFACT_HASH}" --actor hydra-grill
```

Never write the handoff as freeform prose — always the `## hydra-grill
handoff` template above (Safety rule 4).

## Output

Stdout (machine-readable, one line):

```
design-concept <anchorRef> hash=<artifactHash> status=<approved|draft> gate=<ok|fail>
```

Side effects:

- Redis write at `hydra:design-concept:<anchorRef>` (7-day TTL).
- On `gate=fail`: a `## hydra-grill handoff` comment on the anchor issue plus
  the issue moved to `hitl-grill` via the lifecycle seam. No GitHub issue is created.
- Optional: `ubiquitous-language`-labelled PR(s) for glossary gaps or
  glossary-purity findings.
- Sandbox under `/tmp/hydra-prototype-<anchor>` is **always** deleted
  before this skill returns, even on failure paths.

## Out of scope

- CI merge-gate hook to require an artifact in the PR body (owned by the
  `design-concept-reconcile` workflow, not this skill).
- Target-side READ wiring is covered by the Target glossaries section above; the
  artifact carries the target vocabulary forward to `hydra-target-build`.

## Manual invocation

```bash
# Operator grills an issue before dispatching dev_orch:
claude --dangerously-skip-permissions -p "/hydra-grill 439 orch"

# Just gate-check an existing draft without re-grilling (rules 1-6,
# pre-approval) — or the full 7-rule check on an approved artifact:
bash scripts/autopilot/grill-artifact.sh content-gate 439
bash scripts/autopilot/grill-artifact.sh gate 439

# Operator overrides a failed gate (rare; reserved for edge cases the
# gate cannot discharge):
bash scripts/autopilot/grill-artifact.sh approve 439 "operator:gabe"
```

## Where to look when something goes wrong

| Symptom | First place to look |
|---|---|
| Skill exits without a Redis artifact | `curl http://localhost:4000/api/design-concepts/<anchor>` — was the POST attempted? |
| Gate fails on a freshly-approved artifact | Check `gateCheck()` reasons; the artifact was either approved before all content rules passed (a skipped `content-gate` — re-grill) or tripped the freshness race between `content-gate` and `gate`. |
| Prototype sandbox left behind on disk | The prototype cleanup was skipped; `rm -rf /tmp/hydra-prototype-<anchor>` manually and file a bug. |
| Handoff written as freeform prose | The skill bypassed the `## hydra-grill handoff` template — that is a regression; re-run the escalate branch. |
| `qaTrace.length < 6` despite a long session | The skill summarised multiple turns into one entry; the rule is one entry per resolved branch, not one per topic. |

## Safety rules

1. NEVER write to the `~/hydra` or Target (`$TARGET_WS`) working trees. All file
   IO outside the artifact is under `/tmp/hydra-prototype-<anchor>`.
2. NEVER skip the prototype sandbox cleanup, even on failure.
3. NEVER approve an artifact whose `gateCheck()` returns `ok: false` —
   the operator override path uses `approvedBy: 'operator:<name>'` and
   is explicit.
4. NEVER write the handoff as freeform prose — always the `## hydra-grill
   handoff` template.
5. The Q&A loop is bounded — on cap-hit, yield partial state (`status:
   'draft'`); do not retry, do not extend the cap.
