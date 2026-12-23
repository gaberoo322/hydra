/**
 * Regression tests for the worktree write-fence (issue #549).
 *
 * Failure mode being prevented: the Claude Code `Edit`/`Write`/`MultiEdit`
 * tools resolve absolute paths against the actual filesystem, not the
 * worktree-isolated namespace. A hydra-dev BG agent dispatched into a
 * worktree under /home/gabe/hydra/.claude/worktrees/agent-XXXX/ can pass
 * `file_path: /home/gabe/hydra/src/foo.ts` and the Edit lands in the MAIN
 * checkout's working tree, leaving ghost M-files for the operator to
 * discover.
 *
 * The fence is a PreToolUse hook (`scripts/claude-hooks/worktree-write-
 * fence.sh`) that denies any Edit/Write/MultiEdit call whose `file_path`
 * resolves outside the dispatch cwd when that cwd is a recognised worktree
 * namespace. Operator sessions (cwd == ~/hydra) are unaffected — they
 * pass straight through.
 *
 * What each test pins:
 *
 *   - cwd outside a worktree namespace → no-op exit 0 (operator session
 *     compatibility).
 *   - cwd in worktree + file_path inside that worktree → exit 0 (the
 *     normal happy path: the agent edits files in its own workspace).
 *   - cwd in worktree + file_path in a sibling worktree → DENY (one
 *     subagent must never reach into another's working tree).
 *   - cwd in worktree + file_path in the main tree (~/hydra/) → DENY (the
 *     PR #548 / #549 ghost-write failure mode).
 *   - cwd in worktree + file_path under /tmp or /dev/shm → exit 0
 *     (legitimate scratch space).
 *   - Missing/empty file_path → exit 0 (the fence's job isn't to
 *     second-guess the tool input layer; only to fence destinations).
 *   - Malformed JSON stdin → exit 0 (fail open, don't block on parse
 *     errors).
 *   - Deny payload shape matches the harness contract (stderr JSON with
 *     hookSpecificOutput.permissionDecision == "deny").
 *
 * The hook is pure shell + python (no Node), so we exercise it by spawning
 * it as a subprocess and feeding stdin.
 */

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOOK = resolve(REPO_ROOT, "scripts/claude-hooks/worktree-write-fence.sh");

// The Target roots come from an installed roots file (issue #6020), never from
// literals in the hook. These fixture roots stand in for whatever Target is
// configured; the layout (empty appSubdir) mirrors the live Target's.
const TARGET_WS = "/srv/fixture-target";
const TARGET_WT = `${TARGET_WS}/.worktrees`;
const FIXTURE_DIR = mkdtempSync(join(tmpdir(), "fence-roots-"));
const ROOTS_FILE = join(FIXTURE_DIR, "target-roots");
const ABSENT_ROOTS_FILE = join(FIXTURE_DIR, "no-such-roots-file");
writeFileSync(ROOTS_FILE, `TARGET_WORKSPACE=${TARGET_WS}\nTARGET_WORKTREE_ROOT=${TARGET_WT}/\n`);

after(() => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

function runHook(
  payload: Record<string, unknown>,
  rootsFile: string = ROOTS_FILE,
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const r = spawnSync("bash", [HOOK], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, HYDRA_FENCE_ROOTS_FILE: rootsFile },
  });
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
  };
}

/**
 * The commands the hook looks up on PATH during one call, sorted. PATH holds only
 * recording wrappers for the commands the hook needs; bash hands every other
 * lookup to `command_not_found_handle`, which records it too.
 */
function commandsStartedBy(payload: Record<string, unknown>): string[] {
  const bin = mkdtempSync(join(FIXTURE_DIR, "recorded-path-"));
  const lookup = (name: string): string => {
    const found = spawnSync("bash", ["-c", 'command -v "$1"', "lookup", name], { encoding: "utf8" });
    assert.equal(found.status, 0, `${name} must be on PATH`);
    return found.stdout.trim();
  };
  const bash = lookup("bash");
  for (const name of ["cat", "python3", "realpath"]) {
    writeFileSync(
      join(bin, name),
      `#!${bash}\nprintf '%s\\n' ${name} >&3\nexec "${lookup(name)}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  const r = spawnSync(bash, [HOOK], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe", "pipe"], // fd 3 carries the recorded names
    env: {
      ...process.env,
      PATH: bin,
      HYDRA_FENCE_ROOTS_FILE: ROOTS_FILE,
      "BASH_FUNC_command_not_found_handle%%": `() { printf '%s\\n' "$1" >&3; return 127; }`,
    },
  });
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  return (r.output[3] ?? "").split("\n").filter(Boolean).sort();
}

describe("worktree-write-fence — pass-through cases", () => {
  test("operator session (cwd == main hydra tree) is unaffected", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra",
      tool_name: "Edit",
      tool_input: { file_path: "/home/gabe/hydra/src/foo.ts" },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  });

  test("operator session in the Target main tree is unaffected", () => {
    const r = runHook({
      cwd: TARGET_WS,
      tool_name: "Write",
      agent_id: "a1",
      tool_input: { file_path: `${TARGET_WS}/web/x.ts` },
    });
    assert.equal(r.status, 0);
  });

  test("file_path inside the worktree cwd is allowed (happy path)", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: {
        file_path: "/home/gabe/hydra/.claude/worktrees/agent-abc123/src/foo.ts",
      },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  });

  test("dev_target worktree under /dev/shm allowed when file is inside it", () => {
    const r = runHook({
      cwd: "/dev/shm/hydra-worktrees/issue-100-dev",
      tool_name: "MultiEdit",
      tool_input: {
        file_path: "/dev/shm/hydra-worktrees/issue-100-dev/web/x.ts",
      },
    });
    assert.equal(r.status, 0);
  });

  test("a Target worktree under the roots-file worktree root allows a file inside it", () => {
    const r = runHook({
      cwd: `${TARGET_WT}/claude-cycle-100`,
      tool_name: "MultiEdit",
      tool_input: {
        file_path: `${TARGET_WT}/claude-cycle-100/src/x.ts`,
      },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  });

  test("scratch paths (/tmp) outside main tree are allowed", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Write",
      tool_input: { file_path: "/tmp/scratch.txt" },
    });
    assert.equal(r.status, 0);
  });

  test("missing file_path → no-op (nothing to fence)", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: {},
    });
    assert.equal(r.status, 0);
  });

  test("malformed JSON stdin → fail open (don't block on parse error)", () => {
    const r = spawnSync("bash", [HOOK], {
      input: "this is not json {{{",
      encoding: "utf8",
    });
    assert.equal(r.status, 0, "fence must fail open, never block on garbage input");
  });
});

describe("worktree-write-fence — deny cases", () => {
  test("hydra-dev worktree writing to main hydra tree is DENIED", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: { file_path: "/home/gabe/hydra/src/foo.ts" },
    });
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}`);
    assert.match(r.stderr, /worktree-write-fence/, "human-readable reason on stderr");
    assert.match(r.stderr, /permissionDecision/, "JSON deny payload on stderr");
    assert.match(
      r.stderr,
      /"permissionDecision":\s*"deny"/,
      "deny payload must be parsable",
    );
  });

  test("a worktree writing to the Target main tree is DENIED", () => {
    const r = runHook({
      cwd: "/dev/shm/hydra-worktrees/issue-100-dev",
      tool_name: "Write",
      tool_input: { file_path: `${TARGET_WS}/web/x.ts` },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /worktree-write-fence/);
  });

  test("a Target worktree writing to the Target main tree is DENIED (INV-8)", () => {
    // Regression guard for the nested-worktree edge case: the worktree itself
    // lives UNDER the Target workspace, so a naive prefix match alone would
    // wrongly allow every write. The in-cwd short-circuit must still gate this
    // correctly — a write OUTSIDE cwd but inside the Target workspace (the main
    // checkout or a sibling worktree) stays denied.
    const r = runHook({
      cwd: `${TARGET_WT}/claude-cycle-100`,
      tool_name: "Write",
      tool_input: { file_path: `${TARGET_WS}/web/x.ts` },
    });
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}; stderr=${r.stderr}`);
    assert.match(r.stderr, /worktree-write-fence/);
  });

  test("worktree reaching into a sibling worktree's tree is DENIED", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: {
        file_path: "/home/gabe/hydra/.claude/worktrees/agent-deadbeef/src/foo.ts",
      },
    });
    assert.equal(r.status, 2, "sibling-worktree reads-through must be denied too");
  });

  test("deny payload contains the file_path so the agent can self-correct", () => {
    const target = "/home/gabe/hydra/src/api/metrics.ts";
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: { file_path: target },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(target.replace(/\//g, "\\/")));
  });

  test("MultiEdit also fenced", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "MultiEdit",
      tool_input: { file_path: "/home/gabe/hydra/src/foo.ts" },
    });
    assert.equal(r.status, 2);
  });
});

describe("worktree-write-fence — suggested-path surfacing (issue #1861)", () => {
  test("write deny names the corrected worktree-anchored path", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: { file_path: "/home/gabe/hydra/src/api/metrics.ts" },
    });
    assert.equal(r.status, 2);
    // The agent must be told the exact worktree path to retry against, so it
    // self-corrects in one turn rather than recomputing the mapping.
    assert.match(
      r.stderr,
      /\/home\/gabe\/hydra\/\.claude\/worktrees\/agent-abc123\/src\/api\/metrics\.ts/,
      "deny reason must surface the corrected worktree path",
    );
    assert.match(r.stderr, /#1861/, "deny reason references the recurrence issue");
  });

  test("Target write deny re-anchors under the worktree cwd", () => {
    const r = runHook({
      cwd: "/dev/shm/hydra-worktrees/issue-100-dev",
      tool_name: "Write",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 2);
    assert.match(
      r.stderr,
      /\/dev\/shm\/hydra-worktrees\/issue-100-dev\/web\/src\/x\.ts/,
      "Target path must re-anchor under the worktree, dropping the main-tree root",
    );
  });
});

describe("worktree-write-fence — Read steering (issue #1861)", () => {
  // The fence's Read arm checks the worktree copy's existence on disk, so these
  // tests use the real filesystem. The fence keys off the cwd PREFIX (one of
  // /home/gabe/hydra/.claude/worktrees/, /dev/shm/hydra-worktrees/,
  // /home/gabe/hydra-worktrees/); we use the canonical /dev/shm namespace
  // (writable in CI) for cwd and create the worktree copy there.
  const wtCwd = join("/dev/shm/hydra-worktrees", `fence-read-${process.pid}`);
  const wtFile = join(wtCwd, "web", "shared.ts");

  before(() => {
    mkdirSync(join(wtCwd, "web"), { recursive: true });
    writeFileSync(wtFile, "// worktree copy\n");
  });

  after(() => {
    rmSync(wtCwd, { recursive: true, force: true });
  });

  test("Read of a main-tree copy WITH a worktree equivalent is DENIED + steered", () => {
    const r = runHook({
      cwd: wtCwd,
      tool_name: "Read",
      tool_input: { file_path: `${TARGET_WS}/web/shared.ts` },
    });
    assert.equal(r.status, 2, `expected deny, got ${r.status}; stderr=${r.stderr}`);
    assert.match(r.stderr, new RegExp(wtFile.replace(/\//g, "\\/")),
      "Read deny must steer to the worktree copy that exists");
    assert.match(r.stderr, /#1861/);
  });

  test("Read of a main-tree-only file (no worktree equivalent) is ALLOWED", () => {
    const r = runHook({
      cwd: wtCwd,
      tool_name: "Read",
      // No web/only-in-main.ts exists under wtCwd → legitimate cross-reference.
      tool_input: { file_path: `${TARGET_WS}/web/only-in-main.ts` },
    });
    assert.equal(r.status, 0,
      `cross-reference Read must pass through, got ${r.status}; stderr=${r.stderr}`);
  });

  test("Read of a path already inside the worktree is ALLOWED", () => {
    const r = runHook({
      cwd: wtCwd,
      tool_name: "Read",
      tool_input: { file_path: wtFile },
    });
    assert.equal(r.status, 0);
  });
});

describe("worktree-write-fence — Target roots file (issue #6020)", () => {
  const SUBAGENT_CWD = "/home/gabe/hydra";

  test("INV-7: a subagent with cwd in the orchestrator repo is DENIED writing the Target main checkout", () => {
    const r = runHook({
      cwd: SUBAGENT_CWD,
      tool_name: "Edit",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 2, `expected deny, got ${r.status}; stderr=${r.stderr}`);
    assert.match(r.stderr, /"permissionDecision":\s*"deny"/);
  });

  test("INV-12: the Target deny names the worktree root and the workspace-relative path", () => {
    const r = runHook({
      cwd: SUBAGENT_CWD,
      tool_name: "Write",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes(`${TARGET_WT}/`), "names the Target worktree root");
    assert.ok(r.stderr.includes("web/src/x.ts"), "names the path relative to the Target workspace");
  });

  test("INV-7: a subagent writing under the Target worktree root is ALLOWED from the orchestrator cwd", () => {
    const r = runHook({
      cwd: SUBAGENT_CWD,
      tool_name: "Edit",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WT}/claude-cycle-7/src/x.ts` },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  });

  test("INV-7: a subagent with an orchestrator-WORKTREE cwd writing under the Target worktree root is ALLOWED", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WT}/claude-cycle-7/src/x.ts` },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}; stderr=${r.stderr}`);
  });

  test("INV-7 sibling: a subagent with an orchestrator-worktree cwd is still DENIED writing the Target main checkout", () => {
    const r = runHook({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 2, `expected deny, got ${r.status}; stderr=${r.stderr}`);
  });

  test("INV-9: a main-thread session (no agent_id) is never denied writing the Target main checkout", () => {
    const r = runHook({
      cwd: SUBAGENT_CWD,
      tool_name: "Edit",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 0);
  });

  test("INV-9: a subagent whose cwd is inside the Target workspace is never denied by the Target rule", () => {
    const r = runHook({
      cwd: `${TARGET_WS}/web`,
      tool_name: "Edit",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 0);
  });

  test("INV-9: a Read of the Target main checkout from the orchestrator cwd is allowed", () => {
    const r = runHook({
      cwd: SUBAGENT_CWD,
      tool_name: "Read",
      agent_id: "a1b2c3",
      tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
    });
    assert.equal(r.status, 0);
  });

  test("INV-10: a missing roots file leaves the fence orchestrator-only, silently", () => {
    const r = runHook(
      {
        cwd: SUBAGENT_CWD,
        tool_name: "Edit",
        agent_id: "a1b2c3",
        tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
      },
      ABSENT_ROOTS_FILE,
    );
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "", "no error output when the roots file is absent");
  });

  test("INV-10: an unparseable roots file leaves the fence orchestrator-only", () => {
    const bad = join(FIXTURE_DIR, "garbage-roots");
    writeFileSync(bad, "not key value\nTARGET_WORKSPACE=relative/path\n");
    const r = runHook(
      {
        cwd: SUBAGENT_CWD,
        tool_name: "Edit",
        agent_id: "a1b2c3",
        tool_input: { file_path: `${TARGET_WS}/web/src/x.ts` },
      },
      bad,
    );
    assert.equal(r.status, 0);
  });

  test("INV-10: a missing roots file still fences the orchestrator main tree from a worktree", () => {
    const r = runHook(
      {
        cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
        tool_name: "Edit",
        tool_input: { file_path: "/home/gabe/hydra/src/foo.ts" },
      },
      ABSENT_ROOTS_FILE,
    );
    assert.equal(r.status, 2);
  });
});

describe("worktree-write-fence — process budget", () => {
  test("an allowed call starts one cat, one python3 per payload field, one realpath per compared path, and nothing else", () => {
    // PreToolUse hooks run synchronously and stall every tool call, and process
    // starts are this hook's cost. Counting them does not depend on host load.
    const calls = commandsStartedBy({
      cwd: "/home/gabe/hydra/.claude/worktrees/agent-abc123",
      tool_name: "Edit",
      tool_input: {
        file_path: "/home/gabe/hydra/.claude/worktrees/agent-abc123/src/foo.ts",
      },
    }); // INV-13: runs with the roots file present
    const payloadFields = ["cwd", "tool_name", "file_path", "agent_id"];
    const comparedPaths = ["cwd", "file_path"];
    assert.deepEqual(calls, [
      "cat",
      ...payloadFields.map(() => "python3"),
      ...comparedPaths.map(() => "realpath"),
    ]);
  });
});
