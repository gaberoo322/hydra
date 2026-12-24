import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import {
  getTargetCommitUrl,
  getTargetGithubRepo,
  getTargetName,
  getTargetServiceName,
  getTargetWebUrl,
  getTargetWorkspace,
  getTargetWorktreePrefix,
  targetServiceNameFor,
} from "../src/target-config.ts";
import { TargetUnresolvedError } from "../src/errors.ts";
import { RETIRED_TARGET_ENV, useTargetRegistry, useTargetRegistryPath } from "./_helpers/target-registry.mts";

const GETTERS: Record<string, () => string> = {
  getTargetName,
  getTargetWorkspace,
  getTargetServiceName,
  getTargetWorktreePrefix,
  getTargetGithubRepo,
  getTargetWebUrl,
  getTargetCommitUrl: () => getTargetCommitUrl("abc123"),
};

/** What every getter answers for the fixture Target `alpha`. */
const ALPHA: Record<keyof typeof GETTERS, string> = {
  getTargetName: "alpha",
  getTargetWorkspace: "/srv/alpha",
  getTargetServiceName: targetServiceNameFor("alpha"),
  getTargetWorktreePrefix: "alpha-worktree",
  getTargetGithubRepo: "acme/alpha",
  getTargetWebUrl: "http://localhost:4100",
  getTargetCommitUrl: "https://github.com/acme/alpha/commit/abc123",
};

let undo: () => void = () => {};
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(Object.keys(RETIRED_TARGET_ENV).map((k) => [k, process.env[k]]));
  for (const k of Object.keys(RETIRED_TARGET_ENV)) delete process.env[k];
});

afterEach(() => {
  undo();
  undo = () => {};
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function thrownBy(fn: () => string): unknown {
  try {
    return `returned ${fn()}`;
  } catch (err) {
    return err;
  }
}

describe("target-config reads the Target Registry's single active entry", () => {
  for (const [name, get] of Object.entries(GETTERS)) {
    test(`${name} answers from the registry with no Target env var set`, () => {
      undo = useTargetRegistry([{ id: "alpha" }, { id: "beta", lifecycle: "onboarding" }]);
      assert.equal(get(), ALPHA[name]);
    });

    test(`${name} ignores every retired Target env var`, () => {
      undo = useTargetRegistry([{ id: "alpha" }]);
      Object.assign(process.env, RETIRED_TARGET_ENV);
      assert.equal(get(), ALPHA[name]);
    });
  }

  test("a Target with no webUrl has an empty web URL, never one from the environment", () => {
    undo = useTargetRegistry([{ id: "alpha", webUrl: null }]);
    Object.assign(process.env, RETIRED_TARGET_ENV);
    assert.equal(getTargetWebUrl(), "");
  });
});

describe("target-config names no Target when the registry has no single active entry", () => {
  const CASES: Array<{ why: string; code: string; use: () => () => void }> = [
    { why: "no active entry", code: "no-active-target", use: () => useTargetRegistry([{ id: "alpha", lifecycle: "onboarding" }]) },
    { why: "several active entries", code: "ambiguous-active-target", use: () => useTargetRegistry([{ id: "alpha" }, { id: "beta" }]) },
    { why: "an unreadable registry", code: "registry-unreadable", use: () => useTargetRegistryPath("/nonexistent/targets.yaml") },
    { why: "an invalid registry", code: "registry-invalid", use: () => useTargetRegistry([{ id: "alpha", lifecycle: "paused" }]) },
  ];
  for (const { why, code, use } of CASES) {
    test(`${why}: every getter throws target-unresolved carrying ${code}, retired env vars set or not`, () => {
      undo = use();
      Object.assign(process.env, RETIRED_TARGET_ENV);
      for (const [name, get] of Object.entries(GETTERS)) {
        const err = thrownBy(get);
        assert.ok(err instanceof TargetUnresolvedError, `${name}: ${String(err)}`);
        assert.equal(err.code, "target-unresolved", name);
        assert.equal(err.registryCode, code, name);
      }
    });
  }
});
