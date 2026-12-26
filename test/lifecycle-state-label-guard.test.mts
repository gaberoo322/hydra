/**
 * Regression tests for the lifecycle state-label deny hook (issue #5322,
 * ADR-0047 Decision 3 / Decision 7).
 *
 * `scripts/claude-hooks/lifecycle-state-label-guard.sh` is a PreToolUse Bash
 * hook that DENIES a hand-written write of one of the 13 lifecycle STATE
 * labels (`gh issue edit|create` label flags, mutating `gh api .../labels`)
 * and names the lifecycle CLI. Flag labels, reads, `gh pr edit` and the CLI
 * itself are allowed. Tested like gh-label-delete-guard: spawn the hook with
 * JSON stdin and read the exit code / stderr.
 *
 * Several command strings are built by concatenation so the LIVE sibling
 * guards in this repo's own session never see a literal write.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { OPEN_STATES } from "../src/lifecycle/index.ts";
import { TARGET_STATES } from "../src/target/board-move.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOOK = resolve(REPO_ROOT, "scripts/claude-hooks/lifecycle-state-label-guard.sh");

function runHook(payload: unknown, raw?: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const input = raw !== undefined ? raw : JSON.stringify(payload);
  const r = spawnSync("bash", [HOOK], { input, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function bash(command: string) {
  return { tool_name: "Bash", tool_input: { command } };
}

const GH_EDIT = "gh issue " + "edit";
const GH_CREATE = "gh issue " + "create";
const GH_API = "gh " + "api";
const ADD = "--add-" + "label";
const REMOVE = "--remove-" + "label";

function assertDeny(command: string): void {
  const r = runHook(bash(command));
  assert.equal(r.status, 2, `expected deny for: ${command}; got ${r.status}; stderr=${r.stderr}`);
}

function assertAllow(command: string): void {
  const r = runHook(bash(command));
  assert.equal(r.status, 0, `expected allow for: ${command}; got ${r.status}; stderr=${r.stderr}`);
}

describe("lifecycle-state-label-guard: denies direct state-label writes", () => {
  test("gh issue edit --add-label in-progress", () => {
    assertDeny(`${GH_EDIT} 42 ${ADD} in-progress`);
  });

  test("the child-flow two-flag form (continuation lines)", () => {
    assertDeny(
      `${GH_EDIT} "$ISSUE_NUMBER" --repo gaberoo322/hydra \\\n  ${REMOVE} ready-for-agent \\\n  ${ADD} in-progress`,
    );
  });

  test("--add-label=needs-qa (equals form)", () => {
    assertDeny(`${GH_EDIT} 42 ${ADD}=needs-qa`);
  });

  test("single-quoted, double-quoted and comma-list operands", () => {
    assertDeny(`${GH_EDIT} 42 ${ADD} 'needs-qa'`);
    assertDeny(`${GH_EDIT} 42 ${ADD} "needs-qa"`);
    assertDeny(`${GH_EDIT} 42 ${ADD} "enhancement,needs-triage"`);
  });

  test("a remove of a state label is denied too", () => {
    assertDeny(`${GH_EDIT} 42 ${REMOVE} ready-for-agent`);
  });

  test("gh issue create --label needs-triage and -l ready-for-agent", () => {
    assertDeny(`${GH_CREATE} --title t --label needs-triage`);
    assertDeny(`${GH_CREATE} --title t -l ready-for-agent`);
  });

  test("gh api labels POST naming a state via labels[]=", () => {
    assertDeny(`${GH_API} repos/gaberoo322/hydra/issues/42/labels -f 'labels[]=in-progress'`);
  });

  test("gh api single-label DELETE path naming a state", () => {
    assertDeny(`${GH_API} -X ` + "DELETE" + ` repos/gaberoo322/hydra/issues/42/labels/ready-for-agent`);
  });

  test("gh api raw JSON payload naming a state", () => {
    assertDeny(`${GH_API} repos/gaberoo322/hydra/issues/42/labels --input - <<< '{"labels":["needs-qa"]}'`);
    assertDeny(`${GH_API} -X POST repos/gaberoo322/hydra/issues/42/labels -f name=blocked`);
  });

  test("after a leading VAR=state binding", () => {
    assertDeny(`L=in-progress; ${GH_EDIT} 42 ${ADD} "$L"`);
  });

  test("every one of the 13 states is denied", () => {
    for (const s of OPEN_STATES) assertDeny(`${GH_EDIT} 7 ${ADD} ${s}`);
  });

  test("deny payload shape names the CLI and ADR-0047 D3", () => {
    const r = runHook(bash(`${GH_EDIT} 42 ${ADD} in-progress`));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /npx tsx scripts\/lifecycle\.ts advance <issue> <to>/);
    assert.match(r.stderr, /ADR-0047 D3/);
    const jsonLine = r.stderr.split("\n").find((l) => l.startsWith("{"));
    assert.ok(jsonLine, "stderr carries the JSON deny payload");
    const parsed = JSON.parse(jsonLine);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
  });
});

describe("lifecycle-state-label-guard: allows everything else", () => {
  test("flag labels on issue edit / create", () => {
    for (const flag of [
      "glm-eligible",
      "needs-design-concept",
      "enhancement",
      "conflict-fix-attempted",
      "keep-open",
      "target-backlog",
      "wayfinder:map",
      "architecture-scan",
    ]) {
      assertAllow(`${GH_EDIT} 42 ${ADD} ${flag}`);
      assertAllow(`${GH_CREATE} --title t --label ${flag}`);
    }
    assertAllow(`${GH_EDIT} 42 ${ADD} "enhancement,glm-eligible"`);
  });

  test("a flag label whose name merely contains a state is allowed", () => {
    assertAllow(`${GH_EDIT} 42 ${ADD} blocked-by-vendor`);
    assertAllow(`${GH_EDIT} 42 ${ADD} not-needs-qa`);
  });

  test("gh pr edit labels are PR flags", () => {
    assertAllow(`gh pr ` + `edit 42 ${ADD} ready-for-human`);
  });

  test("read verbs", () => {
    assertAllow("gh issue list --label ready-for-agent");
    assertAllow("gh issue view 42 --json labels");
    assertAllow(`${GH_API} repos/o/r/issues/42/labels`);
    assertAllow("gh search issues --label in-progress");
  });

  test("flag-label gh api writes", () => {
    assertAllow(`${GH_API} repos/o/r/issues/42/labels -f 'labels[]=glm-eligible'`);
    assertAllow(`${GH_API} -X ` + "DELETE" + ` repos/o/r/issues/42/labels/glm-eligible`);
  });

  test("the lifecycle CLI itself, and a chain with a comment", () => {
    assertAllow("npx tsx scripts/lifecycle.ts advance 42 needs-qa --evidence pr=7");
    assertAllow(
      "npx tsx scripts/lifecycle.ts advance 42 needs-qa --evidence pr=7 && gh issue comment 42 --body done",
    );
  });

  test("recover-stale.sh is not inspected", () => {
    assertAllow("bash scripts/autopilot/recover-stale.sh");
  });

  test("echo / comment mentions", () => {
    assertAllow(`echo "${GH_EDIT} 42 ${ADD} in-progress"`);
    assertAllow(`# ${GH_EDIT} 42 ${ADD} in-progress`);
  });

  test("issue create on the Target board is a birth, not a move; a Target state edit is denied", () => {
    assertAllow(`${GH_CREATE} --repo "$TARGET_GH_REPO" --title t --label blocked`);
    assertDeny(`${GH_EDIT} 42 --repo owner/target ${ADD} ready-for-agent`);
    assertDeny(`${GH_EDIT} 42 --repo gaberoo322/hydra ${ADD} ready-for-agent`);
  });

  test("an unresolvable $VAR operand fails open", () => {
    assertAllow(`${GH_EDIT} 42 ${ADD} "$NEWSTATE"`);
  });
});

describe("lifecycle-state-label-guard: fail-open on bad input", () => {
  test("non-Bash tool", () => {
    const r = runHook({ tool_name: "Read", tool_input: { file_path: "/x" } });
    assert.equal(r.status, 0);
  });

  test("malformed JSON", () => {
    const r = runHook(null, "{not json");
    assert.equal(r.status, 0);
  });

  test("empty command", () => {
    const r = runHook(bash(""));
    assert.equal(r.status, 0);
  });

  test("missing tool_input", () => {
    const r = runHook({ tool_name: "Bash" });
    assert.equal(r.status, 0);
  });
});

describe("lifecycle-state-label-guard: vocabulary drift (INV-8)", () => {
  test("the embedded state list equals OPEN_STATES", () => {
    const src = readFileSync(HOOK, "utf8");
    const block = /LIFECYCLE_STATES_BEGIN([\s\S]*?)LIFECYCLE_STATES_END/.exec(src);
    assert.ok(block, "BEGIN/END markers present");
    const embedded = [...block[1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepEqual(new Set(embedded), new Set(OPEN_STATES));
    assert.equal(embedded.length, OPEN_STATES.length, "no duplicates");
  });
});

describe("lifecycle-state-label-guard: Target vocabulary drift", () => {
  test("the embedded Target state list equals TARGET_STATES", () => {
    const src = readFileSync(HOOK, "utf8");
    const block = /TARGET_STATES_BEGIN([\s\S]*?)TARGET_STATES_END/.exec(src);
    assert.ok(block, "BEGIN/END markers present");
    const embedded = [...block[1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepEqual(new Set(embedded), new Set(TARGET_STATES));
    assert.equal(embedded.length, TARGET_STATES.length, "no duplicates");
  });
});

describe("lifecycle-state-label-guard: performance", () => {
  test("median of 5 runs under 1000ms", () => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      const r = runHook(bash(`${GH_EDIT} 42 ${ADD} enhancement`));
      samples.push(Date.now() - start);
      assert.equal(r.status, 0);
    }
    samples.sort((a, b) => a - b);
    assert.ok(samples[2] < 1000, `guard median ${samples[2]}ms (samples ${samples.join(",")})`);
  });
});

describe("lifecycle-state-label-guard: QA round-2 hardening (#5322)", () => {
  // finding 1 (high): shell keywords stay as leading tokens
  test("denies a state write behind do/then/else/( { ! keywords", () => {
    assertDeny(`for n in 1 2; do ${GH_EDIT} $n ${ADD} needs-qa; done`);
    assertDeny(`if true; then ${GH_EDIT} 5 ${ADD} needs-qa; fi`);
    assertDeny(`(${GH_EDIT} 5 ${ADD} needs-qa)`);
    assertDeny(`{ ${GH_EDIT} 5 ${ADD} needs-qa; }`);
  });
  test("keyword-wrapped FLAG label write is still allowed (sibling pin)", () => {
    assertAllow(`for n in 1 2; do ${GH_EDIT} $n ${ADD} glm-eligible; done`);
    assertAllow(`if true; then ${GH_EDIT} 5 ${ADD} enhancement; fi`);
  });

  // finding 8: wrapper bypasses
  test("denies bash -c / sh -c / xargs / timeout / sudo -u wrappers", () => {
    assertDeny(`bash -c '${GH_EDIT} 5 ${ADD} needs-qa'`);
    assertDeny(`sh -lc "${GH_EDIT} 5 ${ADD} needs-qa"`);
    assertDeny(`echo 5 | xargs -I{} ${GH_EDIT} {} ${ADD} needs-qa`);
    assertDeny(`timeout 5 ${GH_EDIT} 5 ${ADD} needs-qa`);
    assertDeny(`sudo -u bob ${GH_EDIT} 5 ${ADD} needs-qa`);
  });
  test("wrapped FLAG label writes and wrapped reads stay allowed (sibling pin)", () => {
    assertAllow(`bash -c '${GH_EDIT} 5 ${ADD} glm-eligible'`);
    assertAllow(`timeout 5 ${GH_EDIT} 5 ${ADD} enhancement`);
    assertAllow(`bash -c 'gh issue list --label ready-for-agent'`);
  });

  // finding 4: PATCH payload scanning limited to label-bearing fields
  test("PATCH issues/N: state word in title is not a label write", () => {
    assertAllow(`${GH_API} -X PATCH repos/gaberoo322/hydra/issues/5 -f title='unblock: blocked on X' -f 'labels[]=bug'`);
  });
  test("PATCH issues/N: state in labels[] is still denied (sibling pin)", () => {
    assertDeny(`${GH_API} -X PATCH repos/gaberoo322/hydra/issues/5 -f title=t -f 'labels[]=blocked'`);
  });

  // finding 9: GraphQL label mutation
  test("gh api graphql label mutation naming a state is denied", () => {
    assertDeny(`${GH_API} graphql -f query='mutation { addLabelsToLabelable(input:{labelableId:"X", labelIds:["needs-qa"]}) { clientMutationId } }'`);
  });
  test("gh api graphql read query naming a state is allowed (sibling pin)", () => {
    assertAllow(`${GH_API} graphql -f query='{ repository(owner:"a",name:"b") { label(name:"needs-qa") { id } } }'`);
  });

  // finding 7: --repo exemption narrowed to the Target idiom
  test("--repo $TARGET_REPO (not the sanctioned idiom) is inspected", () => {
    assertDeny(`${GH_EDIT} 5 --repo $TARGET_REPO ${ADD} in-progress`);
  });
  test("--repo $TARGET_GH_REPO is the Target class: a state edit is denied", () => {
    assertDeny(`${GH_EDIT} 5 --repo "$TARGET_GH_REPO" ${ADD} in-progress`);
  });

  // finding 5: INV-7 fail-closed when the python verdict machinery crashes
  function runWithBrokenVerdictPython(command: string) {
    const dir = mkdtempSync(join(tmpdir(), "lsg-shim-"));
    const real = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
    const shim = join(dir, "python3");
    // The JSON-parse call uses `-c`; the verdict script is fed on stdin as `-`.
    writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "-" ]; then exit 1; fi\nexec ${real} "$@"\n`);
    chmodSync(shim, 0o755);
    const r = spawnSync("bash", [HOOK], {
      input: JSON.stringify(bash(command)),
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    return r.status;
  }
  test("verdict crash on a suspect command fails closed (exit 2)", () => {
    assert.equal(runWithBrokenVerdictPython(`${GH_EDIT} 5 ${ADD} needs-qa`), 2);
  });
  test("verdict crash on an unrelated command exits 0 (sibling pin)", () => {
    assert.equal(runWithBrokenVerdictPython("ls -la"), 0);
  });
});

// QA round 4 (operator ruling): the shell-parsing pipeline is hand-copied from
// gh-label-delete-guard.sh; until a shared module is extracted (follow-up), a
// parity test keeps the two tokenisations in agreement over one corpus.
describe("lifecycle-state-label-guard: tokenisation parity with gh-label-delete-guard", () => {
  const DELETE_HOOK = resolve(REPO_ROOT, "scripts/claude-hooks/gh-label-delete-guard.sh");

  /** Extract a hook's embedded python, cut before its verdict logic, and
   *  print the post-resolution segments (each joined by a space) for `cmd`. */
  function segmentsVia(hookPath: string, envVar: string, cmd: string): string[] {
    const src = readFileSync(hookPath, "utf8");
    const start = src.indexOf("<<'PY'");
    assert.ok(start >= 0, `${hookPath}: no embedded python`);
    const body = src.slice(src.indexOf("\n", start) + 1, src.indexOf("\nPY\n", start));
    const cut = body.search(/^offending(_issue)? = /m);
    assert.ok(cut > 0, `${hookPath}: verdict marker not found`);
    const prog =
      body.slice(0, cut) +
      "\nimport json as _j\n" +
      "_s = _segments(cmd)\n" +
      "print(_j.dumps([x if isinstance(x, str) else ' '.join(x) for x in _s]))\n";
    const r = spawnSync("python3", ["-c", prog], {
      encoding: "utf8",
      env: { ...process.env, [envVar]: cmd },
    });
    assert.equal(r.status, 0, `python failed for ${hookPath}: ${r.stderr}`);
    return JSON.parse(r.stdout);
  }

  const CORPUS = [
    "gh issue view 5 --json labels",
    "FOO=needs-qa; gh issue edit 5 --add-label $FOO",
    "export L=blocked && gh issue edit 5 --add-label \"$L\"",
    "cat <<'EOF' | tee out.txt\nbody with 'quote\nEOF\ngh issue list",
    "gh issue edit 5 \\\n  --add-label x",
    "printf -v L %s needs-qa; gh issue edit 5 --add-label $L",
    "read L <<< needs-qa; gh issue edit 5 --add-label $L",
    "echo 'a; b' && gh api repos/o/r/issues/5/labels -f 'labels[]=bug'",
    "for n in 1 2; do gh issue edit $n --add-label bug; done",
    "ls | grep foo || true",
  ];

  for (const cmd of CORPUS) {
    test(`segments agree: ${JSON.stringify(cmd).slice(0, 60)}`, () => {
      const a = segmentsVia(HOOK, "LIFECYCLE_GUARD_CMD", cmd);
      const b = segmentsVia(DELETE_HOOK, "GH_LABEL_GUARD_CMD", cmd);
      assert.deepEqual(a, b);
    });
  }
});

describe("lifecycle-state-label-guard: QA round-4 bypasses (operator ruling)", () => {
  // high: gh's {owner}/{repo} / :owner/:repo placeholders mean THIS repo.
  test("gh api repos/{owner}/{repo}/issues/N/labels naming a state is denied", () => {
    assertDeny(`${GH_API} -X POST 'repos/{owner}/{repo}/issues/5/labels' -f 'labels[]=needs-qa'`);
  });
  test("gh api repos/:owner/:repo/issues/N/labels naming a state is denied", () => {
    assertDeny(`${GH_API} -X POST repos/:owner/:repo/issues/5/labels -f 'labels[]=needs-qa'`);
  });
  test("a placeholder repo with a FLAG label stays allowed; a literal foreign repo is the Target class (sibling pins)", () => {
    assertAllow(`${GH_API} -X POST 'repos/{owner}/{repo}/issues/5/labels' -f 'labels[]=bug'`);
    assertDeny(`${GH_API} -X POST repos/someone/else/issues/5/labels -f 'labels[]=needs-qa'`);
    assertAllow(`${GH_API} -X POST repos/someone/else/issues/5/labels -f 'labels[]=bug'`);
  });
  // medium: gh reached through substitution / eval / find -exec.
  test("gh behind $( ), backticks, eval and find -exec is denied", () => {
    assertDeny(`echo $(${GH_EDIT} 5 ${ADD} needs-qa)`);
    assertDeny("echo `" + GH_EDIT + " 5 " + ADD + " needs-qa`");
    assertDeny(`eval "${GH_EDIT} 5 ${ADD} needs-qa"`);
    assertDeny(`find . -name x -exec ${GH_EDIT} 5 ${ADD} needs-qa \\;`);
  });
  test("the same indirections with a FLAG label or a read stay allowed (sibling pins)", () => {
    assertAllow(`echo $(${GH_EDIT} 5 ${ADD} bug)`);
    assertAllow("echo `gh issue view 5 --json labels`");
    assertAllow(`eval "${GH_EDIT} 5 ${ADD} glm-eligible"`);
    assertAllow(`find . -name x -exec ${GH_EDIT} 5 ${ADD} bug \\;`);
    assertAllow("echo $(date) needs-qa");
  });
  // QA round 4: nested parentheses, repo spellings, last --repo wins.
  test("nested $( ) with parenthesised bodies is denied (also inside bash -c)", () => {
    assertDeny(`echo $(${GH_EDIT} 5 ${ADD} needs-qa --body "$(date)")`);
    assertDeny(`bash -c 'echo $(${GH_EDIT} 5 ${ADD} needs-qa --body "$(date)")'`);
  });
  test("nested $( ) with a FLAG label stays allowed (sibling pin)", () => {
    assertAllow(`echo $(${GH_EDIT} 5 ${ADD} bug --body "$(date)")`);
  });
  test("alternate spellings of this repo are inspected, not exempt", () => {
    for (const r of ["gaberoo322/hydra.git", "https://github.com/gaberoo322/hydra", "github.com/gaberoo322/hydra", "GaberOO322/Hydra/"]) {
      assertDeny(`${GH_EDIT} 5 --repo ${r} ${ADD} needs-qa`);
    }
    assertDeny(`${GH_EDIT} 5 --repo https://github.com/someone/else ${ADD} needs-qa`);
    assertAllow(`${GH_EDIT} 5 --repo https://github.com/someone/else ${ADD} enhancement`);
  });
  test("the LAST --repo operand decides", () => {
    assertDeny(`${GH_EDIT} 5 --repo other/x --repo gaberoo322/hydra ${ADD} needs-qa`);
    assertDeny(`${GH_EDIT} 5 --repo gaberoo322/hydra --repo other/x ${ADD} needs-qa`);
    assertAllow(`${GH_EDIT} 5 --repo gaberoo322/hydra --repo other/x ${ADD} enhancement`);
  });
});

describe("lifecycle-state-label-guard: -R ordering and documented gaps (PR #5426 operator ruling)", () => {
  test("global -R other then subcommand --repo this repo is denied (subcommand --repo wins)", () => {
    assertDeny(`gh -R other/x issue edit 5 ${ADD} needs-qa --repo gaberoo322/hydra`);
  });
  test("global -R this repo then subcommand --repo other is the Target class (denied; flag label allowed)", () => {
    assertDeny(`gh -R gaberoo322/hydra issue edit 5 ${ADD} needs-qa --repo other/x`);
    assertAllow(`gh -R gaberoo322/hydra issue edit 5 ${ADD} enhancement --repo other/x`);
  });
  test("gh -R this repo api graphql naming a state is denied (round-6 regression)", () => {
    assertDeny(`gh -R gaberoo322/hydra api graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } needs-qa'`);
  });
  test("gh api graphql without -R naming a state stays denied (sibling pin)", () => {
    assertDeny(`${GH_API} graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } needs-qa'`);
  });
  test("gh api -X POST graphql naming a state is denied (round-7)", () => {
    assertDeny(`gh api -X POST graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } needs-qa'`);
  });
  test("gh api -H x graphql naming a state is denied (round-7)", () => {
    assertDeny(`gh api -H 'Accept: x' graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } needs-qa'`);
  });
  test("gh api -X POST graphql with no state word stays allowed (sibling pin)", () => {
    assertAllow(`gh api -X POST graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } bug'`);
  });
  test("gh -R this repo api graphql with no state word stays allowed (sibling pin)", () => {
    assertAllow(`gh -R gaberoo322/hydra api graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } bug'`);
  });
  test("REST labels write with --jq graphql flag value is denied (round-8)", () => {
    assertDeny(`${GH_API} repos/gaberoo322/hydra/issues/1/labels -f 'labels[]=needs-qa' --jq graphql`);
  });
  test("REST labels write with --jq graphql and no state word stays allowed (sibling pin)", () => {
    assertAllow(`${GH_API} repos/gaberoo322/hydra/issues/1/labels -f 'labels[]=bug' --jq graphql`);
  });
  test("attached -f body flag naming a state is denied (round-8)", () => {
    assertDeny(`${GH_API} repos/gaberoo322/hydra/issues/5/labels -f'labels[]=needs-qa'`);
  });
  test("attached -f body flag with a non-state label stays allowed (sibling pin)", () => {
    assertAllow(`${GH_API} repos/gaberoo322/hydra/issues/5/labels -f'labels[]=bug'`);
  });
  test("piped body into --input - naming a state is denied (round-8)", () => {
    assertDeny(`echo '{"labels":["needs-qa"]}' | ${GH_API} repos/gaberoo322/hydra/issues/5/labels --input -`);
  });
  test("piped body into --input - with a non-state label stays allowed (sibling pin)", () => {
    assertAllow(`echo '{"labels":["bug"]}' | ${GH_API} repos/gaberoo322/hydra/issues/5/labels --input -`);
  });
  test("known gaps are pinned as currently allowed", () => {
    assertAllow(`${GH_EDIT} 5 ${ADD} $'needs-qa'`);
    assertAllow(`${GH_EDIT} 5 ${ADD} $(echo needs-qa)`);
    assertAllow(`bash <<< "${GH_EDIT} 5 ${ADD} needs-qa"`);
  });
});

describe("lifecycle-state-label-guard: flag-only creates the playbooks now emit (#5561)", () => {
  test("tool-scout create (enhancement + tool-scout flags) is ALLOWED", () => {
    assertAllow(`${GH_CREATE} --repo gaberoo322/hydra --title "scout: x" --label enhancement --label tool-scout --body-file /tmp/b.md`);
  });

  test("skill-prune create (skill-prune flag only) is ALLOWED", () => {
    assertAllow(`${GH_CREATE} --repo gaberoo322/hydra --title "skill-prune: x" --label skill-prune --body-file /tmp/b.md`);
  });

  test("sibling: the retired stamped form (state label alongside the flag) stays DENIED", () => {
    assertDeny(`${GH_CREATE} --repo gaberoo322/hydra --title t --label needs-triage --label skill-prune`);
    assertDeny(`${GH_CREATE} --repo gaberoo322/hydra --title t --label enhancement --label needs-triage --label tool-scout`);
  });
});

// Target board state moves go through the Target board move command (#5782).
const MOVE = "npx tsx scripts/target/target-board-move.ts";
const API_DEL = "gh api -X " + "DELETE";

describe("lifecycle-state-label-guard: Target board is sanctioned only through the move command (#5782)", () => {
  test("denies the review verdict-table shapes", () => {
    assertDeny(`${GH_EDIT} 5 --repo "$TARGET_GH_REPO" ${REMOVE} in-progress ${ADD} needs-qa`);
    assertDeny(`${GH_EDIT} 5 --repo "$TR" ${REMOVE} in-progress ${ADD} needs-qa`);
    assertDeny(`${GH_API} -X POST "repos/$TARGET_GH_REPO/issues/5/labels" -f 'labels[]=needs-qa'`);
    assertDeny(`${API_DEL} "repos/$REPO/issues/$NUM/labels/in-progress"`);
    assertDeny(`${GH_EDIT} 5 --repo owner/target ${ADD} reframe`);
    assertDeny(GH_EDIT + " 5 --repo '${TARGET_GH_REPO}' " + ADD + " needs-qa");
  });

  test("the single-token repos/$VAR/issues/ form is no longer read as the Orchestrator", () => {
    assertDeny(`${API_DEL} repos/$VAR/issues/5/labels/in-progress`);
    assertDeny(`${GH_API} -X POST repos/$OWNER/$NAME/issues/5/labels -f 'labels[]=blocked'`);
  });

  test("a Target state label is not a state on the Orchestrator (reframe is Target-only)", () => {
    assertAllow(`${GH_EDIT} 5 ${ADD} reframe`);
  });

  test("denies a state-removal loop over literal words, on both repo classes", () => {
    assertDeny(`for L in ready-for-agent in-progress; do ${API_DEL} "repos/$REPO/issues/$NUM/labels/$L"; done`);
    assertDeny(`for L in ready-for-agent in-progress; do ${GH_EDIT} 5 ${REMOVE} $L; done`);
    assertDeny(`for L in bug needs-qa; do ${GH_EDIT} 5 --repo owner/t ${REMOVE} "$L"; done`);
  });

  test("a loop over flag labels only stays allowed (sibling pin)", () => {
    assertAllow(`for L in bug glm-eligible; do ${API_DEL} "repos/$REPO/issues/$NUM/labels/$L"; done`);
    assertAllow(`for L in bug enhancement; do ${GH_EDIT} 5 ${REMOVE} $L; done`);
  });

  test("a removal that cannot be resolved fails closed on every class", () => {
    assertDeny(
      `for L in $(gh issue view 5 --json labels --jq '.labels[].name'); do ${API_DEL} "repos/$TARGET_GH_REPO/issues/5/labels/$L"; done`,
    );
    assertDeny(`while read -r L; do ${GH_EDIT} 5 ${REMOVE} "$L"; done < labels.txt`);
    assertDeny(`${GH_EDIT} 5 ${REMOVE} "$UNBOUND"`);
    assertDeny(`${GH_EDIT} 5 ${REMOVE} $(echo bug)`);
    const r = runHook(bash(`${GH_EDIT} 5 ${REMOVE} "$UNBOUND"`));
    assert.match(r.stderr, /cannot resolve/);
  });

  test("an unresolvable ADDITION still fails open (sibling pin)", () => {
    assertAllow(`${GH_EDIT} 5 --repo "$TARGET_GH_REPO" ${ADD} "$NEWSTATE"`);
    assertAllow(
      `while IFS= read -r L; do ${GH_API} -X POST "repos/$TARGET_GH_REPO/issues/5/labels" -f "labels[]=$L"; done`,
    );
  });

  test("flag labels and issue birth on the Target stay allowed", () => {
    assertAllow(`${GH_EDIT} 5 --repo "$TARGET_GH_REPO" ${ADD} money-critical`);
    assertAllow(`${GH_CREATE} --repo "$TARGET_GH_REPO" --title t --label blocked`);
  });

  test("the move command is allowed in every spelling the caller might wrap it in", () => {
    assertAllow(`${MOVE} 5 needs-qa`);
    assertAllow(`TARGET_GH_REPO=owner/name ${MOVE} 5 needs-qa`);
    assertAllow(`TARGET_GH_REPO=https://github.com/owner/name ${MOVE} 5 needs-qa`);
    assertAllow(`TARGET_GH_REPO="$TR" ${MOVE} 5 needs-qa`);
    assertAllow(`npx tsx ~/hydra/scripts/target/target-board-move.ts 5 needs-qa`);
    assertAllow(`npx tsx /home/gabe/hydra/scripts/target/target-board-move.ts 5 needs-qa`);
    assertAllow(`cd ~/hydra && ${MOVE} 5 blocked --close-reason not_planned`);
    assertAllow(`for N in 5 6 7; do ${MOVE} $N needs-qa; done`);
  });

  test("the move command is allowed with the --target flag", () => {
    assertAllow(`${MOVE} 5 needs-qa --target csb`);
    assertAllow(`${MOVE} 5 blocked --close-reason not_planned --target "$TARGET_NAME"`);
  });

  test("a gh write chained after a --target move command is still denied", () => {
    assertDeny(`${MOVE} 5 needs-qa --target csb; ${GH_EDIT} 5 --repo owner/target ${ADD} in-progress`);
  });

  test("a gh write chained after the move command is still denied (no cmdline short-circuit)", () => {
    assertDeny(`${MOVE} 5 needs-qa; ${GH_EDIT} 5 --repo "$TARGET_GH_REPO" ${ADD} in-progress`);
  });

  test("Target deny reason names the move command; an unresolved repo names both seams", () => {
    const t = runHook(bash(`${GH_EDIT} 5 --repo owner/target ${ADD} needs-qa`));
    assert.equal(t.status, 2);
    assert.match(t.stderr, /scripts\/target\/target-board-move\.ts <issue> <to> \[--close-reason completed\|not_planned\] \[--target <id>\]/);
    assert.match(t.stderr, /refusal from that command is final/);
    const u = runHook(bash(`${GH_EDIT} 5 --repo "$REPO" ${ADD} needs-qa`));
    assert.equal(u.status, 2);
    assert.match(u.stderr, /scripts\/lifecycle\.ts advance/);
    assert.match(u.stderr, /scripts\/target\/target-board-move\.ts/);
  });

  test("an UNRESOLVED repo checks the union of both vocabularies; create keeps lifecycle-only", () => {
    assertDeny(`${GH_EDIT} 5 --repo "$REPO" ${ADD} reframe`);
    assertAllow(`${GH_CREATE} --repo "$REPO" --title t --label reframe`);
    assertDeny(`${GH_CREATE} --repo "$REPO" --title t --label needs-triage`);
  });
});

describe("lifecycle-state-label-guard: Orchestrator deny text is byte-stable", () => {
  const ORCH_REASON =
    "lifecycle-state-label-guard: refusing this Bash command — it writes the lifecycle STATE label 'needs-qa' directly on a GitHub issue. State labels move only through the lifecycle writer seam (ADR-0047 D3), which journals the transition and enforces the table: npx tsx scripts/lifecycle.ts advance <issue> <to> [--evidence k=v] [--reason R --rationale T]. A refusal from the CLI is final — do not fall back to gh. Flag labels (glm-eligible, needs-design-concept, enhancement, provenance, ...) and 'gh pr edit' labels are unaffected.\n";

  test("a bare gh api graphql state mutation keeps the original ORCH reason byte for byte", () => {
    const r = runHook(
      bash(`${GH_API} graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } needs-qa'`),
    );
    assert.equal(r.status, 2);
    assert.equal(r.stderr.split("\n")[0] + "\n", ORCH_REASON);
  });

  test("a bare gh api graphql mutation naming only a Target state stays allowed (sibling pin)", () => {
    assertAllow(`${GH_API} graphql -f query='mutation { addLabelsToLabelable(input:{labelIds:["x"]}) } reframe'`);
  });

  test("a plain gh issue edit state write keeps the original ORCH reason byte for byte", () => {
    const r = runHook(bash(`${GH_EDIT} 42 ${ADD} needs-qa`));
    assert.equal(r.status, 2);
    assert.equal(r.stderr.split("\n")[0] + "\n", ORCH_REASON);
  });
});
