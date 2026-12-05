"""decide_selectors.experiment — the experiment_target pipeline-slot selector (issue #5829).

Layer 2 of 3 of the decision brain. Imports the standard library and
decide_base only — never `decide`, never another decide_selectors module.
decide.py binds the handler below by name into `_SLOT_SELECTORS`.

ADR-0013: this module names no Target domain concept and holds no budget
number. The Turn Snapshot folds the Target's loop-status route into exactly two
signals (src/autopilot/turn-snapshot/target-experiment.ts): `experiment_target_due`
(a loop step is worth dispatching; already false when the Target reports the loop
paused, when it lists no next step, when a status read failed, and while the
class's own PR is pending) and `experiment_target_escalation_drift` (the Target's
reported escalations and the open escalation issues disagree).

A third signal, `experiment_target_operator_paused` (issue #5936), is the
operator's pause for this class: while set, the slot dispatches nothing.
"""

from __future__ import annotations

from decide_base import (
    TargetExperimentDue,
    _signal_present,
    make_dispatch,
)


def _select_slot_experiment_target(
    cls: str,
    state: dict,
    candidates: dict | None,
    events: list[dict],
    best: dict | None,
    best_score: float,
    now: int,
) -> dict | None:
    """`experiment_target` pipeline-slot selector (provenance: #5829)."""
    # The operator pause (#5936) beats every other signal, in both modes.
    if _signal_present(state, events, "experiment_target_operator_paused"):
        return None
    # A loop step outranks an escalation reconcile; the step skill reconciles first.
    if _signal_present(state, events, "experiment_target_due"):
        return make_dispatch(
            cls,
            "hydra-target-experiment",
            intent=TargetExperimentDue(mode="step"),
            reason="the Target reports an experiment-loop step due",
        )
    # Paused (or nothing due): the only thing the slot may do is reconcile escalations.
    if _signal_present(state, events, "experiment_target_escalation_drift"):
        return make_dispatch(
            cls,
            "hydra-target-experiment",
            intent=TargetExperimentDue(mode="escalate"),
            reason="experiment-loop escalation issues have drifted from the Target's report",
        )
    return None
