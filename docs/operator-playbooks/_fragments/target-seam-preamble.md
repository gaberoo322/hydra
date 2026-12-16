**Run this FIRST, before any other step in this playbook.** It resolves every
Target identity fact and the Target Manifest's risk surface through the ONE
seam (`scripts/target/print-target-facts.ts`, issue #4411) instead of a
hardcoded Target-identity literal. `src/target-config.ts` is the only owner of
defaults (ADR-0048) — this playbook never restates one. The autopilot session
env carries NO `HYDRA_TARGET_*` vars (`pace-gate.service` sets only
`HOME`/`PATH`), so a bare `$HYDRA_TARGET_*` read in prose would be empty; every
literal below is composed through this preamble instead.

```bash
# {{SKILL_NAME}}: resolve the Target seam. Aborts loudly on failure — a
# playbook must never proceed with an empty or guessed Target identity/risk
# surface (fail closed, mirroring decide.py's wire_or_retire_target
# withhold-on-unresolved invariant).
#
# Bind the Target id as a LITERAL: the value after the trailing `--target` in
# this skill's arguments, or '' when the arguments carry none (a manual run).
# Replace the angle-bracket text before running; never read $ARGUMENTS into
# the shell.
TARGET_ID='<the id after the trailing --target in the skill arguments, else empty>'
#
# NOTE: on failure, `--sh` mode writes NOTHING to stdout (only stderr) and
# exits 1 — so `eval "$(... --sh)" || abort` never fires: `$(...)` captures
# an empty string, and `eval ""` is a no-op that returns 0. Capture the
# output and its exit status SEPARATELY so the failure path actually aborts.
if [ -n "$TARGET_ID" ]; then
  _target_seam_sh="$(cd "$HOME/hydra" && npx tsx scripts/target/print-target-facts.ts --sh --target "$TARGET_ID")"
else
  # No id named (a manual run): the seam applies its own single-active-Target rule, or aborts listing the active ids.
  _target_seam_sh="$(cd "$HOME/hydra" && npx tsx scripts/target/print-target-facts.ts --sh)"
fi
_target_seam_rc=$?
if [ "$_target_seam_rc" -ne 0 ]; then
  echo "ABORT: target seam unresolved (print-target-facts.ts failed) — see stderr above" >&2
  exit 1
fi
eval "$_target_seam_sh"
unset _target_seam_sh _target_seam_rc
```

A Target skill receives its Target id as a trailing `--target <id>` pair after
every positional argument; the id is never a frontmatter argument. The seam
refuses an unknown, retired or onboarding id. Every later call to a CLI that
accepts `--target` passes `--target "${TARGET_NAME:?unset - re-run the seam preamble in this Bash call}"`.

This exports:

- `$TARGET_NAME` — the target slug: the registry id the seam resolved, and the id every later `--target` passes
- `$TARGET_BASE_BRANCH` — the Target repo's base branch (empty when the seam could not read it); read it as `${TARGET_BASE_BRANCH:?unset - re-run the seam preamble in this Bash call}` and never write a branch name
- `$TARGET_GH_REPO` — `owner/repo` — use for every `gh … --repo "$TARGET_GH_REPO"` call, never a literal repo
- `$TARGET_WS` — the target workspace absolute path — the root a per-cycle worktree branches from
- `$TARGET_SERVICE` — the systemd unit name — use for `journalctl --user -u "$TARGET_SERVICE"` / `systemctl --user status "$TARGET_SERVICE"`
- `$TARGET_WEB_URL` — the target's web base URL — probe `$TARGET_WEB_URL/api/health` etc., never a hardcoded port
- `$TARGET_APP_SUBDIR` — the manifest's `verify.appSubdir` (may be empty — the successor Target's declared shape, ADR-0013 amendment)
- `$TARGET_APP_DIR` — `$TARGET_WS` joined with `$TARGET_APP_SUBDIR` (empty subdir is the identity) — the directory the build/test/typecheck commands run from; never assume a hardcoded subdirectory nesting
- `$TARGET_RISK_SURFACE_JSON` — the manifest's `riskCritical.surface`, repo-relative-joined against `$TARGET_APP_SUBDIR`, JSON-encoded — the machine-readable carve-out `hydra-wire-or-retire` matches module paths against

It also exports the Target's **capabilities** (issue #5498) — what the Target
actually offers, probed from its own files by `scripts/target/target-capabilities.ts`
(the only place convention names are spelled). Each `TARGET_CAP_*` is the
convention value when present and the **empty string when absent**; the reasons
live in `$TARGET_CAPABILITIES_JSON`. Branch with `[ -n "$TARGET_CAP_X" ]` and
on the absent arm print `<step>: skipped (<reason>)` — an absent capability is
an explicit, logged skip, never a silent `2>/dev/null || true`:

- `$TARGET_CAP_E2E_SMOKE` / `$TARGET_CAP_ROUTE_SMOKE_SPEC` / `$TARGET_CAP_DESIGN_LANGUAGE_ADR` — end-to-end smoke script name, route-smoke spec path, design-language ADR path (visual QA needs all three)
- `$TARGET_CAP_DEADCODE_CHECK` / `$TARGET_CAP_DEADCODE_UPDATE` — the Target's dead-code check / baseline-update npm script names; `$TARGET_CAP_DEADCODE_BASELINE` — the baseline file path, relative to `$TARGET_WS`
- `$TARGET_CAP_KNIP_CONFIG` — the Target's knip config (file or `package.json` key), relative to `$TARGET_WS`; the dead-code scan needs it
- `$TARGET_CAP_WIRING_LEDGER` / `$TARGET_CAP_WIRING_LEDGER_GENERATOR` — wiring-status ledger path (relative to `$TARGET_WS`) and its generator script name
- `$TARGET_CAP_HEALTH_ROUTE` — the health route the Target serves (probe `$TARGET_WEB_URL$TARGET_CAP_HEALTH_ROUTE`)
- `$TARGET_CAP_AGENT_INSTRUCTIONS` / `$TARGET_CAP_DOMAIN_DOCS` / `$TARGET_CAP_CONTEXT_DOC` — the Target's own agent-instruction file, domain doc, and glossary (relative to `$TARGET_WS`)
- `$TARGET_CAPABILITIES_JSON` — the single machine-readable form (`{key: {ok, value|reason}}`)

For domain knowledge this playbook needs (research angles, incident families,
series/venue vocabulary, design-language rules) — read the target's own docs,
never restate them here: `$TARGET_WS/CONTEXT.md`, `$TARGET_WS/direction/vision.md`,
`$TARGET_WS/docs/agents/domain.md`. **Each of these is optional** — not every
Target carries every doc (issue #4525). Check with `[ -f <path> ]` first and
skip a missing one explicitly; a missing optional doc is never an error and
never an input to invent.
