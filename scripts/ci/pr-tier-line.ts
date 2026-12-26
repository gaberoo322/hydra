/**
 * scripts/ci/pr-tier-line.ts — the hydra-dev child flow's tier step (issue #6248).
 *
 *   node --experimental-strip-types scripts/ci/pr-tier-line.ts [--base origin/master]
 *
 * Classifies the paths changed on HEAD against `--base` through the live tier
 * service (`scripts/lib/tier-lookup.ts`) and prints ONE JSON line
 * `{ outcome, tierLine, labelFlag }`: `tierLine` is the PR-body `Tier:` line and
 * `labelFlag` the `gh pr create` flag to add (empty when the tier is known). A
 * rejected or unreachable lookup yields `Tier: unknown (...)` plus
 * `--label needs-triage`; a tier is never guessed.
 *
 * Exit 0 = a line was produced, 1 = the changed paths could not be read.
 */

import { execFileSync } from "node:child_process";
import { flagValue } from "../lib/argv.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";
import { apiHttp, lookupTier, type TierHttp, type TierLookup } from "../lib/tier-lookup.ts";

export interface TierLine {
  outcome: TierLookup["kind"];
  tierLine: string;
  labelFlag: string;
}

/** Render a lookup outcome as the PR-body line and label flag. */
export function renderTierLine(lookup: TierLookup): TierLine {
  if (lookup.kind === "ok") {
    return { outcome: "ok", tierLine: `Tier: ${lookup.tier} (${lookup.reason})`, labelFlag: "" };
  }
  const why =
    lookup.kind === "rejected"
      ? `live classifier rejected the lookup with HTTP ${lookup.status}; needs operator triage`
      : "live classifier unreachable; needs operator triage";
  return { outcome: lookup.kind, tierLine: `Tier: unknown (${why})`, labelFlag: "--label needs-triage" };
}

/** Classify `files` and render the result. */
export async function tierLineFor(files: readonly string[], http: TierHttp): Promise<TierLine> {
  return renderTierLine(await lookupTier(files, http));
}

async function main(): Promise<void> {
  const base = flagValue(process.argv.slice(2), "--base") ?? "origin/master";
  let files: string[];
  try {
    const out = execFileSync("git", ["diff", "--no-renames", "--name-only", `${base}...HEAD`], { encoding: "utf8" });
    files = out.split("\n").filter((f) => f.length > 0);
  } catch (err) {
    console.error(`[pr-tier-line] cannot read changed paths against ${base}:`, err);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(await tierLineFor(files, apiHttp()))}\n`);
}

if (isEntrypoint(import.meta.url)) await main();
