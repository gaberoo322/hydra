/**
 * Issue #6062 (ADR-0048 D2): the write fence, the orphan prune, the ghost-write
 * audit, scope-check and the coupling ratchet all take Target roots from ONE
 * helper, `listTargetRoots` in src/target-registry.ts. Every case runs against a
 * fixture registry (HYDRA_TARGET_REGISTRY_PATH), never the live host registry.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  isTargetRepoPath,
  listTargetRoots,
  loadTargetRegistry,
  TARGET_REGISTRY_PATH_ENV,
} from "../src/target-registry.ts";
import { pruneFleetTargetWorktrees, type FleetPruneDeps } from "../src/worktree-orphan.ts";
import { TS_RUNNER_ARGS, TS_RUNNER_BIN } from "./_helpers/ts-runner.mts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOOK = join(REPO_ROOT, "scripts", "claude-hooks", "worktree-write-fence.sh");
const ROOTS_CLI = join(REPO_ROOT, "scripts", "target", "print-target-roots.ts");
const AUDIT = join(REPO_ROOT, "scripts", "audit-ghost-writes.py");
const SCOPE_CHECK = join(REPO_ROOT, "scripts", "ci", "scope-check.ts");

const DIR = mkdtempSync(join(tmpdir(), "target-roots-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

function entry(id: string, repo: string, workspace: string, lifecycle: string, extra = ""): string[] {
  return [
    `  - id: ${id}`,
    `    repo: ${repo}`,
    `    workspace: ${workspace}`,
    "    baseBranch: trunk",
    "    ciRunner: runner-" + id,
    `    lifecycle: ${lifecycle}`,
    ...(extra ? [extra] : []),
  ];
}

function registryFile(name: string, entries: string[][]): string {
  const path = join(DIR, `${name}.yaml`);
  writeFileSync(path, ["targets:", ...entries.flat(), ""].join("\n"));
  return path;
}

// alpha (active) and beta (onboarding, explicit worktreeRoot) are live; gamma is retired.
const TWO_LIVE = registryFile("two-live", [
  entry("alpha", "acme/alpha-app", "/srv/alpha", "active"),
  entry("beta", "acme/beta-app", "/srv/beta", "onboarding", "    worktreeRoot: /srv/beta-trees"),
  entry("gamma", "acme/gamma-app", "/srv/gamma", "retired"),
]);
const ONLY_RETIRED = registryFile("only-retired", [entry("gamma", "acme/gamma-app", "/srv/gamma", "retired")]);

function runCli(args: string[], registry: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(TS_RUNNER_BIN, [...TS_RUNNER_ARGS, ROOTS_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, [TARGET_REGISTRY_PATH_ENV]: registry },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("listTargetRoots", () => {
  test("INV-1: returns every non-retired entry (onboarding included) in registry order, as resolveEntry resolved them", () => {
    const listed = listTargetRoots(TWO_LIVE);
    if (listed.ok === false) return assert.fail("fixture registry must load");
    const loaded = loadTargetRegistry(TWO_LIVE);
    if (loaded.ok === false) return assert.fail("fixture registry must load");
    const [alpha, beta] = loaded.targets;
    assert.deepEqual(listed.roots, [
      { id: alpha.id, repo: alpha.repo, workspace: alpha.workspace, worktreeRoot: alpha.worktreeRoot, baseBranch: alpha.baseBranch },
      { id: beta.id, repo: beta.repo, workspace: beta.workspace, worktreeRoot: beta.worktreeRoot, baseBranch: beta.baseBranch },
    ]);
    assert.equal(listed.roots[0].worktreeRoot, "/srv/alpha/.worktrees/", "default worktreeRoot is <workspace>/.worktrees/");
    assert.equal(listed.roots[1].worktreeRoot, "/srv/beta-trees", "an explicit worktreeRoot wins");
  });

  test("INV-1: a zero-Target result is a valid empty list", () => {
    assert.deepEqual(listTargetRoots(ONLY_RETIRED), { ok: true, roots: [] });
  });

  test("INV-1: a load failure comes back as the registry's own failure, never a fallback", () => {
    const missing = join(DIR, "missing.yaml");
    assert.deepEqual(listTargetRoots(missing), loadTargetRegistry(missing));
    assert.equal(listTargetRoots(missing).ok, false);
  });
});

describe("listTargetRoots includeRetired", () => {
  test("includeRetired widens the list to the retired entry; the default still omits it", () => {
    const all = listTargetRoots(TWO_LIVE, { includeRetired: true });
    assert.equal(all.ok, true);
    if (all.ok === true) assert.deepEqual(all.roots.map((r) => r.id), ["alpha", "beta", "gamma"]);
    const live = listTargetRoots(TWO_LIVE);
    assert.equal(live.ok, true);
    if (live.ok === true) assert.deepEqual(live.roots.map((r) => r.id), ["alpha", "beta"]);
  });
});

describe("isTargetRepoPath", () => {
  const roots = (() => {
    const l = listTargetRoots(TWO_LIVE);
    return l.ok ? l.roots : [];
  })();

  test("INV-7: matches a segment equal to the id, the repo name or the workspace basename, owner optional", () => {
    assert.equal(isTargetRepoPath("alpha/web/x.ts", roots), true, "id");
    assert.equal(isTargetRepoPath("acme/beta-app/web/x.ts", roots), true, "owner + repo name");
    assert.equal(isTargetRepoPath("/srv/beta/web/x.ts", roots), true, "workspace basename in an absolute path");
    assert.equal(isTargetRepoPath("alpha", roots), true, "bare name");
  });

  test("INV-7: an orchestrator file that merely contains the name stays false", () => {
    assert.equal(isTargetRepoPath("src/alpha-adapter.ts", roots), false);
    assert.equal(isTargetRepoPath("src/foo.ts", roots), false);
    assert.equal(isTargetRepoPath("", roots), false);
  });

  test("INV-7: a path of a Target absent from the roots is not recognised", () => {
    assert.equal(isTargetRepoPath("delta/web/x.ts", roots), false);
  });
});

describe("print-target-roots CLI", () => {
  test("INV-3: --fence-roots prints one workspace/worktree line pair per non-retired Target", () => {
    const r = runCli(["--fence-roots"], TWO_LIVE);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.stdout,
      "TARGET_WORKSPACE=/srv/alpha\nTARGET_WORKTREE_ROOT=/srv/alpha/.worktrees/\nTARGET_WORKSPACE=/srv/beta\nTARGET_WORKTREE_ROOT=/srv/beta-trees\n",
    );
  });

  test("INV-3: zero Targets prints an empty body and exits 0", () => {
    const r = runCli(["--fence-roots"], ONLY_RETIRED);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  });

  test("INV-3: a registry failure prints nothing on stdout and exits 1, so the installer keeps its old file", () => {
    const r = runCli(["--fence-roots"], join(DIR, "missing.yaml"));
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
  });

  test("INV-6: --json carries the roots, or the failure code", () => {
    const ok = JSON.parse(runCli(["--json"], TWO_LIVE).stdout);
    assert.deepEqual(ok.roots.map((x: { id: string }) => x.id), ["alpha", "beta"]);
    const bad = runCli(["--json"], join(DIR, "missing.yaml"));
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).code, "registry-unreadable");
  });
});

describe("write fence over N registry Targets (acceptance 1)", () => {
  // The fence reads the roots file the installer writes from the CLI; build it
  // the same way, from the two-entry fixture, with no per-Target code.
  const rootsFile = join(DIR, "fence-roots");
  writeFileSync(rootsFile, runCli(["--fence-roots"], TWO_LIVE).stdout);

  function hook(filePath: string, file = rootsFile, cwd = "/home/gabe/hydra") {
    const r = spawnSync("bash", [HOOK], {
      input: JSON.stringify({ cwd, agent_id: "a1", tool_name: "Write", tool_input: { file_path: filePath } }),
      encoding: "utf8",
      env: { ...process.env, HYDRA_FENCE_ROOTS_FILE: file },
    });
    return { status: r.status, stderr: r.stderr ?? "" };
  }

  test("a write into the second Target's main tree is denied and names the second Target's worktree root", () => {
    const r = hook("/srv/beta/src/x.ts");
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes("/srv/beta-trees/"), r.stderr);
  });

  test("a write into the second Target's worktree root is allowed", () => {
    assert.equal(hook("/srv/beta-trees/job-1/src/x.ts").status, 0);
  });

  test("the first Target keeps its rules beside the second (main tree denied, worktree root allowed)", () => {
    assert.equal(hook("/srv/alpha/src/x.ts").status, 2);
    assert.equal(hook("/srv/alpha/.worktrees/job-2/src/x.ts").status, 0);
  });

  test("a worktree nested in its own workspace is allowed before the workspace rule applies", () => {
    const nested = join(DIR, "nested-roots");
    writeFileSync(nested, "TARGET_WORKSPACE=/srv/nest\nTARGET_WORKTREE_ROOT=/srv/nest/.worktrees/\n");
    assert.equal(hook("/srv/nest/.worktrees/j/x.ts", nested).status, 0);
    assert.equal(hook("/srv/nest/x.ts", nested).status, 2);
  });

  test("INV-4: a pair that is unpaired or non-absolute is dropped on its own; the other pairs survive", () => {
    const mixed = join(DIR, "mixed-roots");
    writeFileSync(
      mixed,
      [
        "TARGET_WORKSPACE=/srv/lonely",
        "TARGET_WORKSPACE=relative/path",
        "TARGET_WORKTREE_ROOT=/srv/rel-trees/",
        "TARGET_WORKSPACE=/srv/alpha",
        "TARGET_WORKTREE_ROOT=/srv/alpha/.worktrees/",
        "",
      ].join("\n"),
    );
    assert.equal(hook("/srv/alpha/src/x.ts", mixed).status, 2, "the intact pair still protects its Target");
    assert.equal(hook("/srv/lonely/src/x.ts", mixed).status, 0, "the unpaired workspace is dropped");
  });

  test("INV-3: an empty roots file is a valid orchestrator-only fence", () => {
    const empty = join(DIR, "empty-roots");
    writeFileSync(empty, "");
    assert.equal(hook("/srv/alpha/src/x.ts", empty).status, 0);
  });
});

describe("orphan prune over the registry (acceptance 2)", () => {
  function fleetHarness(registry: string) {
    const calls: { cwd: string; args: string[] }[] = [];
    const porcelainFor = (workspace: string, worktreeRoot: string) =>
      [
        `worktree ${workspace}`, "HEAD aaa", "branch refs/heads/trunk", "",
        `worktree ${worktreeRoot.replace(/\/$/, "")}/job-1`, "HEAD bbb", "branch refs/heads/feature/job-1", "",
      ].join("\n");
    const deps: FleetPruneDeps = {
      gitExec: async (args, opts) => {
        calls.push({ cwd: opts.cwd, args });
        const roots = listTargetRoots(registry);
        const t = roots.ok ? roots.roots.find((r) => r.workspace === opts.cwd) : undefined;
        if (args[0] === "rev-parse") return { ok: true, data: { stdout: `${opts.cwd}/.git`, stderr: "" } };
        if (args[0] === "worktree" && args[1] === "list" && t) {
          return { ok: true, data: { stdout: porcelainFor(t.workspace, t.worktreeRoot), stderr: "" } };
        }
        return { ok: true, data: { stdout: "", stderr: "" } };
      },
      readFileSync: () => { throw new Error("no lock"); },
      statSync: () => ({ mtimeMs: 0 }),
      isLivePid: () => false,
      now: () => 10 * 24 * 3600 * 1000,
      listRoots: () => listTargetRoots(registry),
    };
    return { calls, deps };
  }

  test("scans every non-retired root, each once, with cwd = its workspace", async () => {
    const h = fleetHarness(TWO_LIVE);
    const reclaimed = await pruneFleetTargetWorktrees(h.deps);
    assert.equal(reclaimed, 2);
    const removed = h.calls.filter((c) => c.args[0] === "worktree" && c.args[1] === "remove");
    assert.deepEqual(
      removed.map((c) => [c.cwd, c.args.at(-1)]),
      [
        ["/srv/alpha", "/srv/alpha/.worktrees/job-1"],
        ["/srv/beta", "/srv/beta-trees/job-1"],
      ],
    );
  });

  test("skips a retired root: no git call runs in its workspace", async () => {
    const h = fleetHarness(TWO_LIVE);
    await pruneFleetTargetWorktrees(h.deps);
    assert.equal(h.calls.some((c) => c.cwd === "/srv/gamma"), false);
  });

  test("a Target's base branch replaces the old 'main' literal as the protected branch", async () => {
    const h = fleetHarness(TWO_LIVE);
    const porcelainWithBase = [
      "worktree /srv/alpha", "HEAD aaa", "branch refs/heads/trunk", "",
      "worktree /srv/alpha/.worktrees/on-base", "HEAD bbb", "branch refs/heads/trunk", "",
    ].join("\n");
    const base = h.deps.gitExec;
    h.deps.gitExec = async (args, opts) =>
      args[0] === "worktree" && args[1] === "list" && opts.cwd === "/srv/alpha"
        ? { ok: true, data: { stdout: porcelainWithBase, stderr: "" } }
        : base(args, opts);
    await pruneFleetTargetWorktrees(h.deps);
    const removedInAlpha = h.calls.filter((c) => c.cwd === "/srv/alpha" && c.args[1] === "remove");
    assert.deepEqual(removedInAlpha, [], "a worktree holding the base branch is never reclaimed");
  });

  test("one Target's git failure skips that Target only", async () => {
    const h = fleetHarness(TWO_LIVE);
    const base = h.deps.gitExec;
    h.deps.gitExec = async (args, opts) => {
      if (opts.cwd === "/srv/alpha" && args[0] === "rev-parse") throw new Error("git exploded");
      return base(args, opts);
    };
    assert.equal(await pruneFleetTargetWorktrees(h.deps), 1);
  });
});

describe("ghost-write audit over the registry (acceptance 3)", () => {
  function transcript(home: string, workspace: string, cwd: string, written: string): void {
    const dir = join(home, ".claude", "projects", workspace.replace(/[^A-Za-z0-9]/g, "-"), "sess-1", "subagents");
    mkdirSync(dir, { recursive: true });
    const lines = [
      { cwd, message: { role: "user", content: "go" } },
      {
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "assistant", content: [{ type: "tool_use", name: "Write", input: { file_path: written } }] },
      },
    ];
    writeFileSync(join(dir, "agent-t1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }

  function audit(home: string, registry: string) {
    const r = spawnSync("python3", ["-I", AUDIT], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, HOME: home, [TARGET_REGISTRY_PATH_ENV]: registry },
    });
    assert.equal(r.status, 0, `the audit is a probe and always exits 0: ${r.stderr}`);
    return JSON.parse(r.stdout);
  }

  test("a write from a Target worktree into that Target's main tree is a ghost write", () => {
    const home = mkdtempSync(join(DIR, "home-"));
    transcript(home, "/srv/beta", "/srv/beta-trees/job-1", "/srv/beta/src/x.ts");
    const report = audit(home, TWO_LIVE);
    assert.equal(report.target_roots_error, "");
    assert.equal(report.ghost_writes, 1);
    assert.equal(report.worktree_dispatches, 1);
  });

  test("a write inside the Target worktree is not a ghost write", () => {
    const home = mkdtempSync(join(DIR, "home-"));
    transcript(home, "/srv/beta", "/srv/beta-trees/job-1", "/srv/beta-trees/job-1/src/x.ts");
    assert.equal(audit(home, TWO_LIVE).ghost_writes, 0);
  });

  test("a workspace whose path carries dots or underscores still finds its transcripts (Claude maps every non-alphanumeric to '-')", () => {
    const home = mkdtempSync(join(DIR, "home-"));
    const registry = registryFile("dotted", [entry("dot", "acme/dot-app", "/srv/my.app_x", "active")]);
    transcript(home, "/srv/my.app_x", "/srv/my.app_x/.worktrees/job-1", "/srv/my.app_x/src/x.ts");
    const report = audit(home, registry);
    assert.equal(report.worktree_dispatches, 1);
    assert.equal(report.ghost_writes, 1);
  });

  test("INV-6: a CLI failure audits orchestrator-only and reports a non-empty target_roots_error", () => {
    const home = mkdtempSync(join(DIR, "home-"));
    transcript(home, "/srv/beta", "/srv/beta-trees/job-1", "/srv/beta/src/x.ts");
    const report = audit(home, join(DIR, "missing.yaml"));
    assert.notEqual(report.target_roots_error, "");
    assert.equal(report.ghost_writes, 0);
  });
});

describe("scope-check over the registry (acceptance 3)", () => {
  function scopeCheck(registry: string) {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", SCOPE_CHECK], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        [TARGET_REGISTRY_PATH_ENV]: registry,
        CHANGED_FILES: "src/a.ts",
        HYDRA_API_BASE: "",
        ISSUE_BODY: "",
        PR_BODY: "## Files in scope\n\n- `src/a.ts`\n- `alpha/web/x.ts`\n\n## Files out of scope\n\n- `acme/beta-app/y.ts`\n",
      },
    });
    return { report: JSON.parse(r.stdout), stderr: r.stderr ?? "" };
  }

  test("INV-7: Target paths are dropped from both scope sets", () => {
    const { report } = scopeCheck(TWO_LIVE);
    assert.deepEqual(report.inScope, ["src/a.ts"]);
    assert.deepEqual(report.outOfScopeDeclared, []);
  });

  test("INV-7: a RETIRED Target's paths are still dropped (legacy issue bodies name them, #2175)", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", SCOPE_CHECK], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        [TARGET_REGISTRY_PATH_ENV]: TWO_LIVE,
        CHANGED_FILES: "src/a.ts",
        HYDRA_API_BASE: "",
        ISSUE_BODY: "",
        PR_BODY: "## Files in scope\n\n- `src/a.ts`\n- `gamma/web/x.ts`\n",
      },
    });
    assert.deepEqual(JSON.parse(r.stdout).inScope, ["src/a.ts"]);
  });

  test("INV-7: a registry failure filters nothing and writes one stderr warning", () => {
    const { report, stderr } = scopeCheck(join(DIR, "missing.yaml"));
    assert.deepEqual(report.inScope, ["src/a.ts", "alpha/web/x.ts"]);
    assert.equal(stderr.split("\n").filter((l) => l.includes("Target registry unreadable")).length, 1);
  });
});

describe("no hardcoded Target root list in the five consumers (acceptance 4)", () => {
  const CONSUMERS = [
    "scripts/claude-hooks/worktree-write-fence.sh",
    "src/worktree-orphan.ts",
    "scripts/audit-ghost-writes.py",
    "scripts/ci/scope-check.ts",
    "scripts/ci/target-coupling-check.ts",
  ];

  // The tokens come from the module, so this cannot drift from the registry.
  const loaded = loadTargetRegistry();
  const tokens: string[] = ["hydra-betting"];
  if (loaded.ok) {
    for (const t of loaded.targets) {
      const home = homedir();
      tokens.push(t.id, t.repo, t.workspace);
      if (t.workspace.startsWith(`${home}/`)) tokens.push(`~/${t.workspace.slice(home.length + 1)}`);
    }
  }

  test("the live registry loads, so the token list is not silently just the retired literal", () => {
    assert.equal(loaded.ok, true);
  });

  for (const file of CONSUMERS) {
    test(`${file} names no registry Target and not the retired literal, comments included`, () => {
      const text = readFileSync(join(REPO_ROOT, file), "utf8");
      const hits = tokens.filter((tok) => text.includes(tok));
      assert.deepEqual(hits, []);
    });
  }
});

describe("print-target-roots --node-modules-roots", () => {
  const manifest = (appSubdir: string) =>
    JSON.stringify({
      version: 1,
      verify: { install: "true", test: "true", typecheck: "true", build: "true", appSubdir },
      riskCritical: { surface: ["gate/"], mutationKillFloor: 0 },
    });
  function workspace(name: string, appSubdir: string | null): string {
    const ws = join(DIR, `ws-${name}`);
    mkdirSync(join(ws, ".hydra"), { recursive: true });
    if (appSubdir !== null) writeFileSync(join(ws, ".hydra", "manifest.json"), manifest(appSubdir));
    return ws;
  }

  test("prints one node_modules root per active Target in registry order, honouring each Target's appSubdir", () => {
    const registry = registryFile("nm-two", [
      entry("alpha", "acme/alpha-app", workspace("alpha", "web/"), "active"),
      entry("beta", "acme/beta-app", workspace("beta", ""), "active"),
      entry("gamma", "acme/gamma-app", workspace("gamma", ""), "onboarding"),
    ]);
    const r = runCli(["--node-modules-roots"], registry);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), [`${join(DIR, "ws-alpha")}/web/node_modules`, `${join(DIR, "ws-beta")}/node_modules`]);
  });

  test("a Target whose manifest does not load is skipped with a WARN naming its id while the others are still printed", () => {
    const registry = registryFile("nm-broken", [
      entry("alpha", "acme/alpha-app", workspace("alpha2", null), "active"),
      entry("beta", "acme/beta-app", workspace("beta2", ""), "active"),
    ]);
    const r = runCli(["--node-modules-roots"], registry);
    assert.equal(r.status, 0, "a skipped Target never fails the call");
    const out = r.stdout.trim().split("\n");
    assert.equal(out.length, 2);
    assert.match(out[0], /^WARN alpha: manifest unresolved/);
    assert.equal(out[1], `${join(DIR, "ws-beta2")}/node_modules`);
  });

  test("a registry that does not load prints one WARN registry line and exits 1", () => {
    const path = join(DIR, "nm-bad.yaml");
    writeFileSync(path, "not: [valid\n");
    const r = runCli(["--node-modules-roots"], path);
    assert.equal(r.status, 1);
    assert.match(r.stdout.trim(), /^WARN registry: /);
  });
});
