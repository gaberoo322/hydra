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
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createPlaybookSandbox, makeGitOrigin, sandboxGit, soleBashFence } from "./_helpers/playbook-fence.mts";
import { tmpDirTracker } from "./_helpers/tmp-dir.mts";
import { isTargetScopePlaybook } from "../scripts/ci/lifecycle-seam-check.ts";
import { CLOSED_STATE, NONE_STATE, TARGET_STATES } from "../src/target/board-move.ts";

const makeTmpDir = tmpDirTracker();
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

  describe("the merge-flow Step 7 fence, run with gh and npx fakes", () => {
    const mergeFlow = readFileSync(
      resolve(REPO_ROOT, "docs/operator-playbooks/_fragments/hydra-target-build-merge-flow.md"),
      "utf8",
    );
    const fence = soleBashFence(mergeFlow, "target-board-move.ts");
    const PR_URL = "https://github.com/example/target/pull/77";

    // The playbook tells the reader to bind CLOSES_NUM literally; that is the only rewrite.
    function bindClosesNum(value: string): string {
      const bound = fence.replace(/^CLOSES_NUM="<[^"\n]*>"$/m, `CLOSES_NUM="${value}"`);
      assert.notEqual(bound, fence, "the fence carries the CLOSES_NUM binding line to fill in");
      return bound;
    }

    function runStep7(opts: { closesNum: string; prUrl?: string; moveExit?: number }) {
      const sb = createPlaybookSandbox(makeTmpDir);
      const o = makeGitOrigin(sb);
      sandboxGit(sb, o.clone, "checkout", "-q", "-b", "feature/cycle-1");
      const root = join(sb.dir, "hydra-root");
      mkdirSync(root);
      sb.fake("gh", `printf '%s' "$GH_PR_URL"`);
      sb.fake("npx", `exit ${opts.moveExit ?? 0}`);
      const result = sb.run(`${bindClosesNum(opts.closesNum)}\n`, {
        TARGET_WT: o.clone,
        CYCLE_ID: "cycle-1",
        TARGET_GH_REPO: "example/target",
        TARGET_NAME: "target",
        TARGET_BASE_BRANCH: "main",
        PR_BODY_FILE: join(sb.dir, "body.md"),
        HYDRA_ROOT: root,
        GH_PR_URL: opts.prUrl ?? PR_URL,
      });
      return { result, sequence: sb.sequence(), moves: sb.calls("npx") };
    }

    test("moves the closed issue to needs-qa after gh pr create", () => {
      const { result, sequence } = runStep7({ closesNum: "123" });
      assert.equal(result.status, 0, result.stderr);
      const create = sequence.findIndex((l) => l.startsWith("gh pr create"));
      const move = sequence.findIndex((l) => /^npx tsx \S*target-board-move\.ts 123 needs-qa --target \S+$/.test(l));
      assert.ok(create >= 0, `no gh pr create in: ${sequence.join(" | ")}`);
      assert.ok(move > create, `the needs-qa move on 123 must follow gh pr create: ${sequence.join(" | ")}`);
    });

    test("an empty CLOSES_NUM skips the move but still opens the PR", () => {
      const { result, sequence, moves } = runStep7({ closesNum: "" });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(sequence.some((l) => l.startsWith("gh pr create")));
      assert.deepEqual(moves, []);
    });

    test("a gh that returns no PR URL skips the move", () => {
      const { result, moves } = runStep7({ closesNum: "123", prUrl: "" });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(moves, []);
    });

    test("a refused move does not fail the block and the fence itself reports its exit status", () => {
      const { result, moves } = runStep7({ closesNum: "123", moveExit: 3 });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(moves.length, 1, "the move was attempted");
      assert.match(result.stdout, /^needs-qa-move-refused\b.*\b3\b/m);
    });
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
    assert.match(para, /exit status the fence above echoes/);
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

