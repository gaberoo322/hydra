/**
 * Target playbooks move board state only through the Target board move command (#5783).
 *
 * Over every Target-scope playbook (`isTargetScopePlaybook`) this runs the REAL
 * `lifecycle-state-label-guard.sh` hook on every fenced ```bash block and every inline
 * code span starting `gh `, and asserts none is denied. It also pins the single
 * spelling of the board-move invocation and that every `<to>` operand is a state the
 * command accepts.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isTargetScopePlaybook } from "../scripts/ci/lifecycle-seam-check.ts";
import { CLOSED_STATE, NONE_STATE, TARGET_STATES } from "../src/target/board-move.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOOK = resolve(REPO_ROOT, "scripts/claude-hooks/lifecycle-state-label-guard.sh");
const PLAYBOOK_DIRS = ["docs/operator-playbooks", "docs/operator-playbooks/_fragments"];

function targetPlaybooks(): string[] {
  const out: string[] = [];
  for (const dir of PLAYBOOK_DIRS) {
    for (const f of readdirSync(resolve(REPO_ROOT, dir))) {
      const rel = `${dir}/${f}`;
      if (f.endsWith(".md") && isTargetScopePlaybook(rel)) out.push(rel);
    }
  }
  return out.sort();
}

interface Snippet {
  file: string;
  kind: "block" | "span";
  command: string;
}

function extractSnippets(rel: string): Snippet[] {
  const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
  const out: Snippet[] = [];
  const stripped = text.replace(/```bash\n([\s\S]*?)```/g, (_m, body: string) => {
    out.push({ file: rel, kind: "block", command: body });
    return "";
  });
  for (const m of stripped.matchAll(/`(gh [^`\n]+)`/g)) {
    out.push({ file: rel, kind: "span", command: m[1] });
  }
  return out;
}

function runHook(command: string): { status: number | null; stderr: string } {
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command } });
  const r = spawnSync("bash", [HOOK], { input, encoding: "utf8" });
  return { status: r.status, stderr: r.stderr || "" };
}

const PLAYBOOKS = targetPlaybooks();
const SNIPPETS = PLAYBOOKS.flatMap(extractSnippets);

// The move must sit between the guard's `then` and its own closing `fi` (no `fi` line in between).
const NEEDS_QA_GUARDED_MOVE =
  /if \[ -n "\$PR_NUM" \] && \[ -n "\$CLOSES_NUM" \]; then\n(?:(?!fi\n)[^\n]*\n)*?[^\n]*target-board-move\.ts" "\$CLOSES_NUM" needs-qa[^\n]*\n(?:(?!fi\n)[^\n]*\n)*?fi\n/;

describe("Target playbooks write board state only through the board move command", () => {
  test("the Target-scope playbook set is non-empty and covers the migrated files", () => {
    for (const f of [
      "docs/operator-playbooks/hydra-target-build.md",
      "docs/operator-playbooks/hydra-target-qa.md",
      "docs/operator-playbooks/hydra-target-sweep.md",
      "docs/operator-playbooks/hydra-wire-or-retire.md",
      "docs/operator-playbooks/_fragments/hydra-target-build-anchor-preflight.md",
    ]) {
      assert.ok(PLAYBOOKS.includes(f), `${f} must be in the Target-scope set`);
    }
  });

  test("the state-label guard hook allows every bash block and gh span as written", () => {
    assert.ok(SNIPPETS.length > 20, "extraction must be non-vacuous");
    const denied: string[] = [];
    for (const s of SNIPPETS) {
      const r = runHook(s.command);
      if (r.status !== 0) denied.push(`${s.file} [${s.kind}]: ${s.command.split("\n")[0]} -> ${r.status} ${r.stderr.slice(0, 160)}`);
    }
    assert.deepEqual(denied, []);
  });

  test("every board-move invocation uses the one absolute spelling and a valid <to> operand", () => {
    const valid = new Set<string>([...TARGET_STATES, NONE_STATE, CLOSED_STATE]);
    const invocation =
      /npx tsx "\$\{HYDRA_ROOT:-\$HOME\/hydra\}\/scripts\/target\/target-board-move\.ts" "?\$?[A-Za-z_]+"? ([a-z-]+)/g;
    let count = 0;
    for (const rel of PLAYBOOKS) {
      const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      for (const m of text.matchAll(invocation)) {
        count++;
        assert.ok(valid.has(m[1]), `${rel}: <to> operand "${m[1]}" is not a board-move state`);
      }
      assert.doesNotMatch(
        text,
        /target-board-move\.ts"[^`\n]*--repo/,
        `${rel}: the board move never takes --repo (the repo comes from the Target seam)`,
      );
      assert.doesNotMatch(
        text,
        /(?<!\$\{HYDRA_ROOT:-\$HOME\/hydra\}\/)scripts\/target\/target-board-move\.ts/,
        `${rel}: relative board-move spelling; use the absolute HYDRA_ROOT form`,
      );
    }
    assert.ok(count >= 13, `expected at least 13 board-move invocations, found ${count}`);
  });

  test("the partial-delivery paragraph moves the child into its first state", () => {
    const text = readFileSync(resolve(REPO_ROOT, "docs/operator-playbooks/hydra-target-build.md"), "utf8");
    const section = /\*\*Partial delivery of a fresh build\.\*\*[\s\S]*?(?=\n\*\*Fence preservation)/.exec(text)?.[0] ?? "";
    assert.match(section, /target-board-move\.ts" "\$CHILD_NUM" in-progress/);
  });

  test("the no-PR release paragraph moves the anchor to ready-for-human or blocked", () => {
    const text = readFileSync(resolve(REPO_ROOT, "docs/operator-playbooks/hydra-target-build.md"), "utf8");
    const section = /\*\*Releasing the claim with no PR[\s\S]*?(?=\n### )/.exec(text)?.[0] ?? "";
    assert.match(section, /target-board-move\.ts" "\$ANCHOR_NUM" ready-for-human/);
    assert.match(section, /target-board-move\.ts" "\$ANCHOR_NUM" blocked/);
  });

  test("the blocked move names its three conditions and falls back to ready-for-human only on blocker-unconfirmed", () => {
    const text = readFileSync(resolve(REPO_ROOT, "docs/operator-playbooks/hydra-target-build.md"), "utf8");
    const section = /\*\*Releasing the claim with no PR[\s\S]*?(?=\n### )/.exec(text)?.[0] ?? "";
    assert.match(section, /declares a blocker/);
    assert.match(section, /open issue/);
    assert.match(section, /does not itself declare the anchor/);
    assert.match(section, /`blocker-unconfirmed`/);
  });

  test("the no-PR hold comment must not contain the phrase Step 3.3 reads as a binding decision", () => {
    const text = readFileSync(resolve(REPO_ROOT, "docs/operator-playbooks/hydra-target-build.md"), "utf8");
    const section = /\*\*Releasing the claim with no PR[\s\S]*?(?=\n### )/.exec(text)?.[0] ?? "";
    assert.match(section, /never write the phrase "Operator decision"/);
    assert.match(section, /Held: waiting on/);
    assert.match(section, /exits non-zero, run no move/);
  });

  test("merge-flow Step 7 moves the closed issue in-progress to needs-qa right after gh pr create", () => {
    const text = readFileSync(
      resolve(REPO_ROOT, "docs/operator-playbooks/_fragments/hydra-target-build-merge-flow.md"),
      "utf8",
    );
    const block = /```bash\n((?:(?!```)[\s\S])*?gh pr create --repo "\$TARGET_GH_REPO" --base "\$\{TARGET_BASE_BRANCH:\?[^}]*\}" --head "feature\/\$CYCLE_ID"(?:(?!```)[\s\S])*?)```/.exec(
      text,
    )?.[1];
    assert.ok(block, "the Step 7 PR-creation bash block must exist");
    const create = block.indexOf("gh pr create");
    const move = block.search(/target-board-move\.ts" "\$CLOSES_NUM" needs-qa/);
    assert.ok(move > create, "the needs-qa move on $CLOSES_NUM must follow gh pr create in the same block");
  });

  test("the needs-qa move sits inside the non-empty PR_NUM and CLOSES_NUM guard", () => {
    const text = readFileSync(
      resolve(REPO_ROOT, "docs/operator-playbooks/_fragments/hydra-target-build-merge-flow.md"),
      "utf8",
    );
    assert.match(
      text,
      NEEDS_QA_GUARDED_MOVE,
      "an empty CLOSES_NUM must skip the move: the move must be enclosed by the guard",
    );
  });

  test("the guard-enclosure check rejects a move placed after the closing fi", () => {
    const guarded = 'if [ -n "$PR_NUM" ] && [ -n "$CLOSES_NUM" ]; then\n  # c\nfi\nnpx tsx "$R/scripts/target/target-board-move.ts" "$CLOSES_NUM" needs-qa || RC=$?\n';
    assert.doesNotMatch(guarded, NEEDS_QA_GUARDED_MOVE, "a move after fi is unguarded and must not match");
    const inside = 'if [ -n "$PR_NUM" ] && [ -n "$CLOSES_NUM" ]; then\n  npx tsx "$R/scripts/target/target-board-move.ts" "$CLOSES_NUM" needs-qa || RC=$?\nfi\n';
    assert.match(inside, NEEDS_QA_GUARDED_MOVE, "a move between if and fi stays accepted");
  });

  test("the Step 7 fence binds CLOSES_NUM itself instead of defaulting an unset value", () => {
    const text = readFileSync(
      resolve(REPO_ROOT, "docs/operator-playbooks/_fragments/hydra-target-build-merge-flow.md"),
      "utf8",
    );
    assert.match(text, /^CLOSES_NUM="<[^"\n]*>"$/m);
    assert.doesNotMatch(text, /\$\{CLOSES_NUM:=/);
  });

  test("a refused needs-qa move is reported in the hand-off paragraph, not repaired", () => {
    const text = readFileSync(
      resolve(REPO_ROOT, "docs/operator-playbooks/_fragments/hydra-target-build-merge-flow.md"),
      "utf8",
    );
    const para = /\*\*needs-qa hand-off\.\*\*[^\n]*/.exec(text)?.[0] ?? "";
    assert.match(para, /needs-qa-move-refused:<code>/);
    assert.match(para, /never retry/);
    assert.match(text, /# non-zero = refused; report needs-qa-move-refused:<code>, never retry/);
  });

  test("the partial-delivery section tells Step 7 to bind CLOSES_NUM to the child literally", () => {
    const text = readFileSync(resolve(REPO_ROOT, "docs/operator-playbooks/hydra-target-build.md"), "utf8");
    const section = /\*\*Partial delivery of a fresh build\.\*\*[\s\S]*?(?=\n\*\*Fence preservation)/.exec(text)?.[0] ?? "";
    assert.match(section, /literally into the merge-flow fence's `CLOSES_NUM` binding/);
  });

  test("a board-move refusal is never followed by a raw label write fallback", () => {
    for (const rel of PLAYBOOKS) {
      const text = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      assert.doesNotMatch(
        text,
        /target-board-move\.ts[^\n]*\|\|[^\n]*(?:--add-label|--remove-label)/,
        `${rel}: a refused move must not fall back to a raw label write`,
      );
    }
  });
});

