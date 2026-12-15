#!/usr/bin/env bash
#
# grill-artifact.sh — `/hydra-grill` helpers (Phase A of #437; sub-issue #439).
#
# Three subcommands. All keep `set -euo pipefail`-clean and emit machine-
# readable output on stdout so the calling skill (`hydra-grill`) can chain
# them inside the SKILL.md prose without inlining curl/jq spaghetti.
#
#   write <json-body-path>
#       POST the design-concept artifact body to
#       /api/design-concepts. Prints the JSON response on stdout. Exits
#       non-zero if the API returns a non-2xx. The body file must already
#       contain a valid {anchorRef, scope, ...} payload — this script does
#       not synthesise it.
#
#   approve <anchorRef> <by>
#       POST /api/design-concepts/:anchorRef/approve with the supplied
#       approver (must be "auto-gate" or "operator:<name>"). Prints the
#       full response (artifact + gate verdict) on stdout. Exits non-zero
#       on 4xx/5xx.
#
#   gate <anchorRef>
#       GET /api/design-concepts/:anchorRef and print just the `gate`
#       sub-object on stdout: {"ok": <bool>, "reasons": [...]}. Exit
#       code mirrors `.gate.ok`: 0 when ok, 1 when not. Use this from
#       the skill to confirm an APPROVED artifact post-approve.
#
#   content-gate <anchorRef>
#       Same fetch + exit contract as `gate`, but reads the
#       `contentGate` sub-object — ADR-0008 rules 1-6 ONLY, i.e. the full
#       gate minus the rule-7 approval-status check. This is the
#       PRE-approval verdict: a freshly-written artifact is always
#       status:'draft', so the full gate can never pass before the
#       approve call (issue #4035) — Step 8 runs `content-gate` first,
#       approves on pass, then confirms with the full `gate`. If the
#       response carries no `contentGate` field (service older than this
#       script), jq yields null and the check fails closed (exit 1 →
#       escalate, never a silent auto-approve).
#
# Repo qualifier (ADR-0048 Decision 9): artifacts are stored per GitHub
# `owner/name` repo, so `approve`, `gate` and `content-gate` accept an optional
# `--repo <owner/name>` AFTER their positional arguments, forwarded as the
# `?repo=` query parameter. Absent means the Orchestrator repo; a scope=target
# artifact lives under the Target repo, so its read without `--repo` is a 404
# (never a guess across repos). `write` takes no flag: the API derives the repo
# from the body's `scope`.
#
# Environment:
#   HYDRA_API_BASE  defaults to http://localhost:4000
#
# Issue #439 ships this as a thin helper rather than inlining the curl
# calls in SKILL.md prose: bash is safer than free-form prose for the
# auto-approve/escalate gate decision, and a regression test can lock
# the contract once the skill is wired in Phase B.

set -euo pipefail

API="${HYDRA_API_BASE:-http://localhost:4000}"

usage() {
  cat <<'EOF' >&2
usage:
  grill-artifact.sh write <json-body-path>
  grill-artifact.sh approve <anchorRef> <by> [--repo <owner/name>]
  grill-artifact.sh gate <anchorRef> [--repo <owner/name>]
  grill-artifact.sh content-gate <anchorRef> [--repo <owner/name>]
EOF
  exit 2
}

# repo_query <owner/name-or-empty> — the `?repo=` query string for a repo
# (empty for none), URL-encoded through jq so a stray character cannot break
# the URL.
repo_query() {
  [ -z "$1" ] && return 0
  printf '?repo=%s' "$(jq -rn --arg r "$1" '$r | @uri')"
}

# fetch_gate <anchorRef> <fieldName> [<repo>]
# Shared body of the `gate` and `content-gate` subcommands: GET the
# artifact, map 404 → exit 2 (no artifact, distinguishable from a gate
# fail) and any other non-200 → exit 3, then print the named gate
# sub-object ({"ok": <bool>, "reasons": [...]}) on stdout. Exit code
# mirrors `.ok`: 0 when ok, 1 when not.
fetch_gate() {
  ref="$1"
  field="$2"
  repo="${3:-}"

  response=$(curl -sS --max-time 10 -w '\n%{http_code}' \
    "$API/api/design-concepts/$ref$(repo_query "$repo")")
  http_code=$(printf '%s' "$response" | tail -n1)
  body=$(printf '%s' "$response" | sed '$d')

  if [ "$http_code" = "404" ]; then
    echo "grill-artifact: no artifact for anchorRef '$ref'" >&2
    exit 2
  fi
  if [ "$http_code" != "200" ]; then
    echo "grill-artifact: API returned HTTP $http_code" >&2
    printf '%s\n' "$body" >&2
    exit 3
  fi

  gate=$(printf '%s' "$body" | jq -c ".$field")
  ok=$(printf '%s' "$gate" | jq -r '.ok')
  printf '%s\n' "$gate"

  [ "$ok" = "true" ] && exit 0 || exit 1
}

cmd="${1:-}"
shift || true

# split_repo_flag <args...> — peel a trailing `--repo <owner/name>` off the
# positional arguments into REPO_ARG, leaving the rest in POSITIONAL.
REPO_ARG=""
POSITIONAL=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || usage
      REPO_ARG="$2"
      shift 2
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done
set -- "${POSITIONAL[@]+"${POSITIONAL[@]}"}"

case "$cmd" in
  write)
    body_path="${1:-}"
    [ -z "$body_path" ] && usage
    [ -f "$body_path" ] || { echo "grill-artifact: body file '$body_path' not found" >&2; exit 2; }

    # --fail-with-body so 4xx/5xx bodies surface on stderr and the call
    # is non-zero. --max-time bounds the call so a wedged orchestrator
    # cannot stall the parent skill indefinitely.
    curl -sS --fail-with-body --max-time 10 \
      -X POST "$API/api/design-concepts" \
      -H 'content-type: application/json' \
      --data-binary "@$body_path"
    echo
    ;;

  approve)
    ref="${1:-}"
    by="${2:-}"
    [ -z "$ref" ] || [ -z "$by" ] && usage

    if [ "$by" != "auto-gate" ] && ! printf '%s' "$by" | grep -q '^operator:'; then
      echo "grill-artifact: 'by' must be 'auto-gate' or 'operator:<name>' (got '$by')" >&2
      exit 2
    fi

    payload=$(printf '{"by":%s}' "$(jq -n --arg by "$by" '$by')")
    curl -sS --fail-with-body --max-time 10 \
      -X POST "$API/api/design-concepts/$ref/approve$(repo_query "$REPO_ARG")" \
      -H 'content-type: application/json' \
      --data "$payload"
    echo
    ;;

  gate)
    ref="${1:-}"
    [ -z "$ref" ] && usage

    fetch_gate "$ref" "gate" "$REPO_ARG"
    ;;

  content-gate)
    ref="${1:-}"
    [ -z "$ref" ] && usage

    fetch_gate "$ref" "contentGate" "$REPO_ARG"
    ;;

  *)
    usage
    ;;
esac
