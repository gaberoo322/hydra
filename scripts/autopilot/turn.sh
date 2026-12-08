#!/usr/bin/env bash
#
# turn.sh — one autopilot decision turn, Phases 1–4, as ONE command (issue #4831).
#
#   bash scripts/autopilot/turn.sh [events.json]
#
# Runs, in order, the scripts the playbook's Loop used to list as separate
# session steps — each of which an unattended session issued as its own model
# call, with hand-written glue between them:
#
#   1. turn-snapshot.ts  (Phase 1)   the JSON Turn Snapshot (ADR-0043, #4934):
#                                   every collector in one process, with the
#                                   slot-events cursor read from state,
#                                   validated (and repaired per field) on emit
#   2. turn_snapshot.py apply (Phase 1)  stores it, as emitted, on
#                                   state.turn_snapshot — the ONE form decide.py,
#                                   and render-dispatch.py read,
#                                   through scripts/autopilot/turn_snapshot.py.
#                                   A failed emit is replaced by
#                                   `turn-snapshot.ts --all-degraded` (the
#                                   ALL-DEGRADED snapshot: nothing available,
#                                   every producer cap saturated, health_fail);
#                                   when node cannot run even that, or a document
#                                   is unreadable, the MARKER document (no
#                                   signals: every signal reads degraded, the
#                                   same plan) — the turn still plans (#5083).
#   3. decide.py decide  (Phase 3)   the plan, written to $HYDRA_AUTOPILOT_PLAN
#                                   (decide.py is the ONLY termination predicate:
#                                   it emits the `terminate` action itself)
#   4. assert_invariants.py (Phase 4)
#
# then prints a compact plan summary (turn, actions without the sentinel,
# reasons) and the usage summary (`turn_snapshot.py summary`) so the session
# reads one result instead of five. The session still owns Phase 5 (executing
# the actions) and 5a (the heartbeat), because those need the Agent tool.
#
# Inputs
#   events.json   typed-event list for decide.py (default
#                 $HYDRA_AUTOPILOT_EVENTS = /tmp/hydra-autopilot-events.json);
#                 an absent file means `[]` — never a missing argument error,
#                 because most turns have no events.
#   candidates    $HYDRA_AUTOPILOT_CANDIDATES (default
#                 /tmp/hydra-autopilot-candidates.json); created as
#                 {"candidates": []} when absent (the retired-substrate shape,
#                 ADR-0031).
#
# Env overrides (tests, replays)
#   HYDRA_AUTOPILOT_STATE / _PLAN / _CANDIDATES / _EVENTS   the /tmp paths
#   HYDRA_AUTOPILOT_SNAPSHOT       where the JSON Turn Snapshot is written
#                                  (default /tmp/hydra-autopilot-snapshot.json)
#   HYDRA_AUTOPILOT_SNAPSHOT_REPLAY  a recorded JSON snapshot to apply INSTEAD
#                                  of running the collectors (the fixture
#                                  suite, and an operator replaying a turn
#                                  offline); unreadable → the marker document.
#                                  Also puts the accessor in fail-loud mode: a
#                                  signal decide.py reads that the document
#                                  does not carry raises (decide.py then exits
#                                  non-zero) instead of reading as absent
#
# Exit codes: 0 — plan written and invariants hold; decide.py's own non-zero
# code when it fails (its stderr tail is echoed); 1 when assert_invariants.py
# rejects the plan; 2 when the state is missing or cannot be written. A failed
# or unreadable snapshot is NOT fatal: the all-degraded snapshot (or, without
# node, the marker document) is applied and the turn proceeds on it.
#
# Never writes state.turn (the decide.py CLI owns it, #1769) and never edits
# state.json itself — turn_snapshot.py and decide.py are the only writers here.

set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
cd "$REPO_ROOT" || exit 2

STATE="${HYDRA_AUTOPILOT_STATE:-/tmp/hydra-autopilot-state.json}"
PLAN="${HYDRA_AUTOPILOT_PLAN:-/tmp/hydra-autopilot-plan.json}"
CANDIDATES="${HYDRA_AUTOPILOT_CANDIDATES:-/tmp/hydra-autopilot-candidates.json}"
EVENTS="${1:-${HYDRA_AUTOPILOT_EVENTS:-/tmp/hydra-autopilot-events.json}}"
SNAPSHOT="${HYDRA_AUTOPILOT_SNAPSHOT:-/tmp/hydra-autopilot-snapshot.json}"
SNAPSHOT_ERR="${SNAPSHOT%.json}.err"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  sed -n '2,67p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

# Journal one typed parent-exception (#5323, ADR-0047 Decision 8) on the Run
# Ledger. Best-effort: a no-op without a state file, never changes an exit code.
parent_exception() {
  [ -s "$STATE" ] || return 0
  python3 "$SCRIPT_DIR/run_ledger.py" parent-exception "$STATE" "$1" --source turn.sh --detail "${2:-}" >/dev/null 2>&1 || true
}

if [ ! -s "$STATE" ]; then
  echo "[turn] FATAL: no state at $STATE — run bootstrap.sh first (Phase 0)" >&2
  exit 2
fi

# --- Phase 0.5: back-fill the PRIOR turn's row (#5488) ------------------------
# The parent sometimes skips heartbeat.py after a reap-only turn, losing that
# turn's row. POST-only and idempotent on (run_id, turn_n); runs BEFORE the
# snapshot apply and decide.py's bump so state.turn is still the prior turn.
# Fail-open: never changes this script's exit code.
python3 "$SCRIPT_DIR/heartbeat.py" --backfill-prior-turn >/dev/null || true

# --- Phase 1: collect ------------------------------------------------------
# The cursor lives on state (bootstrap seeds it; the snapshot apply advances
# it) — pass it so the slot-events read resumes where the last turn ended.
cursor=$(python3 "$SCRIPT_DIR/run_ledger.py" get "$STATE" slot_events_last_id --prior --default 0 2>/dev/null || echo 0)
# Set when turn.sh fell back to `--all-degraded`: the summary line names it (#5083).
snapshot_form=""

if [ -n "${HYDRA_AUTOPILOT_SNAPSHOT_REPLAY:-}" ]; then
  echo "[turn] snapshot: replaying $HYDRA_AUTOPILOT_SNAPSHOT_REPLAY"
  apply_args=("$HYDRA_AUTOPILOT_SNAPSHOT_REPLAY")
else
  HYDRA_AUTOPILOT_SLOT_EVENTS_LAST_ID="$cursor" node --no-warnings --experimental-strip-types \
    "$SCRIPT_DIR/turn-snapshot.ts" --format json --gh-list-limit "${HYDRA_GH_ISSUE_LIST_LIMIT:-100}" \
    >"$SNAPSHOT" 2>"$SNAPSHOT_ERR"
  snapshot_rc=$?
  if [ "$snapshot_rc" -eq 0 ]; then
    apply_args=("$SNAPSHOT")
  else
    # Never trust a partial document from a failed emit: the turn plans on
    # the TS-produced all-degraded snapshot instead (#5083) — or, when node
    # cannot run even that, on the marker document (every signal degraded).
    echo "[turn] JSON Turn Snapshot emit failed (exit=$snapshot_rc) — applying the all-degraded snapshot for this turn" >&2
    tail -3 "$SNAPSHOT_ERR" >&2
    if node --no-warnings --experimental-strip-types "$SCRIPT_DIR/turn-snapshot.ts" \
      --all-degraded --reason "turn-snapshot.ts exited $snapshot_rc" >"$SNAPSHOT" 2>>"$SNAPSHOT_ERR"; then
      apply_args=("$SNAPSHOT")
      snapshot_form="all-degraded"
    else
      echo "[turn] turn-snapshot.ts --all-degraded failed too (node cannot run) — applying the marker document" >&2
      apply_args=(--degraded "turn-snapshot.ts exited $snapshot_rc; --all-degraded could not run")
    fi
  fi
fi
applied=$(python3 "$SCRIPT_DIR/turn_snapshot.py" apply "${apply_args[@]}" "$STATE")
apply_rc=$?
if [ "$apply_rc" -ne 0 ]; then
  echo "[turn] FATAL: turn_snapshot.py apply could not update $STATE" >&2
  parent_exception script-error "snapshot-apply:$apply_rc"
  exit 2
fi
echo "[turn] snapshot: $(jq -r --arg fell_back "$snapshot_form" '"form=\(if $fell_back != "" then $fell_back else .form end) degraded=\(.degraded)"' <<<"$applied" 2>/dev/null || echo "$applied") cursor=$cursor"

# --- Phase 1.5: stale recovery (#5344) ----------------------------------------
# Re-queue / promote orphaned stale in-progress and stale blocked orch issues
# from the stored snapshot's two lists (in-flight slot anchors excluded by the
# accessor). FAIL-OPEN: nothing here changes the exit code or the plan. The
# script's stdout+stderr go to OUR stderr; our stdout gains one `[turn]` line.
RECOVER_STALE="${HYDRA_AUTOPILOT_RECOVER_STALE:-$SCRIPT_DIR/recover-stale.sh}"
if [ -n "${HYDRA_AUTOPILOT_SNAPSHOT_REPLAY:-}" ] && [ -z "${HYDRA_AUTOPILOT_RECOVER_STALE:-}" ]; then
  echo "[turn] stale-recovery: skipped (replay)"
else
  recovery_json=$(python3 "$SCRIPT_DIR/turn_snapshot.py" stale-recovery "$STATE" 2>/dev/null) || recovery_json=""
  if [ -z "$recovery_json" ]; then
    echo "[turn] stale-recovery: skipped (accessor failed) rc=1"
  else
    sip=$(jq -r '.stale_in_progress | map(tostring) | join(" ")' <<<"$recovery_json" 2>/dev/null) || sip=""
    sb=$(jq -r '.stale_blocked | map(tostring) | join(" ")' <<<"$recovery_json" 2>/dev/null) || sb=""
    skipped=$(jq -r '.skipped_inflight | length' <<<"$recovery_json" 2>/dev/null) || skipped=0
    if [ -z "$sip" ] && [ -z "$sb" ]; then
      echo "[turn] stale-recovery: nothing stale (skipped_inflight=$skipped)"
    elif [ ! -f "$RECOVER_STALE" ]; then
      echo "[turn] stale-recovery: script missing at $RECOVER_STALE rc=127"
    else
      # shellcheck disable=SC2086  # the lists are space-separated integers
      timeout "${HYDRA_AUTOPILOT_RECOVER_STALE_TIMEOUT:-120}" bash "$RECOVER_STALE" \
        stale_in_progress $sip stale_blocked $sb >&2 2>&2
      rs_rc=$?
      if [ "$rs_rc" -eq 0 ]; then
        echo "[turn] stale-recovery: ran in_progress=[${sip}] blocked=[${sb}] skipped_inflight=$skipped"
      else
        echo "[turn] stale-recovery: recover-stale failed in_progress=[${sip}] blocked=[${sb}] rc=$rs_rc"
      fi
    fi
  fi
fi

# --- Phase 3: decide ----------------------------------------------------------
[ -s "$CANDIDATES" ] || printf '{"candidates": []}\n' >"$CANDIDATES"
if [ ! -s "$EVENTS" ]; then
  printf '[]\n' >"$EVENTS"
  echo "[turn] events: none ($EVENTS absent → [])"
fi

# Stamp `notice_model_exhaustion` on completion events (#5955): the notice
# wording is classified in TypeScript, decide.py reads the boolean. FAIL-OPEN:
# on failure events.json is untouched and decide.py plans without the stamp.
if ! classify_out=$(node --no-warnings --experimental-strip-types "$SCRIPT_DIR/classify-notices.ts" "$EVENTS" 2>&1); then
  echo "[turn] notice-classify: failed, events left unstamped: $(tail -n 1 <<<"$classify_out")"
fi

decide_err="${PLAN%.json}.decide.err"
python3 "$SCRIPT_DIR/decide.py" decide "$STATE" "$CANDIDATES" "$EVENTS" >"$PLAN" 2>"$decide_err"
decide_rc=$?
if [ "$decide_rc" -ne 0 ] || [ ! -s "$PLAN" ]; then
  echo "[turn] FATAL: decide.py exit=$decide_rc" >&2
  parent_exception script-error "decide:$decide_rc"
  tail -5 "$decide_err" >&2
  exit "$(( decide_rc == 0 ? 2 : decide_rc ))"
fi

# --- Phase 4: invariants ------------------------------------------------------
inv_err="${PLAN%.json}.invariants.err"
if ! python3 "$SCRIPT_DIR/assert_invariants.py" "$PLAN" "$STATE" 2>"$inv_err"; then
  cat "$inv_err" >&2
  parent_exception invariant-reject "$(head -n 1 "$inv_err" 2>/dev/null)"
  echo "[turn] FATAL: assert_invariants.py rejected the plan — do NOT execute it" >&2
  exit 1
fi

# --- Summary -----------------------------------------------------------------
jq -c '{turn, actions: [.actions[] | del(.dispatchSentinel)], reasons: (.reasons // [])}' "$PLAN"
python3 "$SCRIPT_DIR/turn_snapshot.py" summary "$STATE"
echo "[turn] OK — plan at $PLAN. Next: execute each action (Phase 5), stamp every dispatch with stamp-slot.py, then heartbeat.py --last-action=<type>."
