#!/usr/bin/env -S npx tsx
/**
 * select-exhaustion-line.ts — pick the exhaustion notice out of a run journal
 * (issue #5978).
 *
 * Usage: <journal text> | select-exhaustion-line.ts
 *
 * Prints the NEWEST (last) stdin line that `parseExhaustionBlock` classifies,
 * or nothing when none does. `bootstrap.sh --reap` runs it so bash holds no
 * notice wording of its own. Exits 0 in both cases; non-zero only when it
 * could not run.
 */
import { readFileSync } from "node:fs";
import { parseExhaustionBlock } from "../../src/cost/token-math.ts";

try {
  const nowMs = Date.now();
  const line = readFileSync(0, "utf-8")
    .split("\n")
    .reverse()
    .find((candidate) => parseExhaustionBlock(candidate, nowMs) !== null);
  if (line !== undefined) process.stdout.write(`${line}\n`);
} catch (err) {
  console.error(`[select-exhaustion-line] failed: ${String(err).split("\n")[0]}`);
  process.exit(1);
}
