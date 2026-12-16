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
 * HYDRA_TARGET_REGISTRY_PATH is honoured (tests, drills). Never throws.
 */
import { listTargetRoots } from "../../src/target-registry.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

function main(argv: string[]): number {
  const fence = argv.includes("--fence-roots");
  const json = argv.includes("--json");
  if (fence === json) {
    process.stderr.write("usage: print-target-roots.ts --json | --fence-roots\n");
    return 2;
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
