/**
 * doubled-blank-lines.ts — the check behind the "no doubled blank line" guard.
 *
 * A deletion (an `isMain` block, a removed helper) tends to leave two blank
 * lines in a row. The repo has no formatter, so this line-based scan is the
 * deterministic check: `test/doubled-blank-lines.test.mts` fails on any site in
 * tracked `src/` or `scripts/` TypeScript.
 *
 * Never throws on text input; the repo scan propagates a `git ls-files` or read
 * failure to its caller (the test).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT, listTrackedFiles } from "./seam-check-lib.ts";

/** Tracked-file pathspecs the repo scan covers (git `*` crosses `/`; test/, dashboard/ and .mjs are out). */
export const DOUBLED_BLANK_GLOBS: string[] = ["src/*.ts", "src/*.mts", "scripts/*.ts", "scripts/*.mts"];

/** One offending line: a blank line directly after a blank line. */
export interface BlankSite {
  file: string;
  line: number;
}

/**
 * 1-based line numbers of every blank line that directly follows a blank line.
 * Blank = empty or whitespace-only once a trailing `\r` is removed. The empty
 * segment after the final newline is not a line.
 */
export function findDoubledBlankLines(text: string): number[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const sites: number[] = [];
  let prevBlank = false;
  for (let i = 0; i < lines.length; i++) {
    const blank = (lines[i] as string).replace(/\r$/, "").trim() === "";
    if (blank && prevBlank) sites.push(i + 1);
    prevBlank = blank;
  }
  return sites;
}

/** Every doubled-blank site in tracked `src/` + `scripts/` TypeScript, sorted by path then line. */
export async function scanDoubledBlankLines(root: string = REPO_ROOT): Promise<BlankSite[]> {
  const tracked = await listTrackedFiles(DOUBLED_BLANK_GLOBS, root);
  const sites: BlankSite[] = [];
  for (const file of tracked) {
    const body = await readFile(join(root, file), "utf8");
    for (const line of findDoubledBlankLines(body)) sites.push({ file, line });
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}
