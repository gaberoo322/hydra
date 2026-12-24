#!/usr/bin/env bash
#
# args-parse.sh — Parse slash-arg form for /hydra-autopilot.
#
# /hydra-autopilot accepts both env-var and slash-arg invocation forms.
# This script reads "$@" and translates recognised flags into the
# HYDRA_AUTOPILOT_* env vars consumed by bootstrap.sh. Args win over env
# (explicit > implicit) so an operator can override a systemd-defined
# budget for a one-off run.
#
# Supported flags (all `--key=value` form; equals required):
#   --tokens=<N>                            → HYDRA_AUTOPILOT_TOKEN_BUDGET
#   --token-budget=<N>                      (alias of --tokens)
#   --max-sec=<N>                           → HYDRA_AUTOPILOT_MAX_SEC
#   --max-seconds=<N>                       (alias of --max-sec)
#   --idle-turns=<N>                        → HYDRA_AUTOPILOT_IDLE_TURNS
#   --subagent-soft=<N>                     → HYDRA_AUTOPILOT_SUBAGENT_MAX_TOKENS
#   --subagent-hard=<N>                     → HYDRA_AUTOPILOT_SUBAGENT_HARD_MAX_TOKENS
#   --unattended=<true|false>               → HYDRA_AUTOPILOT_UNATTENDED  (issue #413)
#   --quota-week-max=<pts>                  → HYDRA_AUTOPILOT_QUOTA_WEEK_MAX  (issue #3867)
#
# The --quota-week-max flag is the quota-percent budget (issue #3867): a cap on
# how many POINTS of account utilization this run may add over its own run-start
# baseline. They are OPT-IN — unset (or 0) disables the cap entirely, leaving
# termination behaviour byte-identical to a pre-#3867 run. The existing
# --tokens= budget stays as a secondary bound.
#
# The autopilot scope knob (`--scope=` / HYDRA_AUTOPILOT_SCOPE) is retired
# (ADR-0048 D2). Neither form filters anything; `_ap_warn_retired_scope` is the
# only code that looks at them, so a leftover restriction is never silent.
#
# Unknown args (including free-form trailing tokens such as
# `focus=codex-cli-removal`) produce a `[autopilot] WARN: unknown arg <X>`
# line on stderr but do NOT abort — they are passed through to the
# operator log so the model can pick them up as conversational context.
#
# Usage (from bootstrap.sh):
#   source "$(dirname "$0")/args-parse.sh" "$@"
#
# Intentionally idempotent: sourcing twice with the same args is a no-op
# beyond re-exporting the same values.
#
# Issue #410.

# NOTE: Do NOT `set -euo pipefail` here — this file is `source`d into
# bootstrap.sh, and bootstrap.sh already sets those. Adding them here
# would risk surprising the caller if this file is sourced from a
# context that hasn't opted in.

# Warn when a leftover scope value asked for less than every class. `all` was the
# old default and matches today's behaviour, so it needs no warning.
_ap_warn_retired_scope() {
  case "$2" in
    ''|all) ;;
    *)
      echo "[autopilot] WARNING: $1=$2 is retired and IGNORED (ADR-0048): this run dispatches orchestrator work AND every active Target. To stop a Target, give it a 0% line in config/fleet/allocation.yaml, or pause it now: POST /api/autopilot/target-pause/<target-id> {\"paused\":true}. To favour Targets, lower the orchestrator line." >&2
      ;;
  esac
}

_ap_warn_retired_scope HYDRA_AUTOPILOT_SCOPE "${HYDRA_AUTOPILOT_SCOPE:-}"

for _ap_arg in "$@"; do
  case "$_ap_arg" in
    --scope=*)
      _ap_warn_retired_scope --scope "${_ap_arg#--scope=}"
      ;;
    --tokens=*)
      export HYDRA_AUTOPILOT_TOKEN_BUDGET="${_ap_arg#--tokens=}"
      ;;
    --token-budget=*)
      export HYDRA_AUTOPILOT_TOKEN_BUDGET="${_ap_arg#--token-budget=}"
      ;;
    --max-sec=*)
      export HYDRA_AUTOPILOT_MAX_SEC="${_ap_arg#--max-sec=}"
      ;;
    --max-seconds=*)
      export HYDRA_AUTOPILOT_MAX_SEC="${_ap_arg#--max-seconds=}"
      ;;
    --idle-turns=*)
      export HYDRA_AUTOPILOT_IDLE_TURNS="${_ap_arg#--idle-turns=}"
      ;;
    --subagent-soft=*)
      export HYDRA_AUTOPILOT_SUBAGENT_MAX_TOKENS="${_ap_arg#--subagent-soft=}"
      ;;
    --subagent-hard=*)
      export HYDRA_AUTOPILOT_SUBAGENT_HARD_MAX_TOKENS="${_ap_arg#--subagent-hard=}"
      ;;
    --unattended=*)
      export HYDRA_AUTOPILOT_UNATTENDED="${_ap_arg#--unattended=}"
      ;;
    --quota-week-max=*)
      export HYDRA_AUTOPILOT_QUOTA_WEEK_MAX="${_ap_arg#--quota-week-max=}"
      ;;
    *)
      # Free-form trailing tokens (e.g. `focus=codex-cli-removal`) are
      # tolerated. Warn so the operator notices typos, but never abort.
      echo "[autopilot] WARN: unknown arg ${_ap_arg}" >&2
      ;;
  esac
done

unset _ap_arg
unset -f _ap_warn_retired_scope
