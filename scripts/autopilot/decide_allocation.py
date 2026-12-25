"""decide_allocation.py -- the global concurrency cap and cross-line order (ADR-0048 D5, #6068).

PURE: stdlib only. No I/O, no state reads beyond the arguments.
Malformed allocation input never raises; it reads as UNUSABLE and the caller applies
no cap, no order and no mothball gate (fail open).

What lives here, and nothing else:

  * `read_allocation`   -- the Turn Snapshot's `allocation` field as a typed view.
  * `line_of`           -- which Allocation line a dispatch class is charged to.
  * `is_mothballed`     -- whether an Allocation line receives nothing.
  * `free_slots`        -- the dispatch slots the global cap leaves free this turn.
  * `arbitrate`         -- which proposals get the free slots, and in what order.
  * `slot_wait_step`    -- the open/close bookkeeping of one line's slot-wait.
  * `active_lines`      -- the lines the per-turn active-line record names.

decide.py owns the probe-and-replay that feeds these; this module
owns the arithmetic, so it is table-testable on its own.
"""

from __future__ import annotations

import math
from typing import Iterable, Mapping, NamedTuple

ORCHESTRATOR_LINE = "orchestrator"


class LineState(NamedTuple):
    line: str
    set_share: int
    normalized_deficit: float
    in_flight: int


class Allocation(NamedTuple):
    """`usable` False means `reason` says why and every other field is a neutral default."""

    usable: bool
    reason: str
    metered: bool
    unmetered_reason: str | None
    cap: int | None
    lines: Mapping[str, LineState]


def _unusable(reason: str) -> Allocation:
    return Allocation(False, reason, False, None, None, {})


def _finite(value) -> float | None:
    """`value` as a finite float, or None for a bool, non-number, NaN/inf or an int too big for a float."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        out = float(value)
    except OverflowError:  # intentional: an int beyond float range is malformed input, reported as None
        return None
    return out if math.isfinite(out) else None


def _count(value) -> int | None:
    """`value` as a non-negative int, or None for anything else (a float or an int too big for one included)."""
    return value if isinstance(value, int) and _finite(value) is not None and value >= 0 else None


def _read_line(entry) -> LineState | None:
    """One `lines[]` entry, or None when it or any field the arbiter reads is missing or malformed.

    Strict on purpose: a defaulted share would mothball a funded Target, and a
    defaulted in-flight count would hide a full cap."""
    if not isinstance(entry, dict) or not isinstance(entry.get("line"), str):
        return None
    share = _count(entry.get("setShare"))
    deficit = _finite(entry.get("normalizedDeficit"))
    in_flight = _count(entry.get("inFlight"))
    if share is None or share > 100 or deficit is None or in_flight is None:
        return None
    return LineState(entry["line"], share, deficit, in_flight)


def read_allocation(field) -> Allocation | None:
    """The Turn Snapshot's `allocation` field as an `Allocation`.

    None when the snapshot carries no `allocation` key (the inert legacy fallback).
    An `ok:false` field, an invalid allocation file (`concurrencyCap` null) or any
    malformed value is an UNUSABLE `Allocation` carrying the reason."""
    if field is None:
        return None
    if not isinstance(field, dict):
        return _unusable("malformed")
    reason = field.get("reason")
    if field.get("ok") is False:
        return _unusable(reason if isinstance(reason, str) and reason else "degraded")
    value = field.get("value")
    if field.get("ok") is not True or not isinstance(value, dict):
        return _unusable("malformed")
    metered, unmetered_reason = value.get("metered"), value.get("unmeteredReason")
    if not isinstance(metered, bool) or not (unmetered_reason is None or isinstance(unmetered_reason, str)):
        return _unusable("malformed")
    if value.get("concurrencyCap", "") is None:
        return _unusable(unmetered_reason or "allocation-invalid")
    cap = _count(value.get("concurrencyCap"))
    raw_lines = value.get("lines")
    if not cap or not isinstance(raw_lines, list):
        return _unusable("malformed")
    lines: dict[str, LineState] = {}
    for entry in raw_lines:
        state = _read_line(entry)
        if state is None or state.line in lines:
            return _unusable("malformed")
        lines[state.line] = state
    return Allocation(True, "", metered, unmetered_reason, cap, lines)


def line_of(cls: str, target_id: str | None, rows: Iterable[dict]) -> str:
    """The Allocation line a dispatch of `cls` is charged to: a `_target` class is its
    lane's Target id, every other class is the orchestrator line."""
    scope = next((r["scope"] for r in rows if r["name"] == cls), "orch")
    if scope == "target" and target_id:
        return target_id
    return ORCHESTRATOR_LINE


def _line_state(alloc: Allocation, line: str) -> LineState:
    """The line's entry, or a neutral one (no share, no deficit, nothing in flight) when it is absent."""
    return alloc.lines.get(line, LineState(line, 0, 0.0, 0))


def is_mothballed(alloc: Allocation, line: str) -> bool:
    """A Target line at 0% or absent from the allocation file receives nothing: it is
    refused, and ranks after every other line. The orchestrator line is never
    mothballed (its schema minimum is above 0), and an UNUSABLE allocation
    mothballs nothing."""
    if not alloc.usable or line == ORCHESTRATOR_LINE:
        return False
    return _line_state(alloc, line).set_share <= 0


def free_slots(
    alloc: Allocation,
    *,
    plan_reaped_in_flight: int,
    occupied_pipeline_slots: int,
    carried_pipeline_slots: int,
    plan_redispatched: int,
) -> tuple[int, int | None]:
    """`(in_flight_now, free)` under the global cap.

    The live-run part is the larger of the snapshot's root-dispatch count (minus the
    non-overhead reaps already in this Plan, whose slots refill this turn) and the
    live-run occupied non-overhead pipeline slots this Plan does not reap. Added
    after that max: the unreaped pipeline slots carried over from an ended run (the
    snapshot sum never counted them) and the non-overhead escalation and
    instant-death re-dispatches already in this Plan.

    An UNUSABLE allocation has no cap: `(0, None)`, where `None` free means "no cap"."""
    if not alloc.usable:
        return 0, None
    snapshot_in_flight = sum(s.in_flight for s in alloc.lines.values())
    base = max(snapshot_in_flight - max(0, plan_reaped_in_flight), max(0, occupied_pipeline_slots))
    in_flight_now = base + max(0, carried_pipeline_slots) + max(0, plan_redispatched)
    return in_flight_now, max(0, (alloc.cap or 0) - in_flight_now)


class Proposal(NamedTuple):
    """One candidate dispatch, in master's emission order. `key` is its slot key."""

    key: str
    line: str
    overhead: bool = False  # Allocation overhead: never capped, never ordered (INV-4)


class Arbitration(NamedTuple):
    admitted: tuple[str, ...]  # slot keys, in admission order
    held: tuple[str, ...]  # slot keys, in emission order
    line_order: tuple[str, ...]  # distinct lines: admission order, then held lines (by rank when metered, else emission order)
    marker: str | None  # the one plan.reasons marker this turn owes; None only when metered


def _marker(alloc: Allocation) -> str | None:
    if not alloc.usable:
        return f"allocation-unusable:{alloc.reason}"
    if not alloc.metered:
        return f"allocation-unmetered:{alloc.unmetered_reason or 'unknown'}"
    return None


def arbitrate(alloc: Allocation, proposals: list[Proposal], free: int | None) -> Arbitration:
    """Admit the first `free` proposals by line order; hold the rest.

    Metered: stable-sort by the line's normalized deficit, largest first (equal
    deficits and one line's own proposals keep emission order). Unmetered: greedy
    weighted round-robin -- each free slot goes to the proposal whose line has the
    lowest (in-flight + admitted this turn) / set share, ties by emission order.
    A share is a target, never a ceiling: nothing here holds a proposal unless there
    are more proposals than free slots.

    Overhead proposals are admitted first, in emission order, outside the free slots
    and the line order. An UNUSABLE allocation (or a `None` free) applies no cap and
    no order: every proposal is admitted in emission order. The marker depends on the
    allocation alone, so a turn with nothing to order still says why it is degraded."""
    marker = _marker(alloc)
    if not alloc.usable or free is None:
        return Arbitration(tuple(p.key for p in proposals), (), (), marker)
    overhead_keys = tuple(p.key for p in proposals if p.overhead)
    proposals = [p for p in proposals if not p.overhead]
    if not proposals:
        return Arbitration(overhead_keys, (), (), marker)
    free = max(0, free)
    if alloc.metered:
        ranked = sorted(
            range(len(proposals)),
            key=lambda i: _metered_rank(alloc, proposals[i].line),
        )
        chosen = ranked[:free]
        unchosen = ranked[free:]
    else:
        taken: dict[str, int] = {}
        remaining = list(range(len(proposals)))
        chosen = []
        for _ in range(min(free, len(proposals))):
            best = min(
                remaining,
                key=lambda i: (_round_robin_cost(alloc, proposals[i].line, taken), i),
            )
            remaining.remove(best)
            chosen.append(best)
            line = proposals[best].line
            taken[line] = taken.get(line, 0) + 1
        unchosen = remaining
    admitted_set = set(chosen)
    line_order: list[str] = []
    for i in chosen + unchosen:
        if proposals[i].line not in line_order:
            line_order.append(proposals[i].line)
    return Arbitration(
        overhead_keys + tuple(proposals[i].key for i in chosen),
        tuple(p.key for i, p in enumerate(proposals) if i not in admitted_set),
        tuple(line_order),
        marker,
    )


def _metered_rank(alloc: Allocation, line: str) -> tuple[bool, float]:
    if is_mothballed(alloc, line):
        return (True, 0.0)
    return (False, -_line_state(alloc, line).normalized_deficit)


def _round_robin_cost(alloc: Allocation, line: str, taken: Mapping[str, int]) -> float:
    if is_mothballed(alloc, line):
        return math.inf
    state = _line_state(alloc, line)
    # Only an orchestrator line missing from the file, or at 0%, gets here without a
    # share; the smallest one keeps it served without letting it crowd out funded lines.
    return (state.in_flight + taken.get(line, 0)) / max(1, state.set_share)


def slot_wait_step(
    open_waits: Mapping[str, object] | None,
    now_s: int,
    proposals: list[Proposal],
    admitted: Iterable[str],
) -> tuple[dict[str, int], list[dict]]:
    """One engaged turn of slot-wait bookkeeping (ADR-0048 D6).

    Per line: a wait OPENS at `now_s` (epoch seconds) when the line has proposals, all held by the cap
    and none admitted, and no wait is open; it CLOSES with one sample
    `{line, waitMs}` when the line has an admitted proposal; it is DROPPED, with no
    sample, when the line has no proposal. Returns `(new_open_waits, samples)`.

    Overhead proposals are ignored: the cap never holds them, so admitting one does
    not serve the line's waiting work. A non-finite `now_s` cannot time anything:
    no wait opens and no sample is taken, and a line still held keeps its wait."""
    now = _finite(now_s)
    admitted_keys = set(admitted)
    by_line: dict[str, list[bool]] = {}
    for p in proposals:
        if not p.overhead:
            by_line.setdefault(p.line, []).append(p.key in admitted_keys)
    carried: dict[str, int] = {}
    if isinstance(open_waits, Mapping):
        for line, first in open_waits.items():
            first_s = _finite(first)
            if isinstance(line, str) and first_s is not None and first_s >= 0:
                carried[line] = int(first_s)
    new_open: dict[str, int] = {}
    samples: list[dict] = []
    for line, flags in by_line.items():
        if any(flags):
            if line in carried and now is not None:
                samples.append({"line": line, "waitMs": max(0, int(now) - carried[line]) * 1000})
        elif line in carried:
            new_open[line] = carried[line]
        elif now is not None:
            new_open[line] = int(now)
    return new_open, samples


def active_lines(alloc: Allocation, proposals: list[Proposal], dispatched: Iterable[str]) -> list[str]:
    """The lines active this turn (ADR-0048 D5): in-flight work, a non-overhead proposal
    (served or held), or one of the `dispatched` lines this Plan dispatches for. Allocation
    order, then first appearance. The server drops the ineligible ones (paused, 0%,
    onboarding) when it computes shares; this list does not."""
    lines = [s.line for s in alloc.lines.values() if s.in_flight > 0]
    lines += [p.line for p in proposals if not p.overhead]
    lines += list(dispatched)
    named = dict.fromkeys(lines)
    return [line for line in alloc.lines if line in named] + [line for line in named if line not in alloc.lines]
