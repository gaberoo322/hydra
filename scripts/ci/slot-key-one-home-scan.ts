/**
 * Slot-key one-home scan — review-retro check rung (issue #6161).
 *
 * `scripts/autopilot/taxonomy.py` is the ONE home of the slot-key format
 * (`<class>@<targetId>`, ADR-0048 D1). Outside it, two hand-copied idioms keep
 * recurring in review findings:
 *   - `split_slot_key(x)[0]`          -> use `taxonomy.slot_class(x)`
 *   - `isinstance(target_id, str) and target_id` -> use `taxonomy.is_target_id(x)`
 *
 * `scanSlotKeyOneHome` is the pure predicate (never throws); `listAutopilotPySources`
 * is the tree walk that feeds it. The required-suite case lives in
 * `test/slot-key-one-home.test.mts`; the predicate regexes exist only here.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT } from "./seam-check-lib.ts";

export type SlotKeyRule = "slot-class-split" | "target-id-test";

export interface SlotKeySource {
  file: string;
  text: string;
}

export interface SlotKeyFinding {
  file: string;
  /** 1-based line of the match. */
  line: number;
  rule: SlotKeyRule;
}

const AUTOPILOT_DIR = "scripts/autopilot";
/** The one file allowed to own both idioms. */
export const SLOT_KEY_HOME_FILE = "scripts/autopilot/taxonomy.py";

const SPLIT_CALL = "split_slot_key(";
const TARGET_ID_TEST = /isinstance\(\s*([A-Za-z_][\w.]*)\s*,\s*str\s*\)\s+and\s+\1(?![\w.])/g;

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Index just past the `)` balancing the `(` at `open`, or -1 when unbalanced. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

function isCommentLine(text: string, index: number): boolean {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  return text.slice(start, index).trimStart().startsWith("#");
}

function isTargetIdentifier(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes("target") || lower === "tid";
}

/** Findings for the planted-or-real sources; the home file is skipped. Never throws. */
export function scanSlotKeyOneHome(sources: readonly SlotKeySource[]): SlotKeyFinding[] {
  const findings: SlotKeyFinding[] = [];
  for (const { file, text } of sources) {
    if (file === SLOT_KEY_HOME_FILE) continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(SPLIT_CALL, from);
      if (at === -1) break;
      from = at + SPLIT_CALL.length;
      if (isCommentLine(text, at)) continue;
      const end = closingParen(text, at + SPLIT_CALL.length - 1);
      if (end !== -1 && text.startsWith("[0]", end)) {
        findings.push({ file, line: lineOf(text, at), rule: "slot-class-split" });
      }
    }
    for (const m of text.matchAll(TARGET_ID_TEST)) {
      if (isCommentLine(text, m.index ?? 0) || !isTargetIdentifier(m[1])) continue;
      findings.push({ file, line: lineOf(text, m.index ?? 0), rule: "target-id-test" });
    }
  }
  return findings;
}

/** Every `*.py` under scripts/autopilot/ (recursive), repo-relative, minus the home file. */
export function listAutopilotPySources(root: string = REPO_ROOT): SlotKeySource[] {
  const out: SlotKeySource[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".py")) {
        const file = relative(root, full);
        if (file !== SLOT_KEY_HOME_FILE) out.push({ file, text: readFileSync(full, "utf8") });
      }
    }
  };
  walk(join(root, AUTOPILOT_DIR));
  return out;
}
