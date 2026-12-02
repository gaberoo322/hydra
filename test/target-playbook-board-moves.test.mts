/**
 * test/target-playbook-board-moves.test.mts — Target playbooks move state only
 * through the Target board move command (#5783, parent #5780).
 *
 * Standing property over the Target-scope playbook set (the one home is
 * `isTargetScopePlaybook`): every fenced bash block and every inline `gh ...`
 * span, fed verbatim to the real state-label guard hook as a Bash command, is
 * allowed; and every board-move invocation uses a valid <to> operand and the
 * one absolute spelling.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isTargetScopePlaybook } from "../scripts/ci/lifecycle-seam-check.ts";
import { CLOSED_STATE, NONE_STATE, TARGET_STATES } from "../src/target/board-move.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const HOOK = resolve(REPO_ROOT, "scripts/claude-hooks/lifecycle-state-label-guard.sh");
const PLAYBOOK_DIR = join(REPO_ROOT, "docs/operator-playbooks");

function targetPlaybooks(): string[] {
  const rels = [
    ...readdirSync(PLAYBOOK_DIR).map((f) => `docs/operator-playbooks/${f}`),
    ...readdirSync(join(PLAYBOOK_DIR, "_fragments")).map((f) => `docs/operator-playbooks/_fragments/${f}`),
  ];
  return rels.filter(isTargetScopePlaybook).sort();
}

interface Snippet {
  file: string;
  kind: "block" | "span";
  text: string;
}

/** Every fenced bash block and every inline span beginning `gh `. */
function snippets(): Snippet[] {
  const out: Snippet[] = [];
  for (const file of targetPlaybooks()) {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const m of src.matchAll(/```(?:bash|sh)\n([\s\S]*?)\n\s*```/g)) {
      out.push({ file, kind: "block", text: m[1] });
    }
    const unfenced = src.replace(/```[\s\S]*?```/g, "");
    for (const m of unfenced.matchAll(/`(gh [^`\n]+)`/g)) {
      out.push({ file, kind: "span", text: m[1] });
    }
  }
  return out;
}

function runHook(command: string): { status: number | null; stderr: string } {
  const r = spawnSync("bash", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
  });
  return { status: r.status, stderr: r.stderr || "" };
}

const MOVE_RE = /npx tsx "\$\{HYDRA_ROOT:-\$HOME\/hydra\}\/scripts\/target\/target-board-move\.ts" ("?\$?\w+"?) ([^\s;`)"]+)/g;

describe("Target playbooks: board moves", () => {
  test("the Target-scope playbook set is non-empty", () => {
    assert.ok(targetPlaybooks().length >= 8, `found ${targetPlaybooks().join(", ")}`);
  });

  test("no Target playbook gh span or bash block is denied by the state-label guard", () => {
    const all = snippets();
    assert.ok(all.length > 50, "scan must be non-vacuous");
    const denied = all
      .map((s) => ({ s, r: runHook(s.text) }))
      .filter(({ r }) => r.status !== 0)
      .map(({ s, r }) => `${s.file} [${s.kind}]: ${s.text.slice(0, 160)} => exit ${r.status}`);
    assert.deepEqual(denied, [], `guard denied playbook text as written:\n${denied.join("\n")}`);
  });

  test("every board-move invocation names a valid <to> and there are at least 13", () => {
    const valid = new Set<string>([...TARGET_STATES, NONE_STATE, CLOSED_STATE]);
    let count = 0;
    for (const file of targetPlaybooks()) {
      const src = readFileSync(join(REPO_ROOT, file), "utf8");
      for (const m of src.matchAll(MOVE_RE)) {
        count++;
        assert.ok(valid.has(m[2]), `${file}: invalid <to> "${m[2]}"`);
      }
    }
    assert.ok(count >= 13, `expected >= 13 board-move invocations, found ${count}`);
  });

  test("no board-move invocation passes --repo and none uses a relative or cd-wrapped spelling", () => {
    for (const file of targetPlaybooks()) {
      const src = readFileSync(join(REPO_ROOT, file), "utf8");
      for (const line of src.split("\n")) {
        if (!line.includes("target-board-move.ts")) continue;
        if (!/npx tsx/.test(line)) continue;
        const invocation = (line.split("target-board-move.ts")[1] ?? "").split(/[`;|&]/)[0];
        assert.ok(!/--repo/.test(invocation), `${file}: --repo passed: ${line}`);
        assert.ok(
          line.includes('"${HYDRA_ROOT:-$HOME/hydra}/scripts/target/target-board-move.ts"'),
          `${file}: not the absolute spelling: ${line}`,
        );
      }
    }
  });

  test("the sweep shipped branch moves to closed and no sweep line names the retired queued lane", () => {
    const sweep = readFileSync(join(PLAYBOOK_DIR, "hydra-target-sweep.md"), "utf8");
    assert.match(sweep, /target-board-move\.ts" \$NUM closed --close-reason completed/);
    const moveLines = sweep.split("\n").filter((l) => l.includes("target-board-move.ts"));
    assert.ok(moveLines.length >= 5, "sweep must carry its board-move lines");
    assert.ok(!moveLines.some((l) => /\bqueued\b/.test(l)), "no board-move line may name the retired 'queued' lane");
  });
});
