#!/usr/bin/env python3
"""
render-dispatch.py — render a `dispatch` action into the Agent call (issue #4833).

  python3 scripts/autopilot/render-dispatch.py <slot> [--notes-file <md> | --notes -] [--prompt-only]

Reads the plan's `dispatch` action for `<slot>` and state.json, and prints ONE
JSON object the session passes straight to the Agent tool:

  {slot, skill, model, model_source, isolation, run_in_background,
   description, prompt}

  model        the harness alias (fable / sonnet / haiku / opus) or null —
               null means OMIT the kwarg and inherit the parent session.
  isolation    "worktree" or null — null means OMIT the kwarg (a `self`
               class isolates itself in a Target worktree; #3889 / #4476).
  prompt       sentinel → worktree-guard block → ONE forbidden-ending block
               → `## Task` (the class skeleton with every mandatory
               prompt_args-driven sentence, then the dispatcher's notes).

Where the text comes from — nothing here is a second copy of a rule:

  * The worktree-guard fences and the three `## NEVER END WAITING` variants
    are read at render time from docs/operator-playbooks/hydra-autopilot.md
    (§ Worktree-guard preamble) and _fragments/target-self-isolation-
    preamble.md — the same fences test/autopilot-*-preamble.test.mts pin, so
    an edit to the playbook changes every rendered prompt and the renderer
    cannot drift from the documented block.
  * The per-class model comes from the `model` column of
    scripts/autopilot/classes.json (#4592 — the playbook's Per-class model
    routing table became a pointer to that column; dispatch-time lookups read
    data, not prose), then `prompt_args.escalate_model` (#3274), then the
    Fable out-of-credits pre-resolution (#4585:
    `action.admission.modelFallbackReason` set → `admission.launchModel`, the
    verdict's one launch-model rule, #5103; decide.py stamps it, #5384).
  * The skill is the action's: decide.py step 7 resolves wayfinder_orch's
    hydra-issue-research / hydra-dev from the intent kind (#3351, #5384).
    stamp-slot.py imports `effective_skill` from here so the stamped slot
    records the skill that ran.

The `## Task` skeleton carries the sentences the playbook makes MANDATORY for
a prompt_args shape (pinned anchor #3711, resume + resume_branch #3866, the
red-PR forward-fix contract #4460/#5058, qa_target `pr_ref` #4576, wayfinder claim +
resolution protocol #3354, `apply: true` for the scan classes) and the
standing operator rules for each class. The dispatcher's `--notes` (lane
heads, SHAs, warnings) are appended verbatim — that is the part only the
session knows.

Exit 0 on success; 1 when the plan has no dispatch action for `<slot>`; 2 on
bad arguments / unreadable inputs / a playbook whose fences cannot be found.

Paths: $HYDRA_AUTOPILOT_STATE (/tmp/hydra-autopilot-state.json),
$HYDRA_AUTOPILOT_PLAN (/tmp/hydra-autopilot-plan.json).
"""

from __future__ import annotations

import json
import os
import re
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
# Sibling modules (stamp-slot.py imports this file by spec, so the path insert
# keeps the imports resolvable from there too). The renderer reads NO Turn
# Snapshot (issue #5384): the brain stamps everything it needs on the action.
sys.path.insert(0, SCRIPT_DIR)
import decide_base as db  # noqa: E402  (Dispatch Intent types + accessors, #5381)
import run_ledger  # noqa: E402  (the ONE state-document parser, #5075)
import taxonomy  # noqa: E402  (the ONE classes.json loader, #5472)

REPO_ROOT = os.path.dirname(os.path.dirname(SCRIPT_DIR))
PLAYBOOK_PATH = os.path.join(REPO_ROOT, "docs", "operator-playbooks", "hydra-autopilot.md")
SELF_ISOLATION_FRAGMENT_PATH = os.path.join(
    REPO_ROOT, "docs", "operator-playbooks", "_fragments", "target-self-isolation-preamble.md"
)
ISSUE_FIRST_STATE_FRAGMENT_PATH = os.path.join(
    REPO_ROOT, "docs", "operator-playbooks", "_fragments", "issue-first-state.md"
)
LIFECYCLE_SEAM_WRITES_FRAGMENT_PATH = os.path.join(
    REPO_ROOT, "docs", "operator-playbooks", "_fragments", "lifecycle-seam-writes.md"
)
STATE_PATH = run_ledger.resolve_state_path()
PLAN_PATH = os.environ.get("HYDRA_AUTOPILOT_PLAN", "/tmp/hydra-autopilot-plan.json")

ORCH_REPO = "gaberoo322/hydra"
MODEL_ALIASES = ("fable", "sonnet", "haiku", "opus")

# The forbidden-ending block for every class that is NOT dev_orch / dev_target
# / qa_orch (those three read their playbook fences). Short on purpose: these
# classes have no delegated child and no fan-out, so the one hazard is the
# quiet ending itself.
GENERIC_UNATTENDED_BLOCK = """## NEVER END WAITING
This is an UNATTENDED dispatch; reap.py records your session's end as a
completion the instant you go quiet. Never end your turn waiting on CI, a
background agent, a backgrounded Bash process, or an armed Monitor — none of
them keeps this session alive. Do the work yourself, in the foreground, in
THIS session, and poll anything you must wait on in the foreground. Your final
message reports the deliverable the skill defines, or a hard blocker via a
`## Friction Report` section. State only what you directly observed in this
session."""

# The admission rule (operator directive 2026-08-19; playbook) — carried by every issue-producing class.
ADMISSION_RULE = (
    "Admission rule (operator directive 2026-08-19): any issue you file about "
    "Hydra's own machinery (autopilot loop, CI/test harness, gates, dashboard, "
    "cost accounting, drainer, watchdog) is NEVER filed `ready-for-agent`: self-filed work ends in the `hitl-grill` lane. "
    "The filing command and its failure rule live in `" + ISSUE_FIRST_STATE_FRAGMENT_PATH + "` (the actor is your own skill name); "
    "the lane and reason for a self-filed defect live in the 'Self-filed work' section of `" + PLAYBOOK_PATH + "`. "
    "Only the operator promotes such work "
    "into the dispatch queue. Dedupe against open AND recently closed issues "
    "before filing; filing nothing is an acceptable outcome."
)

# FLAG-label mechanics -- every sweep slot (orchestrator AND Target) carries it.
LABEL_API_RULE = (
    "Label mutations go through `gh api repos/" + ORCH_REPO + "/issues/<N>/labels` "
    "(`gh pr edit` is broken for labels); to remove a label put its name in the "
    "URL PATH (`DELETE .../labels/<name>`) — the `-f name=` form wipes ALL labels. "
    "If GraphQL `gh --json` calls rate-limit, fall back to `gh api repos/...` REST."
)

# STATE-label rule (ADR-0047) -- orchestrator slots only; the Target board is
# outside the lifecycle seam. Carries the flag-label mechanics too.
LIFECYCLE_LABEL_RULE = (
    "Issue STATE labels move only through the lifecycle seam "
    "(command: `" + LIFECYCLE_SEAM_WRITES_FRAGMENT_PATH + "`); a refusal exits non-zero and is "
    "final — never fall back to `gh issue edit`/`gh api` for a state. FLAG labels "
    "(provenance, `conflict-fix-attempted`, `needs-design-concept`, `glm-*`): " + LABEL_API_RULE
)

ISSUE_PRODUCING_CLASSES = {
    "research_orch", "research_target", "sweep_orch", "sweep_target", "discover_orch",
    "discover_target", "scout_orch", "architecture_orch", "retro_orch", "cleanup_orch",
    "cleanup_target", "wire_or_retire_target", "design_qa_target", "skill_prune", "tickets_orch",
}

# The red-PR forward-fix contract (playbook § dev_orch dispatch, issues
# #4460 INV-10, #5058) — "the dispatch prompt MUST carry this contract verbatim".
FORWARD_FIX_CONTRACT = """Red-PR forward-fix contract (issues #4460, #5058, INV-10) — PR #{pr} on branch `{branch}` already exists; the work is to make its required checks pass AND resolve the blocking findings of its latest QA FAIL, NOT a fresh implementation:
1. **Stay on the harness branch.** Work in the dispatched worktree, then `git fetch origin {branch} && git reset --hard FETCH_HEAD` — the forward-fix continues the PR's exact head, never a rebase or a new branch. NEVER `gh pr create`: the PR exists; a second PR duplicates the anchor. NEVER remove the `glm-authored` label (or any provenance label) — provenance is display / telemetry the retro surfaces read (no selector gates on it since #5058).
2. **Read the failure before fixing it.** For a CI-required-check failure, `gh run view <run-id> --log-failed` for the failing run (find the run id via `gh pr checks {pr} --json` or the PR's checks UI). For a QA-FAIL bounce (`needs-dev-resume` applied by hydra-qa's INV-7 path), the finding list is the `### Findings` table in the latest hydra-qa comment on the PR containing `### Findings` whose own trailing `QA-Verdict` sha matches the `sha=` in the anchor issue's latest `QA-Verdict: FAIL pr={pr}` trailer (`gh issue view <anchor> --json comments`; the PR's comments via `gh pr view {pr} --json comments`) — hydra-qa posts FAILs as comments, never a review (#4746); a later non-Findings hydra-qa comment is not the finding list, and the trailer names the round. Green required checks do NOT complete a QA-FAIL forward-fix: push a commit resolving every blocking finding, or rebut a wrong finding by name in the step-5 comment — "no code change needed" is never the outcome while the latest verdict is FAIL (#4849). Fix the named defect, not a neighbouring one. A blocking (medium/high) finding whose fix changes behaviour (executable code under `src/`, `scripts/`, `dashboard/src/` or `.github/` — judged by what changed: prompt or doc text needs no test, even when it lives under `scripts/`) is resolved ONLY by a commit that ALSO adds or extends a test that is red without the fix, AND adds or cites a test pinning the nearest sibling shape that must keep its old verdict; a rebutted finding, a PR-body finding, or a docs/prompt-only finding needs no test.
3. **Push to the SAME branch:** `git push origin HEAD:{branch}`. The existing PR's CI re-runs on the push.
4. **Design-concept-reconcile failure specifically:** the gate reads the PR body captured at push time (webhook snapshot). Correct the body FIRST via `npx tsx scripts/pr-body-edit.ts {pr} --body-file <file>` (the only PR-body edit path: it runs from any cwd, refuses an empty body or a lost `Closes #N`, and takes `--anchor <N>` to pin the anchor), THEN push the fix commit — a push that lands before the body edit replays the stale body and re-fails the check (bit #4242 twice). The same applies when resolving a finding makes the code deviate from the design-concept artifact (narrower or broader than an invariant line): record the deviation plus evidence in the PR body's reconciliation section via `npx tsx scripts/pr-body-edit.ts {pr} --body-file <file>` BEFORE the push, so the push-time webhook snapshot carries it.
5. **Verify in the foreground** (`npm test`, `npm run typecheck` AND `npm run typecheck:test`, before the push that is meant to be final), commit, push — the same commit-before-verify discipline as any dev dispatch: commit and push first, verify, push again once green. When done, post exactly ONE comment on the PR naming what was fixed and which required check(s) or QA finding(s) the fix targets, plus any finding you rebutted and why, naming both tests (the red-without-the-fix test and the sibling-shape pin) for each QA-FAIL finding fixed with a code change — none for a rebutted finding or a CI-only fix. Do not relabel the anchor issue by hand — reap's needs-qa promotion (INV-9) advances it when the closing PR is confirmed."""

# The conflict fix-forward deltas (playbook § dev_orch dispatch, issues #4807,
# #5253) — appended after FORWARD_FIX_CONTRACT for the ForwardFixConflict /
# ForwardFixConflictWithFail intent kinds (the kind IS the condition). Verbatim copies of the playbook paragraphs; the parity
# test in test/autopilot-render-dispatch.test.mts pins them against it.
CONFLICT_ONLY_DELTA = """**Conflict fix-forward delta (issue #4807).** This is the `orch_dirty_forward_fix` pin with no QA FAIL pending at the head: first apply `conflict-fix-attempted` to the PR via `gh api repos/gaberoo322/hydra/issues/<pr>/labels -f 'labels[]=conflict-fix-attempted'` (never `gh pr edit`), then carry the contract above with step 1's reset kept and: merge `origin/master` into the head (NEVER rebase, force-push or `gh pr create`); keep both sides' intent; regenerate `npm run docs:inventories`; run targeted tests + `typecheck` + `typecheck:test`; push to the SAME branch; do NOT address review findings. An unresolvable conflict ends with no push and one PR comment naming the paths; never remove the marker."""

TWO_PHASE_DELTA = """**Two-phase conflict fix-forward delta (issue #5253).** A QA FAIL is pending at the PR's pre-merge head: carry the contract above in this order: (a) apply `conflict-fix-attempted` to the PR via `gh api repos/gaberoo322/hydra/issues/<pr>/labels -f 'labels[]=conflict-fix-attempted'` (never `gh pr edit`); (b) reset to the PR head per step 1; (c) merge `origin/master` into the head (NEVER rebase, force-push or `gh pr create`), keep both sides' intent, regenerate `npm run docs:inventories`, commit and push the merge to the SAME branch; (d) only then carry steps 2-5 on the merged head, taking the finding list from the `### Findings` comment whose trailing `QA-Verdict` sha matches the pre-merge head's FAIL trailer — finding work never happens on an unmerged head. An unresolvable conflict ends with no push, one PR comment naming the paths and no finding work; never remove the marker."""

UNPINNED_RANKING = """Ordering the unpinned pick (issue #3981) — when more than one `ready-for-agent` issue is eligible, break the tie in this order (a tie-break, not a quota): 1. **Maintainability** — refactors, test coverage, dead-code removal, silent-catch audits, module splits; 2. **Operator surface** — the dashboard and the observability it renders; 3. **Throughput** — new capability. If the top-ranked eligible issue is blocked, has an open PR already referencing it (grep PR bodies for `Closes #N`), or lacks a `## Files in scope` section, fall through to the next — do not relabel to force it."""

DEV_VERIFY_RULES = (
    "Commit and push BEFORE verifying; then verify in the foreground: `npm test`, "
    "`npm run typecheck` AND `npm run typecheck:test` (the src-only typecheck misses "
    "test-file errors). A new `test/*.test.mts` needs no suite-count edit: "
    "expected counts are scanned from the test source at run time. Poll the PR's required checks in the FOREGROUND to a terminal state "
    "(a bounded `sleep` loop inside ONE Bash call) and report what you observed."
)


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

class RenderError(Exception):
    """A playbook/fragment fence the renderer depends on is missing."""


def _load_json(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"{path} is not a JSON object")
    return data


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def find_dispatch(plan: dict, slot: str) -> dict | None:
    """The plan's dispatch action addressed by slot key (one resolver: decide_base)."""
    return taxonomy.find_dispatch_action(plan, slot)


# ---------------------------------------------------------------------------
# Playbook fences (the ONE source of every preamble block)
# ---------------------------------------------------------------------------

def fenced_blocks(text: str) -> list[str]:
    """Bodies of every ``` fence in `text`, in order (info string ignored)."""
    out: list[str] = []
    lines = text.split("\n")
    i = 0
    while i < len(lines):
        if lines[i].startswith("```"):
            j = i + 1
            while j < len(lines) and not lines[j].startswith("```"):
                j += 1
            out.append("\n".join(lines[i + 1 : j]))
            i = j + 1
        else:
            i += 1
    return out


def _first_fence_starting(text: str, prefix: str, what: str) -> str:
    for body in fenced_blocks(text):
        if body.split("\n", 1)[0].startswith(prefix):
            return body.rstrip("\n")
    raise RenderError(f"{what}: no fenced block starting with {prefix!r}")


def preamble_blocks(playbook: str, fragment: str) -> dict[str, str]:
    """The guard + forbidden-ending blocks, keyed by what the renderer needs.

    `default_guard`  — § Worktree-guard preamble, default variant
    `self_guard`     — the self-isolation variant (fragment)
    `never_dev_orch` / `never_dev_orch_trial` / `never_dev_target` / `never_qa_orch` — the four
    `## NEVER END WAITING` fences, told apart by their headings exactly as
    test/autopilot-qa-orch-forbidden-ending-preamble.test.mts does.
    """
    blocks = {
        "default_guard": _first_fence_starting(playbook, "## CRITICAL SAFETY RULE — READ FIRST", "playbook"),
        "self_guard": _first_fence_starting(
            fragment, "## CRITICAL SAFETY RULE — READ FIRST (self-isolation variant", "self-isolation fragment"
        ),
    }
    never: dict[str, str] = {}
    for body in fenced_blocks(playbook):
        heading = body.split("\n", 1)[0]
        if not heading.startswith("## NEVER END WAITING"):
            continue
        if "dev_target" in heading:
            key = "never_dev_target"
        elif "pre-PR review trial" in heading:
            key = "never_dev_orch_trial"
        elif "qa_orch" in heading:
            key = "never_qa_orch"
        else:
            key = "never_dev_orch"
        never.setdefault(key, body.rstrip("\n"))
    for key in ("never_dev_orch", "never_dev_orch_trial", "never_dev_target", "never_qa_orch"):
        if key not in never:
            raise RenderError(f"playbook: no `## NEVER END WAITING` fence for {key}")
    blocks.update(never)
    return blocks


# ---------------------------------------------------------------------------
# Model routing (the classes.json `model` column is the source; #1093, #4592)
# ---------------------------------------------------------------------------


def model_column(path: str | None = None) -> dict[str, str | None]:
    """class → alias (None = inherit the parent) from classes.json's `model` column.

    #4592 replaced the playbook's hand-kept Per-class model routing table with
    a pointer to this column; the renderer reads the same data the playbook's
    jq lookup describes, so prose and rendered dispatches cannot drift. The rows
    come from the one taxonomy loader (#5472), which also honours HYDRA_CLASSES_JSON.
    """
    try:
        rows = taxonomy.load_taxonomy(path)
    except taxonomy.TaxonomyError as err:
        raise RenderError(f"classes.json: cannot read the model column ({err})")
    table: dict[str, str | None] = {}
    for row in rows:
        if not isinstance(row, dict):
            raise RenderError(f"classes.json: a model-column row is not an object: {row!r}")
        name, model = row.get("name"), row.get("model")
        if not isinstance(name, str) or not name:
            raise RenderError(f"classes.json: model-column row without a name: {row!r}")
        if model == "inherit":
            alias: str | None = None
        elif model in MODEL_ALIASES:
            alias = model
        else:
            raise RenderError(f"classes.json: {name}: unrecognised model value {model!r}")
        table[name] = alias
    return table


def _signal_args(slot: str, action: dict) -> dict:
    """The signal classes' argument bag; {} for a bespoke slot (its dispatch is its intent, #5385)."""
    if slot in db.INTENT_KINDS_BY_SLOT:
        return {}
    return action.get("prompt_args") if isinstance(action.get("prompt_args"), dict) else {}


def resolve_model(slot: str, action: dict, table: dict[str, str | None]) -> tuple[str | None, str]:
    """(alias-or-None, source). Static row → escalate_model hint → Fable pre-resolution."""
    hint = db.dispatch_escalate_model(action)
    if hint:
        model, source = hint.lower(), "escalate_model"
    elif slot in table:
        model, source = table[slot], "model-column" if table[slot] else "model-column:inherit"
    else:
        model, source = None, "unmapped-class:inherit"
    # #5103: the launch-model rule lives in the admission verdict
    # (src/cost/admission.ts); decide.py step 7 stamps that verdict on the action
    # (#5384) and this reads it instead of keeping a second copy. An action
    # without `.admission`, or one with no fallback reason, resolves from the
    # column (fail-safe).
    adm = action.get("admission")
    if (
        isinstance(adm, dict)
        and adm.get("modelFallbackReason")
        and model == adm.get("primaryModel")
        and isinstance(adm.get("launchModel"), str)
        and adm["launchModel"]
    ):
        return adm["launchModel"], f"{source}→fable-exhausted-fallback"
    return model, source


# ---------------------------------------------------------------------------
# Skill + ids
# ---------------------------------------------------------------------------

def effective_skill(action: dict) -> str | None:
    """The skill that actually runs. decide.py step 7 resolves a ticket-typed
    dispatch's skill from its intent kind (#5384), so this is the action's own
    skill; kept as the import seam stamp-slot.py loads through importlib."""
    return action.get("skill")


def cycle_id(action: dict, state: dict) -> str:
    branch = action.get("worktreeBranch") or ""
    if branch.startswith("worktree-agent-"):
        return branch[len("worktree-agent-"):]
    run8 = str(state.get("run_id") or "")[:8]
    return f"{run8}-t{int(state.get('turn') or 0)}-{action.get('slot')}"


def _issue_number(ref) -> str | None:
    m = re.fullmatch(r"issue-(\d+)", str(ref or ""))
    return m.group(1) if m else None


# ---------------------------------------------------------------------------
# The `## Task` skeleton
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# dev_orch: a pure function of the typed Dispatch Intent (issue #5381)
# ---------------------------------------------------------------------------

def _pinned_or_unpinned(anchor_n: str | None, skill: str | None) -> list[str]:
    if anchor_n:
        return [
            f"Invoke the `{skill}` skill (via the Skill tool) on **issue #{anchor_n}** of {ORCH_REPO} "
            f"(anchor `issue-{anchor_n}`) — this anchor is PINNED (issue #3711): work that issue and no other."
        ]
    return [
        f"Invoke the `{skill}` skill (via the Skill tool) on the orch board ({ORCH_REPO}), unpinned — "
        "it self-selects one `ready-for-agent` issue.",
        UNPINNED_RANKING,
    ]


def _stalled_branch(branch: str) -> str:
    # #3866 wording — unchanged (issue #4808 INV-10).
    return (
        f"This anchor previously stalled without a landed result (branch `{branch}`). Before implementing from "
        "scratch, check whether that branch still exists (`git ls-remote origin <branch>`) and continue "
        "from it if so — do not silently redo already-committed work. This is a fresh session, not a "
        "resumed one; reusing the branch is what avoids re-paying for the committed portion."
    )


def _salvage(anchor_n: str | None) -> str:
    # #4808: the no-PR resume pin has no headRefName to carry — the
    # salvage branch (if any) lives in the issue's own comment
    # history, in the last reap stall comment's **Branch:** line or
    # a recovery comment an operator/supervisor left behind.
    return (
        f"This anchor previously stalled without a landed result and no branch was recorded in the resume "
        f"pin. Read the issue's comments (`gh issue view {anchor_n} --json comments`) for the latest reap "
        "stall comment's `**Branch:**` line, or a recovery comment naming a salvage branch; check whether "
        "that branch still exists (`git ls-remote origin <branch>`), and judge whether continuing it "
        "against current origin/master beats starting fresh — do not silently redo already-committed work."
    )


def _open_pr(anchor_n: str | None) -> str:
    return (
        "Open the PR from the worktree branch with a body that carries `## Files in scope`, a `Tier:` line and "
        f"ends `Closes #{anchor_n or '<N>'}`; fetch the design concept first if one exists "
        f"(`curl -s http://localhost:4000/api/design-concepts/issue-{anchor_n or '<N>'}`) and include the "
        "reconciliation section the design-concept gate requires. Do NOT merge or self-approve (shared identity "
        "422s; CI is the merge gate) and do NOT relabel the issue by hand — reap's needs-qa promotion advances it."
    )


def _render_fresh(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.anchor)
    return _pinned_or_unpinned(n, skill) + [_open_pr(n)]


def _render_resume_branch(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.anchor)
    return _pinned_or_unpinned(n, skill) + [_stalled_branch(intent.branch), _open_pr(n)]


def _render_resume_salvage(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.anchor)
    return _pinned_or_unpinned(n, skill) + [_salvage(n), _open_pr(n)]


def _forward_fix_kind(delta: str | None):
    def render_kind(intent, skill: str | None) -> list[str]:
        n = _issue_number(intent.anchor)
        out = _pinned_or_unpinned(n, skill)
        out.append(_stalled_branch(intent.branch))
        out.append(FORWARD_FIX_CONTRACT.format(pr=intent.pr, branch=intent.branch))
        if delta:
            out.append(delta)
        return out

    return render_kind


# kind-name -> fn(intent, skill) -> sentence list. A dev_orch intent whose kind
# has no row here raises RenderError (exit 2) - the completeness mechanism.
DEV_INTENT_RENDERERS = {
    "Fresh": _render_fresh,
    "ResumeBranch": _render_resume_branch,
    "ResumeSalvage": _render_resume_salvage,
    "ForwardFixRed": _forward_fix_kind(None),
    "ForwardFixResume": _forward_fix_kind(None),
    "ForwardFixConflict": _forward_fix_kind(CONFLICT_ONLY_DELTA),
    "ForwardFixConflictWithFail": _forward_fix_kind(TWO_PHASE_DELTA),
}


def _intent_renderer(slot: str, action: dict, renderers: dict):
    """Parse the action's intent and look up its renderer; the one fail-loud path
    shared by every intent-driven slot (missing / unknown / cross-slot kind -> RenderError)."""
    try:
        intent = db.dispatch_intent(action)
    except ValueError as exc:
        raise RenderError(f"{slot}: {exc}") from exc
    if intent is None:
        raise RenderError(f"{slot}: dispatch action carries no intent")
    fn = renderers.get(intent.kind)
    if fn is None:
        raise RenderError(f"{slot}: no renderer for intent kind {intent.kind!r}")
    return intent, fn


# ---------------------------------------------------------------------------
# qa_orch: a pure function of the typed Dispatch Intent (issue #5382)
# ---------------------------------------------------------------------------

_QA_FIND_PR = "Find its open PR by closing-ref (`Closes #N` in the PR body), not by title."


def _render_review_lane(intent, skill: str | None) -> list[str]:
    rest_n = [str(_issue_number(r)) for r in intent.rest]
    rest = f"; the rest of the lane, in order: {', '.join('#' + n for n in rest_n)}" if rest_n else ""
    return [
        f"Invoke the `{skill}` skill (via the Skill tool) with Skill args `\"{_issue_number(intent.anchor)}\"` and nothing else "
        f"(no scope word, no flags). Board: orch, repo {ORCH_REPO}. "
        f"Review **issue #{_issue_number(intent.anchor)}** (the selector's parked-filtered needs-qa lane head - "
        f"do NOT self-select a different needs-qa issue){rest}. {_QA_FIND_PR}"
    ]


def _render_review_self_select(intent, skill: str | None) -> list[str]:
    return [
        f"Invoke the `{skill}` skill (via the Skill tool) with no Skill args. Board: orch, repo {ORCH_REPO}. "
        f"Resolve the needs-qa lane head yourself. {_QA_FIND_PR}"
    ]


QA_INTENT_RENDERERS = {
    "ReviewLane": _render_review_lane,
    "ReviewSelfSelect": _render_review_self_select,
}

_QA_REVIEW_RULES = (
    "Review that PR with the FULL step-7 Standards + Spec fan-out (blocking reviewer spawns, all in one message) — "
    "never an inline single-reviewer substitute. Review with `gh pr view` / `gh pr diff` only; do NOT `gh pr checkout` "
    "and do NOT approve the PR (shared identity 422s). If the PR is BEHIND master, `gh pr update-branch` first so you "
    "do not report phantom reversions. If a design-concept artifact exists for the anchor "
    "(`curl -s http://localhost:4000/api/design-concepts/issue-<N>`), review Spec against it; otherwise against the "
    "issue's acceptance criteria — and do not FAIL a PR for picking an option the issue itself offers."
)


def qa_orch_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("qa_orch", action, QA_INTENT_RENDERERS)
    move_on = (
        "move on to the next issue in the lane above (never one outside it)."
        if intent.kind == "ReviewLane"
        else "move on to the next needs-qa issue instead."
    )
    return fn(intent, skill) + [
        _QA_REVIEW_RULES,
        "Post the verdict as a PR comment with the `QA-Verdict:` trailer and execute the step-10 routing. If the lane "
        f"head already has a verdict at its current head SHA, {move_on}",
        "Final message: the PR(s) reviewed, the verdict(s) posted (with head SHA), and the routing applied — or a `## Friction Report`.",
    ]


# ---------------------------------------------------------------------------
# dev_orch pre-PR review trial arm (ADR-0046 amendment)
# ---------------------------------------------------------------------------

# Intent kinds whose dispatch opens a PR; a ForwardFix* kind amends an existing one and never gets the trial block.
TRIAL_ELIGIBLE_KINDS = ("Fresh", "ResumeBranch", "ResumeSalvage")
ARM_PROBE_TIMEOUT_SECONDS = 30


def pre_pr_arm(issue: int) -> str | None:
    """The trial arm for one issue, from the arm-only form of the one script that owns the choice.

    Returns the arm string, or None when the probe fails, times out or prints something unparsable
    (logged to stderr; a probe failure never fails the render and never selects the trial block).
    """
    import subprocess

    cmd = ["node", "--experimental-strip-types", "--no-warnings", os.path.join("scripts", "qa", "packet.ts"),
           "--pre-pr", "--issue", str(issue), "--arm-only"]
    try:
        proc = subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, text=True, timeout=ARM_PROBE_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"[render-dispatch] pre-PR arm probe failed for #{issue}: {exc}", file=sys.stderr)
        return None
    if proc.returncode != 0:
        print(f"[render-dispatch] pre-PR arm probe exited {proc.returncode} for #{issue}: {proc.stderr.strip()[:200]}", file=sys.stderr)
        return None
    try:
        arm = json.loads(proc.stdout).get("arm")
    except (ValueError, AttributeError) as exc:
        print(f"[render-dispatch] pre-PR arm probe printed unparsable output for #{issue}: {exc}", file=sys.stderr)
        return None
    if arm not in ("off", "control", "trial"):
        print(f"[render-dispatch] pre-PR arm probe printed an unknown arm {arm!r} for #{issue}", file=sys.stderr)
        return None
    return arm


def dev_orch_is_trial_arm(action: dict) -> bool:
    """True iff this dev_orch dispatch carries the one-blocking-reviewer block."""
    try:
        intent = db.dispatch_intent(action)
    except ValueError as exc:
        print(f"render-dispatch: trial-arm: {exc}", file=sys.stderr)
        return False
    if intent is None or intent.kind not in TRIAL_ELIGIBLE_KINDS:
        return False
    n = _issue_number(getattr(intent, "anchor", None))
    if not n:
        return False
    return pre_pr_arm(int(n)) == "trial"


def dev_orch_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("dev_orch", action, DEV_INTENT_RENDERERS)
    return fn(intent, skill) + [
        DEV_VERIFY_RULES,
        "Final message: the PR number and head SHA (or the commits pushed to the existing PR), the required-check state you observed, or a `## Friction Report` naming a hard blocker.",
    ]


# ---------------------------------------------------------------------------
# dev_target / qa_target: pure functions of the typed Dispatch Intent (issue #5383)
# ---------------------------------------------------------------------------

def _render_target_fresh(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.anchor)
    if n:
        return [f"Work **Target issue #{n}** (anchor `issue-{n}`) — pinned; no other issue."]
    return [
        "Pick ONE `ready-for-agent` Target issue per the skill's own selection (money-critical first when the skill's "
        "ranking ties). Check the open Target PRs first and do not duplicate work already in flight; branch off the "
        "Target's default branch."
    ]


def _render_target_resume(intent, skill: str | None) -> list[str]:
    return [
        f"This is a RESUME pin: Target issue #{_issue_number(intent.anchor)} is `needs-dev-resume` with open PR #{intent.pr} "
        f"on branch `{intent.branch}`. Continue that PR/branch — fix forward on the same branch, never a second PR for the same anchor."
    ]


DEV_TARGET_INTENT_RENDERERS = {
    "TargetFresh": _render_target_fresh,
    "TargetResume": _render_target_resume,
}


def _render_target_review_pr(intent, skill: str | None) -> list[str]:
    return [f"Invoke the `{skill}` skill (via the Skill tool) on Target PR `{intent.pr_ref}` (`pr_ref`) — pinned (issue #4576)."]


def _render_target_review_self_select(intent, skill: str | None) -> list[str]:
    return [f"Invoke the `{skill}` skill (via the Skill tool) unpinned — its own step 1 resolves the PR the current Target build opened."]


QA_TARGET_INTENT_RENDERERS = {
    "TargetReviewPr": _render_target_review_pr,
    "TargetReviewSelfSelect": _render_target_review_self_select,
}


def dev_target_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("dev_target", action, DEV_TARGET_INTENT_RENDERERS)
    return [
        f"Invoke the `{skill}` skill (via the Skill tool; scope: target). **Use delegated mode** (spawn the build child, "
        "then poll it to completion in the FOREGROUND) — inline mode skips anchors touching more than five files.",
        *fn(intent, skill),
        "Open the PR with a body ending `Closes #<N>`, label the issue per the skill's contract, and do NOT merge or "
        "self-approve — Target QA is a separate dispatch. Run the Target's real test suite as its own `package.json` "
        "defines it. If the board state has changed (the issue claimed or closed), report that via ## Friction Report "
        "instead of inventing work.",
        "Final message: the PR opened (number, head SHA, closing ref) or the forward-fix commits pushed — state only what you directly observed.",
    ]


def qa_target_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("qa_target", action, QA_TARGET_INTENT_RENDERERS)
    return [
        *fn(intent, skill),
        "Run the Standards pass, the Spec pass, and the adversarial fold the skill prescribes for the PR's risk class "
        "(money-critical / risk-surface PRs get the full fan-out — never an inline substitute). Read the linked issue's "
        "operator scope notes and verify the PR satisfies them. Post the verdict per the skill (on the linked issue, with "
        "the head SHA named). Do not merge; do not approve; never scrape external sites; never read or grep `.env` files.",
        "Final message: the PR reviewed, the verdict posted (with head SHA) and where, or a `## Friction Report`.",
    ]


def _render_grill(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.anchor)
    return [
        f"Invoke the `{skill}` skill (via the Skill tool) on **issue #{n}** of {ORCH_REPO} "
        f"(anchor `issue-{n}`, scope=orch) and follow it end to end in AFK (non-interactive) "
        "mode: produce the design-concept artifact for that anchor, or the skill's gate-fail handoff if a gap is "
        "genuinely unresolvable.",
        "Grill against `origin/master`, not any stale local branch — verify each premise in the issue against the code on "
        "master before designing around it (premise-check first; if the issue is already fixed or a duplicate of shipped "
        "work, say so and route it per the skill rather than writing a concept). Commit to a recommended position on each "
        "open question; no neutral option matrices.",
        "The artifact must actually PERSIST: after writing it, confirm it is readable back via "
        f"`curl -s http://localhost:4000/api/design-concepts/issue-{n}` (use the skill's `grill-artifact.sh` "
        "write + approve path if its own persistence step did not land it).",
        "Final message: whether the artifact persisted (and its approval status as read back from the API), or the handoff you posted, plus the key decisions.",
    ]


DESIGN_CONCEPT_INTENT_RENDERERS = {"Grill": _render_grill}


def design_concept_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("design_concept_orch", action, DESIGN_CONCEPT_INTENT_RENDERERS)
    return fn(intent, skill)


def _render_wayfinder(intent, skill: str | None) -> list[str]:
    n = _issue_number(intent.ticket)
    out = [
        f"You are the `wayfinder_orch` worker for wayfinder frontier ticket **#{n}** (type `{intent.ticket_type}`).",
        f"Step 0 — CLAIM FIRST (issue #3354): `gh issue edit {n} --repo {ORCH_REPO} --add-assignee @me`. Skipping the claim makes both saturation guards inert.",
    ]
    if intent.ticket_type == "task":
        out.append(f"Then invoke the `hydra-dev` skill on #{n}: implement it in this worktree and open a PR whose body ends `Closes #{n}`. {DEV_VERIFY_RULES}")
    else:
        out.append(f"Then invoke the `hydra-issue-research` skill on #{n}: research the codebase (against `origin/master`) and enrich the ticket's body with the findings; if a findings doc belongs in the repo (`docs/research/`), open a PR for it.")
    out.append(
        "Resolution protocol when done (ADR-0029): (1) post a resolution comment on the ticket summarising findings / PR; "
        "(2) close the ticket once the enrichment or PR has landed (a `task` ticket closes when its PR merges — leave it "
        "open with the PR referenced if the PR is still in CI); (3) append a line to the parent map's `## Decisions so far` "
        "section (the map issue named in the ticket's body; edit via `gh api -X PATCH`) recording what this ticket cleared."
    )
    out.append("Final message: findings headline, PR (if any), and whether the map was updated.")
    return out


WAYFINDER_INTENT_RENDERERS = {
    "WayfinderResearch": _render_wayfinder,
    "WayfinderTask": _render_wayfinder,
}


def wayfinder_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("wayfinder_orch", action, WAYFINDER_INTENT_RENDERERS)
    return fn(intent, skill)


def _render_research_target(intent, skill: str | None) -> list[str]:
    return [
        f"Invoke the `{skill}` skill (via the Skill tool; scope: target). The Target board has zero `ready-for-agent` "
        "issues, so the build lane has nothing to pick up; the goal is a SMALL number of well-scoped, buildable "
        "`ready-for-agent` Target issues that advance the Target's stated vision and priorities.",
        "Before filing anything, check open AND recently closed Target issues and open Target PRs for duplicates. An empty "
        "ready lane with open PRs in flight is not by itself evidence that more issues are needed; prefer filing nothing "
        "over a duplicate or a padding item. Every issue you label `ready-for-agent` must carry concrete acceptance "
        "criteria and a `## Files in scope` section. Never read or grep `.env` files; never scrape sites the Target's "
        "direction docs rule out.",
        "Final message: the issues you filed or updated (numbers + one line each), any direction-doc PR you pushed, and what you deliberately did not file and why.",
    ]


RESEARCH_TARGET_INTENT_RENDERERS = {"TargetResearchDue": _render_research_target}


def research_target_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("research_target", action, RESEARCH_TARGET_INTENT_RENDERERS)
    return fn(intent, skill)


def _render_experiment_target(intent, skill: str | None) -> list[str]:
    if intent.mode == "escalate":
        return [
            f"Invoke the `{skill}` skill (via the Skill tool; scope: target; mode: escalate). Escalate mode runs ONLY "
            "`npx tsx scripts/target/experiment-escalations.ts reconcile` and reports its JSON line: no ledger write, no "
            "Target-side look, no branch, no PR.",
            "Final message: the reconcile JSON line verbatim.",
        ]
    return [
        f"Invoke the `{skill}` skill (via the Skill tool; scope: target; mode: step) and follow it end to end. The Target "
        "reports a loop step is due; its status route names the runbook and the next steps, and the skill defers every "
        "procedural step to that runbook.",
        "Never approve or reject an operator-gated packet, never call a Target operator write-guarded route, never admit anything "
        "the Target gates behind the operator, and never push a diff that overlaps the Target Manifest surface.",
        "Final message: the step taken (ref + one line), the PR opened or updated (if any), and what you deliberately did not do.",
    ]


EXPERIMENT_TARGET_INTENT_RENDERERS = {"TargetExperimentDue": _render_experiment_target}


def experiment_target_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("experiment_target", action, EXPERIMENT_TARGET_INTENT_RENDERERS)
    return fn(intent, skill)


def _render_research_orch(intent, skill: str | None) -> list[str]:
    return [
        f"Invoke the `{skill}` skill (via the Skill tool; scope: orch, repo {ORCH_REPO}) and follow it end to end in this "
        "session. Research against `origin/master`; verify every finding against real current behaviour (code on master, "
        "the live API on http://localhost:4000) before writing it down.",
        "Final message: the issues enriched or filed (numbers + one line each) and the key findings.",
    ]


RESEARCH_ORCH_INTENT_RENDERERS = {"ResearchNeeded": _render_research_orch}


def research_orch_task(action: dict, skill: str | None) -> list[str]:
    intent, fn = _intent_renderer("research_orch", action, RESEARCH_ORCH_INTENT_RENDERERS)
    return fn(intent, skill)


def task_section(slot: str, action: dict, state: dict, skill: str | None) -> list[str]:
    out: list[str] = ["## Task"]

    if slot == "dev_orch":
        out.extend(dev_orch_task(action, skill))

    elif slot == "qa_orch":
        out.extend(qa_orch_task(action, skill))

    elif slot == "design_concept_orch":
        out.extend(design_concept_task(action, skill))

    elif slot == "dev_target":
        out.extend(dev_target_task(action, skill))

    elif slot == "qa_target":
        out.extend(qa_target_task(action, skill))

    elif slot == "wayfinder_orch":
        out.extend(wayfinder_task(action, skill))

    elif slot == "research_target":
        out.extend(research_target_task(action, skill))

    elif slot == "experiment_target":
        out.extend(experiment_target_task(action, skill))

    elif slot == "research_orch":
        out.extend(research_orch_task(action, skill))

    else:
        # Signal classes — the skill's own contract plus the prompt_args it was fired with.
        pa = _signal_args(slot, action)
        args_txt = ", ".join(f"{k}: {json.dumps(v)}" for k, v in pa.items())
        out.append(
            f"Invoke the `{skill}` skill (via the Skill tool"
            + (f"; {args_txt}" if args_txt else "")
            + ") and follow it end to end, in this session."
        )
        if pa.get("apply") is True:
            out.append("`apply: true` — this is a REAL run, not a dry run: file the issues / open the gated PR the skill's caps allow (a dry-run exit that files nothing is a no-op the brain will escalate).")
        if pa.get("review") is True:
            out.append("`review: true` — also run the review-findings pass (`--review`): reconcile first, then extract arms and emit within the review caps (2 check issues, 1 gated PR).")
        if slot in ("sweep_orch", "sweep_target"):
            out.append(
                "Only advance items that can be progressed without operator input, per the skill. Before re-routing any issue "
                "toward dev, check whether an open or merged PR already references it (grep PR bodies for `Closes #N` — match by "
                "closing ref, not by title); an issue with an open PR never goes back to `ready-for-agent`. `ready-for-agent` "
                "requires a `## Files in scope` section on the ISSUE (a label validator reverts it otherwise). `blocked` slices "
                "of wayfinder epics are deliberately label-gated — do not unblock them unless every strict `Blocked by` reference "
                "is closed AND merged. Event-gated issues that keep bouncing \"re-triage forward\" get parked (`blocked`, with the "
                "named event), not re-triaged again. Do not relabel, comment on, or re-route an item a pipeline dispatch is "
                "working right now."
            )
            out.append(LIFECYCLE_LABEL_RULE if slot.endswith("_orch") else LABEL_API_RULE)
        if slot in ("discover_orch", "discover_target"):
            out.append(
                "Dedup before filing: run every candidate through `scripts/ci/issue-dedup.ts` against the shared backfill "
                "baseline as the skill prescribes, and grep CLOSED issues too — do not re-file work that already shipped or was "
                "closed not-planned. Verify each finding against real current behaviour before filing; do not pad the count."
            )
        if slot == "cleanup_orch":
            out.append("Triage with `npx knip` first and close duplicates of already-shipped or closed-not-planned findings before filing; the dashboard `tailwindcss` dependency is a known knip false positive — never re-file it.")
        if slot in ISSUE_PRODUCING_CLASSES:
            out.append(ADMISSION_RULE)
            # Orchestrator slots only: the Target board is outside the lifecycle
            # seam. Sweeps already got the rule above (append exactly once).
            if slot.endswith("_orch") and slot not in ("sweep_orch", "sweep_target"):
                out.append(LIFECYCLE_LABEL_RULE)
        out.append("Final message: each item you filed, changed or routed (numbers, before → after as read back from GitHub) — or state plainly that nothing needed doing and why.")

    return out


# ---------------------------------------------------------------------------
# Prompt assembly
# ---------------------------------------------------------------------------

def render_prompt(slot: str, action: dict, state: dict, blocks: dict[str, str], skill: str | None, notes: str | None) -> str:
    isolation = action.get("isolation") or "worktree"
    parts: list[str] = []
    sentinel = action.get("dispatchSentinel")
    if isinstance(sentinel, str) and sentinel.strip():
        parts.append(sentinel.strip())

    if isolation == "self":
        parts.append(blocks["self_guard"])
        cid = cycle_id(action, state)
        line = f"Use CYCLE_ID=`{cid}` for the Target worktree id"
        if slot == "qa_target":
            # Issue #5383: the PR head travels in the TargetReviewPr intent, not the Turn Snapshot.
            intent, _fn = _intent_renderer(slot, action, QA_TARGET_INTENT_RENDERERS)
            head = getattr(intent, "head", None)
            if getattr(intent, "pr_ref", None) and head:
                line += f" and set `TARGET_WT_BASE=origin/{head}` (the PR head)"
        parts.append(line + ". NEVER symlink node_modules into the Target worktree.")
    else:
        parts.append(blocks["default_guard"])

    if slot == "dev_orch":
        parts.append(blocks["never_dev_orch_trial"] if dev_orch_is_trial_arm(action) else blocks["never_dev_orch"])
    elif slot == "dev_target":
        parts.append(blocks["never_dev_target"])
    elif slot == "qa_orch":
        parts.append(blocks["never_qa_orch"])
    else:
        parts.append(GENERIC_UNATTENDED_BLOCK)

    parts.extend(task_section(slot, action, state, skill))
    target_id = action.get("targetId")
    if taxonomy.is_target_id(target_id):
        parts.append(f"Target: `{target_id}` — this dispatch is charged to that Target; pass `--target {target_id}` to every Target-scoped command.")
    if notes and notes.strip():
        parts.append("Notes from the dispatcher:\n" + notes.strip())
    return "\n\n".join(parts) + "\n"


def describe(slot: str, action: dict, skill: str | None) -> str:
    pa = _signal_args(slot, action)
    tail = ""
    intent_pr_ref = None
    intent_ticket = None
    try:
        pinned = db.dispatch_anchor(action)
        parsed = db.dispatch_intent(action)
        intent_pr_ref = getattr(parsed, "pr_ref", None)
        intent_ticket = getattr(parsed, "ticket", None)
    except ValueError as exc:
        pinned = None  # an unknown intent kind is the renderer's RenderError, not describe's
        print(f"render-dispatch: describe: {exc}", file=sys.stderr)
    pr_ref = intent_pr_ref or pa.get("pr_ref")
    if _issue_number(pinned):
        tail = f" on #{_issue_number(pinned)}"
    elif pr_ref:
        tail = f" on PR {str(pr_ref).rstrip('/').rsplit('/', 1)[-1]}"
    elif _issue_number(intent_ticket):
        tail = f" on ticket #{_issue_number(intent_ticket)}"
    elif pa.get("scope"):
        tail = f" ({pa.get('scope')})"
    return f"{slot}: {skill}{tail}"


def render(slot: str, action: dict, state: dict, playbook: str, fragment: str, notes: str | None = None) -> dict:
    blocks = preamble_blocks(playbook, fragment)
    table = model_column()
    skill = effective_skill(action)
    model, source = resolve_model(slot, action, table)
    isolation = action.get("isolation") or "worktree"
    return {
        "slot": slot,
        "skill": skill,
        "model": model,
        "model_source": source,
        "isolation": "worktree" if isolation == "worktree" else None,
        "run_in_background": True,
        "description": describe(slot, action, skill),
        **({"target": action["targetId"]} if isinstance(action.get("targetId"), str) and action.get("targetId") else {}),
        "prompt": render_prompt(slot, action, state, blocks, skill, notes),
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

USAGE = "usage: render-dispatch.py <slot> [--notes-file <md> | --notes -] [--prompt-only]"


def main(argv: list[str]) -> int:
    args = argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(USAGE, file=sys.stderr)
        return 2
    slot = args[0]
    notes: str | None = None
    prompt_only = False
    i = 1
    while i < len(args):
        a = args[i]
        if a == "--prompt-only":
            prompt_only = True
        elif a == "--notes-file" and i + 1 < len(args):
            i += 1
            try:
                notes = _read(args[i])
            except OSError as exc:
                print(f"[render-dispatch] cannot read notes file: {exc}", file=sys.stderr)
                return 2
        elif a == "--notes" and i + 1 < len(args) and args[i + 1] == "-":
            i += 1
            notes = sys.stdin.read()
        else:
            print(USAGE, file=sys.stderr)
            return 2
        i += 1

    try:
        try:
            state = run_ledger.load(STATE_PATH, fill_defaults=False)
        except run_ledger.LedgerTypeError as exc:
            # A wrong-typed declared field must not stop a dispatch render: read leniently.
            state = run_ledger.read_prior(STATE_PATH)
            if not isinstance(state, dict):
                raise
            print(f"[render-dispatch] state failed type validation ({exc}); rendering leniently", file=sys.stderr)
        plan = _load_json(PLAN_PATH)
    except (OSError, ValueError, run_ledger.LedgerTypeError) as exc:
        print(f"[render-dispatch] cannot read state/plan: {exc}", file=sys.stderr)
        return 2
    try:
        action = find_dispatch(plan, slot)
    except LookupError as exc:
        print(f"[render-dispatch] {exc}", file=sys.stderr)
        return 1
    if action is None:
        print(f"[render-dispatch] plan {PLAN_PATH} has no dispatch action for slot {slot!r}", file=sys.stderr)
        return 1
    try:
        playbook = _read(PLAYBOOK_PATH)
        fragment = _read(SELF_ISOLATION_FRAGMENT_PATH)
        result = render(taxonomy.slot_class(slot), action, state, playbook, fragment, notes)
    except (OSError, RenderError) as exc:
        print(f"[render-dispatch] {exc}", file=sys.stderr)
        return 2
    if prompt_only:
        sys.stdout.write(result["prompt"])
    else:
        print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
