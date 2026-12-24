/**
 * The Target env vars and the autopilot scope knob are retired (ADR-0048
 * Decision 2, #6074): no shipped code or playbook reads them, and leaving them
 * set in a unit's environment changes nothing.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { RETIRED_TARGET_ENV, writeTargetRegistry } from "./_helpers/target-registry.mts";

const ROOT = resolve(import.meta.dirname, "..");
const SCOPE = "HYDRA_AUTOPILOT_SCOPE";
const RETIRED_NAMES = [...Object.keys(RETIRED_TARGET_ENV), "HYDRA_CONFIG_PATH", SCOPE];
/** Everything that runs or is followed as instructions, plus the env template. Docs that record the retirement are not here. */
const SHIPPED = ["src", "scripts", "bin", "dashboard/src", ".github", "docs/operator-playbooks", ".env.example"];
/** The two places that name the scope variable: bootstrap's ignore-and-warn, and the operator guide's note about it. */
const SCOPE_TRIPWIRE = ["docs/operator-playbooks/_fragments/hydra-autopilot-operator-guide.md", "scripts/autopilot/args-parse.sh"];

/** `path: name` for every retired name in `text`, or for a mention of the retired env file. */
function mentions(path: string, text: string): string[] {
  const hits = RETIRED_NAMES.filter((name) => new RegExp(`(?<![A-Z_])${name}(?![A-Z_])`).test(text));
  if (/(?<!\w)target\.env\b/.test(text)) hits.push("target.env");
  return hits.map((name) => `${path}: ${name}`);
}

describe("retired Target knobs", () => {
  test("the scan finds a read in any language, and does not match a longer live name", () => {
    assert.deepEqual(mentions("a.ts", "process.env.HYDRA_TARGET_REPO"), ["a.ts: HYDRA_TARGET_REPO"]);
    assert.deepEqual(mentions("a.service", "EnvironmentFile=%h/.config/hydra/target.env"), ["a.service: target.env"]);
    assert.deepEqual(mentions("a.sh", '"${HYDRA_AUTOPILOT_SCOPE:-all}"'), ["a.sh: HYDRA_AUTOPILOT_SCOPE"]);
    assert.deepEqual(mentions("a.ts", "HYDRA_TARGET_REGISTRY_PATH HYDRA_TARGET_REPO_X target.envelope"), []);
  });

  test("no shipped code, unit or playbook names one, except the scope warning", () => {
    const files = execFileSync("git", ["ls-files", "-z", ...SHIPPED], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    assert.ok(files.includes("src/target-config.ts") && files.includes(SCOPE_TRIPWIRE[1] as string), "the scan reaches the shipped tree");
    const hits = files.filter((f) => existsSync(join(ROOT, f))).flatMap((f) => mentions(f, readFileSync(join(ROOT, f), "utf8")));
    assert.deepEqual(hits, SCOPE_TRIPWIRE.map((f) => `${f}: ${SCOPE}`));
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
