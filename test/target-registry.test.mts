import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadTargetRegistry,
  lookupTarget,
  resolveCurrentTarget,
  registryPath,
  TARGET_REGISTRY_PATH_ENV,
  TARGET_WORKTREES_DIRNAME,
} from "../src/target-registry.ts";
import { TARGET_LIFECYCLES, TargetRegistrySchema } from "../src/schemas/target-registry.ts";
import {
  getTargetName,
  getTargetWorkspace,
  getTargetGithubRepo,
  getTargetWebUrl,
  __resetForTests,
} from "../src/target-config.ts";
const TEST_TARGET_REGISTRY_PATH = fileURLToPath(new URL("./fixtures/target-registry-empty.yaml", import.meta.url));
import { TARGET_WORKTREES_DIRNAME as WORKTREE_ROOT_DIRNAME } from "../src/target/worktree-root.ts";

const REAL_REGISTRY = fileURLToPath(new URL("../config/fleet/targets.yaml", import.meta.url));

const ENV_KEYS = [
  TARGET_REGISTRY_PATH_ENV,
  "HYDRA_TARGET_NAME",
  "HYDRA_PROJECT_WORKSPACE",
  "HYDRA_WORKSPACE",
  "HYDRA_TARGET_GITHUB_REPO",
  "HYDRA_TARGET_WEB_URL",
  "HYDRA_BETTING_URL",
] as const;

let saved: Record<string, string | undefined>;
let tmp: string;
let warnCalls: unknown[][];
let originalWarn: typeof console.warn;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "target-registry-test-"));
  warnCalls = [];
  originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnCalls.push(args);
  };
  __resetForTests();
});

afterEach(() => {
  console.warn = originalWarn;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  __resetForTests();
});

function writeRegistry(body: string): string {
  const file = path.join(tmp, "targets.yaml");
  fs.writeFileSync(file, body);
  return file;
}

function entry(over: Record<string, string> = {}): string {
  const f = {
    id: "alpha",
    repo: "acme/alpha",
    workspace: "/srv/alpha",
    baseBranch: "main",
    webUrl: "http://localhost:4100",
    ciRunner: "runner-alpha",
    lifecycle: "active",
    ...over,
  };
  const [first, ...rest] = Object.entries(f);
  return [`  - ${first[0]}: ${first[1]}`, ...rest.map(([k, v]) => `    ${k}: ${v}`)].join("\n");
}

function registry(...entries: string[]): string {
  return `targets:\n${entries.join("\n")}\n`;
}

function warnTexts(): string[] {
  return warnCalls.map((c) => String(c[0]));
}

test("the checked-in registry parses and holds exactly one active Target matching the env fallback chain", () => {
  const real = loadTargetRegistry(REAL_REGISTRY);
  assert.equal(real.ok, true);
  if (!real.ok) return;
  assert.equal(real.targets.length, 1);
  assert.equal(real.targets[0].lifecycle, "active");

  // The env chain with an empty registry resolves today's production values.
  process.env[TARGET_REGISTRY_PATH_ENV] = TEST_TARGET_REGISTRY_PATH;
  __resetForTests();
  const t = real.targets[0];
  assert.equal(t.id, getTargetName());
  assert.equal(t.repo, getTargetGithubRepo());
  assert.equal(t.webUrl, getTargetWebUrl());
  assert.equal(t.workspace, path.resolve(os.homedir(), getTargetName()));
});

test("the default registry path is module-relative and the env override wins", () => {
  assert.equal(registryPath(), REAL_REGISTRY);
  process.env[TARGET_REGISTRY_PATH_ENV] = "/somewhere/else.yaml";
  assert.equal(registryPath(), "/somewhere/else.yaml");
});

test("the worktrees dirname has one home, shared with worktree-root", () => {
  assert.equal(WORKTREE_ROOT_DIRNAME, TARGET_WORKTREES_DIRNAME);
});

test("an empty registry is valid and holds no targets", () => {
  const r = loadTargetRegistry(TEST_TARGET_REGISTRY_PATH);
  assert.deepEqual(r, { ok: true, targets: [] });
});

test("schema rejects an unknown lifecycle value", () => {
  const r = loadTargetRegistry(writeRegistry(registry(entry({ lifecycle: "paused" }))));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-invalid");
});

test("schema accepts every lifecycle value it exports", () => {
  for (const lifecycle of TARGET_LIFECYCLES) {
    const r = loadTargetRegistry(writeRegistry(registry(entry({ lifecycle }))));
    assert.equal(r.ok, true, lifecycle);
    __resetForTests();
  }
});

test("schema rejects a duplicate id", () => {
  const r = loadTargetRegistry(
    writeRegistry(registry(entry(), entry({ webUrl: "http://localhost:4101", workspace: "/srv/beta" }))),
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors.some((e) => e.includes("duplicate")));
});

test("schema rejects two Targets sharing a web port", () => {
  const r = loadTargetRegistry(writeRegistry(registry(entry(), entry({ id: "beta", repo: "acme/beta" }))));
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors.some((e) => e.includes("port")));
});

test("schema rejects an unknown key", () => {
  const r = loadTargetRegistry(writeRegistry(registry(`${entry()}\n    surprise: yes`)));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-invalid");
});

test("schema rejects a repo not in owner/name form", () => {
  assert.equal(TargetRegistrySchema.safeParse([parsedEntry({ repo: "no-owner" })]).success, false);
});

test("schema rejects a relative workspace but accepts absolute and ~/", () => {
  assert.equal(TargetRegistrySchema.safeParse([parsedEntry({ workspace: "relative/dir" })]).success, false);
  assert.equal(TargetRegistrySchema.safeParse([parsedEntry({ workspace: "~/alpha" })]).success, true);
  assert.equal(TargetRegistrySchema.safeParse([parsedEntry({ workspace: "/srv/alpha" })]).success, true);
});

function parsedEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "alpha",
    repo: "acme/alpha",
    workspace: "/srv/alpha",
    baseBranch: "main",
    ciRunner: "runner-alpha",
    lifecycle: "active",
    ...over,
  };
}

test("a missing registry file is a typed failure, not a throw", () => {
  const r = loadTargetRegistry(path.join(tmp, "absent.yaml"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-unreadable");
});

test("unparseable YAML is a typed failure", () => {
  const r = loadTargetRegistry(writeRegistry("targets:\n  garbage line without colon\n"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-unparseable");
});

test("a registry without a targets key is invalid", () => {
  const r = loadTargetRegistry(writeRegistry("# nothing here\n"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-invalid");
});

test("lookup refuses an unknown id", () => {
  const file = writeRegistry(registry(entry()));
  const r = lookupTarget("nope", file);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "unknown-target");
});

test("lookup refuses a retired id", () => {
  const file = writeRegistry(registry(entry({ lifecycle: "retired" })));
  const r = lookupTarget("alpha", file);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "retired-target");
});

test("lookup resolves onboarding and active entries and carries the lifecycle", () => {
  const file = writeRegistry(
    registry(
      entry({ lifecycle: "onboarding" }),
      entry({ id: "beta", repo: "acme/beta", webUrl: "http://localhost:4101", workspace: "/srv/beta" }),
    ),
  );
  const onboarding = lookupTarget("alpha", file);
  assert.equal(onboarding.ok, true);
  if (onboarding.ok) assert.equal(onboarding.target.lifecycle, "onboarding");
  const active = lookupTarget("beta", file);
  assert.equal(active.ok, true);
  if (active.ok) assert.equal(active.target.lifecycle, "active");
});

test("lookup passes a registry load failure through", () => {
  const r = lookupTarget("alpha", path.join(tmp, "absent.yaml"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "registry-unreadable");
});

test("entries expand ~/ and default the worktree root under the workspace", () => {
  const file = writeRegistry(registry(entry({ workspace: "~/alpha" })));
  const r = lookupTarget("alpha", file);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.target.workspace, `${os.homedir()}/alpha`);
  assert.equal(r.target.worktreeRoot, `${os.homedir()}/alpha/${TARGET_WORKTREES_DIRNAME}/`);
});

test("an explicit worktreeRoot is kept", () => {
  const file = writeRegistry(registry(entry({ worktreeRoot: "/dev/shm/alpha-wt" })));
  const r = lookupTarget("alpha", file);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.target.worktreeRoot, "/dev/shm/alpha-wt");
});

test("current Target: none active and several active are distinct typed failures", () => {
  const none = resolveCurrentTarget(writeRegistry(registry(entry({ lifecycle: "onboarding" }))));
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.code, "no-active-target");
  __resetForTests();
  const several = resolveCurrentTarget(
    writeRegistry(registry(entry(), entry({ id: "beta", repo: "acme/beta", webUrl: "http://localhost:4101" }))),
  );
  assert.equal(several.ok, false);
  if (!several.ok) assert.equal(several.code, "ambiguous-active-target");
});

test("getTargetName: the registry wins over a conflicting HYDRA_TARGET_NAME", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(registry(entry()));
  process.env.HYDRA_TARGET_NAME = "from-env";
  assert.equal(getTargetName(), "alpha");
});

test("getTargetWorkspace: the registry wins over a conflicting HYDRA_PROJECT_WORKSPACE", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(registry(entry()));
  process.env.HYDRA_PROJECT_WORKSPACE = "/from/env";
  assert.equal(getTargetWorkspace(), "/srv/alpha");
});

test("getTargetGithubRepo: the registry wins over a conflicting HYDRA_TARGET_GITHUB_REPO", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(registry(entry()));
  process.env.HYDRA_TARGET_GITHUB_REPO = "env/repo";
  assert.equal(getTargetGithubRepo(), "acme/alpha");
});

test("getTargetWebUrl: the registry wins over a conflicting HYDRA_TARGET_WEB_URL", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(registry(entry()));
  process.env.HYDRA_TARGET_WEB_URL = "http://localhost:9";
  assert.equal(getTargetWebUrl(), "http://localhost:4100");
});

test("getTargetWebUrl: an entry without webUrl falls through to env", () => {
  const body = "targets:\n  - id: alpha\n    repo: acme/alpha\n    workspace: /srv/alpha\n    baseBranch: main\n    ciRunner: r\n    lifecycle: active\n";
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(body);
  process.env.HYDRA_TARGET_WEB_URL = "http://localhost:9";
  assert.equal(getTargetWebUrl(), "http://localhost:9");
});

test("a valid registry with no active Target falls back to env silently", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = TEST_TARGET_REGISTRY_PATH;
  process.env.HYDRA_TARGET_NAME = "from-env";
  process.env.HYDRA_PROJECT_WORKSPACE = "/from/env";
  process.env.HYDRA_TARGET_GITHUB_REPO = "env/repo";
  process.env.HYDRA_TARGET_WEB_URL = "http://localhost:9";
  assert.equal(getTargetName(), "from-env");
  assert.equal(getTargetWorkspace(), "/from/env");
  assert.equal(getTargetGithubRepo(), "env/repo");
  assert.equal(getTargetWebUrl(), "http://localhost:9");
  assert.deepEqual(warnTexts(), []);
});

test("several active Targets fall back to env", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(
    registry(entry(), entry({ id: "beta", repo: "acme/beta", webUrl: "http://localhost:4101" })),
  );
  process.env.HYDRA_TARGET_NAME = "from-env";
  assert.equal(getTargetName(), "from-env");
});

test("a missing registry falls back to env and warns exactly once", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = path.join(tmp, "absent.yaml");
  process.env.HYDRA_TARGET_NAME = "from-env";
  process.env.HYDRA_PROJECT_WORKSPACE = "/from/env";
  assert.equal(getTargetName(), "from-env");
  assert.equal(getTargetWorkspace(), "/from/env");
  assert.equal(getTargetName(), "from-env");
  const registryWarnings = warnTexts().filter((w) => w.includes("Target Registry failed to load"));
  assert.equal(registryWarnings.length, 1);
  assert.match(registryWarnings[0], /registry-unreadable/);
});

test("a schema-invalid registry falls back to env and warns exactly once", () => {
  process.env[TARGET_REGISTRY_PATH_ENV] = writeRegistry(registry(entry({ lifecycle: "paused" })));
  process.env.HYDRA_TARGET_GITHUB_REPO = "env/repo";
  assert.equal(getTargetGithubRepo(), "env/repo");
  assert.equal(getTargetGithubRepo(), "env/repo");
  const registryWarnings = warnTexts().filter((w) => w.includes("Target Registry failed to load"));
  assert.equal(registryWarnings.length, 1);
  assert.match(registryWarnings[0], /registry-invalid/);
});
