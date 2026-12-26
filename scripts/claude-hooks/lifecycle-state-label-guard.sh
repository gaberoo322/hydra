#!/usr/bin/env bash
# lifecycle-state-label-guard.sh — PreToolUse hook that DENIES a Bash command
# which writes a lifecycle STATE label on a GitHub issue by hand (ADR-0047
# Decision 3 / Decision 7, issue #5322). State labels move only through the
# lifecycle writer seam:
#   npx tsx scripts/lifecycle.ts advance <issue> <to> [--evidence k=v] [--reason R --rationale T]
#
# This hook is the "deny hook" ADR-0047 D7 names (its other half is the lint
# baseline at zero). It is always on: it reads no switch.
#
# DENIES, in one shell segment (after the sibling gh-label-delete-guard.sh
# pipeline: heredoc-body stripping, backslash-continuation collapse, leading
# `NAME=value` / export / declare / local / printf -v / read <<< / set --
# resolution, and quote-aware shlex segmentation — copied verbatim, do not
# re-invent it):
#   (a) `gh issue edit` / `gh issue create` whose `--add-label` /
#       `--remove-label` / `--label` / `-l` operand (comma-split, quotes
#       stripped, `--flag=value` or `--flag value`) contains any of the 13
#       lifecycle states;
#   (b) a MUTATING `gh api` (POST/PUT/PATCH/DELETE, including the implicit
#       POST of -f/-F/--field/--raw-field/--input) against
#       `issues/<n>/labels` whose payload (`labels[]=`, `name=`, raw JSON)
#       names a state, or whose trailing `/labels/<name>` path segment is one.
# Also scanned: gh reached through `$(...)`, backticks, `eval "..."`, `find -exec
# gh ...`, `bash -c`, and wrappers (sudo/env/xargs/timeout/...). Best-effort:
# `gh api graphql` label mutations (no repo operand = ORCH) are denied only when the same command names a
# state (label ids are opaque); other indirection (functions, aliases) is a gap.
# Repo classification (one function, every repo spelling: `--repo X` / `-R X` /
# `--repo=X`, last operand wins, plus the owner/name of a `repos/<o>/<n>/issues/`
# gh api path, including the single-token `repos/$VAR/issues/` form):
#   ORCH       no repo operand, any spelling of gaberoo322/hydra, or a
#              `{owner}/{repo}` / `:owner/:repo` placeholder -> the 13
#              LIFECYCLE_STATES are denied and the lifecycle CLI is named;
#   TARGET     any other literal repo, or `$TARGET_GH_REPO` -> the TARGET_STATES
#              are denied and the Target board move command is named:
#                npx tsx scripts/target/target-board-move.ts <issue> <to> [--close-reason completed|not_planned] [--target <id>]
#              (`gh issue create` on the Target is a birth, not a move: allowed);
#   UNRESOLVED any other `$VAR` (`$REPO`, `$TR`, `$OWNER/$NAME`) -> the union of
#              both vocabularies is denied and both commands are named.
# Loop bindings: `for NAME in w1 w2 ...` (all-literal words) binds NAME in a side
# table (never substituted into the command text); a label operand, a
# `/labels/<seg>` path segment or a labels field referencing NAME is evaluated
# once per word. A label being REMOVED (`--remove-label`, `gh api -X DELETE
# .../labels/<seg>`) that cannot be resolved to literals (`for L in $(...)`, a
# `while read NAME` binding, an unbound `$VAR`, `$(...)`, backticks) is DENIED on
# every class; the same unresolved value in an ADDITION position fails open.
# ALLOWS: every flag label (glm-eligible, needs-design-concept, enhancement,
# conflict-fix-attempted, provenance, keep-open, target-backlog, wayfinder:*,
# money-critical, ...), read verbs (`gh issue list --label ready-for-agent`,
# `gh issue view`), `gh pr edit` (PR labels are flags, ADR-0047 D2), an
# unresolvable `$VAR` operand in an addition position, comments/echo mentions,
# `npx tsx scripts/lifecycle.ts ...`, `npx tsx scripts/target/target-board-move.ts
# ...` (allowed by construction: it holds no gh segment, and a gh segment chained
# after it is still scanned), and `bash scripts/autopilot/recover-stale.sh`
# (inner commands are not inspected; #5318 migrates them).
#
# KNOWN GAPS (operator ruling on PR #5426: this hook is a best-effort belt; the
# CI lifecycle seam scanner and the board routes are the enforcement boundary,
# so further shell constructs it does not decode are non-blocking follow-ups).
# Pinned as currently ALLOWED in the test file so the gap is explicit:
#   - ANSI-C / locale quoting of a label operand (`$'needs-qa'`, `$"needs-qa"`);
#   - a command-substitution label operand (`an --add-label operand built by $(echo ...)`);
#   - a here-string fed to an interpreter (`bash <<< "gh issue edit ..."`);
#   - `gh api ... --input <file>` (file payloads are unreadable here).
#
# Vocabulary: the embedded state lists below are pinned by
# test/lifecycle-state-label-guard.test.mts (set-equality, regex-extracted
# between the BEGIN/END markers): LIFECYCLE_STATES to OPEN_STATES in
# src/lifecycle/transitions.ts, TARGET_STATES to TARGET_STATES in
# src/target/board-move.ts. The hook never imports TS: a Node startup per Bash
# call would blow the budget.
#
# Fail-open on malformed stdin / non-Bash tool / empty command. Fail-closed
# (exit 2) when the raw text mentions both a state name and "label" and the
# python machinery crashed (#4745 pattern). Exit codes: 0 and 2 only.
#
# Deny payload: stderr JSON hookSpecificOutput.permissionDecision="deny",
# exit 2. Performance: pure string/regex work, no network/git/Redis IO.

set -euo pipefail

INPUT=$(cat)

# LIFECYCLE_STATES_BEGIN
LIFECYCLE_STATES=(
  "needs-triage"
  "needs-info"
  "needs-research"
  "hitl-grill"
  "needs-tickets"
  "ready-for-agent"
  "blocked"
  "in-progress"
  "needs-dev-resume"
  "needs-qa"
  "qa-passed"
  "ready-for-human"
  "parked"
)
# LIFECYCLE_STATES_END

# TARGET_STATES_BEGIN
TARGET_STATES=(
  "needs-triage"
  "needs-info"
  "needs-research"
  "ready-for-agent"
  "blocked"
  "in-progress"
  "needs-dev-resume"
  "needs-qa"
  "reframe"
  "ready-for-human"
)
# TARGET_STATES_END

# Coarse SUSPECT flag (#4745): raw stdin mentions "label" and any state name.
# A deliberate superset of the precise verdict, used only to decide whether a
# machinery failure fails CLOSED.
SUSPECT=0
shopt -s nocasematch
if [[ "$INPUT" == *label* ]]; then
  for s in "${LIFECYCLE_STATES[@]}" "${TARGET_STATES[@]}"; do
    if [[ "$INPUT" == *"$s"* ]]; then
      SUSPECT=1
      break
    fi
  done
fi
shopt -u nocasematch

fail_closed() {
  trap - ERR
  if [ "$SUSPECT" = 1 ]; then
    echo "lifecycle-state-label-guard: internal error while inspecting a command that looks like a lifecycle state-label write; failing closed (exit 2). Use: npx tsx scripts/lifecycle.ts advance <issue> <to> [--evidence k=v] [--reason R --rationale T]" >&2
    exit 2
  fi
  exit 0
}
trap fail_closed ERR

# One python startup parses the JSON once: line 1 = tool name, rest = command.
PARSED=$(printf '%s' "$INPUT" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(d.get("tool_name","") or "")
  print((d.get("tool_input") or {}).get("command","") or "")
except Exception:
  print("")' 2>/dev/null)

TOOL=${PARSED%%$'\n'*}
COMMAND=""
if [[ "$PARSED" == *$'\n'* ]]; then
  COMMAND=${PARSED#*$'\n'}
fi

if [ "$TOOL" != "Bash" ]; then
  exit 0
fi

if [ -z "$COMMAND" ]; then
  exit 0
fi

export LIFECYCLE_GUARD_CMD="$COMMAND"
export LIFECYCLE_GUARD_STATES="${LIFECYCLE_STATES[*]}"
export LIFECYCLE_GUARD_TARGET_STATES="${TARGET_STATES[*]}"
VERDICT=$(python3 - <<'PY' 2>/dev/null
import os
import re
import shlex

cmd = os.environ.get("LIFECYCLE_GUARD_CMD", "")
STATES = set(os.environ.get("LIFECYCLE_GUARD_STATES", "").split())
TARGET_STATES = set(os.environ.get("LIFECYCLE_GUARD_TARGET_STATES", "").split())

# Issue #5401: a heredoc BODY is data, not shell, but its quote characters
# would still drive shlex's quote state below and can merge two later
# statements into one segment (false DENY of the #5058 label hand-back
# recipe). Strip every body (operator line kept verbatim, body lines through
# the terminator line removed) BEFORE the continuation collapse, variable
# resolution and shlex segmentation. `<<<` here-strings are never heredocs
# (#4728 `read NAME <<< value`). An unterminated heredoc returns the text
# unchanged (fail open to the pre-#5401 pipeline). A heredoc fed to an
# interpreter (bash/sh/python/ssh/eval/source/xargs) is NOT stripped. Known gaps (out of scope,
# #4728 "accidental misuse, not obfuscation"): a `<<WORD` inside a quoted
# string on an operator line plus a later bare `WORD` line; `$(gh api -X
# DELETE ...)` inside an unquoted body.
HEREDOC_OP = re.compile(r"(?<!<)<<(?!<)(-)?[ \t]*(['\"]?)([A-Za-z_][A-Za-z0-9_.-]*)\2")
# A body fed to an interpreter (bash <<'EOF', python <<EOF, ssh host <<EOF,
# xargs sh -c, eval, source) is EXECUTED code, not data: never strip it, so a
# collection DELETE inside it is still inspected (QA round 1, high finding).
_INTERP = r"(?:bash|sh|zsh|dash|ksh|python[0-9.]*|node|perl|ruby|ssh|eval|source|xargs)"
# Receiver BEFORE the operator; a path prefix (/bin/bash) counts (QA round 2).
INTERP_RECV = re.compile(r"(?:^|[\s;&|(/])" + _INTERP + r"(?:\s|$)")
# Receiver AFTER the operator: `cat <<'EOF' | bash` pipes the body into an
# interpreter, so it is executed code too (QA round 2, high finding).
# Inverted, fail-toward-not-stripping (QA round 4): ANY interpreter word after
# the pipe, before the next `;`/`&`/`|`, keeps the body -- so `| sudo bash`,
# `| (bash)`, `| { bash; }`, `| nohup/timeout/exec/command bash` all count.
# A non-interpreter sink (`| tee f`, `| tee bash.log`) is still stripped.
INTERP_PIPE = re.compile(r"\|&?[^\n;&|]*?(?<![\w.-])" + _INTERP + r"(?![\w.-])")


# A heredoc fed to `gh api ... --input -` is the request PAYLOAD: it is data
# for the shell but it names the labels being written, so its body is captured
# (not discarded) and scanned for a state word by _api_label_hit (QA round 1).
GH_API_LINE = re.compile(r"(?:^|[\s;&|(/])gh\s+(?:-\S+\s+\S+\s+)*api(?:\s|$)")
API_BODIES = []


def _strip_heredoc_bodies(text):
    lines = text.split("\n")
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        out.append(line)
        i += 1
        for m in HEREDOC_OP.finditer(line):
            if INTERP_RECV.search(line[: m.start()]) or INTERP_PIPE.search(line[m.end():]):
                break  # executed body: keep it for segmentation
            dash, word = m.group(1), m.group(3)
            is_api = bool(GH_API_LINE.search(line))
            while True:
                if i >= len(lines):
                    del API_BODIES[:]
                    return text  # unterminated: fail open, unchanged
                body = lines[i]
                i += 1
                if (body.lstrip("\t") if dash else body) == word:
                    break
                if is_api:
                    API_BODIES.append(body)
    return "\n".join(out)


cmd = _strip_heredoc_bodies(cmd)

# Collapse shell line-continuations (a backslash immediately followed by a
# newline) to a single space BEFORE segment-splitting — this is what the
# shell itself does before executing the command. Without this, a
# perfectly ordinary backslash-continued multi-line `gh api` call
# ("gh api .../labels \" + newline + "-X DELETE ...") would split the URL
# and the method flag into two separate segments below (the bare `\n`
# alone is still a segment separator, matching `;`/`&&`/`|`), and METHOD +
# COLLECTION would never be seen co-occurring in the same segment.
cmd = re.sub(r"\\\n", " ", cmd)

# --- Resolve simple `VAR=value` assignments (assign-then-reference) ---
# QA-4698 second re-review: an ordinary shell habit —
#   URL="repos/o/r/issues/42/labels"; gh api "$URL" -X DELETE
#   L=labels; gh api issues/42/$L -X DELETE
# — puts the assignment and the reference in different top-level
# statements. A pure per-segment text match never sees METHOD and
# COLLECTION co-occur because the literal `/labels` text sits in the
# assignment's segment, not the `-X DELETE` segment. Fix: walk each
# top-level statement (split the same way the shell parses simple-command
# lists) and peel off any LEADING `NAME=value` prefix assignments — the
# only shell construct that actually creates a variable binding for the
# rest of the command — into an env map, then substitute `$NAME`/`${NAME}`
# references throughout the whole command text before segmenting for the
# METHOD/COLLECTION check below. This only recognizes literal values (a
# quoted or bare word with no shell operators in it); it does not attempt
# command substitution or evaluate anything.
STMT_SPLIT = re.compile(r"(?:&&|\|\||;|\||\n)")
# QA-4698 third re-review (Spec false-negative): `export ` is at least as
# ordinary a habit as the bare `NAME=value` form already handled below, so
# the leading-assignment match must tolerate an optional `export ` prefix
# (the statement still creates the same variable binding for the rest of
# the command either way).
#
# Issue #4728 extends the SAME recognition point to every other ordinary
# declaration habit — each creates the same kind of binding for the rest of
# the command, so each must feed the ONE `assigned` table below (no second
# substitution path):
#   - the declaration keywords export/declare/readonly/typeset/local, each
#     with any flags (`declare -x URL=...`), optionally preceded by a
#     compound-command body opener (`name() {`, `function name {`, `{`,
#     `(`) so a one-line function/subshell/brace body binds too;
#   - `printf -v NAME <fmt>` (a fmt carrying a % conversion writes something
#     other than its own text, so it binds nothing — except an exact `%s`
#     fmt, which binds its first argument);
#   - `read [-flags] NAME <<< <value>` (here-string only);
#   - `set -- <args>` (positional parameters `$1`..`$n` and `$@`/`$*`, #4877).
# Recognition stays anchored at the START of a top-level statement (after
# the optional opener), so a keyword appearing mid-statement (`echo local
# URL=x`) matches nothing and creates no binding.
ASSIGN_OPENER = (
    r"(?:(?:function\s+)?[\w.-]+\s*\(\s*\)\s*\{|function\s+[\w.-]+\s*\{|\{|\()"
)
ASSIGN_KEYWORD = r"(?:export|declare|readonly|typeset|local)\s+(?:-\w+\s+)*"
ASSIGN_VALUE = r"(\"[^\"\n]*\"|'[^'\n]*'|[^\s]*)"
LEADING_ASSIGN = re.compile(
    r"^\s*(?:" + ASSIGN_OPENER + r"\s*)?(?:" + ASSIGN_KEYWORD + r")?"
    r"([A-Za-z_][A-Za-z0-9_]*)=" + ASSIGN_VALUE + r"\s*"
)
LEADING_PRINTF = re.compile(
    r"^\s*(?:" + ASSIGN_OPENER + r"\s*)?printf\s+(?:-\w+\s+)*-v\s+"
    r"([A-Za-z_][A-Za-z0-9_]*)\s" + ASSIGN_VALUE + r"(?:\s+" + ASSIGN_VALUE + r")?"
)
LEADING_READ = re.compile(
    r"^\s*(?:" + ASSIGN_OPENER + r"\s*)?read\s+(?:-\w+\s+)*"
    r"([A-Za-z_][A-Za-z0-9_]*)\s*<<<\s*(\"[^\"\n]*\"|'[^'\n]*'|[^\s;&|]+)"
)
# `set -- a b c` rebinds the positional parameters from scratch, so a later
# `set --` (or a bare `set --`) replaces any earlier positional bindings:
# the numeric and `@`/`*` keys are dropped before the new words are recorded.
LEADING_SET_ARGS = re.compile(
    r"^\s*(?:" + ASSIGN_OPENER + r"\s*)?set\s+--\s*(.*)$", re.S
)
VAR_REF = re.compile(r"\$\{(\w+|[@*])\}|\$(\w+|[@*])")


def _strip_quotes(s):
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    return s


def _is_literal(value):
    # Issue #4728: only LITERAL values feed `assigned`. Command substitution
    # (`$(...)`, backticks), arithmetic `$((...))` (a `$(` superset) and
    # array `(...)` values are not literals — their raw text is never
    # substituted into the command; the binding is skipped (fail open),
    # matching this hook's never-wedge contract.
    return not (value.startswith("(") or "$(" in value or "`" in value)


def _split_words(text):
    # Quote-aware whitespace split for `set --` args. Returns None on
    # unbalanced quotes: no positional bindings at all, rather than a
    # partial mapping that would shift `$2` onto the wrong word.
    words, cur, quote = [], [], None
    for ch in text:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
        elif ch in "\"'":
            quote = ch
        elif ch.isspace():
            if cur:
                words.append("".join(cur))
                cur = []
        else:
            cur.append(ch)
    if quote is not None:
        return None
    if cur:
        words.append("".join(cur))
    return words


assigned = {}
for stmt in STMT_SPLIT.split(cmd):
    rest = stmt
    while True:
        # Each recognised form CONSUMES its match (rest strictly shrinks —
        # every alternative requires at least `keyword` or `NAME=`), so the
        # peel loop always terminates; an unrecognised statement breaks out.
        m = LEADING_SET_ARGS.match(rest)
        if m:
            for k in [k for k in assigned if k.isdigit() or k in ("@", "*")]:
                del assigned[k]
            words = _split_words(m.group(1))
            if words is not None and all(_is_literal(w) for w in words):
                for i, w in enumerate(words):
                    assigned[str(i + 1)] = w
                if words:
                    # Issue #4877: `$@`/`$*` (bare, quoted or braced) resolve
                    # to the space-joined words through the same table.
                    assigned["@"] = assigned["*"] = " ".join(words)
            rest = rest[m.end():]
            continue
        m = LEADING_PRINTF.match(rest)
        if m:
            value = _strip_quotes(m.group(2))
            # A format carrying a % conversion does not write its own text
            # into NAME, so it binds nothing (fail open).
            if "%" not in value and _is_literal(value):
                assigned[m.group(1)] = value
            elif value == "%s" and m.group(3) is not None:
                # The canonical `printf -v NAME '%s' <path>` form: an exact
                # `%s` format writes its first argument verbatim.
                arg = _strip_quotes(m.group(3))
                if _is_literal(arg):
                    assigned[m.group(1)] = arg
            rest = rest[m.end():]
            continue
        m = LEADING_READ.match(rest)
        if m:
            value = _strip_quotes(m.group(2))
            if _is_literal(value):
                assigned[m.group(1)] = value
            rest = rest[m.end():]
            continue
        m = LEADING_ASSIGN.match(rest)
        if not m:
            break
        value = _strip_quotes(m.group(2))
        if _is_literal(value):
            assigned[m.group(1)] = value
        rest = rest[m.end():]

# QA-4698 third re-review (Spec false-negative): the pass above captures
# each variable's RAW, unresolved value (e.g. `URL` bound to the literal
# text `"$BASE/labels"`), so a single substitution pass over `cmd` below
# would replace `$URL` with that still-unresolved text instead of the
# fully-resolved path. Resolve `assigned` against itself to a fixed point
# first — bounded to `len(assigned) + 1` iterations so a reference cycle
# (`A=$B; B=$A`) can't loop forever — so a two-hop (or deeper) chain like
# `BASE=...; URL="$BASE/labels"` sees `$BASE` substituted into `URL`'s
# value before `cmd` itself is substituted.
if assigned:
    for _ in range(len(assigned) + 1):
        changed = False
        next_assigned = {}
        for name, val in assigned.items():
            new_val = VAR_REF.sub(
                lambda m: assigned.get(m.group(1) or m.group(2), m.group(0)),
                val,
            )
            if new_val != val:
                changed = True
            next_assigned[name] = new_val
        assigned = next_assigned
        if not changed:
            break

    cmd = VAR_REF.sub(
        lambda m: assigned.get(m.group(1) or m.group(2), m.group(0)),
        cmd,
    )


# --- Segment the (variable-resolved) command into TOKEN LISTS, quote-aware.
# Same shlex punctuation_chars configuration as the sibling (newline is its
# own separator token); returns [] on unbalanced quotes (fail open).
def _segments(text):
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars="();<>|&\n")
        lex.whitespace = lex.whitespace.replace("\n", "")
        lex.whitespace_split = True
        tokens = list(lex)
    except ValueError:
        return []
    sep_tokens = {"&&", "||", ";", "|", "&", "\n"}
    segments = []
    current = []
    for tok in tokens:
        if tok in sep_tokens:
            segments.append(current)
            current = []
        else:
            current.append(tok)
    segments.append(current)
    return segments


ALL_STATES = STATES | TARGET_STATES
ORCH, TARGET, UNRESOLVED = "ORCH", "TARGET", "UNRESOLVED"
_STATE_WORDS = {}


def _state_word(vocab):
    # Compiled once per vocabulary; None for an empty vocabulary.
    key = frozenset(vocab)
    if not key:
        return None
    if key not in _STATE_WORDS:
        _STATE_WORDS[key] = re.compile(
            r"(?<![\w:/.-])(" + "|".join(re.escape(s) for s in sorted(key, key=len, reverse=True)) + r")(?![\w:/-])",
            re.I,
        )
    return _STATE_WORDS[key]


ASSIGN_TOKEN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
LABEL_FLAGS = ("--add-label", "--remove-label", "--label", "-l")
BODY_FLAGS = ("-f", "-F", "--field", "--raw-field", "--input")
MUTATING = {"POST", "PUT", "PATCH", "DELETE"}


def _vocab(cls, verb="edit"):
    # The state list denied for a repo class. `gh issue create` on the Target is
    # a birth, not a move (empty vocabulary); on an UNRESOLVED repo it keeps
    # today's lifecycle-only inspection.
    if cls == TARGET:
        return set() if verb == "create" else TARGET_STATES
    if cls == UNRESOLVED:
        return STATES if verb == "create" else ALL_STATES
    return STATES


# Hit = (kind, label, cls); kind "state" (a state label write) or "unresolved"
# (a label being removed that cannot be resolved to literals).
def _state_hit(label, cls):
    return ("state", label, cls)


def _unresolved_hit(cls):
    return ("unresolved", "", cls)


# --- loop / read bindings: a SIDE TABLE consulted at verdict time, never
# substituted into `cmd` (tokenisation parity with gh-label-delete-guard).
# NAME -> list of literal words, or None when the binding cannot be resolved.
LOOPS = {}
IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
READ_VALUE_FLAGS = ("-p", "-d", "-n", "-N", "-t", "-u", "-a", "-i")


def _bind_loop(name, words):
    if words is None or LOOPS.get(name, []) is None:
        LOOPS[name] = None
    else:
        LOOPS[name] = LOOPS.get(name, []) + words


CLOSE_SEP = re.compile(r"^\)+(?:;;?|&&|\|\||&|\|)$")


def _statements(text):
    # `_segments` keeps a `)` glued to the separator that follows it (`);`,
    # `)&&`) as ONE token, so `for L in $(...); do gh ... done` stays a single
    # segment. Split such segments at that token so the loop head, the body and
    # every later statement are each scanned as their own command.
    out = []
    for seg in _segments(text):
        cur = []
        for tok in seg:
            if CLOSE_SEP.match(tok):
                cur.append(")")
                out.append(cur)
                cur = []
            else:
                cur.append(tok)
        out.append(cur)
    return out


def _record_loops(text):
    for seg in _statements(text):
        toks = _peel(seg)
        if len(toks) >= 2 and toks[0] in ("for", "select") and IDENT.match(toks[1]):
            words = None
            if len(toks) >= 3 and toks[2] == "in":
                words = toks[3:]
                if any(w in ("(", ")") or "$" in w or "`" in w for w in words):
                    words = None
            _bind_loop(toks[1], words)
        elif toks and toks[0] == "read":
            i = 1
            while i < len(toks):
                t = toks[i]
                if t in READ_VALUE_FLAGS:
                    i += 2
                    continue
                if t.startswith("-") or not IDENT.match(t):
                    i += 1
                    continue
                _bind_loop(t, None)
                i += 1


def _expand(text):
    # Variants of `text` with every loop-bound `$NAME` replaced by each of its
    # words (capped), plus whether anything is left unresolved.
    variants = [text]
    for name in dict.fromkeys(m.group(1) or m.group(2) for m in VAR_REF.finditer(text)):
        words = LOOPS.get(name)
        if words is None:
            continue
        nxt = []
        for v in variants:
            for w in words[:32]:
                nxt.append(VAR_REF.sub(
                    lambda m: w if (m.group(1) or m.group(2)) == name else m.group(0), v))
        variants = nxt[:256]
    unresolved = any("$" in v or "`" in v for v in variants)
    return variants, unresolved


def _state_in_operand(operand, vocab):
    # GitHub label names are case-insensitive: compare lower-cased.
    for part in operand.split(","):
        name = part.strip().strip("\"'").lower()
        if name in vocab:
            return name
    return None


def _operand_hit(operand, cls, vocab, removal):
    variants, unresolved = _expand(operand)
    for v in variants:
        hit = _state_in_operand(v, vocab)
        if hit:
            return _state_hit(hit, cls)
    if unresolved and removal:
        return _unresolved_hit(cls)
    return None


HYDRA_REPO = "gaberoo322/hydra"


def _repo_class(val):
    # ONE classifier for every repo spelling.
    val = val.strip("\"'")
    if "$" in val:
        return TARGET if val.lstrip("$").strip("{}").upper() == "TARGET_GH_REPO" else UNRESOLVED
    # gh placeholders (`{owner}/{repo}`, `:owner/:repo`) resolve to THIS repo.
    if "{" in val or "}" in val or val.startswith(":"):
        return ORCH
    # Normalise every spelling gh resolves to this repo (scheme/host prefix,
    # trailing dot-suffix / slash) before comparing.
    norm = val.lower().rstrip("/")
    norm = re.sub(r"^(https?://|ssh://[a-z]+@|[a-z]+@)?(www\.)?github\.com[/:]", "", norm)
    if norm.endswith("." + "git"):
        norm = norm[:-4]
    return ORCH if norm.rstrip("/") == HYDRA_REPO else TARGET


def _repo_operand_class(args):
    # gh honours the LAST --repo/-R operand; a bare command defaults to ORCH.
    last = None
    for i, tok in enumerate(args):
        if tok in ("--repo", "-R") and i + 1 < len(args):
            last = args[i + 1]
        elif tok.startswith("--repo="):
            last = tok[len("--repo="):]
    return _repo_class(last) if last is not None else ORCH


def _issue_label_hit(args, verb):
    # `gh issue edit|create`: scan label-flag operands.
    cls = _repo_operand_class(args)
    vocab = _vocab(cls, verb)
    if not vocab:
        return None
    for i, tok in enumerate(args):
        for flag in LABEL_FLAGS:
            operand = None
            if tok == flag and i + 1 < len(args):
                operand = args[i + 1]
            elif tok.startswith(flag + "="):
                operand = tok[len(flag) + 1:]
            elif flag == "-l" and tok.startswith("-l") and len(tok) > 2 and not tok.startswith("--"):
                operand = tok[2:]
            if operand is not None:
                hit = _operand_hit(operand, cls, vocab, flag == "--remove-label")
                if hit:
                    return hit
    return None


def _json_labels(text):
    # Label values of a raw JSON body ({"labels": ["a", {"name": "b"}]});
    # an unparseable body is scanned whole (fail toward deny).
    import json
    try:
        data = json.loads(text)
    except ValueError:
        return [text] if "label" in text.lower() else []
    out = []
    if isinstance(data, dict):
        for item in data.get("labels") or []:
            out.append(item.get("name", "") if isinstance(item, dict) else str(item))
    return out


def _label_fields(args, payload):
    # Values of the label-bearing request fields only: `-f labels[]=x`,
    # `-F labels=x`, `--field=labels[]=x`, plus the labels of a raw JSON body
    # (heredoc `--input -` bodies and readable `--input FILE` contents).
    out = []
    for i, tok in enumerate(args):
        kv = None
        if tok in ("-f", "-F", "--field", "--raw-field") and i + 1 < len(args):
            kv = args[i + 1]
        else:
            for f in ("--field=", "--raw-field="):
                if tok.startswith(f):
                    kv = tok[len(f):]
            if re.match(r"^-[fF].", tok):
                kv = tok[2:]  # attached form, e.g. -flabels[]=x
        if kv and "=" in kv:
            key, val = kv.split("=", 1)
            if key.lower().startswith("labels"):
                out.append(val)
    for text in payload:
        if text.lstrip().startswith(("{", "[")):
            out.extend(_json_labels(text))
    return out


# gh api flags that consume the NEXT token (so it is not the endpoint).
API_VALUE_FLAGS = ("-X", "--method", "--request", "-H", "--header", "-f", "-F",
                   "--field", "--raw-field", "-q", "--jq", "-t", "--template",
                   "--input", "--hostname", "--cache", "-R", "--repo", "-p", "--preview")


def _api_endpoint(args):
    # First positional (non-flag) token of a `gh api` call: the endpoint.
    i = 0
    while i < len(args):
        tok = args[i]
        if tok in API_VALUE_FLAGS:
            i += 2
        elif tok.startswith("-"):
            i += 1
        else:
            return tok
    return None


def _api_label_hit(args, extra_payload=()):
    # `gh api`: mutating call that writes labels on an issue: either
    # issues/<n>/labels[/<name>] or a PATCH/POST of issues/<n> carrying labels.
    # extra_payload: the preceding pipeline segment's tokens, a body piped in
    # through `--input -`.
    # The endpoint may follow any gh api flag (-X POST graphql, -H x graphql),
    # but a flag VALUE that merely says graphql (--jq graphql) is not it.
    if _api_endpoint(args) == "graphql":
        # A label mutation through GraphQL (addLabelsToLabelable /
        # removeLabelsFromLabelable / updateIssue labelIds) carries opaque
        # ids, but deny it when the same command names a lifecycle state.
        # The repo is opaque inside the query: classify by a --repo operand,
        # else ORCH (no repo operand: today's behaviour, unchanged).
        blob = " ".join(args) + " " + " ".join(API_BODIES)
        if re.search(r"(?:add|remove)LabelsTo?(?:From)?Labelable|labelIds", blob):
            cls = _repo_operand_class(args) if any(
                t in ("--repo", "-R") or t.startswith("--repo=") for t in args) else ORCH
            word = _state_word(ALL_STATES if cls == UNRESOLVED else _vocab(cls))
            hit = word.search(blob) if word is not None else None
            if hit:
                return _state_hit(hit.group(1).lower(), cls)
        return None
    path = None
    labels_path = False
    for tok in args:
        if re.search(r"issues/[^/\s]+/labels", tok):
            path, labels_path = tok, True
            break
        if re.search(r"issues/[^/\s?#]+(?:[?#]\S*)?$", tok):
            path = tok
    if path is None:
        return None
    # The path's owner/name (or the single-token `repos/$VAR/issues/` form)
    # decides the class; without one, a --repo operand; else ORCH.
    rm = re.search(r"repos/([^/\s]+(?:/[^/\s]+)?)/issues/", path)
    cls = _repo_class(rm.group(1)) if rm else _repo_operand_class(args)
    vocab = _vocab(cls)
    word = _state_word(vocab)
    method = None
    implicit_post = False
    for i, tok in enumerate(args):
        if tok in ("-X", "--method", "--request") and i + 1 < len(args):
            method = args[i + 1].upper()
        elif tok.startswith("--method=") or tok.startswith("--request="):
            method = tok.split("=", 1)[1].upper()
        elif tok.startswith("-X") and len(tok) > 2:
            method = tok[2:].upper()
        elif tok in BODY_FLAGS or any(tok.startswith(f + "=") for f in BODY_FLAGS if f.startswith("--")):
            implicit_post = True
        elif re.match(r"^-[fF].", tok):
            implicit_post = True  # attached short body flag, e.g. -flabels[]=x
    if method is None:
        method = "POST" if implicit_post else "GET"
    if method not in MUTATING:
        return None
    m = re.search(r"issues/[^/\s]+/labels/([^/\s?#]+)", path)
    if m:
        from urllib.parse import unquote
        variants, unresolved = _expand(unquote(m.group(1)))
        for v in variants:
            if v.lower() in vocab:
                return _state_hit(v.lower(), cls)
        if unresolved:
            return _unresolved_hit(cls)  # a removal naming a label we cannot resolve
    payload = [tok for tok in args if tok is not path] + list(API_BODIES)
    if any(t == "--input=-" or (t == "--input" and i + 1 < len(args) and args[i + 1] == "-")
           for i, t in enumerate(args)):
        # `echo '{"labels":[..]}' | gh api ... --input -`: the piped producer is the body.
        payload.extend(extra_payload)
    # `--input FILE`: the payload lives in a file; read it when readable.
    for i, tok in enumerate(args):
        fpath = None
        if tok == "--input" and i + 1 < len(args):
            fpath = args[i + 1]
        elif tok.startswith("--input="):
            fpath = tok[len("--input="):]
        if fpath and fpath != "-":
            try:
                with open(os.path.expanduser(fpath), "r", errors="replace") as fh:
                    payload.append(fh.read(65536))
            except OSError:
                pass  # intentional: unreadable payload file fails open
    if not labels_path:
        # PATCH/POST issues/<n>: scan ONLY the label-bearing fields, so a
        # title/body that merely mentions a state word is not a false deny.
        payload = _label_fields(args, payload)
        if not payload:
            return None  # carries no labels field
    if word is not None:
        for tok in payload:
            for v in _expand(tok)[0]:  # unresolved additions fail open
                hit = word.search(v)
                if hit:
                    return _state_hit(hit.group(1).lower(), cls)
    return None


KEYWORDS = ("do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "}", ")", "time")
SHELLS = ("bash", "sh", "zsh", "dash", "ksh")
# Wrapper -> flags that consume the NEXT token.
WRAPPER_ARG_FLAGS = {
    "sudo": ("-u", "-g", "-h", "-p", "-C", "-U", "-r", "-t", "-D", "-R"),
    "env": ("-u", "-C", "-S"),
    "xargs": ("-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"),
    "timeout": ("-s", "-k", "--signal", "--kill-after"),
    "nice": ("-n",),
    "command": (), "exec": (), "nohup": (), "stdbuf": (),
}
DURATION = re.compile(r"^\d+(?:\.\d+)?[smhd]?$")


def _peel(toks):
    # Peel shell keywords (`do`/`then`/`(`/`{`/`!`...), wrappers (command, env,
    # sudo [-u x], exec, nohup, time, timeout [opts] N, xargs [opts], nice) and
    # NAME=val words, so the effective command comes first.
    toks = list(toks)
    while toks:
        t = toks[0]
        if ASSIGN_TOKEN.match(t) or t in KEYWORDS:
            toks.pop(0)
        elif t in WRAPPER_ARG_FLAGS:
            toks.pop(0)
            flags = WRAPPER_ARG_FLAGS[t]
            while toks and toks[0].startswith("-") and toks[0] != "--":
                f = toks.pop(0)
                if f in flags and toks:
                    toks.pop(0)
            if toks and toks[0] == "--":
                toks.pop(0)
            if t == "timeout" and toks and DURATION.match(toks[0]):
                toks.pop(0)
        else:
            break
    return toks


def _gh_args(toks):
    # Return (subcommand args, folded -R/--repo pre-args) of a gh invocation, or
    # None. Handles a path-prefixed gh (`/usr/bin/gh`) and folds gh's global
    # `-R/--repo` flag back into the subcommand args.
    toks = _peel(toks)
    if not toks or os.path.basename(toks[0]) != "gh":
        return None
    pre = []
    i = 1
    while i < len(toks) and toks[i].startswith("-"):
        if toks[i] in ("-R", "--repo") and i + 1 < len(toks):
            pre += [toks[i], toks[i + 1]]
            i += 2
        else:
            i += 1
    return toks[i:], pre


def _shell_c_strings(toks):
    # `bash -c 'gh ...'` / `sh -lc '...'`: the string operand is code. Return
    # the command strings so the caller re-scans them.
    toks = _peel(toks)
    if not toks or os.path.basename(toks[0]) not in SHELLS:
        return []
    out = []
    for i, tok in enumerate(toks[1:], 1):
        if re.match(r"^-[A-Za-z]*c[A-Za-z]*$", tok) and i + 1 < len(toks):
            out.append(toks[i + 1])
    return out


BACKTICK = re.compile(r"`([^`]*)`")


def _subst_bodies(text):
    # Bodies of every `$( ... )`: balanced-paren and quote-aware, so a body
    # containing parentheses (`$(gh ... --body "$(date)")`) is captured whole.
    # An unclosed `$(` takes the rest of the text (fail closed). Backtick
    # bodies are appended.
    out = []
    i = 0
    n = len(text)
    while True:
        i = text.find("$(", i)
        if i < 0:
            break
        j = i + 2
        depth = 1
        quote = None
        while j < n and depth:
            c = text[j]
            if quote:
                if c == "\\" and quote == '"':
                    j += 1
                elif c == quote:
                    quote = None
            elif c in "\"'":
                quote = c
            elif c == "\\":
                j += 1
            elif c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
            j += 1
        out.append(text[i + 2:j - 1] if depth == 0 else text[i + 2:])
        i += 2
    out.extend(m.group(1) for m in BACKTICK.finditer(text))
    return out

EXEC_FLAGS = ("-exec", "-execdir", "-ok", "-okdir")


def _scan_segment(seg, depth, prev=()):
    g = _gh_args(seg)
    if g is None:
        if depth < 3:
            for inner in _shell_c_strings(seg):
                hit = _scan(inner, depth + 1)
                if hit:
                    return hit
            peeled = _peel(seg)
            # `eval "gh ..."`: the operands are code.
            if peeled and peeled[0] == "eval" and len(peeled) > 1:
                hit = _scan(" ".join(peeled[1:]), depth + 1)
                if hit:
                    return hit
            # `find ... -exec gh ... \;`: the tokens after -exec are a command.
            for i, tok in enumerate(peeled):
                if tok in EXEC_FLAGS:
                    hit = _scan_segment(peeled[i + 1:], depth + 1)
                    if hit:
                        return hit
        return None
    toks, pre = g
    if len(toks) < 2:
        return None
    if toks[0] == "issue" and toks[1] in ("edit", "create"):
        return _issue_label_hit(pre + toks[2:], toks[1])
    if toks[0] == "api":
        return _api_label_hit(pre + toks[1:], list(prev))
    return None


def _scan(text, depth=0):
    # Command substitutions (`$(gh ...)`, backticks) are code: re-scan their
    # bodies, then scan the top-level segments. Loop/read bindings of THIS text
    # are recorded first so every later reference (including inside a body) sees them.
    _record_loops(text)
    if depth < 3:
        for body in _subst_bodies(text):
            hit = _scan(body, depth + 1)
            if hit:
                return hit
    prev = ()
    for seg in _statements(text):
        hit = _scan_segment(seg, depth, prev)
        if hit:
            return hit
        prev = seg
    return None


offending = _scan(cmd)

if offending is None:
    print("ALLOW")
else:
    print("DENY")
    print("\n".join(offending))
PY
)

VERDICT_LINE=${VERDICT%%$'\n'*}

case "$VERDICT_LINE" in
  ALLOW) exit 0 ;;
  DENY) ;;
  *) fail_closed ;;
esac

KIND="state"
STATE_NAME="unknown"
REPO_CLASS="ORCH"
mapfile -t VLINES <<< "$VERDICT"
[ -n "${VLINES[1]:-}" ] && KIND=${VLINES[1]}
[ -n "${VLINES[2]:-}" ] && STATE_NAME=${VLINES[2]}
[ -n "${VLINES[3]:-}" ] && REPO_CLASS=${VLINES[3]}

LIFECYCLE_CMD="npx tsx scripts/lifecycle.ts advance <issue> <to> [--evidence k=v] [--reason R --rationale T]"
TARGET_CMD="npx tsx scripts/target/target-board-move.ts <issue> <to> [--close-reason completed|not_planned] [--target <id>]"
FLAG_TAIL="Flag labels (glm-eligible, needs-design-concept, enhancement, provenance, money-critical, ...) and 'gh pr edit' labels are unaffected."
# The ORCH deny text is byte-for-byte the pre-#5782 literal (no money-critical).
ORCH_FLAG_TAIL="Flag labels (glm-eligible, needs-design-concept, enhancement, provenance, ...) and 'gh pr edit' labels are unaffected."

if [ "$KIND" = "unresolved" ]; then
  case "$REPO_CLASS" in
    TARGET) SEAM="the Target board move command: ${TARGET_CMD}" ;;
    UNRESOLVED) SEAM="the lifecycle CLI (${LIFECYCLE_CMD}) or, for the Target board, the Target board move command (${TARGET_CMD})" ;;
    *) SEAM="the lifecycle writer seam: ${LIFECYCLE_CMD}" ;;
  esac
  REASON="lifecycle-state-label-guard: refusing this Bash command — it removes a label this hook cannot resolve to a literal name (a loop variable over a non-literal list, a read binding, an unbound variable or a command substitution), so it could be removing a STATE label. Spell the label literally, or move state through ${SEAM}. A refusal from that command is final — do not fall back to gh. ${FLAG_TAIL}"
else
  case "$REPO_CLASS" in
    TARGET)
      REASON="lifecycle-state-label-guard: refusing this Bash command — it writes the Target board STATE label '${STATE_NAME}' directly on a GitHub issue. Target state labels move only through the Target board move command, which enforces the transition table: ${TARGET_CMD}. A refusal from that command is final — do not fall back to gh. ${FLAG_TAIL}"
      ;;
    UNRESOLVED)
      REASON="lifecycle-state-label-guard: refusing this Bash command — it writes the STATE label '${STATE_NAME}' directly on a GitHub issue in a repo this hook cannot resolve. Orchestrator state labels move only through the lifecycle writer seam (ADR-0047 D3): ${LIFECYCLE_CMD}. Target state labels move only through the Target board move command: ${TARGET_CMD}. A refusal from either command is final — do not fall back to gh. ${FLAG_TAIL}"
      ;;
    *)
      REASON="lifecycle-state-label-guard: refusing this Bash command — it writes the lifecycle STATE label '${STATE_NAME}' directly on a GitHub issue. State labels move only through the lifecycle writer seam (ADR-0047 D3), which journals the transition and enforces the table: ${LIFECYCLE_CMD}. A refusal from the CLI is final — do not fall back to gh. ${ORCH_FLAG_TAIL}"
      ;;
  esac
fi

trap - ERR
printf '%s\n' "$REASON" >&2
python3 -c "import json,sys
print(json.dumps({
  'hookSpecificOutput': {
    'hookEventName': 'PreToolUse',
    'permissionDecision': 'deny',
    'permissionDecisionReason': sys.argv[1]
  }
}))" "$REASON" >&2 || true
exit 2
