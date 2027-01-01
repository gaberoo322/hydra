#!/usr/bin/env bash
#
# pause.sh — set, clear or read the operator-only durable autopilot pause.
#
# Usage: pause.sh on | off | status
#
#   on      pause launch and dispatch (in-flight subagents drain)
#   off     resume
#   status  print the current pause state as one JSON line
#
# Exit code: 0 means the verb took effect (status: the state was read). Non-zero
# means the pause state was NOT written (or not read): usage error 2, or the
# orchestrator refused or was unreachable, in which case stderr names the verb.
#
# Env: HYDRA_API_BASE overrides the orchestrator origin (default
# http://localhost:4000); tests point it at a local stub.

set -uo pipefail

base="${HYDRA_API_BASE:-http://localhost:4000}"
url="${base}/api/autopilot/paused"

post_paused() {
  if ! curl -fsS -X POST -H "Content-Type: application/json" --data "{\"paused\":$1}" "$url"; then
    echo "pause.sh: '$2' failed: the pause state was not written" >&2
    exit 1
  fi
  echo
}

case "${1:-}" in
  on) post_paused true on ;;
  off) post_paused false off ;;
  status)
    if ! curl -fsS "$url"; then
      echo "pause.sh: 'status' failed: the pause state was not read" >&2
      exit 1
    fi
    echo
    ;;
  *)
    echo "usage: pause.sh on|off|status" >&2
    exit 2
    ;;
esac
