/**
 * scripts/target/target-board-move.ts — CLI + default `gh api` adapter for the
 * Target board move command (#5781). The decision core is
 * `src/target/board-move.ts`; this is the only place `gh` is spelled.
 *
 *   npx tsx scripts/target/target-board-move.ts <issue> <to> [--close-reason completed|not_planned] [--drop-label <flag>]
 *
 * Prints exactly one JSON line. Exit 0 ok / 1 refused-or-failed / 2 usage —
 * the scripts/lifecycle.ts contract. A refusal is final: never fall back to raw gh.
 */

import { spawnSync } from "node:child_process";
import {
  moveTargetBoardIssue,
  type GhAdapter,
  type GhResponse,
  type MoveRequest,
  type MoveResult,
} from "../../src/target/board-move.ts";

export const ghApiAdapter: GhAdapter = {
  api(method: string, path: string, body?: unknown): GhResponse {
    const args = ["api", "-X", method, "-H", "Accept: application/vnd.github+json", path];
    if (body !== undefined) args.push("--input", "-");
    const res = spawnSync("gh", args, {
      encoding: "utf8",
      input: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.error) return { ok: false, status: 0, text: res.error.message };
    if (res.status !== 0) {
      const statusMatch = /HTTP (\d{3})/.exec(res.stderr ?? "");
      return { ok: false, status: statusMatch ? Number(statusMatch[1]) : 0, text: (res.stderr ?? "").trim() };
    }
    try {
      return { ok: true, status: 200, json: res.stdout.trim() ? JSON.parse(res.stdout) : undefined };
    } catch (err) {
      console.error("[target-board-move] gh api returned non-JSON:", err);
      return { ok: false, status: 200, text: res.stdout };
    }
  },
};

export function parseMoveArgs(argv: readonly string[]): MoveRequest | { error: string } {
  const positional: string[] = [];
  let closeReason: string | undefined;
  let dropLabel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--close-reason") {
      closeReason = argv[++i];
      if (closeReason === undefined) return { error: "--close-reason requires a value" };
    }
    else if (argv[i] === "--drop-label") {
      dropLabel = argv[++i];
      if (dropLabel === undefined) return { error: "--drop-label requires a value" };
    }
    else if (argv[i].startsWith("--")) return { error: `unknown flag ${argv[i]}` };
    else positional.push(argv[i]);
  }
  if (positional.length !== 2) return { error: "expected <issue> <to>" };
  const issue = Number(positional[0]);
  if (!Number.isInteger(issue) || issue <= 0) return { error: "issue must be a positive integer" };
  const drop = dropLabel === undefined ? {} : { dropLabel };
  if (closeReason === undefined) return { issue, to: positional[1], ...drop };
  if (closeReason !== "completed" && closeReason !== "not_planned") {
    return { error: "--close-reason must be completed|not_planned" };
  }
  return { issue, to: positional[1], closeReason, ...drop };
}

export function runMove(
  argv: readonly string[],
  adapter: GhAdapter = ghApiAdapter,
): { result: MoveResult | { error: string }; exit: number } {
  const parsed = parseMoveArgs(argv);
  if ("error" in parsed) return { result: parsed, exit: 2 };
  const result = moveTargetBoardIssue(parsed, adapter);
  return { result, exit: result.ok ? 0 : 1 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { result, exit } = runMove(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exit(exit);
}
