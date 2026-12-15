/**
 * Authoritative test surface for the **Transcript Store** Seam
 * (`src/transcript-store.ts`, issue #951) — the single owner of where Claude
 * Code session transcripts live and how to read them.
 *
 * The Seam exists to kill a real divergence: `usage-tracker.ts` honored
 * `HYDRA_CLAUDE_PROJECTS_ROOT` while `api/dispatches.ts` hard-coded
 * `~/.claude/projects`. The root-resolution tests below pin the env override as
 * the ONE source of truth, so the divergence cannot reappear. The path-traversal
 * confinement guard is tested here once, authoritatively, rather than per-caller.
 */
import { test, describe, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import {
  projectsRoot,
  encodeProjectDir,
  sessionIdFromPath,
  isUuidShaped,
  confineToRoot,
  resolveTranscriptPath,
  resolveSubagentTranscriptPath,
  listTranscriptFiles,
  AGENT_ID_HEX_PATTERN_SOURCE,
  isAgentIdShaped,
  isHarnessAgentId,
  parseLabelledAgentIdHex,
  isBareHarnessBranch,
  findEmbeddedAgentToken,
} from "../src/transcript-store.ts";
import { readFileSync } from "node:fs";

const UUID = "38c78e5c-884f-47ae-acb4-5d48286776b3";

// ---------------------------------------------------------------------------
// projectsRoot — the single source of truth for HYDRA_CLAUDE_PROJECTS_ROOT
// ---------------------------------------------------------------------------

describe("projectsRoot", () => {
  const saved = process.env.HYDRA_CLAUDE_PROJECTS_ROOT;
  afterEach(() => {
    if (saved === undefined) delete process.env.HYDRA_CLAUDE_PROJECTS_ROOT;
    else process.env.HYDRA_CLAUDE_PROJECTS_ROOT = saved;
  });

  test("defaults to ~/.claude/projects when the env override is unset", () => {
    delete process.env.HYDRA_CLAUDE_PROJECTS_ROOT;
    assert.equal(projectsRoot(), join(homedir(), ".claude", "projects"));
  });

  test("honors HYDRA_CLAUDE_PROJECTS_ROOT (the relocation seam) — no divergence", () => {
    process.env.HYDRA_CLAUDE_PROJECTS_ROOT = "/some/relocated/root";
    assert.equal(projectsRoot(), "/some/relocated/root");
  });

  test("an empty override falls back to the default (not the empty string)", () => {
    process.env.HYDRA_CLAUDE_PROJECTS_ROOT = "";
    assert.equal(projectsRoot(), join(homedir(), ".claude", "projects"));
  });
});

// ---------------------------------------------------------------------------
// encodeProjectDir — the harness's <projectDir> filename grammar
// ---------------------------------------------------------------------------

describe("encodeProjectDir", () => {
  test("replaces every non-alphanumeric char with '-'", () => {
    assert.equal(encodeProjectDir("/home/gabe/hydra"), "-home-gabe-hydra");
  });

  test("encodes a worktree path with dots and slashes", () => {
    assert.equal(
      encodeProjectDir("/home/gabe/hydra/.claude/worktrees/agent-1"),
      "-home-gabe-hydra--claude-worktrees-agent-1",
    );
  });
});

// ---------------------------------------------------------------------------
// sessionIdFromPath — the <sessionId>.jsonl stem
// ---------------------------------------------------------------------------

describe("sessionIdFromPath", () => {
  test("strips the .jsonl extension and the directory", () => {
    assert.equal(sessionIdFromPath(`/root/proj/${UUID}.jsonl`), UUID);
  });

  test("handles a bare filename", () => {
    assert.equal(sessionIdFromPath("abc.jsonl"), "abc");
  });

    test("derives the sessionId from the transcript filename basename", () => {
      assert.equal(
        sessionIdFromPath("/root/proj/38c78e5c-884f-47ae-acb4-5d48286776b3.jsonl"),
        "38c78e5c-884f-47ae-acb4-5d48286776b3",
      );
    });

    test("works on a bare filename", () => {
      assert.equal(sessionIdFromPath("abc.jsonl"), "abc");
    });
});

// ---------------------------------------------------------------------------
// isUuidShaped — the first path-traversal guard
// ---------------------------------------------------------------------------

describe("isUuidShaped", () => {
  test("accepts a UUID-shaped token", () => {
    assert.equal(isUuidShaped(UUID), true);
  });
  test("rejects a traversal payload, junk, and empty", () => {
    assert.equal(isUuidShaped("../../etc/passwd"), false);
    assert.equal(isUuidShaped("not-a-uuid"), false);
    assert.equal(isUuidShaped(""), false);
  });
});

// ---------------------------------------------------------------------------
// confineToRoot — the authoritative defence-in-depth confinement guard
// ---------------------------------------------------------------------------

describe("confineToRoot", () => {
  test("returns the resolved path when the candidate is inside the root", () => {
    const out = confineToRoot(
      "/home/x/.claude/projects",
      "/home/x/.claude/projects/d/f.jsonl",
    );
    assert.equal(out, "/home/x/.claude/projects/d/f.jsonl");
  });

  test("returns null when the candidate escapes the root", () => {
    const out = confineToRoot(
      "/home/x/.claude/projects",
      "/home/x/.claude/projects/../../../etc/passwd",
    );
    assert.equal(out, null);
  });

  test("treats the root itself as confined (not an escape)", () => {
    const out = confineToRoot("/r", "/r");
    assert.equal(out, "/r");
  });
});

// ---------------------------------------------------------------------------
// resolveTranscriptPath — projectDir-direct + scan fallback + confinement
// ---------------------------------------------------------------------------

describe("resolveTranscriptPath", () => {
  test("returns null for a non-UUID sessionId (traversal guard)", async () => {
    const out = await resolveTranscriptPath("../../etc/passwd", undefined, {
      root: "/tmp/root",
      stat: async () => true,
    });
    assert.equal(out, null);
  });

  test("resolves directly from a known projectDir without scanning", async () => {
    const root = "/tmp/root";
    const out = await resolveTranscriptPath(UUID, "/home/gabe/hydra", {
      root,
      stat: async (p) => p.includes("-home-gabe-hydra"),
      listProjectDirs: async () => {
        throw new Error("scan should not run when the direct path hits");
      },
    });
    assert.equal(out, join(root, "-home-gabe-hydra", `${UUID}.jsonl`));
  });

  test("falls back to scanning project dirs when projectDir is unknown", async () => {
    const root = "/tmp/root";
    const out = await resolveTranscriptPath(UUID, undefined, {
      root,
      stat: async (p) => p.includes("dir-b"),
      listProjectDirs: async () => ["dir-a", "dir-b"],
    });
    assert.equal(out, join(root, "dir-b", `${UUID}.jsonl`));
  });

  test("returns null when no dir contains the session file", async () => {
    const out = await resolveTranscriptPath(UUID, undefined, {
      root: "/tmp/root",
      stat: async () => false,
      listProjectDirs: async () => ["dir-a"],
    });
    assert.equal(out, null);
  });
});

// ---------------------------------------------------------------------------
// listTranscriptFiles — the recursive JSONL walk
// ---------------------------------------------------------------------------

describe("listTranscriptFiles", () => {
  let root: string;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("walks arbitrarily deep and returns only .jsonl files", async () => {
    root = await mkdtemp(join(tmpdir(), "transcript-store-"));
    const projA = join(root, "-proj-a");
    const nested = join(root, "-proj-b", UUID, "subagents");
    await mkdir(projA, { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(join(projA, `${UUID}.jsonl`), "{}\n");
    await writeFile(join(projA, "notes.txt"), "ignore me");
    await writeFile(join(nested, "child.jsonl"), "{}\n");

    const files = await listTranscriptFiles(root);
    const rels = files.map((f) => f.slice(root.length + 1)).sort();
    assert.deepEqual(rels, [
      join("-proj-a", `${UUID}.jsonl`),
      join("-proj-b", UUID, "subagents", "child.jsonl"),
    ]);
  });

  test("returns [] for a missing root rather than throwing", async () => {
    const files = await listTranscriptFiles("/does/not/exist/anywhere");
    assert.deepEqual(files, []);
  });
});

// ---------------------------------------------------------------------------
// resolveSubagentTranscriptPath - Agent-tool child JSONL (issue #4965)
// ---------------------------------------------------------------------------

describe("resolveSubagentTranscriptPath", () => {
  const AGENT = "afc1c839eb98da29";

  test("finds <root>/<projectDir>/<parent>/subagents/agent-<id>.jsonl by scanning project dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "hydra-4965-ts-"));
    try {
      const dir = join(root, "-home-gabe-hydra", UUID, "subagents");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `agent-${AGENT}.jsonl`), "{}\n");
      const out = await resolveSubagentTranscriptPath(UUID, AGENT, { root });
      assert.equal(out, join(dir, `agent-${AGENT}.jsonl`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects traversal / non-hex agent ids and non-UUID parents", async () => {
    const deps = { root: "/nonexistent-root", listProjectDirs: async () => ["p"], stat: async () => true };
    assert.equal(await resolveSubagentTranscriptPath(UUID, "../../etc/passwd", deps), null);
    assert.equal(await resolveSubagentTranscriptPath(UUID, "NOTHEX!!", deps), null);
    assert.equal(await resolveSubagentTranscriptPath("../x", AGENT, deps), null);
  });

  test("returns null when no project dir holds the child", async () => {
    const out = await resolveSubagentTranscriptPath(UUID, AGENT, {
      root: "/r",
      listProjectDirs: async () => ["a", "b"],
      stat: async () => false,
    });
    assert.equal(out, null);
  });
});

// ---------------------------------------------------------------------------
// harness agent id — one home for the tolerant 8-to-40 rule (#6039)
// ---------------------------------------------------------------------------

describe("harness agent id shapes", () => {
  const hex = (n: number) => "a".repeat(n);

  test("isAgentIdShaped accepts 8 to 40 lowercase hex only", () => {
    assert.equal(isAgentIdShaped(hex(7)), false);
    assert.equal(isAgentIdShaped(hex(8)), true);
    assert.equal(isAgentIdShaped(hex(40)), true);
    assert.equal(isAgentIdShaped(hex(41)), false);
    assert.equal(isAgentIdShaped("A".repeat(8)), false);
  });

  test("isHarnessAgentId stays exactly 17 hex", () => {
    assert.equal(isHarnessAgentId(hex(16)), false);
    assert.equal(isHarnessAgentId(hex(17)), true);
    assert.equal(isHarnessAgentId(hex(18)), false);
  });

  test("parseLabelledAgentIdHex folds acompact-<hex> and rejects other shapes", () => {
    assert.equal(parseLabelledAgentIdHex(`acompact-${hex(16)}`), hex(16));
    assert.equal(parseLabelledAgentIdHex(`acompact-${hex(7)}`), null);
    assert.equal(parseLabelledAgentIdHex(`acompact-${hex(41)}`), null);
    assert.equal(parseLabelledAgentIdHex(hex(16)), null);
    assert.equal(parseLabelledAgentIdHex("main-session"), null);
  });

  test("isBareHarnessBranch is whole-string worktree-agent-<8..40 hex>", () => {
    assert.equal(isBareHarnessBranch(`worktree-agent-${hex(8)}`), true);
    assert.equal(isBareHarnessBranch(`worktree-agent-${hex(7)}`), false);
    assert.equal(isBareHarnessBranch(`worktree-agent-${hex(41)}`), false);
    assert.equal(isBareHarnessBranch(`worktree-agent-${hex(17)}-t1-dev_orch`), false);
  });

  test("findEmbeddedAgentToken returns the first bounded token, never a truncated one", () => {
    assert.equal(findEmbeddedAgentToken(`hydra/agent-${hex(17)}`), `agent-${hex(17)}`);
    assert.equal(findEmbeddedAgentToken(`agent-${hex(8)}-issue-1`), `agent-${hex(8)}`);
    assert.equal(findEmbeddedAgentToken(`agent-${hex(7)}`), null);
    assert.equal(findEmbeddedAgentToken(`agent-${hex(41)}`), null);
  });
});

describe("agent-id rule copies in other languages are pinned to the home (#6039)", () => {
  test("the shell hook's agent_id test is built from the home's pattern source", () => {
    const hook = readFileSync(
      new URL("../scripts/autopilot/hooks/on-subagent-tool-call.sh", import.meta.url),
      "utf8",
    );
    assert.ok(
      hook.includes(`[[ "$agent_id" =~ ^${AGENT_ID_HEX_PATTERN_SOURCE}$ ]]`),
      "hook agent_id regex drifted from AGENT_ID_HEX_PATTERN_SOURCE",
    );
  });

  test("reap.py _BARE_HASH_RE is built from the home's pattern source", () => {
    const reap = readFileSync(new URL("../scripts/autopilot/reap.py", import.meta.url), "utf8");
    assert.ok(
      reap.includes(`_BARE_HASH_RE = re.compile(r"${AGENT_ID_HEX_PATTERN_SOURCE}")`),
      "reap.py _BARE_HASH_RE drifted from AGENT_ID_HEX_PATTERN_SOURCE",
    );
  });
});
