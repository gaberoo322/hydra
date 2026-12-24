import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getTargetWebUrl } from "../src/target-config.ts";
import { TargetUnresolvedError } from "../src/errors.ts";
import { RETIRED_TARGET_ENV, useTargetRegistry, useTargetRegistryPath, writeTargetRegistry } from "./_helpers/target-registry.mts";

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

describe("target-config reads the Target Registry's single active entry", () => {
  test("the web URL comes from the registry with no Target env var set", () => {
    undo = useTargetRegistry([{ id: "alpha" }, { id: "beta", lifecycle: "onboarding" }]);
    assert.equal(getTargetWebUrl(), "http://localhost:4100");
  });

  test("the web URL ignores every retired Target env var", () => {
    undo = useTargetRegistry([{ id: "alpha" }]);
    Object.assign(process.env, RETIRED_TARGET_ENV);
    assert.equal(getTargetWebUrl(), "http://localhost:4100");
  });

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
    test(`${why}: the web URL throws target-unresolved carrying ${code}, retired env vars set or not`, () => {
      undo = use();
      Object.assign(process.env, RETIRED_TARGET_ENV);
      assert.throws(
        getTargetWebUrl,
        (err: unknown) => err instanceof TargetUnresolvedError && err.code === "target-unresolved" && err.registryCode === code,
      );
    });
  }
});

const ROOT = resolve(import.meta.dirname, "..");
const SCOPE = "HYDRA_AUTOPILOT_SCOPE";
const RETIRED_NAMES = [...Object.keys(RETIRED_TARGET_ENV), "HYDRA_CONFIG_PATH", SCOPE];
/** Everything that runs or is followed as instructions, plus the env template. Docs that record the retirement are not here. */
const SHIPPED = ["src", "scripts", "bin", "dashboard/src", ".github", "docs/operator-playbooks", ".env.example"];
/** The two places that name the scope variable, both only to warn that it is ignored: the session log and the unit journal. */
const SCOPE_TRIPWIRES = ["scripts/autopilot/args-parse.sh", "scripts/autopilot/pace-gate.sh"];

/** `path: name` for every retired name in `text`, or for a mention of the retired env file. */
function mentions(path: string, text: string): string[] {
  const hits = RETIRED_NAMES.filter((name) => new RegExp(`(?<![A-Z_])${name}(?![A-Z_])`).test(text));
  if (/(?<!\w)target\.env\b/.test(text)) hits.push("target.env");
  return hits.map((name) => `${path}: ${name}`);
}

describe("the retired Target env vars and autopilot scope knob (ADR-0048 D2)", () => {
  test("the scan finds a read in any language, and does not match a longer live name", () => {
    assert.deepEqual(mentions("a.ts", "process.env.HYDRA_TARGET_REPO"), ["a.ts: HYDRA_TARGET_REPO"]);
    assert.deepEqual(mentions("a.service", "EnvironmentFile=%h/.config/hydra/target.env"), ["a.service: target.env"]);
    assert.deepEqual(mentions("a.sh", '"${HYDRA_AUTOPILOT_SCOPE:-all}"'), ["a.sh: HYDRA_AUTOPILOT_SCOPE"]);
    assert.deepEqual(mentions("a.ts", "HYDRA_TARGET_REGISTRY_PATH HYDRA_TARGET_REPO_X target.envelope"), []);
  });

  test("no shipped code, unit or playbook names one, except the scope warning", () => {
    const files = execFileSync("git", ["ls-files", "-z", ...SHIPPED], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    assert.ok(files.includes("src/target-config.ts") && SCOPE_TRIPWIRES.every((f) => files.includes(f)), "the scan reaches the shipped tree");
    const hits = files.filter((f) => existsSync(join(ROOT, f))).flatMap((f) => mentions(f, readFileSync(join(ROOT, f), "utf8")));
    assert.deepEqual(hits, SCOPE_TRIPWIRES.map((f) => `${f}: ${SCOPE}`));
  });

  test("the Target facts are identical with every retired variable set and with none set", () => {
    const registry = writeTargetRegistry([{ id: "alpha", workspace: "/srv/alpha" }]);
    const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !RETIRED_NAMES.includes(k)));
    const facts = (extra: Record<string, string>) => {
      const r = spawnSync(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/target/print-target-facts.ts")], {
        encoding: "utf8",
        env: { ...bare, HYDRA_TARGET_REGISTRY_PATH: registry, ...extra },
      });
      return JSON.parse(r.stdout) as { name: string; githubRepo: string; workspace: string };
    };
    const without = facts({});
    assert.deepEqual([without.name, without.githubRepo, without.workspace], ["alpha", "acme/alpha", "/srv/alpha"]);
    assert.deepEqual(facts({ ...RETIRED_TARGET_ENV, HYDRA_CONFIG_PATH: "/from/env", [SCOPE]: "orch-only" }), without);
  });
});
