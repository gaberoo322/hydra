#!/usr/bin/env -S npx tsx
/**
 * print-target-roots — the CLI over `listTargetRoots` (src/target-registry.ts),
 * the one source of Target host roots (ADR-0048 D2, issue #6062).
 *
 *   --json         one JSON object on stdout: `{ ok: true, roots: [...] }` or
 *                  `{ ok: false, code, errors }`; exits 1 on a registry failure.
 *   --fence-roots  the write-fence roots file body: one `TARGET_WORKSPACE=<abs>`
 *                  / `TARGET_WORKTREE_ROOT=<abs>` line pair per non-retired
 *                  Target (an empty body for zero Targets). On a registry
 *                  failure prints nothing on stdout and exits 1, so the caller
 *                  keeps its previous file.
 *
 *   --node-modules-roots
 *                  the watchdog's Target `node_modules` roots: one absolute path
 *                  per line, one per ACTIVE Target in registry order
 *                  (`<workspace>/<appSubdir>/node_modules`, the appSubdir from
 *                  the Target Manifest). A Target whose manifest does not load is
 *                  skipped with one `WARN <id>: ...` line on stdout, and the
 *                  others are still printed; exit 0. On a registry failure prints
 *                  one `WARN registry: ...` line and exits 1.
 *
 * HYDRA_TARGET_REGISTRY_PATH is honoured (tests, drills). Never throws.
 */
import { listActiveTargets, listTargetRoots } from "../../src/target-registry.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";
import { collectTargetFacts } from "./print-target-facts.ts";

/** The stdout body of `--node-modules-roots`; the exit code is 1 only when the registry did not load. */
export function nodeModulesRootsReport(): { lines: string[]; code: number } {
  const listed = listActiveTargets();
  if (listed.ok === false) {
    return { lines: [`WARN registry: ${listed.code}: ${listed.errors.join("; ")}`], code: 1 };
  }
  const lines: string[] = [];
  for (const target of listed.targets) {
    const facts = collectTargetFacts({ targetId: target.id });
    if (facts.manifest.ok === false) {
      lines.push(`WARN ${target.id}: manifest unresolved: ${facts.manifest.errors.join("; ")}`);
      continue;
    }
    const appSubdir = facts.manifest.appSubdir.replace(/\/+$/, "");
    lines.push(appSubdir === "" ? `${facts.workspace}/node_modules` : `${facts.workspace}/${appSubdir}/node_modules`);
  }
  return { lines, code: 0 };
}

function main(argv: string[]): number {
  const fence = argv.includes("--fence-roots");
  const json = argv.includes("--json");
  const nodeModules = argv.includes("--node-modules-roots");
  if (Number(fence) + Number(json) + Number(nodeModules) !== 1) {
    process.stderr.write("usage: print-target-roots.ts --json | --fence-roots | --node-modules-roots\n");
    return 2;
  }
  if (nodeModules) {
    const report = nodeModulesRootsReport();
    process.stdout.write(report.lines.length > 0 ? report.lines.join("\n") + "\n" : "");
    return report.code;
  }
  const listed = listTargetRoots();
  if (json) {
    process.stdout.write(JSON.stringify(listed) + "\n");
    return listed.ok ? 0 : 1;
  }
  if (listed.ok === false) {
    process.stderr.write(`print-target-roots: ${listed.code}: ${listed.errors.join("; ")}\n`);
    return 1;
  }
  const lines = listed.roots.flatMap((r) => [
    `TARGET_WORKSPACE=${r.workspace}`,
    `TARGET_WORKTREE_ROOT=${r.worktreeRoot}`,
  ]);
  process.stdout.write(lines.length > 0 ? lines.join("\n") + "\n" : "");
  return 0;
}

if (isEntrypoint(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
