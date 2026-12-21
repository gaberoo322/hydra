"""decide_lanes.py -- per-Target decision lanes for decide.py (ADR-0048 D1, #6067).

A `_target` class runs once per Target id named in the Turn Snapshot's `targets`
map. Each run sees ONE Target's facts and ONE Target's run-ledger state, handed
to the unchanged selectors as a projected copy of `state` (a `Lane`): the
selectors are never forked per Target (INV-4). When the snapshot carries no
`targets` key (the plan-parity corpus, the marker document) the only lane is the
UNNAMED LEGACY LANE, whose state IS the real state (no copy, no key change), so
its Plan is byte-identical to master (INV-3, the expand fallback).

What a named lane projects, by home:

  * `turn_snapshot.signals` -- the Target's own `targets[<id>].signals` replace the
    flat Target signals; a Target signal the entry lacks is REMOVED so the flat
    value never leaks (INV-4). `TARGET_SIGNAL_KEYS` mirrors
    src/schemas/turn-snapshot.ts (drift-tested).
  * `turn_snapshot.blobs.target_risk_surface` -- that Target's own risk surface.
  * class-keyed maps (`signal_last_fired`, `zero_yield_backoff`,
    `last_dispatch_by_class`) and `slots`, `burned_classes` -- keyed by slot key
    in the real state, bare class in the lane (INV-5).
  * the Target item-stamp maps -- flat `<targetId>#<issue>` keys in the real
    state, bare issue-number keys in the lane (INV-5).
  * `dev_target_resume_inflight` -- one record per Target id in the real state.

`Lane.commit()` writes ONLY what the rule changed back to the real state, so one
Target's lane never reads or rewrites another Target's keys (INV-6). A bare-keyed
OCCUPIED `_target` slot is unattributed and counts busy on every Target (INV-7).

Stdlib + taxonomy + turn_snapshot + decide_base only. Pure: no I/O.
"""

from __future__ import annotations

import copy
import os
import sys
from typing import Iterable, Iterator

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import taxonomy  # noqa: E402
import turn_snapshot as ts  # noqa: E402
from decide_base import _normalize_target_fleet  # noqa: E402

# The per-Target signal names, mirroring `TARGET_SIGNAL_KEYS` in
# src/schemas/turn-snapshot.ts (test/decide-multi-target-slots.test.mts pins the
# two lists equal). Python cannot import the TS list.
TARGET_SIGNAL_KEYS = (
    "target_board_work_available",
    "target_board_research_due",
    "target_wip_saturated",
    "target_ready_issue_numbers",
    "target_open_pr_numbers",
    "needs_qa_target",
    "target_needs_qa_pr_ref",
    "target_needs_qa_pr_head",
    "target_dev_resume_pick",
    "needs_triage_target",
    "target_needs_triage_items",
    "target_stale_in_progress_items",
    "target_blocked_items",
    "target_backfill_idle",
    "target_cleanup_board_saturated",
    "wire_or_retire_target_available",
    "design_qa_target_due",
    "design_qa_target_saturated",
    "experiment_target_due",
    "experiment_target_escalation_drift",
    "experiment_target_operator_paused",
)

# Class-keyed maps whose `_target` entries are keyed by slot key in the real state.
CLASS_KEYED_FIELDS = ("signal_last_fired", "zero_yield_backoff", "last_dispatch_by_class")
# The flat str->epoch Target item-stamp maps: keys are `<targetId>#<issue>` on a named fleet.
ITEM_STAMP_FIELDS = ("target_triage_item_stamps", "target_stale_item_stamps", "target_blocked_item_stamps")
ITEM_STAMP_SEPARATOR = "#"
_RESUME_FIELD = "dev_target_resume_inflight"


def target_classes(rows: Iterable[dict]) -> frozenset[str]:
    """The classes whose taxonomy scope is `target` -- the ones that run per Target."""
    return frozenset(r["name"] for r in rows if r.get("scope") == "target")


def named_fleet(state: dict) -> bool:
    """True iff the Turn Snapshot carries a `targets` map (even an empty one)."""
    return ts.targets(state) is not None


def _class_view(real, target_id: str, tcls: frozenset[str]) -> dict:
    """Bare-class view of a slot-key-keyed map for `target_id`.

    A `_target` entry of ANOTHER Target, or a bare-keyed one (unattributed), is not
    this lane's; a non-`_target` key passes through untouched."""
    view: dict = {}
    if not isinstance(real, dict):
        return view
    for key, value in real.items():
        cls, tid = taxonomy.split_slot_key(key) if isinstance(key, str) else (key, None)
        if cls in tcls:
            if tid == target_id:
                view[cls] = value
        else:
            view[key] = value
    return view


def _slots_view(real, target_id: str, tcls: frozenset[str]) -> dict:
    """`_class_view` of `slots` plus INV-7: an occupied bare `_target` slot is
    unattributed, so it reads busy for every Target until reaped or aged out."""
    view = _class_view(real, target_id, tcls)
    if isinstance(real, dict):
        for cls in tcls:
            if view.get(cls) is None and real.get(cls) is not None:
                view[cls] = real[cls]
    return view


def burned_view(burned, target_id: str | None, tcls: frozenset[str]) -> list:
    """Bare-class view of `burned_classes` for one Target. A bare `_target` entry is
    unattributed and fails closed (burned for every Target)."""
    out: list = []
    for entry in burned if isinstance(burned, list) else []:
        cls, tid = taxonomy.split_slot_key(entry) if isinstance(entry, str) else (entry, None)
        if cls in tcls and tid is not None and tid != target_id:
            continue
        out.append(cls if cls in tcls else entry)
    return out


def _stamps_view(real, target_id: str) -> dict:
    prefix = f"{target_id}{ITEM_STAMP_SEPARATOR}"
    if not isinstance(real, dict):
        return {}
    return {k[len(prefix):]: v for k, v in real.items() if isinstance(k, str) and k.startswith(prefix)}


def _resume_view(real, target_id: str):
    """This Target's `dev_target_resume_inflight` record, or {} -- a legacy bare
    record (`token` is a string) is unattributed and inert on a named fleet."""
    rec = real.get(target_id) if isinstance(real, dict) else None
    return rec if isinstance(rec, dict) else {}


class Lane:
    """One decision lane: `state` is what the rule reads and mutates; `commit()`
    writes the rule's changes back to the real state."""

    def __init__(self, real: dict, target_id: str | None = None, entry: dict | None = None,
                 raw_entry: dict | None = None, tcls: frozenset[str] = frozenset()) -> None:
        self.real = real
        self.target_id = target_id
        self.paused = False
        self._tcls = tcls
        self._orig: dict = {}
        if target_id is None:
            self.state = real  # the unnamed legacy lane / non-Target classes: no copy
            return
        self.paused = bool((entry or {}).get("paused", True))
        lane = dict(real)
        snap = dict(ts.snapshot(real))
        signals = snap.get("signals")
        if isinstance(signals, dict):
            own = (entry or {}).get("signals") or {}
            kept = {k: v for k, v in signals.items() if k not in TARGET_SIGNAL_KEYS}
            kept.update({k: v for k, v in own.items() if k in TARGET_SIGNAL_KEYS})
            snap["signals"] = kept
        blobs = dict(snap.get("blobs")) if isinstance(snap.get("blobs"), dict) else {}
        blobs["target_risk_surface"] = (raw_entry or {}).get("risk_surface")
        snap["blobs"] = blobs
        lane["turn_snapshot"] = snap
        lane["target_risk_surface"] = blobs["target_risk_surface"]
        for name in CLASS_KEYED_FIELDS:
            lane[name] = _class_view(real.get(name), target_id, tcls)
        lane["slots"] = _slots_view(real.get("slots"), target_id, tcls)
        lane["burned_classes"] = burned_view(real.get("burned_classes"), target_id, tcls)
        for name in ITEM_STAMP_FIELDS:
            lane[name] = _stamps_view(real.get(name), target_id)
        lane[_RESUME_FIELD] = _resume_view(real.get(_RESUME_FIELD), target_id)
        self.state = lane
        self._rebase()

    _TRACKED = CLASS_KEYED_FIELDS + ITEM_STAMP_FIELDS + (_RESUME_FIELD,)

    def _rebase(self) -> None:
        self._orig = {name: copy.deepcopy(self.state.get(name)) for name in self._TRACKED}

    def commit(self) -> None:
        """Write back only the fields the rule changed (a no-op for the legacy lane)."""
        if self.target_id is None:
            return
        tid, real, lane, tcls = self.target_id, self.real, self.state, self._tcls
        for name in CLASS_KEYED_FIELDS:
            if lane.get(name) == self._orig[name]:
                continue
            target = real.get(name)
            if not isinstance(target, dict):
                target = real[name] = {}
            view = lane.get(name) or {}
            orig = self._orig[name] or {}
            # Only what this lane changed: a pass-through non-`_target` key, or an
            # untouched one, may be older than the real state's value by now.
            for cls, value in view.items():
                if cls in tcls and (cls not in orig or orig[cls] != value):
                    target[taxonomy.slot_key(cls, tid)] = value
            for cls in orig:
                if cls in tcls and cls not in view:
                    target.pop(taxonomy.slot_key(cls, tid), None)
        for name in ITEM_STAMP_FIELDS:
            if lane.get(name) == self._orig[name]:
                continue
            prefix = f"{tid}{ITEM_STAMP_SEPARATOR}"
            current = real.get(name) if isinstance(real.get(name), dict) else {}
            merged = {k: v for k, v in current.items() if not (isinstance(k, str) and k.startswith(prefix))}
            merged.update({f"{prefix}{n}": v for n, v in (lane.get(name) or {}).items()})
            real[name] = merged
        if lane.get(_RESUME_FIELD) != self._orig[_RESUME_FIELD]:
            current = real.get(_RESUME_FIELD) if isinstance(real.get(_RESUME_FIELD), dict) else {}
            # A legacy bare record (token is a string) is inert here: drop it before adding the per-Target map.
            merged = {k: v for k, v in current.items() if isinstance(v, dict)}
            record = lane.get(_RESUME_FIELD)
            if record:
                merged[tid] = record
            else:
                merged.pop(tid, None)
            real[_RESUME_FIELD] = merged
        self._rebase()


class Lanes:
    """The decision lanes of one rule invocation."""

    def __init__(self, state: dict, rows: Iterable[dict]) -> None:
        self.state = state
        self.tcls = target_classes(rows)
        raw = ts.targets(state)
        self.named = raw is not None
        self._legacy = Lane(state)
        self._by_target: dict[str, Lane] = {}
        if raw is not None:
            fleet = _normalize_target_fleet(raw)
            for tid, entry in fleet.items():
                raw_entry = raw.get(tid) if isinstance(raw.get(tid), dict) else {}
                self._by_target[tid] = Lane(state, tid, entry, raw_entry, self.tcls)

    def for_class(self, cls: str) -> list[Lane]:
        """The lanes `cls` runs in: one per Target for a `_target` class on a named
        fleet (snapshot order, INV-20), else the single real-state lane."""
        if self.named and cls in self.tcls:
            return list(self._by_target.values())
        return [self._legacy]

    def for_target(self, target_id: str | None) -> Lane:
        """The lane of one recorded dispatch: the real-state lane when it names no
        Target; a Target the snapshot does not list gets a paused lane."""
        if target_id is None:
            return self._legacy
        return self._by_target.get(target_id) or Lane(self.state, target_id, tcls=self.tcls)

    def sequence(self, order: Iterable[str]) -> Iterator[tuple[str, Lane]]:
        """`(class, lane)` pairs, class-major with Targets inner (INV-20). A lane is
        committed when the consumer asks for the next pair, so a `continue` in the
        loop body still writes its changes back."""
        for cls in order:
            for lane in self.for_class(cls):
                yield cls, lane
                lane.commit()

    def each_target(self) -> list[Lane]:
        return list(self._by_target.values()) if self.named else []
