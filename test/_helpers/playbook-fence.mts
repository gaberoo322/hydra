/**
 * Run the shell a playbook spells out, instead of regex-pinning its text
 * (STD-TEST-RUN-THE-CODE).
 *
 * Three pieces, all test-only:
 *   - `bashFences` / `soleBashFence`: pull the ```bash fences out of a markdown
 *     string. Fence boundaries are decided by `fenceStep`
 *     (scripts/ci/markdown-fence.ts), the one home for that decision.
 *   - `createPlaybookSandbox`: a hermetic temp dir with a fake-bin directory on
 *     PATH, HOME inside the sandbox and the git config neutralised, so a fence
 *     can run without reaching the network, Redis or the repository tree.
 *   - `makeGitOrigin`: a sandbox-local bare origin plus a clone, for fences
 *     that fetch, branch or push.
 *
 * Selecting WHICH fence to run by a token is permitted; asserting on the text
 * of a fence is not. The run is the assertion.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fenceStep, type OpenFence } from "../../scripts/ci/markdown-fence.ts";

/** Every ```bash fence body in `markdown`, in document order. */
export function bashFences(markdown: string): string[] {
  const out: string[] = [];
  let open: OpenFence | null = null;
  let current: string[] | null = null;
  for (const line of markdown.split("\n")) {
    const step = fenceStep(line, open);
    if (step.kind === "open") {
      open = step.fence;
      current = step.info === "bash" ? [] : null;
    } else if (step.kind === "close") {
      if (current) out.push(current.join("\n") + "\n");
      open = null;
      current = null;
    } else if (current) {
      current.push(line);
    }
  }
  return out;
}

/** The one bash fence whose body matches `token`; fails the test when none or several do. */
export function soleBashFence(markdown: string, token: string | RegExp): string {
  const matches = bashFences(markdown).filter((f) => (typeof token === "string" ? f.includes(token) : token.test(f)));
  assert.equal(matches.length, 1, `expected exactly one bash fence matching ${String(token)}, found ${matches.length}`);
  return matches[0];
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface PlaybookSandbox {
  /** Real path of the sandbox root. */
  dir: string;
  /** The sandbox HOME. */
  home: string;
  /** Environment every run starts from; `run` layers per-call overrides on top. */
  env: Record<string, string>;
  /** Install a recording fake `name` on PATH; `behaviour` is bash that runs after the argv is recorded. */
  fake(name: string, behaviour?: string): void;
  /** Recorded argv lines (space-joined) of one fake, in call order. */
  calls(name: string): string[];
  /** Recorded `name argv...` lines of every fake, in call order. */
  sequence(): string[];
  /** Run `script` under bash in the sandbox; a `null` override unsets that variable. */
  run(script: string, overrides?: Record<string, string | null>, cwd?: string): RunResult;
}

export function createPlaybookSandbox(makeTmpDir: (prefix: string) => string): PlaybookSandbox {
  const dir = realpathSync(makeTmpDir("playbook-run-"));
  const bin = join(dir, "fake-bin");
  const callsDir = join(dir, "calls");
  const home = join(dir, "home");
  for (const d of [bin, callsDir, home]) mkdirSync(d, { recursive: true });
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
    HYDRA_SANDBOX_CALLS: callsDir,
  };
  const sandbox: PlaybookSandbox = {
    dir,
    home,
    env,
    fake(name, behaviour = "") {
      const file = join(bin, name);
      writeFileSync(
        file,
        `#!/bin/bash\nprintf '%s\\n' "$*" >> "$HYDRA_SANDBOX_CALLS/${name}.log"\nprintf '%s %s\\n' ${name} "$*" >> "$HYDRA_SANDBOX_CALLS/all.log"\n${behaviour}\n`,
      );
      chmodSync(file, 0o755);
    },
    calls(name) {
      const file = join(callsDir, `${name}.log`);
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    sequence() {
      const file = join(callsDir, "all.log");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    run(script, overrides = {}, cwd = dir) {
      const runEnv: Record<string, string> = { ...env };
      for (const [k, v] of Object.entries(overrides)) {
        if (v === null) delete runEnv[k];
        else runEnv[k] = v;
      }
      const r = spawnSync("bash", ["-c", script], { cwd, env: runEnv, encoding: "utf8", timeout: 60_000 });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
  return sandbox;
}

/** Run a real git command inside the sandbox's neutralised environment (no fakes on PATH). */
export function sandboxGit(sb: PlaybookSandbox, cwd: string, ...args: string[]): string {
  const env = { ...sb.env, PATH: process.env.PATH ?? "" };
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Mirror the Target gate scripts for `targetWt` with the real `scripts/sync-target-gate.sh`
 * (the producer of `$HYDRA_GATE_DIR`) and return the mirror directory. The mirror's bare `zod`
 * import resolves through a sandbox-root `node_modules` symlink, the ancestor walk the real
 * layout relies on; nothing is installed or written outside the sandbox.
 */
export function mirrorGate(sb: PlaybookSandbox, targetWt: string): string {
  const nm = join(sb.dir, "node_modules");
  if (!existsSync(nm)) symlinkSync(join(REPO_ROOT, "node_modules"), nm);
  const r = spawnSync("bash", [join(REPO_ROOT, "scripts/sync-target-gate.sh"), targetWt], {
    cwd: sb.dir,
    env: { ...sb.env, PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `sync-target-gate.sh failed: ${r.stderr}`);
  return `${targetWt}.hydra-gate`;
}

export interface GitOrigin {
  /** Bare origin repository. */
  origin: string;
  /** A clone of `origin`, on `main`, with `origin/main` fetched. */
  clone: string;
  /** Tip of origin's `main`. */
  mainTip: string;
  /** Tip of origin's `other` branch (a commit that is not on `main`). */
  otherTip: string;
}

/** A sandbox-local bare origin with `main` and `other` branches, plus a clone of it. */
export function makeGitOrigin(sb: PlaybookSandbox, name = "target"): GitOrigin {
  const origin = join(sb.dir, `${name}-origin.git`);
  const seed = join(sb.dir, `${name}-seed`);
  const clone = join(sb.dir, name);
  sandboxGit(sb, sb.dir, "init", "-q", "--bare", "-b", "main", origin);
  sandboxGit(sb, sb.dir, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "package.json"), '{"name":"fixture"}\n');
  sandboxGit(sb, seed, "add", "package.json");
  sandboxGit(sb, seed, "commit", "-q", "-m", "base");
  sandboxGit(sb, seed, "remote", "add", "origin", origin);
  sandboxGit(sb, seed, "push", "-q", "origin", "main");
  const mainTip = sandboxGit(sb, seed, "rev-parse", "HEAD");
  sandboxGit(sb, seed, "checkout", "-q", "-b", "other");
  writeFileSync(join(seed, "other.txt"), "other\n");
  sandboxGit(sb, seed, "add", "other.txt");
  sandboxGit(sb, seed, "commit", "-q", "-m", "other");
  sandboxGit(sb, seed, "push", "-q", "origin", "other");
  const otherTip = sandboxGit(sb, seed, "rev-parse", "HEAD");
  sandboxGit(sb, sb.dir, "clone", "-q", origin, clone);
  return { origin, clone, mainTip, otherTip };
}
