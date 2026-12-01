/**
 * test/glm-drainer-driver.test.mts — pin `runDriverMode`, the GLM dev-drainer
 * bash↔TypeScript bridge that replaced the `write_node_driver()` heredoc
 * inside `scripts/glm/drainer-loop.sh` (issue #4371).
 *
 * Every case drives an INJECTED `DriverDeps` object — no live Redis, no live
 * `claude` spawn, no filesystem read beyond an in-memory fake — so this suite
 * exercises the three modes' control flow (heartbeat / preflight / author)
 * plus the bad-argv and driver-fault arms as an ordinary TypeScript unit,
 * exactly the leverage the issue asks for (mirrors
 * `test/glm-drainer-runner.test.mts`'s technique for the sibling module).
 *
 * New top-level describe with its own trivial lifecycle — it touches no
 * shared Redis seam, so it never piggybacks a sibling suite's teardown.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  runDriverMode,
  isDriverFailure,
  type DriverDeps,
} from "../src/glm/drainer-driver.ts";
import { ClaudeCliTimeoutError, type SpawnFn } from "../src/claude-cli/exec.ts";
import { loadDrainerConfig } from "../src/glm/drainer-config.ts";
import { quotaBlockFilePath, type GateDeps } from "../src/glm/gate.ts";
import type { WorkerProvidersResult } from "../src/glm/providers.ts";
import type { PickDeps } from "../src/glm/pick.ts";
import type { FinishDeps } from "../src/glm/finish.ts";
import { resolveGithubRepo } from "../src/github/issues.ts";
import { openDispatchClaim, closeDispatchClaim, readDispatchClaim } from "../src/redis/lifecycle-journal.ts";
import { buildDefaultTickDeps, claimOutcomeOf, type TickDeps } from "../src/glm/drainer-driver.ts";
import type { DispatchInput, DispatchResult } from "../src/lifecycle/index.ts";

/** A spawn stub that fails loudly if it is ever actually invoked. */
const unusedSpawn: SpawnFn = (() => {
  throw new Error("spawn should never be invoked directly by runDriverMode");
}) as unknown as SpawnFn;

/** Base fake deps: every call is a no-op success unless overridden. */
function makeDeps(overrides: Partial<DriverDeps> = {}): DriverDeps {
  return {
    setGlmDrainerHeartbeat: (async () => ({ ok: true }) as any) as DriverDeps["setGlmDrainerHeartbeat"],
    preflightBeforePr: (async () => ({ ok: true, checkedPaths: 0 })) as DriverDeps["preflightBeforePr"],
    buildGlmEnv: (() => ({ ok: true, env: {} })) as DriverDeps["buildGlmEnv"],
    buildDrainerArgs: (() => ({ ok: true, args: [] })) as DriverDeps["buildDrainerArgs"],
    runGlmClaude: (async () => ({ code: 0, stdout: "", stderr: "" })) as DriverDeps["runGlmClaude"],
    spawn: unusedSpawn,
    readFile: () => "",
    env: {},
    apiTimeoutMs: 1000,
    ...overrides,
  };
}

describe("src/glm/drainer-driver.ts — runDriverMode (issue #4371)", () => {
  test("heartbeat: ok:true result -> exit 0, line is the JSON result", async () => {
    const deps = makeDeps({
      setGlmDrainerHeartbeat: (async () => ({ ok: true })) as DriverDeps["setGlmDrainerHeartbeat"],
    });
    const outcome = await runDriverMode(["heartbeat"], deps);
    assert.equal(outcome.ok, true);
    assert.ok(!isDriverFailure(outcome));
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(JSON.parse(outcome.line), { ok: true });
    }
  });

  test("heartbeat: ok:false result -> exit 1, line still carries the result", async () => {
    const deps = makeDeps({
      setGlmDrainerHeartbeat: (async () => ({
        ok: false,
        code: "glm-heartbeat-write-failed",
        message: "redis down",
      })) as DriverDeps["setGlmDrainerHeartbeat"],
    });
    const outcome = await runDriverMode(["heartbeat"], deps);
    assert.equal(outcome.ok, true); // driver itself did not fault
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 1);
      assert.deepEqual(JSON.parse(outcome.line), {
        ok: false,
        code: "glm-heartbeat-write-failed",
        message: "redis down",
      });
    }
  });

  test("preflight: reads/trims/blank-filters the changed-files file, exits 0 on an ok:true verdict", async () => {
    let capturedPaths: readonly string[] | undefined;
    const deps = makeDeps({
      readFile: () => "src/a.ts\n  src/b.ts  \n\n\n",
      preflightBeforePr: (async (options) => {
        capturedPaths = options.changedPaths;
        return { ok: true, checkedPaths: options.changedPaths.length };
      }) as DriverDeps["preflightBeforePr"],
    });
    const outcome = await runDriverMode(["preflight", "/fake/changed.txt"], deps);
    assert.deepEqual(capturedPaths, ["src/a.ts", "src/b.ts"]);
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(JSON.parse(outcome.line), { ok: true, checkedPaths: 2 });
    } else {
      assert.fail("expected a success outcome");
    }
  });

  test("preflight: exits 0 even on a BLOCKED (ok:false) verdict — a completed check, not a driver fault", async () => {
    const deps = makeDeps({
      readFile: () => "src/untouchable.ts\n",
      preflightBeforePr: (async () => ({
        ok: false,
        code: "glm-preflight-blocked",
        violations: [{ kind: "verifier-core", path: "src/untouchable.ts", matched: "src/untouchable.ts" }],
        message: "blocked",
      })) as DriverDeps["preflightBeforePr"],
    });
    const outcome = await runDriverMode(["preflight", "/fake/changed.txt"], deps);
    assert.ok(!isDriverFailure(outcome), "a blocked preflight verdict is not a driver fault");
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      const parsed = JSON.parse(outcome.line);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, "glm-preflight-blocked");
    }
  });

  test("preflight: missing <changed-files-file> arg -> glm-driver-bad-argv", async () => {
    const deps = makeDeps();
    const outcome = await runDriverMode(["preflight"], deps);
    assert.ok(isDriverFailure(outcome));
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-bad-argv");
      assert.match(outcome.message, /changed-files-file/);
    }
  });

  test("author: buildGlmEnv failure -> ok:false JSON with NO spawn, exit 0", async () => {
    let runGlmClaudeCalls = 0;
    const deps = makeDeps({
      readFile: () => "prompt text",
      buildGlmEnv: (() => ({
        ok: false,
        code: "glm-auth-token-missing",
        message: "ANTHROPIC_AUTH_TOKEN is unset",
      })) as DriverDeps["buildGlmEnv"],
      runGlmClaude: (async () => {
        runGlmClaudeCalls++;
        return { code: 0, stdout: "", stderr: "" };
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    assert.equal(runGlmClaudeCalls, 0, "spawn/runGlmClaude must never be invoked on a buildGlmEnv failure");
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(JSON.parse(outcome.line), {
        ok: false,
        code: "glm-auth-token-missing",
        message: "ANTHROPIC_AUTH_TOKEN is unset",
      });
    } else {
      assert.fail("expected a success outcome (driver itself did not fault)");
    }
  });

  test("author: buildDrainerArgs failure -> ok:false JSON with NO spawn, exit 0", async () => {
    let runGlmClaudeCalls = 0;
    const deps = makeDeps({
      readFile: () => "prompt text",
      buildDrainerArgs: (() => ({
        ok: false,
        code: "glm-model-would-route-first-party",
        message: "refusing to route first-party",
      })) as DriverDeps["buildDrainerArgs"],
      runGlmClaude: (async () => {
        runGlmClaudeCalls++;
        return { code: 0, stdout: "", stderr: "" };
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    assert.equal(runGlmClaudeCalls, 0, "spawn/runGlmClaude must never be invoked on a buildDrainerArgs failure");
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(JSON.parse(outcome.line), {
        ok: false,
        code: "glm-model-would-route-first-party",
        message: "refusing to route first-party",
      });
    } else {
      assert.fail("expected a success outcome (driver itself did not fault)");
    }
  });

  test("author: success -> ok:true JSON, stdout/stderr tail-truncated to 4000 chars", async () => {
    const longStdout = "o".repeat(5000);
    const longStderr = "e".repeat(5000);
    const deps = makeDeps({
      readFile: () => "prompt text",
      runGlmClaude: (async () => ({ code: 0, stdout: longStdout, stderr: longStderr })) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      const parsed = JSON.parse(outcome.line);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.code, 0);
      assert.equal(parsed.stdout, longStdout.slice(-4000));
      assert.equal(parsed.stderr, longStderr.slice(-4000));
      assert.equal(parsed.stdout.length, 4000);
    } else {
      assert.fail("expected a success outcome");
    }
  });

  test("author: missing <prompt-file>/<cwd> args -> glm-driver-bad-argv", async () => {
    const deps = makeDeps();
    const outcome = await runDriverMode(["author", "/fake/prompt.txt"], deps);
    assert.ok(isDriverFailure(outcome));
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-bad-argv");
      assert.match(outcome.message, /prompt-file/);
    }
  });

  test("unknown mode -> glm-driver-bad-argv, no stack (never a thrown Error)", async () => {
    const deps = makeDeps();
    const outcome = await runDriverMode(["no-such-mode"], deps);
    assert.ok(isDriverFailure(outcome));
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-bad-argv");
      assert.match(outcome.message, /unknown mode: no-such-mode/);
      assert.equal(outcome.stack, undefined);
    }
  });

  test("a rejecting dependency never throws out of runDriverMode -> glm-driver-fault, stack preserved", async () => {
    const deps = makeDeps({
      setGlmDrainerHeartbeat: (async () => {
        throw new Error("kaboom");
      }) as DriverDeps["setGlmDrainerHeartbeat"],
    });
    const outcome = await runDriverMode(["heartbeat"], deps);
    assert.ok(isDriverFailure(outcome));
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-fault");
      assert.match(outcome.message, /kaboom/);
      // The original heredoc's `main().catch` wrote `err.stack` to stderr,
      // not just `err.message` — pin that the full multi-line stack survives
      // into the outcome so the CLI entrypoint can reproduce it byte-for-byte.
      assert.ok(outcome.stack, "expected a stack to be carried on glm-driver-fault");
      assert.match(outcome.stack!, /kaboom/);
      assert.match(outcome.stack!, /Error: kaboom\n\s+at /, "expected a real multi-line Error stack, not just the message");
    }
  });

  test("a rejecting dependency that throws a non-Error still falls back to String(err), matching the original heredoc", async () => {
    const deps = makeDeps({
      setGlmDrainerHeartbeat: (async () => {
        // eslint has no opinion here (no eslint config in this repo) — a
        // non-Error throw is a legitimate JS possibility runDriverMode's
        // catch must still handle per `err instanceof Error ? ... : String(err)`.
        throw "not an Error object";
      }) as DriverDeps["setGlmDrainerHeartbeat"],
    });
    const outcome = await runDriverMode(["heartbeat"], deps);
    assert.ok(isDriverFailure(outcome));
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-fault");
      assert.equal(outcome.message, "not an Error object");
      assert.equal(outcome.stack, "not an Error object");
    }
  });
});

describe("src/glm/drainer-driver.ts — tick mode composes gate -> pick -> claim -> worktree -> author -> finish (issue #4688)", () => {
  // New top-level describe; every dep is an injected fake, so no Redis, gh,
  // git or claude process is touched and there is no shared teardown.
  const NOW_MS = Date.parse("2026-10-13T12:00:00Z");
  const TS = Math.floor(NOW_MS / 1000);

  interface Rig {
    deps: DriverDeps;
    calls: string[];
    logs: string[];
    finishCalls: string[];
    claudeCwds: string[];
    prompts: string[];
    provCalls: string[];
    dispatches: DispatchInput[];
    releases: Array<{ issue: number; dispatchId: string; outcome: string }>;
  }

  function rig(
    opts: {
      paused?: boolean;
      candidates?: boolean;
      resume?: { branch: string; ahead: number } | null;
      dryRun?: boolean;
      worktreeAddFails?: boolean;
      bodyThrows?: boolean;
      localRefPresent?: boolean;
      runGlmClaude?: DriverDeps["runGlmClaude"];
      providers?: WorkerProvidersResult;
      files?: Map<string, string>;
      dispatchResult?: unknown;
      releaseFails?: boolean;
      releaseThrows?: boolean;
      /** Force the finish phase to return this action (runFinish stubbed); default is the real runFinish. */
      forceFinish?: { action: string; quotaBlockedUntil?: number | null };
    } = {},
  ): Rig {
    const dispatches: DispatchInput[] = [];
    const releases: Array<{ issue: number; dispatchId: string; outcome: string }> = [];
    const calls: string[] = [];
    const logs: string[] = [];
    const finishCalls: string[] = [];
    const claudeCwds: string[] = [];
    const prompts: string[] = [];
    const provCalls: string[] = [];
    const config = { ...loadDrainerConfig({}), capDir: "/cap", worktreeRoot: "/wt-root", dryRun: opts.dryRun ?? false };
    const gateDeps: GateDeps = {
      getAutopilotPaused: async () => ({ paused: opts.paused ?? false }),
      setGlmDrainerHeartbeat: async () => ({ ok: true }),
      readFileIfExists: (p: string) => opts.files?.get(p) ?? null,
      unlink: () => {},
      now: () => NOW_MS,
      config,
      ...(opts.providers ? { providers: opts.providers } : {}),
    };
    const row = {
      number: 77,
      title: "t",
      url: "u",
      createdAt: "",
      labels: ["glm-eligible", "ready-for-agent", "cleanup-scan"],
      body: "## Files in scope\n\n- `src/a.ts`\n",
      state: "OPEN",
      updatedAt: "2026-10-13T00:00:00Z",
    };
    const pick = {
      env: {},
      now: () => NOW_MS,
      log: (m: string) => { logs.push(`pick:${m}`); },
      listGlmEligible: async () => ({ ok: true, rows: opts.candidates === false ? [] : [row] }),
      listOpenPrs: async () => ({ ok: true, rows: [] }),
      listMergedPrs: async () => ({ ok: true, rows: [] }),
      fetchArtifact: async () => null,
      fetchOpenBlockers: async () => new Set<number>(),
      runRecoverStale: async () => 0,
      listResumeRows: async () =>
        opts.resume ? [{ branch: opts.resume.branch, aheadCount: opts.resume.ahead, ts: 1 }] : [],
      readJournal: async () => ({ ok: true, entries: [] }),
      readClaim: async () => ({ ok: true, claim: null }),
      publishLastPick: async () => undefined,
    } as unknown as PickDeps;
    const finish = {
      config: { ...config },
      repoRoot: "/repo",
      now: () => NOW_MS,
      log: (m: string) => { logs.push(`finish:${m}`); },
      withholdIssue: async (issue: number) => {
        finishCalls.push(`label:${issue}:r=:a=glm-withhold`);
        return { ok: true };
      },
      markAuthored: async (number: number) => {
        finishCalls.push(`label:${number}:r=:a=glm-authored`);
        return { ok: true };
      },
      advanceState: async (issue: number, to: string, o: { from: string }) => {
        finishCalls.push(`advance:${issue}:${o.from}->${to}`);
        return { ok: true };
      },
      viewIssueTitle: async () => "title",
      createPr: async () => ({ ok: false, stderr: "no" }),
      listOpenPrs: async () => ({ ok: true, rows: [] }),
      runGit: async (args: string[]) => {
        finishCalls.push(`git:${args.join(" ")}`);
        return { ok: true, stdout: "0", stderr: "" };
      },
      removeWorktree: async (wt: string) => { finishCalls.push(`rm:${wt}`); return { ok: true }; },
      pushBranchUpstream: async () => ({ ok: true }),
      deleteRemoteBranch: async () => ({ ok: true }),
      remoteBranchExists: async () => false,
      preflight: async () => ({ ok: true, checkedPaths: 0 }),
      readFileIfExists: () => null,
      writeFile: (p: string, c: string) => { opts.files?.set(p, c); },
      unlinkIfExists: () => {},
      appendToFile: () => {},
    } as unknown as FinishDeps;
    const tick: TickDeps = {
      config,
      repoRoot: "/repo",
      now: () => NOW_MS,
      log: (m) => { logs.push(m); },
      lifecycle: {
        dispatch: async (input) => {
          calls.push(`dispatch:${input.issue}`);
          dispatches.push(input);
          return (opts.dispatchResult ?? {
            ok: true,
            claim: { dispatchId: input.dispatchId, class: input.class, run: input.run, artifactHash: null, openedAt: NOW_MS },
            advanced: null,
          }) as DispatchResult;
        },
        release: async (issue, dispatchId, outcome) => {
          releases.push({ issue, dispatchId, outcome });
          if (opts.releaseThrows) throw new Error("redis down");
          return opts.releaseFails ? { ok: false, code: "claim-owner-mismatch" } : { ok: true };
        },
      },
      readIssueBody: async (n) => { calls.push(`body:${n}`); if (opts.bodyThrows) throw new Error("gh exploded"); return row.body; },
      git: async (args) => {
        calls.push(`git:${args.join(" ")}`);
        if (args[0] === "show-ref") return { ok: opts.localRefPresent ?? false };
        if (args[0] === "worktree") return { ok: !opts.worktreeAddFails };
        return { ok: true };
      },
      linkNodeModules: (root, wt) => { calls.push(`link:${root}->${wt}`); },
    };
    const deps = makeDeps({
      gateDeps,
      pick,
      finish,
      tick,
      ...(opts.forceFinish
        ? {
            runFinish: (async () => ({
              action: opts.forceFinish!.action,
              issue: 77,
              labels: [],
              pr: null,
              quotaBlockedUntil: opts.forceFinish!.quotaBlockedUntil ?? null,
              dryRun: false,
            })) as unknown as DriverDeps["runFinish"],
          }
        : {}),
      buildGlmEnv: ((_e: unknown, p?: { id: string }) => {
        provCalls.push(`env:${p?.id ?? "none"}`);
        return { ok: true, env: {} };
      }) as DriverDeps["buildGlmEnv"],
      buildDrainerArgs: ((o: { prompt: string; model?: string }) => {
        prompts.push(o.prompt);
        provCalls.push(`args-model:${o.model ?? "none"}`);
        return { ok: true, args: [] };
      }) as DriverDeps["buildDrainerArgs"],
      runGlmClaude:
        opts.runGlmClaude ??
        ((async (_s: unknown, _b: unknown, _a: unknown, _t: unknown, o: { cwd: string }) => {
          calls.push("author");
          claudeCwds.push(o.cwd);
          return { code: 0, stdout: "", stderr: "" };
        }) as unknown as DriverDeps["runGlmClaude"]),
    });
    return { deps, calls, logs, finishCalls, claudeCwds, prompts, provCalls, dispatches, releases };
  }

  async function tickOf(r: Rig): Promise<{ exitCode: number; line: any }> {
    const outcome = await runDriverMode(["tick"], r.deps);
    assert.ok(!isDriverFailure(outcome), "a completed tick is never a driver fault");
    if (isDriverFailure(outcome)) throw new Error("unreachable");
    return { exitCode: outcome.exitCode, line: JSON.parse(outcome.line) };
  }

  const TWO: WorkerProvidersResult = {
    ok: true,
    providers: [
      { id: "zai", baseUrl: "https://api.z.ai/api/anthropic", model: "glm-5.2", tokenEnv: "ANTHROPIC_AUTH_TOKEN", quotaReset: { format: "zai-wallclock", tzOffset: "+0800" } },
      { id: "kimi", baseUrl: "https://k.example/anthropic", model: "kimi-k2.5", tokenEnv: "KIMI_API_KEY", quotaReset: { format: "fallback-only" } },
    ],
  };

  test("#4841 INV-6: with provider 1 quota-blocked the tick authors on provider 2 and a 429 writes provider 2's block file", async () => {
    const files = new Map<string, string>();
    files.set(quotaBlockFilePath("/cap", "zai"), `${TS + 7200}\n`);
    const r = rig({
      providers: TWO,
      files,
      runGlmClaude: (async () => ({ code: 1, stdout: "Request rejected (429)", stderr: "" })) as unknown as DriverDeps["runGlmClaude"],
    });
    const { line } = await tickOf(r);
    assert.equal(line.gate.provider, "kimi");
    assert.ok(r.provCalls.includes("env:kimi"), r.calls.join("\n"));
    assert.ok(r.provCalls.includes("args-model:kimi-k2.5"), r.calls.join("\n"));
    assert.ok(!r.provCalls.includes("env:zai"));
    assert.ok(files.has(quotaBlockFilePath("/cap", "kimi")), "provider 2's block file must be written");
    assert.equal(files.get(quotaBlockFilePath("/cap", "zai")), `${TS + 7200}\n`, "provider 1's block file untouched");
  });

  test("#4841 INV-4: a gate selection that resolves to no configured provider fails the tick loudly (no silent providers[0])", async () => {
    const files = new Map<string, string>();
    files.set(quotaBlockFilePath("/cap", "kimi"), `${TS + 7200}\n`);
    const r = rig({ providers: TWO, files });
    // The driver's own list lacks the provider the gate selected.
    r.deps.providers = { ok: true, providers: [TWO.providers[1]] };
    const { line } = await tickOf(r);
    assert.equal(line.gate.provider, "zai");
    assert.equal(line.pick, null);
    assert.equal(line.finish, null);
    assert.ok(r.logs.some((l) => /^ERROR gate selected provider "zai"/.test(l)), r.logs.join("\n"));
    assert.deepEqual(r.calls, []);
  });

  test("a gate skip stops before pick: no claim, pick/finish null, exit 0, the operator-paused journal line is logged", async () => {
    const r = rig({ paused: true });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.deepEqual(line, { gate: { able: false, reason: "paused" }, pick: null, claim: null, finish: null });
    assert.deepEqual(r.calls, []);
    assert.ok(r.logs.some((l) => /^operator paused — skip \(no heartbeat/.test(l)));
    assert.ok(!r.logs.some((l) => l.startsWith("pick:")), "pick must not run after a skip");
  });

  test("an idle pick stops before claim: finish null, exit 0, the idle journal line is logged", async () => {
    const r = rig({ candidates: false });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.equal(line.gate.able, true);
    assert.equal(line.pick.idle, true);
    assert.equal(line.finish, null);
    assert.deepEqual(r.calls, []);
    assert.ok(r.logs.some((l) => /grill-clear .* — idle$/.test(l)));
  });

  test("fresh pick: claim -> body -> fetch -> worktree add -b off origin/master -> link -> author in the worktree -> finish", async () => {
    const r = rig();
    const { exitCode, line } = await tickOf(r);
    const wt = `/wt-root/agent-glm-77-${TS}`;
    const branch = `worktree-agent-glm-77-${TS}`;
    assert.equal(exitCode, 0);
    assert.deepEqual(r.calls, [
      "dispatch:77",
      "body:77",
      "git:fetch origin --quiet",
      `git:worktree add -b ${branch} ${wt} origin/master`,
      `link:/repo->${wt}`,
      "author",
    ]);
    assert.deepEqual(r.claudeCwds, [wt]);
    assert.match(r.prompts[0], /^\/hydra-dev 77\n/);
    assert.match(r.prompts[0], /## Files in scope/);
    assert.doesNotMatch(r.prompts[0], /## RESUME/);
    assert.equal(line.pick.issue, 77);
    assert.ok(line.finish, "finish must be reached");
    assert.ok(r.finishCalls.length > 0, "the finish phase must have run effects");
  });

  test("resume with the local ref present: `worktree add <wt> <branch>`, RESUME paragraph carries the pick's commit count", async () => {
    const branch = "worktree-agent-glm-77-1790000000";
    const r = rig({ resume: { branch, ahead: 3 }, localRefPresent: true });
    await tickOf(r);
    const wt = `/wt-root/agent-glm-77-${TS}`;
    assert.ok(r.calls.includes(`git:worktree add ${wt} ${branch}`));
    assert.ok(!r.calls.some((c) => c.includes("--track")));
    assert.match(r.prompts[0], /after committing and pushing 3 commit\(s\) on this\nvery branch \(worktree-agent-glm-77-1790000000\)/);
    assert.ok(r.logs.some((l) => l === `issue #77: resuming pushed drainer branch ${branch} (3 commit(s) ahead of origin/master)`));
  });

  test("resume with the local ref absent: `worktree add -b <branch> --track <wt> origin/<branch>`", async () => {
    const branch = "worktree-agent-glm-77-1790000000";
    const r = rig({ resume: { branch, ahead: 1 }, localRefPresent: false });
    await tickOf(r);
    const wt = `/wt-root/agent-glm-77-${TS}`;
    assert.ok(r.calls.includes(`git:worktree add -b ${branch} --track ${wt} origin/${branch}`));
  });

  test("worktree-create failure routes to finish with a null worktree and never authors; the claim is released", async () => {
    const r = rig({ worktreeAddFails: true });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.ok(!r.calls.includes("author"), "no authoring after a failed worktree");
    assert.ok(!r.calls.some((c) => c.startsWith("link:")));
    assert.equal(line.finish.action, "release-not-authored");
    assert.ok(r.finishCalls.includes("advance:77:in-progress->ready-for-agent"));
    assert.ok(!r.finishCalls.some((c) => c.startsWith("rm:")), "no worktree to remove");
    assert.ok(r.logs.some((l) => /^ERROR could not create a worktree for issue #77 — handing a synthetic not-run outcome/.test(l)));
  });

  test("a throw between claim and author (readIssueBody) still reaches finish as a driver fault: never authors, claim released", async () => {
    const r = rig({ bodyThrows: true });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.ok(!r.calls.includes("author"), "no authoring after a pre-author throw");
    assert.ok(line.finish, "finish must be reached");
    assert.ok(r.finishCalls.includes("advance:77:in-progress->ready-for-agent"));
  });

  test("a non-timeout author rejection still reaches finish (driver-fault arm): exit 0, claim released", async () => {
    const r = rig({
      runGlmClaude: (async () => {
        throw new Error("spawn exploded");
      }) as unknown as DriverDeps["runGlmClaude"],
    });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.equal(line.finish.action, "release-not-authored");
    assert.ok(r.finishCalls.includes("advance:77:in-progress->ready-for-agent"));
  });

  test("a timed-out author session is an outcome handed to finish, not a fault", async () => {
    const r = rig({
      runGlmClaude: (async () => {
        throw new ClaudeCliTimeoutError("cut off", 3_000_000);
      }) as unknown as DriverDeps["runGlmClaude"],
    });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.ok(line.finish, "finish must be reached on a timeout");
    assert.notEqual(line.finish.action, "finish-fault");
  });

  test("dry-run: zero claim/body/git/spawn calls; claim, worktree and author log their would-* lines; finish runs in dry-run", async () => {
    const r = rig({ dryRun: true });
    const { exitCode, line } = await tickOf(r);
    const wt = `/wt-root/agent-glm-77-${TS}`;
    assert.equal(exitCode, 0);
    assert.deepEqual(r.calls, [], "a dry-run tick must make no gh/git/spawn calls");
    assert.deepEqual(r.finishCalls, [], "finish must make no effect calls under dry-run");
    assert.ok(
      r.logs.includes(
        `would-dispatch issue #77 (dispatch=agent-glm-77-${TS} class=dev_orch run=glm-drainer-${TS} purpose=fresh, DRY_RUN=1)`,
      ),
    );
    assert.equal(r.dispatches.length, 0, "dry-run makes zero lifecycle.dispatch calls");
    assert.equal(r.releases.length, 0, "dry-run makes zero lifecycle.release calls");
    assert.ok(r.logs.some((l) => /^would-release claim for issue #77 \(outcome=\w[\w-]*, DRY_RUN=1\)$/.test(l)));
    assert.ok(r.logs.includes(`would-create-worktree issue #77 branch=worktree-agent-glm-77-${TS} path=${wt} (DRY_RUN=1)`));
    assert.ok(r.logs.includes(`would-author issue #77 in ${wt} (DRY_RUN=1)`));
    assert.equal(line.finish.dryRun, true);
  });

  // ---- dispatcher-claim seam adoption (issue #5419) ----

  test("claim: dispatch is the first call after pick and precedes body/git; dispatchId is the worktree basename, run is glm-drainer-<TS>, purpose fresh", async () => {
    const r = rig();
    await tickOf(r);
    assert.equal(r.calls[0], "dispatch:77");
    assert.ok(r.calls.indexOf("dispatch:77") < r.calls.indexOf("body:77"));
    assert.deepEqual(r.dispatches, [
      { issue: 77, dispatchId: `agent-glm-77-${TS}`, class: "dev_orch", run: `glm-drainer-${TS}`, purpose: "fresh", actor: "glm-drainer" },
    ]);
  });

  test("claim: a resume pick dispatches with purpose resume and the NEW worktree dir name, not the old branch", async () => {
    const r = rig({ resume: { branch: "worktree-agent-glm-77-1790000000", ahead: 2 } });
    await tickOf(r);
    assert.equal(r.dispatches[0].purpose, "resume");
    assert.equal(r.dispatches[0].dispatchId, `agent-glm-77-${TS}`);
  });

  const refusals: Array<[string, unknown, string]> = [
    ["claim-held", { ok: false, code: "claim-held", existing: { dispatchId: "other", class: "qa_orch", run: "r", artifactHash: null, openedAt: 1 } }, "claim-held"],
    ["parked", { ok: false, code: "parked:total-claims", written: true }, "parked:total-claims"],
    ["advance-refused", { ok: false, code: "advance-refused", reason: "illegal", released: true }, "advance-refused"],
    ["redis-failed", { ok: false, code: "redis-failed" }, "redis-failed"],
  ];
  for (const [name, dispatchResult, code] of refusals) {
    test(`claim refused (${name}): ends the tick before any body/git/author/finish, no release, exit 0, line.claim.code`, async () => {
      const r = rig({ dispatchResult });
      const { exitCode, line } = await tickOf(r);
      assert.equal(exitCode, 0);
      assert.deepEqual(r.calls, ["dispatch:77"]);
      assert.deepEqual(r.finishCalls, []);
      assert.equal(r.releases.length, 0);
      assert.equal(line.finish, null);
      assert.equal(line.claim.ok, false);
      assert.equal(line.claim.code, code);
      assert.ok(r.logs.some((l) => l.startsWith(`claim refused for issue #77: ${code}`) && l.endsWith("— ending tick")));
    });
  }

  test("claim-held log line names the existing dispatchId and class", async () => {
    const r = rig({ dispatchResult: refusals[0][1] });
    await tickOf(r);
    assert.ok(r.logs.some((l) => l.includes("held by other, class qa_orch")));
  });

  test("a completed tick releases exactly once with the dispatchId; line.claim is ok", async () => {
    const r = rig();
    const { line } = await tickOf(r);
    assert.equal(r.releases.length, 1);
    assert.equal(r.releases[0].dispatchId, `agent-glm-77-${TS}`);
    assert.deepEqual(line.claim, { dispatchId: `agent-glm-77-${TS}`, run: `glm-drainer-${TS}`, ok: true });
  });

  const wiring: Array<[string, { action: string; quotaBlockedUntil?: number }, string]> = [
    ["open-pr", { action: "open-pr" }, "pr-opened"],
    ["keep-partial-for-resume", { action: "keep-partial-for-resume" }, "stall"],
    ["release-nothing-produced", { action: "release-nothing-produced" }, "no-pr"],
    ["release-not-authored", { action: "release-not-authored" }, "released"],
    ["quota-blocked open-pr", { action: "open-pr", quotaBlockedUntil: 123 }, "released"],
  ];
  for (const [name, forceFinish, expected] of wiring) {
    test(`finish-to-release wiring (${name}): the tick releases once with literal outcome ${expected}`, async () => {
      const r = rig({ forceFinish });
      const { exitCode } = await tickOf(r);
      assert.equal(exitCode, 0);
      assert.equal(r.releases.length, 1);
      assert.equal(r.releases[0].outcome, expected);
    });
  }

  test("worktree-create failure, pre-author throw and author throw each release exactly once as released", async () => {
    for (const o of [{ worktreeAddFails: true }, { bodyThrows: true }, {
      runGlmClaude: (async () => { throw new Error("spawn exploded"); }) as unknown as DriverDeps["runGlmClaude"],
    }]) {
      const r = rig(o);
      await tickOf(r);
      assert.equal(r.releases.length, 1);
      assert.equal(r.releases[0].outcome, "released");
    }
  });

  test("a throw out of the finish phase still reaches the finally: driver fault surfaced AND the claim is released once as released", async () => {
    const r = rig();
    r.deps.runFinish = (async () => { throw new Error("finish exploded"); }) as unknown as DriverDeps["runFinish"];
    const outcome = await runDriverMode(["tick"], r.deps);
    assert.ok(isDriverFailure(outcome), "an unexpected throw is a driver fault");
    if (isDriverFailure(outcome)) assert.equal(outcome.code, "glm-driver-fault");
    assert.equal(r.releases.length, 1);
    assert.equal(r.releases[0].outcome, "released");
  });

  test("every finish call carries the tick's own dispatch id, so finish can requeue past its still-held claim", async () => {
    // Finish runs inside the try whose finally releases the claim, so the claim
    // is still held when finish requeues; the claim-released gate passes only
    // for the id the claim was opened with.
    for (const o of [{}, { worktreeAddFails: true }, { bodyThrows: true }]) {
      const r = rig(o);
      const seen: Array<string | undefined> = [];
      r.deps.runFinish = (async (_d: unknown, input: { dispatchId?: string }) => {
        seen.push(input.dispatchId);
        return { action: "release-not-authored", issue: 77, labels: [], pr: null, quotaBlockedUntil: null, dryRun: false };
      }) as unknown as DriverDeps["runFinish"];
      const { line } = await tickOf(r);
      assert.equal(seen.length, 1);
      assert.match(String(seen[0]), /^agent-glm-77-/);
      assert.equal(seen[0], line.claim.dispatchId);
    }
  });

  test("a release that REJECTS is caught: WARN logged, the successful tick result is preserved (exit 0, finish intact)", async () => {
    const r = rig({ releaseThrows: true, forceFinish: { action: "open-pr" } });
    const { exitCode, line } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.equal(line.finish.action, "open-pr");
    assert.equal(r.releases.length, 1);
    assert.ok(r.logs.some((l) => /^WARN claim release threw for issue #77/.test(l)));
  });

  test("claim path keyspace (INV-7): the real default wiring releases claims in resolveGithubRepo()'s keyspace, never config.repo's", async () => {
    const saved = { auto: process.env.HYDRA_AUTOPILOT_REPO, gh: process.env.HYDRA_GITHUB_REPO };
    const ISSUE = 987655;
    const claim = { dispatchId: "inv7-d1", class: "dev_orch", run: "r", artifactHash: null, openedAt: 1 };
    try {
      process.env.HYDRA_AUTOPILOT_REPO = "acme/other";
      delete process.env.HYDRA_GITHUB_REPO;
      const deps = buildDefaultTickDeps(process.env);
      assert.equal(deps.config.repo, "acme/other");
      const seamRepo = resolveGithubRepo();
      assert.notEqual(seamRepo, deps.config.repo);
      await openDispatchClaim(seamRepo, ISSUE, claim);
      await openDispatchClaim(deps.config.repo, ISSUE, claim);
      await deps.lifecycle.release(ISSUE, "inv7-d1", "released");
      const inSeam = await readDispatchClaim(seamRepo, ISSUE);
      const inConfig = await readDispatchClaim(deps.config.repo, ISSUE);
      assert.deepEqual(inSeam, { ok: true, claim: null }, "claim in the resolveGithubRepo() keyspace was released");
      assert.equal(inConfig.ok === true && inConfig.claim?.dispatchId, "inv7-d1", "claim under config.repo is untouched");
    } finally {
      await closeDispatchClaim("acme/other", ISSUE, "inv7-d1");
      await closeDispatchClaim(resolveGithubRepo(), ISSUE, "inv7-d1");
      if (saved.auto === undefined) delete process.env.HYDRA_AUTOPILOT_REPO; else process.env.HYDRA_AUTOPILOT_REPO = saved.auto;
      if (saved.gh === undefined) delete process.env.HYDRA_GITHUB_REPO; else process.env.HYDRA_GITHUB_REPO = saved.gh;
    }
  });

  test("a release failure logs a WARN and the tick still completes", async () => {
    const r = rig({ releaseFails: true });
    const { exitCode } = await tickOf(r);
    assert.equal(exitCode, 0);
    assert.equal(r.releases.length, 1);
    assert.ok(r.logs.some((l) => /^WARN claim release failed for issue #77 \(dispatch=agent-glm-77-\d+\): claim-owner-mismatch — stale arm will close it$/.test(l)));
  });

  test("claimOutcomeOf maps each finish action; a quota block or a null finish is released", () => {
    const f = (action: string, quotaBlockedUntil: number | null = null) =>
      ({ action, issue: 1, labels: [], pr: null, quotaBlockedUntil, dryRun: false }) as never;
    assert.equal(claimOutcomeOf(f("open-pr")), "pr-opened");
    assert.equal(claimOutcomeOf(f("keep-partial-for-resume")), "stall");
    assert.equal(claimOutcomeOf(f("release-nothing-produced")), "no-pr");
    assert.equal(claimOutcomeOf(f("release-after-failed-pr")), "no-pr");
    assert.equal(claimOutcomeOf(f("withhold-preflight-blocked")), "no-pr");
    assert.equal(claimOutcomeOf(f("release-not-authored")), "released");
    assert.equal(claimOutcomeOf(f("finish-fault")), "released");
    assert.equal(claimOutcomeOf(f("release-nothing-produced", 123)), "released");
    assert.equal(claimOutcomeOf(null), "released");
  });
});

describe("src/glm/drainer-driver.ts — author-mode timeout is an authoring OUTCOME, not a driver fault (issue #4337 INV-1)", () => {
  // New top-level describe with its own trivial lifecycle — no shared Redis
  // seam, so it never piggybacks a sibling suite's teardown (CLAUDE.md
  // authoring rule). Pins the #4337 contract: runClaudeCli's timeout
  // rejection (now the typed ClaudeCliTimeoutError, code
  // "claude-cli-timeout") must reach the bash loop as
  // {ok:true, code:null, timedOut:true, timeoutMs} on stdout with exit 0 —
  // the session RAN and was cut off — while every OTHER rejection still
  // becomes glm-driver-fault with its stack preserved.

  test("author: runGlmClaude rejecting with ClaudeCliTimeoutError -> ok:true timedOut:true line, exit 0 (timeout is an outcome, not a fault)", async () => {
    const deps = makeDeps({
      readFile: () => "prompt text",
      runGlmClaude: (async () => {
        throw new ClaudeCliTimeoutError("glm-drainer timed out after 3000000ms", 3_000_000);
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    assert.ok(!isDriverFailure(outcome), "a timeout must NOT surface as a driver fault");
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      assert.deepEqual(JSON.parse(outcome.line), {
        ok: true,
        code: null,
        timedOut: true,
        timeoutMs: 3_000_000,
      });
    }
  });

  test("author: a timeout-shaped rejection carrying the code field but no timeoutMs falls back to deps.apiTimeoutMs", async () => {
    // The discrimination is on err.code, NEVER on message text — a
    // structurally-identical rejection (e.g. from another lane's seam or a
    // future caller) must map the same way, with the driver's own configured
    // window as the only sane timeoutMs fallback.
    const deps = makeDeps({
      readFile: () => "prompt text",
      runGlmClaude: (async () => {
        throw Object.assign(new Error("cut off"), { code: "claude-cli-timeout" });
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    if (!isDriverFailure(outcome)) {
      assert.equal(outcome.exitCode, 0);
      const parsed = JSON.parse(outcome.line);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.timedOut, true);
      assert.equal(parsed.timeoutMs, 1000); // makeDeps' apiTimeoutMs
    } else {
      assert.fail("expected a success outcome");
    }
  });

  test("author: a NON-timeout rejection still maps to glm-driver-fault with the stack preserved", async () => {
    const deps = makeDeps({
      readFile: () => "prompt text",
      runGlmClaude: (async () => {
        throw new Error("kaboom");
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    assert.ok(isDriverFailure(outcome), "a non-timeout rejection IS a driver fault");
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-fault");
      assert.match(outcome.message, /kaboom/);
      assert.ok(outcome.stack, "expected the stack to be carried on glm-driver-fault");
      assert.match(outcome.stack!, /kaboom/);
    }
  });

  test("author: a rejection whose message merely MENTIONS 'timed out' but carries no code field is still a fault (never discriminate on text)", async () => {
    const deps = makeDeps({
      readFile: () => "prompt text",
      runGlmClaude: (async () => {
        throw new Error("glm-drainer timed out after 3000000ms (but not the typed error)");
      }) as DriverDeps["runGlmClaude"],
    });
    const outcome = await runDriverMode(["author", "/fake/prompt.txt", "/fake/wt"], deps);
    assert.ok(isDriverFailure(outcome), "message text alone must never arm the timeout mapping");
    if (isDriverFailure(outcome)) {
      assert.equal(outcome.code, "glm-driver-fault");
    }
  });

  test("ClaudeCliTimeoutError carries the machine-readable code + timeoutMs and the pinned message shape", () => {
    const err = new ClaudeCliTimeoutError("glm-drainer timed out after 10ms", 10);
    assert.equal(err.code, "claude-cli-timeout");
    assert.equal(err.timeoutMs, 10);
    assert.equal(err.message, "glm-drainer timed out after 10ms");
    assert.ok(err instanceof Error);
  });
});
