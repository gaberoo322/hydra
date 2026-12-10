# Spike: Hydra skills and hooks as one project-scoped skills-dir plugin

Issue [#5926](https://github.com/gaberoo322/hydra/issues/5926). Run 2026-12-10 on
`claude --version` `2.1.333 (Claude Code)`, against the corpus at `ea0bd154c`.

**Verdict: GO**, with migration constraints. See [the end of this doc](#verdict-go).

## Method and isolation

Every result below comes from one driver script. It created its two scratch
directories with `mktemp -d`: `$CFG` (used as `CLAUDE_CONFIG_DIR`) and `$W` (fake
`HOME`, two throwaway git repositories, hook log). Each `claude` call inside it
went through this wrapper:

```bash
c() { env -i HOME="$W/home" PATH="$PATH" CLAUDE_CONFIG_DIR="$CFG" timeout 200 claude "$@" < /dev/null; }
```

Auth was a copy of `~/.claude/.credentials.json` reduced to the access token
(refresh token deleted, so a scratch session could not rotate the live one):

```bash
(umask 077; jq 'del(.claudeAiOauth.refreshToken) | {claudeAiOauth}' ~/.claude/.credentials.json > "$CFG/.credentials.json")
```

The plugin was hand-authored (`claude plugin init` was not run), and its skills
were the real generated corpus:

```bash
P=$CFG/skills/hydra
printf '{"name":"hydra","version":"0.0.1","description":"throwaway spike plugin"}\n' > "$P/.claude-plugin/plugin.json"
CLAUDE_SKILLS_DIR="$P/skills" bash scripts/sync-skills.sh
```

```
sync-skills summary:
  playbooks read: 39 (minus README)
  claude skills written: 39
  orphaned skills pruned: 0
  swept codex skills: 0
  errors: 0
```

The two repositories differ only in `.claude/settings.json`: `repo-on` has
`{"enabledPlugins":{"hydra@skills-dir":true}}` and `repo-off` has `{}`.

### Proof the live config was not touched

```
## BEFORE
1244f5dde7907f96ac7a4bdb720c0d7595f6295dfe77a589dae894c8b9e64050  /home/gabe/.claude/settings.json
a8935d45a5c123a3946712121de26512faf9f5d414d91c28eade1eab8f992ea9  /home/gabe/.claude/.credentials.json
skills tree: 63329336c777e36fee98bede8672ffa3cbb0d7673130f07a9437691812a166a2  -
skills entries: 41
## AFTER
1244f5dde7907f96ac7a4bdb720c0d7595f6295dfe77a589dae894c8b9e64050  /home/gabe/.claude/settings.json
a8935d45a5c123a3946712121de26512faf9f5d414d91c28eade1eab8f992ea9  /home/gabe/.claude/.credentials.json
skills tree: 06db51888893dc6d66def5c849ce0be8b1222dd3fbf535a522a7330cca2e48cd  -
skills entry listing unchanged
scratch removed
```

The tree hash (path, size, mtime) differs, so it was traced.
`find ~/.claude/skills -newermt '2026-12-10 14:20'` listed only three paths, all
under `~/.claude/skills/synced/<account>/` (the directory itself,
`.last-complete-round`, `manifest.json`), stamped 14:25:36. That is claude.ai
skill sync from the live account. No skill file or entry changed. Neither
checkout's tracked `.claude/settings.json` was edited.

Two departures from the design concept, both read-only or isolated:

- Before the spike, `claude --version`, `claude --help` and `claude plugin ...
  --help` were run without `CLAUDE_CONFIG_DIR`.
- An exploratory first pass used a hand-made `/tmp/spike5926` instead of
  `mktemp -d`. It was still a scratch `CLAUDE_CONFIG_DIR`. It was deleted, and
  nothing here is quoted from it.

## Q1. Per-project scoping

**Answer: yes.** Off at user scope plus on in project settings works. With no
entry anywhere the plugin loads globally.

Command, run from the named repository: `c plugin list | grep -A6 'hydra@'`.

| User `enabledPlugins` | Project `enabledPlugins` | Status |
| --- | --- | --- |
| absent | `{}` (`repo-off`) | `✔ loaded` |
| `false` | `true` (`repo-on`) | `✔ loaded` |
| `false` | `{}` (`repo-off`) | `✘ disabled` |
| absent | `false` (`repo-off`) | `✘ disabled` |

For the second row the CLI adds:

```
Note: Disabled in ~/.claude/settings.json but still loads — project settings enable it, which overrides your user setting
```

(The `~/.claude` in that message is the CLI's fixed wording. The file read was
`$CFG/settings.json`.)

Confirmed in real sessions, with user scope `false`:

```bash
c -p 'Reply with the single word ok.' --model haiku --output-format stream-json --verbose > init.jsonl
jq -c 'select(.type=="system" and .subtype=="init") | {plugins:[.plugins[].source|select(test("skills-dir"))], hydra_skills:([.skills[]|select(startswith("hydra:"))]|length), sample:[.skills[]|select(test("hydra-(dev|qa)$"))]}' init.jsonl
```

```
repo-on   {"plugins":["hydra@skills-dir"],"hydra_skills":39,"sample":["hydra:hydra-dev","hydra:hydra-qa"]}
repo-off  {"plugins":[],"hydra_skills":0,"sample":[]}
```

## Q2. Name resolution

**Answer: the plain name still resolves**, in all three forms, as long as no flat
user skill of the same name exists.

The target was a probe skill added to the plugin, `hydra-probe`, whose body asks
for the code `PLUGIN-PROBE-7731`. Each call:

```bash
c -p "$prompt" --model haiku --allowedTools Skill --output-format stream-json --verbose
```

| Form | `repo-on` | `repo-off` |
| --- | --- | --- |
| `/hydra-probe` | resolves | does not resolve |
| `/hydra:hydra-probe` | resolves | does not resolve |
| ``Invoke the `hydra-probe` skill (via the Skill tool) on **issue #1** of example/repo (anchor `issue-1`).`` (the `render-dispatch.py` shape) | resolves, 3 of 3 | does not resolve |
| Skill tool forced to the literal bare `hydra-probe` | resolves | does not resolve |

Verbatim, dispatch sentence in `repo-on` (the model chose the namespaced name):

```
{"tool":"Skill","input":{"skill":"hydra:hydra-probe","args":"example/repo issue #1 (anchor issue-1)"}}
Launching skill: hydra:hydra-probe
```

Verbatim, literal bare name in `repo-on`:

```
{"tool":"Skill","input":{"skill":"hydra-probe"}}
Launching skill: hydra-probe
```

Verbatim, `repo-off`:

```
{"tool":"Skill","input":{"skill":"hydra-probe"}}
<tool_use_error>Unknown skill: hydra-probe</tool_use_error>
```

``Invoke the `hydra:hydra-probe` skill (via the Skill tool).`` also resolves in
`repo-on`. So `render-dispatch.py` and `classes.json` do not have to be rewritten
for names to resolve.

"Resolves" means the skill launched or its body was expanded. Haiku sometimes
treated the one-line probe body as suspicious and did not act on it, which is a
property of the probe text, not of resolution.

**Collision.** A second `hydra-probe` was added as a flat user skill at
`$CFG/skills/hydra-probe/` (code `USER-PROBE-1188`), with the plugin on:

| Form | Which skill ran |
| --- | --- |
| `/hydra-probe` | user (`USER-PROBE-1188`) |
| literal bare `hydra-probe` | user (`USER-PROBE-1188`) |
| `/hydra:hydra-probe` | plugin (`PLUGIN-PROBE-7731`) |

## Q3. Hooks

**Answer: plugin `hooks/hooks.json` runs, in top-level sessions and in
worktree-isolated Agent subagents. There is `no stable order`** relative to
settings-file hooks.

The same `SessionStart` and `PreToolUse` (`Bash`) command hook was registered
three times, in `$P/hooks/hooks.json`, `$CFG/settings.json` and
`repo-on/.claude/settings.json` (committed, so the worktree carries it), each with
its own tag. The hook appends one line to a log:

```bash
ts=$(date +%s.%N)
jq -r --arg ts "$ts" --arg tag "$1" '[$ts, $tag, .hook_event_name, (if .agent_id then "subagent" else "main" end), .cwd, (.tool_input.command // "-")] | @tsv' >> hooks.log
```

Four repeats of:

```bash
c -p 'First run the Bash command `echo main-marker`. Then use the Agent tool once, with isolation "worktree" and run_in_background false, asking the subagent to run the Bash command `echo sub-marker` and then reply done. Then reply done.' --model haiku --allowedTools Bash Agent
```

Repeat 1, verbatim (paths shortened by the hook's `jq`):

```
1796941534.755055076  PROJECT-SETTINGS  SessionStart  main      repo-on                              -
1796941534.755103420  PLUGIN            SessionStart  main      repo-on                              -
1796941534.754666198  USER-SETTINGS     SessionStart  main      repo-on                              -
1796941535.996868374  USER-SETTINGS     PreToolUse    main      repo-on                              echo main-marker
1796941535.998814958  PROJECT-SETTINGS  PreToolUse    main      repo-on                              echo main-marker
1796941536.001912811  PLUGIN            PreToolUse    main      repo-on                              echo main-marker
1796941539.739956880  PROJECT-SETTINGS  PreToolUse    subagent  repo-on/.claude/worktrees/agent-<id>  echo sub-marker
1796941539.749204258  PLUGIN            PreToolUse    subagent  repo-on/.claude/worktrees/agent-<id>  echo sub-marker
1796941539.749157336  USER-SETTINGS     PreToolUse    subagent  repo-on/.claude/worktrees/agent-<id>  echo sub-marker
```

All three tags fired for every event in all four repeats. Earliest-to-latest by
timestamp (`P` plugin, `U` user settings, `J` project settings):

| Repeat | `SessionStart` | `PreToolUse` main | `PreToolUse` subagent |
| --- | --- | --- | --- |
| 1 | U J P | U J P | J U P |
| 2 | U J P | U J P | U J P |
| 3 | U J P | J P U | J P U |
| 4 | P U J | U P J | J U P |

The timestamps are milliseconds apart, consistent with hooks started in parallel.

**Not determined:** whether a plugin `PreToolUse` hook that denies (exit 2) blocks
the call. Only marker hooks were run. The migration has to verify this before it
moves any fence into the plugin.

## Q4. Always-on cost

**Answer: about 4.2k tokens in-session for this corpus, the same as the same
skills installed flat.** `claude plugin details` reports a higher ~5,769.

```bash
c plugin details hydra@skills-dir     # from repo-on
```

```
Component inventory
  Skills (39)  hydra-architect, hydra-architecture-scan, hydra-autopilot, ... zoom-out
  Agents (0)
  Hooks (0)
  MCP servers (0)
  LSP servers (0)

Projected token cost
  Always-on:   ~5,769 tok   added to every session

Per-component (rounded)
  component                           always-on  on-invoke
  zoom-out                                  ~80       ~120
  thermo-nuclear-code-quality-review       ~160      ~7.3k
  hydra-wire-or-retire                     ~160      ~9.1k
  hydra-wayfinder                          ~130      ~8.6k
  hydra-tool-scout                         ~160        ~8k
  hydra-tickets                            ~140      ~6.9k
  hydra-target-sweep                       ~140      ~9.2k
  hydra-target-retro                       ~200      ~5.9k
  hydra-target-research                    ~150        ~9k
  hydra-target-qa                          ~170     ~14.6k
  hydra-target-incident                    ~180      ~7.3k
  hydra-target-experiment                  ~140      ~3.5k
  hydra-target-discover                    ~150      ~5.4k
  hydra-target-cleanup                     ~150     ~10.6k
  hydra-target-build                       ~140     ~33.9k
  hydra-sweep                              ~120      ~6.5k
  hydra-skill-prune                        ~170      ~4.5k
  hydra-review                             ~260       ~17k
  hydra-retro                              ~210      ~7.7k
  hydra-research                           ~150      ~7.7k
  hydra-qa                                 ~110     ~22.2k
  hydra-prospect                           ~150      ~1.1k
  hydra-prd                                ~160      ~6.8k
  hydra-pr-rebase                           ~90      ~1.7k
  hydra-issue-research                     ~110      ~1.6k
  hydra-hitl-grill                         ~230      ~4.4k
  hydra-grill                              ~140     ~11.5k
  hydra-epic-sprint                        ~220      ~6.7k
  hydra-epic-close                          ~90      ~3.4k
  hydra-doctor                              ~90      ~3.1k
  hydra-discover                           ~140      ~6.7k
  hydra-digest                             ~110      ~2.2k
  hydra-dev                                ~100      ~4.8k
  hydra-design-qa                          ~140      ~4.8k
  hydra-cleanup                            ~180      ~3.9k
  hydra-branch-prune                       ~130      ~1.3k
  hydra-autopilot                          ~100     ~34.2k
  hydra-architecture-scan                  ~200     ~15.4k
  hydra-architect                          ~160      ~3.2k
```

Measured in-session with `c -p '/context' --model haiku`, taking the `Skills`
category row and summing the rows that belong to this corpus (`Hooks (0)` above is
because the Q3 marker hooks were added to the plugin after this step):

| Layout | `Skills` category | Corpus rows |
| --- | --- | --- |
| plugin on (`repo-on`) | 9.9k | 32 rows, 4,270 tok |
| plugin off (`repo-off`) | 5.7k | 0 rows |
| same corpus as flat user skills (today) | 9.9k | 32 rows, 4,200 tok |

Description size of the same corpus, re-measured from the generated frontmatter:

```
all: 39 skills, name+description 10004 chars, ~2501 tok at 4 chars/tok
model-invocable: 32 skills, name+description 7820 chars, ~1955 tok at 4 chars/tok
```

- Seven of the 39 carry `disable-model-invocation: true` and are absent from
  `/context`. `plugin details` still prices them, so a consumer such as
  `hydra-skill-prune` or the skill-size ratchet must filter them out.
- The issue's ~3.5k figure does not match any of these measures. Use ~4.2k
  (`/context`); four characters per token undercounts it by about half.
- The corpus is 39 skills: 37 `hydra-*`, plus
  `thermo-nuclear-code-quality-review` and `zoom-out` (the issue says 38).

## Not covered

- A real autopilot dispatch, and `hydra-betting`, were not exercised.
- Sibling reference files inside a plugin skill (`hydra-dev-child-flow.md` and
  similar): in default permission mode, reading a file under the scratch skills
  directory asked for approval. Whether unattended dispatches hit this was not
  tested, for either layout.
- #4965 is closed, but `~/.claude/skills/hydra-dev/.claude/settings.json` is
  still on disk. Not touched here.

## Verdict: GO

**Deciding finding:** a `<name>@skills-dir` plugin that is disabled at user scope
loads in a project whose settings enable it, and does not load elsewhere. The
scoping benefit the proposal rests on exists.

Next step: chart a wayfinder map for the migration (issue step 2). This spike
files nothing and changes no code. The map has to carry these constraints, each
observed below:

1. The plugin is **on by default**. Scoping needs an explicit
   `"hydra@skills-dir": false` in `~/.claude/settings.json`, which is an operator
   file, plus `true` in each project that uses it (`hydra`, and `hydra-betting`).
2. A leftover flat `~/.claude/skills/<skill>/` **shadows** the plugin skill of the
   same bare name, for both `/<skill>` and a bare Skill-tool call. Cutover has to
   delete the flat copies. `sync-skills.sh`'s orphan prune keys on the playbook
   still existing, so it would not remove them.
3. **Hook order is not stable** across plugin, user and project hooks. No fence
   may depend on running before or after another hook.
4. Given the dispatch sentence with a bare name, the model usually passes the
   **namespaced** `hydra:<skill>` to the Skill tool. Anything that matches on the
   skill name has to accept both spellings.
5. Packaging does not change the cost inside an enabled project. The saving is
   about 4.2k tokens in each session where the plugin is off.
