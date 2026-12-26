---
name: hydra-next
description: Recommend the one action the operator should take next for the most impact across Hydra and its Targets, with evidence and the exact command. Read-only; it hands off to the skill that does the work.
when_to_use: "When the operator asks 'what should I do next', 'what's next', 'what matters most', 'where should I spend my time' or 'what is holding Hydra back'. Not for walking a queue item by item (/hydra-review) or recapping activity (/hydra-digest)."
allowed_tools_claude: Read(*) Glob(*) Grep(*) Bash(*)
arguments: [focus]
---

# Hydra Next

Answer one question: **what should the operator do next, and why that before anything else?**

**Read-only.** Never relabel, comment, merge, dispatch or edit. The output names the action; the operator starts it.

`$focus` (optional) narrows the answer to one Target id, to `orchestrator`, or to the time the operator has ("ten minutes"). Say in the answer that it was narrowed.

## 1. Collect

```bash
cd ~/hydra && npx tsx scripts/ops-collect.ts --collectors attention,parked,allocation,outcomes,target-boards,board,scheduler,alerts || echo "ops-collect unavailable"
```

One JSON document, one result per collector; field meanings: `npx tsx scripts/ops-collect.ts --help`. A failed result is unknown, never empty or healthy, and so is anything a successful result marks unreadable, failed, truncated or null. The same goes for every `gh` read below that exits non-zero. Retry an unknown once, then carry it to the answer's **Not checked** line. `ops-collect unavailable` means the CLI crashed: report its error and stop, because a recommendation without data is a guess.

The boards carry only a few sample issues per label. When a label that matters has more, list them with `gh issue list`.

Then read the direction of each active Target, on its repo's default branch, plus `config/orchestrator/vision.md` for the Orchestrator:

```bash
gh api "repos/<owner/name>/contents/.hydra/direction/priorities.md" -H "Accept: application/vnd.github.raw"
```

A dated Operator ruling outranks any label or issue title; the newest one wins, whether it is in a direction document or an issue comment.

## 2. Find the constraint

Do not score items, and do not take the first attention row: the feed's order is a drain order, not an impact ranking. Ask these in order and stop at the first that yields an action you cannot disprove below:

1. **Broken or unsafe.** Is the machine stopped, or is an alert reporting live harm?
2. **A whole line stalled on the operator.** Does the Orchestrator or a Target have nothing to build because of a decision only the operator can make? An allocation line using far less than its set share is the symptom; the direction document and the waiting issues name the cause.
3. **The decision that frees the most.** Which waiting item, once answered, unblocks the most work toward a declared Outcome or the current priorities? Follow the blocker chain to its root and recommend the root.
4. **Cheap finished work.** Is something complete and only waiting to land?
5. **Lost signal.** Is the parked lane at its cap, so that new findings are dropped?

A single parked idea can also be the decision that frees the most, whatever the lane's size.

Rows with one cause are one action: several issues waiting on the same decision count once.

## 3. Try to disprove it

Open each candidate, including runners-up, before naming it:

```bash
gh issue view <number> --repo <owner/name> --json title,state,labels,body,comments
```

For a pull request use `gh pr view`, and open its closing issue too: the state label and the QA verdict live there, and a green pull request can still be waiting on a fix. A candidate you could not open is not recommended. Drop the candidate, and return to the questions above, when any of these holds:

- **Already decided.** The operator has ruled in a comment or a direction document and only the label is stale. The decision is not the action; clearing the stale label is at most a runner-up.
- **Hydra has it.** Its labels or latest comments show an autopilot lane owns the next move. `docs/agents/triage-labels.md` says which labels those are.
- **Not actionable yet.** It waits on a date or on an open blocker, including one that is only described in its comments.

What only the operator can do is the closed escalation list in `docs/adr/0005-operator-escalation-is-narrow.md`, plus any issue in a human-hold state (the triage-labels document defines them) and the pull requests the attention feed admits.

## 4. Answer

```
## Next: <action, as an imperative>

**Why this first:** <the constraint, with the numbers or issue that show it>
**Unblocks:** <what moves once it is done>
**Effort:** <quick / a sitting / multi-session>
**Run:** <the exact command or skill>

**Then:** <up to two runners-up, one line each with their command>
**Already moving:** <the most important work Hydra is handling without you, when you might otherwise pick it up>
**Not checked:** <each failed or unreadable source; omit when none>
```

- Link every issue and pull request.
- State what you verified as fact and what you infer as inference.
- When every candidate is dropped, the heading is `## Next: nothing needs you`, followed by **Already moving** and **Not checked** only. Never invent an action to fill the slot. With a source on the **Not checked** line the heading is `## Next: nothing found`, because an unread source may hold the action.
- For a vision choice, give the options and any research lean; the choice stays the operator's.
- For **Run**, this table outranks the command on an attention row:

| The action is | Hand off to |
|---------------|-------------|
| Landing or unsticking pull requests and waiting issues | `/hydra-review` |
| Parked ideas, including a ruling on one | `/hydra-hitl-grill` |
| Charting a direction too big for one session | `/hydra-wayfinder` |
| Choosing what to build after a Target | `/hydra-prospect` |
| Bringing up a chosen Target | `/hydra-target-onboard` |
| Diagnosing a broken service | `/hydra-doctor` |
| Answering an Orchestrator `needs-info` issue | the issue itself, answered in a comment, then the board's relabel route (`src/api/autopilot-board.ts`) back to `needs-triage` |
| A ruling on any other issue | the issue itself, answered in a comment, then `/hydra-review` to clear its label: a comment alone releases nothing |

The relabel route writes to the Orchestrator's board only, so never give it a Target's issue number. A Target issue held on `needs-info` has no scripted exit (`src/target/board-move.ts` owns the legal moves): recommend the comment, and say the label still holds the issue.
