"""admission.py -- ONE dispatch-admission verdict (epic #5476, issue #5478).

Answers "may this class dispatch now, and if not, which gate refused" for the
gates the pipeline and signal emitters share. PURE: every input is an
argument -- no module globals, no state lookups, no I/O -- so the verdict is a
table-testable function and each emitter keeps owning the reason text and the
`dispatch_decision` event it writes for a given gate code.

Gate order (the first failing gate is the verdict):
  usage hard stop, usage shed, Target paused, line mothballed, slot busy,
  scope excluded, burned, orch-realm share, global concurrency cap.

Emitter-specific gates (cooldown, Target WIP, qa_target hold, wire_or_retire
risk, zero-yield, selectors, stagger, skip-sets) are NOT here; they stay in
their emitter. assert_invariants.py deliberately does NOT import this module
(it is the independent check on the plan this module helps build).

Stdlib + the taxonomy leaf only. Imports neither `decide` nor `decide_base`.
"""

from __future__ import annotations

import os
import sys
from typing import Callable, Collection, Iterable, Mapping, NamedTuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import taxonomy  # noqa: E402

GATE_USAGE_DISPATCH_BLOCKED = "usage_dispatch_blocked"
GATE_USAGE_SHED = "usage_shed"
GATE_TARGET_PAUSED = "target_paused"
GATE_LINE_MOTHBALLED = "line_mothballed"
GATE_SLOT_BUSY = "slot_busy"
GATE_SCOPE_EXCLUDED = "scope_excluded"
GATE_BURNED = "burned"
GATE_ORCH_REALM_SHARE_EXCEEDED = "orch_realm_share_exceeded"
GATE_CONCURRENCY_CAP = "concurrency_cap"

# The closed set, in evaluation order.
GATE_ORDER = (
    GATE_USAGE_DISPATCH_BLOCKED,
    GATE_USAGE_SHED,
    GATE_TARGET_PAUSED,
    GATE_LINE_MOTHBALLED,
    GATE_SLOT_BUSY,
    GATE_SCOPE_EXCLUDED,
    GATE_BURNED,
    GATE_ORCH_REALM_SHARE_EXCEEDED,
    GATE_CONCURRENCY_CAP,
)


class Verdict(NamedTuple):
    """`gate` is None when admitted, else one code from GATE_ORDER."""

    admitted: bool
    gate: str | None


ADMITTED = Verdict(True, None)


def admit(
    cls: str,
    *,
    dispatch_blocked: bool,
    shed_classes: Collection[str],
    slots: Mapping[str, object],
    freed_slots: Collection[str],
    scope: str,
    burned_classes: Collection[str],
    orch_share_exceeded: bool | Callable[[], bool],
    rows: Iterable[dict],
    target_paused: bool = False,
    line_mothballed: bool = False,
    concurrency_capped: bool = False,
) -> Verdict:
    """Return ADMITTED, or a refusal carrying the first failing gate code.

    `slots` maps class -> occupant (None / absent == free). A class whose slot
    is occupied is refused unless it is in `freed_slots` (slots the plan is
    already freeing). `rows` is the loaded taxonomy (scope source for both the
    scope mask and the orch-only share gate). `orch_share_exceeded` is the
    orch-realm weekly-share verdict (a bool, or a zero-arg callable evaluated
    lazily -- only for an orch-scope class that passed every earlier gate); it
    applies only to classes whose taxonomy scope is `orch`. `target_paused` is
    the Target pause of the named Target this dispatch would serve (ADR-0048 D1,
    #6067 INV-15): a drain, so it refuses a new dispatch and leaves in-flight
    slots alone. The caller supplies it: decide's per-Target lanes feed it for every `_target`
    class on a named fleet; it defaults to False for the unnamed legacy lane and
    every `_orch` class. `line_mothballed` (the class's Allocation line receives
    nothing) and `concurrency_capped` (the global cap binds and this dispatch was
    not admitted) are decide's allocation verdicts (ADR-0048 D5, #6068). The cap
    is the LAST gate, so a class refused for its own reason keeps that reason.
    """
    rows = list(rows)
    if dispatch_blocked:
        return Verdict(False, GATE_USAGE_DISPATCH_BLOCKED)
    if cls in shed_classes:
        return Verdict(False, GATE_USAGE_SHED)
    if target_paused:
        return Verdict(False, GATE_TARGET_PAUSED)
    if line_mothballed:
        return Verdict(False, GATE_LINE_MOTHBALLED)
    if slots.get(cls) is not None and cls not in freed_slots:
        return Verdict(False, GATE_SLOT_BUSY)
    if taxonomy.scope_excluded(scope, cls, rows):
        return Verdict(False, GATE_SCOPE_EXCLUDED)
    if cls in burned_classes:
        return Verdict(False, GATE_BURNED)
    if any(r["name"] == cls and r["scope"] == "orch" for r in rows) and (
        orch_share_exceeded() if callable(orch_share_exceeded) else orch_share_exceeded
    ):
        return Verdict(False, GATE_ORCH_REALM_SHARE_EXCEEDED)
    if concurrency_capped:
        return Verdict(False, GATE_CONCURRENCY_CAP)
    return ADMITTED
