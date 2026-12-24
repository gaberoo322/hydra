#!/usr/bin/env bash
#
# retired-scope-warning.sh — the one text that says a leftover autopilot scope
# setting is ignored (ADR-0048 D2). Sourced, never run:
#   args-parse.sh  the interactive `--scope=` flag and the variable, on stderr
#   pace-gate.sh   the variable, on the unit's stdout, which the journal keeps
#
# NOTE: Do NOT `set -euo pipefail` here — it would leak into the sourcing shell.

# retired_scope_warning SOURCE VALUE — print the warning, or nothing when VALUE
# asked for no less than every class. `all` was the old default and matches
# today's behaviour. Always returns 0.
retired_scope_warning() {
  case "$2" in
    ''|all) ;;
    *)
      echo "WARNING: $1=$2 is retired and IGNORED (ADR-0048): this run dispatches orchestrator work AND every active Target. To stop a Target, give it a 0% line in config/fleet/allocation.yaml, or pause it now: POST /api/autopilot/target-pause/<target-id> {\"paused\":true}. To favour Targets, lower the orchestrator line."
      ;;
  esac
}
