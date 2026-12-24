/**
 * Fixture Target Registries. A test that needs a current Target writes one here and
 * points `HYDRA_TARGET_REGISTRY_PATH` at it; the test launcher's default registry is
 * empty, so nothing resolves a Target by accident.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDirTracker } from "./tmp-dir.mts";
import { InvalidArgumentError } from "../../src/errors.ts";
import { __resetTargetRegistryForTests, loadTargetRegistry, TARGET_REGISTRY_PATH_ENV, type ResolvedTarget } from "../../src/target-registry.ts";

const makeTmpDir = tmpDirTracker();

export interface FixtureTarget {
  id: string;
  repo?: string;
  workspace?: string;
  baseBranch?: string;
  /** Omitted from the entry when null. */
  webUrl?: string | null;
  lifecycle?: string;
}

/** The registry YAML for `targets`; every omitted field gets a fictional value. */
export function targetRegistryYaml(targets: readonly FixtureTarget[]): string {
  const rows = targets.flatMap((t, i) => [
    `  - id: ${t.id}`,
    `    repo: ${t.repo ?? `acme/${t.id}`}`,
    `    workspace: ${t.workspace ?? `/srv/${t.id}`}`,
    `    baseBranch: ${t.baseBranch ?? "main"}`,
    ...(t.webUrl === null ? [] : [`    webUrl: ${t.webUrl ?? `http://localhost:${4100 + i}`}`]),
    `    ciRunner: runner-${t.id}`,
    `    lifecycle: ${t.lifecycle ?? "active"}`,
  ]);
  return `targets:\n${rows.join("\n")}\n`;
}

/** Write a fixture registry and return its path. */
export function writeTargetRegistry(targets: readonly FixtureTarget[], dir = makeTmpDir("target-registry-")): string {
  const path = join(dir, "targets.yaml");
  writeFileSync(path, targetRegistryYaml(targets));
  return path;
}

/** The entry the real registry reader returns for one fixture Target. */
export function fixtureTarget(target: FixtureTarget): ResolvedTarget {
  const loaded = loadTargetRegistry(writeTargetRegistry([target]));
  if (loaded.ok === false) throw new InvalidArgumentError(`bad fixture Target: ${loaded.errors.join("; ")}`);
  return loaded.targets[0] as ResolvedTarget;
}

/** Point this process at the registry file `path`; returns the undo. */
export function useTargetRegistryPath(path: string): () => void {
  const prev = process.env[TARGET_REGISTRY_PATH_ENV];
  process.env[TARGET_REGISTRY_PATH_ENV] = path;
  __resetTargetRegistryForTests();
  return () => {
    if (prev === undefined) delete process.env[TARGET_REGISTRY_PATH_ENV];
    else process.env[TARGET_REGISTRY_PATH_ENV] = prev;
    __resetTargetRegistryForTests();
  };
}

/** Point this process at a fixture registry holding `targets`; returns the undo. */
export function useTargetRegistry(targets: readonly FixtureTarget[]): () => void {
  return useTargetRegistryPath(writeTargetRegistry(targets));
}

/** The retired Target env vars, each set to a value no test Target has. */
export const RETIRED_TARGET_ENV: Readonly<Record<string, string>> = {
  HYDRA_TARGET_NAME: "from-env",
  HYDRA_PROJECT_WORKSPACE: "/from/env",
  HYDRA_WORKSPACE: "/from/legacy-env",
  HYDRA_TARGET_GITHUB_REPO: "env/repo",
  HYDRA_TARGET_REPO: "/from/env-repo",
  HYDRA_TARGET_WEB_URL: "http://localhost:9",
  HYDRA_BETTING_URL: "http://localhost:8",
};
