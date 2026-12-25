/**
 * test/lifecycle-seam-check.test.mts — blocking shrink-only ratchet against
 * direct lifecycle state-label writes (ADR-0047 D3/D7, issue #5311).
 *
 * The live-tree verdict runs in test/ratchets-live.test.mts (REQUIRED `test`
 * job). This file does no fs read itself — it calls the script's exported functions.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { OPEN_STATES } = await import("../src/lifecycle/index.ts");
const {
  CONTEXT_EXEMPTIONS,
  LIFECYCLE_STATE_NAMES,
  REPO_ROOT,
  TARGET_REPO_OPERANDS,
  isExemptPath,
  isSurface,
  lifecycleSeamRatchet,
  scanFileSites,
  scanLifecycleSeam,
  scanTextSites,
} = await import("../scripts/ci/lifecycle-seam-check.ts");

describe("lifecycle-seam-check: scanner vocabulary", () => {
  test("scanner vocabulary is exactly OPEN_STATES", () => {
    assert.deepEqual([...LIFECYCLE_STATE_NAMES], [...OPEN_STATES]);
    assert.equal(LIFECYCLE_STATE_NAMES.includes("closed"), false);
  });
});

describe("lifecycle-seam-check: ratchet verdicts on a throwaway tree", () => {
  const FILE = "docs/operator-playbooks/hydra-x.md";
  // Two write sites in one playbook: the state literal after --add-label is a site.
  const PLAYBOOK = "gh issue edit 5 --add-label needs-qa\ngh issue edit 6 --add-label needs-qa\n";

  async function withTree(baseline: Record<string, number>, run: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-seam-"));
    try {
      const put = async (rel: string, body: string) => {
        await mkdir(dirname(join(root, rel)), { recursive: true });
        await writeFile(join(root, rel), body);
      };
      await put(FILE, PLAYBOOK);
      await put(lifecycleSeamRatchet.policy.baseline, `${JSON.stringify(baseline)}\n`);
      await run(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("a file above its baseline (unlisted = 0) fails naming the file row", async () => {
    await withTree({}, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.equal(v.ok, false);
      assert.deepEqual(v.added, [FILE]);
      assert.match(v.advice, /docs\/operator-playbooks\/hydra-x\.md \(baseline 0, measured 2\)/);
    });
  });

  test("failure advice carries the lifecycle advance fix command; a passing run does not", async () => {
    await withTree({}, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.match(v.advice, /npx tsx scripts\/lifecycle\.ts advance <issue> <to>/);
    });
    await withTree({ [FILE]: 2 }, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.doesNotMatch(v.advice, /lifecycle\.ts advance/);
    });
  });

  test("a new site in an already-baselined file still fails (per-file count)", async () => {
    await withTree({ [FILE]: 1 }, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.equal(v.ok, false);
      assert.deepEqual(v.added, [FILE]);
    });
  });

  test("a row above the measured count, or a vanished file, is stale and only hints", async () => {
    await withTree({ [FILE]: 3, "docs/gone.md": 1 }, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.equal(v.ok, true, v.advice);
      assert.deepEqual(v.added, []);
      assert.deepEqual(v.stale, ["docs/gone.md", FILE]);
    });
  });

  test("an exact match passes with the total", async () => {
    await withTree({ [FILE]: 2 }, async (root) => {
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.equal(v.ok, true, v.advice);
      assert.equal(v.measured, 2);
    });
  });

  test("a malformed baseline fails closed as crashed", async () => {
    const root = await mkdtemp(join(tmpdir(), "lifecycle-seam-"));
    try {
      await mkdir(join(root, "test/fixtures"), { recursive: true });
      await writeFile(join(root, lifecycleSeamRatchet.policy.baseline), '{"a":-1}\n');
      const v = await lifecycleSeamRatchet.verdict(root);
      assert.equal(v.ok, false);
      assert.equal(v.crashed, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("lifecycle-seam-check: detection grammar (synthetic)", () => {
  const md = (text: string) => scanFileSites("docs/operator-playbooks/hydra-x.md", text);
  const ts = (text: string) => scanFileSites("src/x.ts", text);

  test("state literal after --add-label is a site", () => {
    assert.deepEqual(md("gh issue edit 5 --add-label needs-qa"), [1]);
  });

  test("flag-only literal writes are not sites", () => {
    assert.deepEqual(md("gh issue edit 5 --add-label glm-withhold"), []);
  });

  test("needs-qa-override never matches needs-qa", () => {
    assert.deepEqual(md("gh issue edit 5 --add-label needs-qa-override"), []);
  });

  test("a variable operand is a site", () => {
    assert.deepEqual(md('gh issue edit 5 --remove-label "$l"'), [1]);
  });

  test("one line is at most one site", () => {
    assert.deepEqual(md("gh issue edit 5 --remove-label needs-qa --add-label in-progress"), [1]);
  });

  test("gh api labels GET is not a site; DELETE of a state is", () => {
    assert.deepEqual(md("gh api repos/a/b/issues/5/labels"), []);
    assert.deepEqual(md("gh api -X DELETE repos/a/b/issues/5/labels/needs-qa"), [1]);
  });

  test("TS: ORCH_BOARD_LABELS key resolving to a state is a site", () => {
    assert.deepEqual(ts("await addIssueLabel(1, ORCH_BOARD_LABELS.needs_qa);"), [1]);
  });

  test("TS: a flag const is not a site, a state const is", () => {
    assert.deepEqual(ts('const F = "glm-withhold";\nawait addIssueLabel(1, F);'), []);
    assert.deepEqual(ts('const S = "in-progress";\nawait removeIssueLabel(1, S);'), [2]);
  });

  test("TS: pass-through labels object and parameters fail closed", () => {
    assert.deepEqual(ts("await deps.editIssueLabels(1, labels);"), [1]);
    assert.deepEqual(ts("await addIssueLabel(n, label);"), [1]);
  });

  test("TS: each editIssueLabels array element is its own site", () => {
    assert.equal(ts('editIssueLabels(1, { remove: ["in-progress"], add: ["needs-qa", "glm-withhold"] });').length, 2);
  });

  test("TS: comment-only mentions and function definitions are not sites", () => {
    assert.deepEqual(ts('// addIssueLabel(1, "needs-qa")'), []);
    assert.deepEqual(ts("export async function addIssueLabel(n: number, label: string) {}"), []);
  });

  test("exempt paths yield no sites", () => {
    assert.deepEqual(scanFileSites("src/lifecycle/seam.ts", 'addIssueLabel(1, "needs-qa");'), []);
    assert.deepEqual(scanFileSites("scripts/lifecycle.ts", 'addIssueLabel(1, "needs-qa");'), []);
    assert.deepEqual(
      scanFileSites("docs/operator-playbooks/hydra-target-qa.md", "gh issue edit 5 --add-label needs-qa"),
      [],
    );
  });

  test("backslash-continued flag with the label on the next line is a site; a flag continuation is not", () => {
    assert.deepEqual(md("gh issue edit 5 --add-label \\\n  needs-qa"), [1]);
    assert.deepEqual(md("gh issue edit 5 --add-label \\\n  glm-withhold"), []);
  });

  test("comma-separated labels: any state in the list makes a site", () => {
    assert.deepEqual(md("gh issue edit 5 --add-label glm-withhold,needs-qa"), [1]);
    assert.deepEqual(md("gh issue edit 5 --add-label glm-withhold,other-flag"), []);
  });

  test("TS: argv-style gh shell-out is a site; a flag argv is not", () => {
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label", "needs-qa"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label", "glm-withhold"]);'), []);
  });

  test("gh api labels[]= (bare and quoted -f) and gh issue create --label are sites; flags/filters are not", () => {
    assert.deepEqual(md("gh api repos/x/issues/5 -f labels[]=needs-qa"), [1]);
    assert.deepEqual(md('gh api repos/x/issues/5 -f "labels[]=needs-qa"'), [1]);
    assert.deepEqual(md('gh issue create --title t --label "needs-triage"'), [1]);
    assert.deepEqual(md("gh api repos/x/issues/5 -f labels[]=glm-withhold"), []);
    assert.deepEqual(md("gh issue list --label needs-qa"), []);
  });

  test("TS: a function-local const does not clear another function's parameter operand", () => {
    const src = 'function a() {\n  const label = "glm-withhold";\n}\nfunction b(label: string) {\n  addIssueLabel(1, label);\n}';
    assert.deepEqual(ts(src), [5]);
    assert.deepEqual(ts('const label = "glm-withhold";\naddIssueLabel(1, label);'), []);
    assert.deepEqual(ts('const label = "glm-withhold";\nfunction f() { const label = "x"; }\naddIssueLabel(1, label);'), [3]);
  });

  test("TS: prettier-formatted argv with flag and operand on separate lines is a site; a flag operand is not", () => {
    assert.deepEqual(ts('run("gh", [\n  "issue",\n  "--add-label",\n  "needs-qa",\n]);'), [3]);
    assert.deepEqual(ts('run("gh", [\n  "issue",\n  "--add-label",\n  "glm-withhold",\n]);'), []);
  });

  test("TS: argv list form with a non-literal operand fails closed; a flag literal does not", () => {
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label", labelFor(x)]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label", labels[i]]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label", "glm-withhold"]);'), []);
  });

  test("TS: a module const shadowed by a parameter or destructured binding is unresolvable", () => {
    const param = 'const label = "glm-withhold";\nfunction b(label: string) {\n  addIssueLabel(1, label);\n}';
    assert.deepEqual(ts(param), [3]);
    const destructured = 'const label = "glm-withhold";\nfunction b(o) {\n  const { label } = o;\n  addIssueLabel(1, label);\n}';
    assert.deepEqual(ts(destructured), [4]);
    // sibling: an `if (label) {` control-flow paren is not a binding, so the flag const still resolves
    assert.deepEqual(ts('const label = "glm-withhold";\nif (label) {\n  addIssueLabel(1, label);\n}'), []);
  });

  test("TS: gh api argv and --field/--raw-field/--input forms are sites; a GET or flag label is not", () => {
    assert.deepEqual(ts('run("gh", ["api", "-X", "POST", "repos/x/issues/5/labels", "-f", "labels[]=needs-qa"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["api", "repos/x/issues/5/labels", "--field", "labels[]=needs-qa"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["api", "repos/x/issues/5/labels", "--input", "body.json"]);'), [1]);
    assert.deepEqual(md("gh api repos/x/issues/5/labels --raw-field labels[]=needs-qa"), [1]);
    assert.deepEqual(ts('run("gh", ["api", "-X", "POST", "repos/x/issues/5/labels", "-f", "labels[]=glm-withhold"]);'), []);
    assert.deepEqual(ts('run("gh", ["api", "repos/x/issues/5/labels"]);'), []);
  });

  test("TS: a bare single-parameter arrow shadows a module const", () => {
    const arrow = 'const label = "glm-withhold";\nxs.map(label => addIssueLabel(1, label));';
    assert.deepEqual(ts(arrow), [2]);
    assert.deepEqual(ts('const label = "glm-withhold";\nxs.map(async label => addIssueLabel(1, label));'), [2]);
    const dflt = 'const label = "glm-withhold";\nconst f = (a = g(1), label) => addIssueLabel(1, label);';
    assert.deepEqual(ts(dflt), [2]);
    // sibling: an unrelated arrow does not shadow
    assert.deepEqual(ts('const label = "glm-withhold";\nxs.map(x => x);\naddIssueLabel(1, label);'), []);
  });

  test("scan surface covers .mts/.cts/.tsx/.js/.cjs/.mjs under src/ and scripts/; sites are found in them", () => {
    for (const f of ["src/a.mts", "src/a.tsx", "src/a.js", "src/a.cjs", "scripts/a.mts", "scripts/a.cjs", "scripts/a.js"]) {
      assert.equal(isSurface(f), true, f);
      assert.deepEqual(scanFileSites(f, 'addIssueLabel(1, "needs-qa");'), [1], f);
    }
    assert.equal(isSurface("src/a.json"), false);
    assert.equal(isSurface("test/a.mts"), false);
  });

  test("single-line argv --label on a create is a site; --label on a list is not", () => {
    assert.deepEqual(ts('run("gh", ["issue", "create", "--label", "needs-triage"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "create", "--label=needs-triage"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "list", "--label", "needs-triage"]);'), []);
    assert.deepEqual(ts('run("gh", ["issue", "create", "--label", "glm-withhold"]);'), []);
  });

  test("TS: editIssueLabels spread or computed property fails closed; add/remove arrays of flags do not", () => {
    assert.deepEqual(ts("editIssueLabels(1, { ...opts });"), [1]);
    assert.deepEqual(ts("editIssueLabels(1, { [k]: [v] });"), [1]);
    assert.deepEqual(ts('editIssueLabels(1, { add: ["glm-withhold"] });'), []);
  });

  test("block comments keep line numbers stable", () => {
    assert.deepEqual(ts('/* a\n b\n c */\naddIssueLabel(1, "needs-qa");'), [4]);
  });
});

describe("lifecycle-seam-check: evasion forms (#5367)", () => {
  const md = (text: string) => scanFileSites("docs/operator-playbooks/hydra-x.md", text);
  const ts = (text: string) => scanFileSites("src/x.ts", text);

  test("short -l on a create is a site (shell and argv forms)", () => {
    assert.deepEqual(md("gh issue create --title t -l needs-triage"), [1]);
    assert.deepEqual(md("gh issue create --title t -l=needs-triage"), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "create", "-l", "needs-triage"]);'), [1]);
  });

  test("short -l outside create context, with a flag literal, or as a lookalike token is not a site", () => {
    assert.deepEqual(md("gh pr list -l needs-triage"), []);
    assert.deepEqual(md("ls -l $dir"), []);
    assert.deepEqual(md("gh issue create --title t -l glm-withhold"), []);
    assert.deepEqual(md("gh issue create --title t -label needs-triage"), []);
    assert.deepEqual(md("gh issue create --title t -lx needs-triage"), []);
  });

  test("short -l: ls/wc/grep -l with a variable operand is not a site even when `create` appears earlier", () => {
    assert.deepEqual(md("# create the dir\nls -l $dir"), []);
    assert.deepEqual(md("gh issue create --title t\nwc -l $f"), []);
    assert.deepEqual(md("gh issue create --title t -l $state"), [1]);
  });

  test("short -l reaches across a multi-line argv list and a heredoc body (same reach as --label)", () => {
    assert.deepEqual(ts('run("gh", [\n  "issue",\n  "create",\n  "--title", t,\n  "-l", "needs-triage",\n]);'), [5]);
    assert.deepEqual(ts('run("gh", [\r\n  "issue",\r\n  "create",\r\n  "-l", "needs-triage",\r\n]);'), [4]);
    assert.deepEqual(md("gh issue create --title t --body-file - <<'EOF'\nbody line\nEOF\n  -l needs-triage"), [4]);
    assert.deepEqual(md("gh issue create --title t \\\r\n  -l needs-triage"), [1]);
    // a heredoc after a command boundary does not extend the earlier command's reach (INV-3)
    assert.deepEqual(md("gh pr edit 5; cat <<EOF\nbody\nEOF\nx --add-label needs-qa"), [4]);
    assert.deepEqual(md("gh issue create --title t; cat <<EOF\nbody\nEOF\nx -l needs-triage"), []);
    // sibling shapes keep their verdict: a later command on a new line or after a boundary is not create context
    assert.deepEqual(md("gh issue create --title t\nwc -l $f"), []);
    assert.deepEqual(md("gh issue create --title t; wc -l $f"), []);
    assert.deepEqual(md("gh issue create --title t && ls -l $f"), []);
  });

  test("gh pr: a heredoc exempts only its own command; a quoted << is not a heredoc (INV-3, #5428)", () => {
    // flag on a later command after the heredoc terminator is NOT in the gh pr command
    assert.deepEqual(md("gh pr edit 5 --body-file - <<EOF\nbody\nEOF\nx --add-label needs-qa"), [4]);
    // a quoted `<<` (and a `<<<` here-string) is not a heredoc marker
    assert.deepEqual(md('gh pr edit 5 --body "a<<b"; x --add-label needs-qa'), [1]);
    assert.deepEqual(md("gh pr edit 5 --body-file - <<< x; y --add-label needs-qa"), [1]);
    // boundary on the marker line itself ends the command
    assert.deepEqual(md("gh pr edit 5 <<EOF; x --add-label needs-qa\nbody\nEOF"), [1]);
    // sibling shapes keep their exemption: flag inside the heredoc body, and a plain gh pr flag
    assert.deepEqual(md("gh pr edit 5 --body-file - <<EOF\n--add-label needs-qa\nEOF"), []);
    assert.deepEqual(md("gh pr edit 5 --add-label needs-qa"), []);
    // create side: a quoted << is not a heredoc, so the later `-l` is outside the create command
    assert.deepEqual(md('gh issue create --title "a<<b"; x -l needs-triage'), []);
    assert.deepEqual(md("gh issue create --title t -l needs-triage"), [1]);
  });

  test("short -l: a `;` / `&&` / `|` inside a quoted title or body is not a command boundary", () => {
    assert.deepEqual(md('gh issue create --title "fix; x" -l needs-triage'), [1]);
    assert.deepEqual(md('gh issue create --body "a | b" -l needs-triage'), [1]);
    assert.deepEqual(md("gh issue create --title 'a && b' -l needs-triage"), [1]);
    assert.deepEqual(md('gh issue create --title "say \\"hi\\"; x" -l needs-triage'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "create", "--title", "fix; x", "-l", "needs-triage"]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "create", "--body", "a | b", "-l", "needs-triage"]);'), [1]);
    // sibling shapes: a real boundary after a closed quote still ends the create command
    assert.deepEqual(md('gh issue create --title "t"; wc -l $f'), []);
    assert.deepEqual(md("gh issue create --title 'a; b' && ls -l $f"), []);
  });

  test("short -l: a newline inside a quoted multi-line body is not a command boundary", () => {
    assert.deepEqual(md('gh issue create --title t --body "line1\nline2" -l needs-triage'), [2]);
    assert.deepEqual(md("gh issue create --title t --body 'a\nb\nc' -l needs-triage"), [3]);
    assert.deepEqual(ts('run("gh", ["issue", "create", "--body", "a\nb", "-l", "needs-triage"]);'), [2]);
    // sibling: the --label twin agrees, and an unquoted newline still ends the command
    assert.deepEqual(md('gh issue create --title t --body "line1\nline2" --label needs-triage'), [2]);
    assert.deepEqual(md('gh issue create --title "t"\nwc -l $f'), []);
  });

  test("TS: `deps.f ?? ((n, l) => seamFn(n, l))` is a wrapper; a non-arrow `x ?? other(..)` is not", () => {
    assert.deepEqual(
      ts("const addLabel = deps.addLabel ?? ((n: number, label: string) => addIssueLabel(n, label));\naddLabel(1, lbl);"),
      [1, 2],
    );
    assert.deepEqual(ts("const addLabel = deps.addLabel ?? makeThing(addIssueLabel);\naddLabel(1, lbl);"), []);
  });

  test("python f-string placeholder operand is a site", () => {
    assert.deepEqual(md('cmd = f"gh issue edit 5 --add-label {state}"'), [1]);
    assert.deepEqual(md("gh issue edit 5 --add-label={x}"), [1]);
  });

  test("flag literal followed by + concatenation is a site", () => {
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label " + x]);'), [1]);
  });

  test("flag= literal followed by + concatenation is a site", () => {
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label=" + x]);'), [1]);
  });

  test("short -l literal followed by + concatenation is a site in create context only", () => {
    assert.deepEqual(ts("run(\"gh issue create \" + '-l ' + x);"), [1]);
    assert.deepEqual(ts("run(\"gh pr list \" + '-l ' + x);"), []);
  });

  test("trailing = with no operand is a site; a flag operand after = is not", () => {
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label=", x]);'), [1]);
    assert.deepEqual(ts('run("gh", ["issue", "edit", "5", "--add-label=glm-withhold"]);'), []);
    assert.deepEqual(md("gh issue edit 5 --add-label="), [1]);
  });

  test("TS: generic call is a site", () => {
    assert.deepEqual(ts('await addIssueLabel<void>(1, "needs-qa");'), [1]);
    assert.deepEqual(ts('await addIssueLabel<void>(1, "glm-withhold");'), []);
  });

  test("TS: optional call is a site", () => {
    assert.deepEqual(ts('await addIssueLabel?.(1, "needs-qa");'), [1]);
  });

  test("TS: member optional call is a site", () => {
    assert.deepEqual(ts("await deps.editIssueLabels?.(1, labels);"), [1]);
  });

  test("TS: import-as alias is a wrapper of the seam function", () => {
    assert.deepEqual(ts('import { addIssueLabel as addLabel } from "./x";\naddLabel(1, "needs-qa");'), [2]);
    assert.deepEqual(ts('import { addIssueLabel as addLabel } from "./x";\naddLabel(1, "glm-withhold");'), []);
  });

  test("TS: ??-fallback alias is a wrapper of the seam function", () => {
    const src = 'const addLabel = deps.addIssueLabel ?? addIssueLabel;\naddLabel(5, "needs-qa");';
    assert.deepEqual(ts(src), [2]);
    assert.deepEqual(ts('const addLabel = deps.addIssueLabel ?? addIssueLabel;\naddLabel(5, "glm-withhold");'), []);
  });

  test("TS: arrow wrapper calls are sites and the pass-through definition counts", () => {
    const src = "const w = (n: number, l: string) => addIssueLabel(n, l);\nw(1, \"needs-qa\");";
    assert.deepEqual(ts(src), [1, 2]);
  });

  test("TS: a direct-call result binding is not a wrapper", () => {
    assert.deepEqual(ts('const res = await addIssueLabel(1, "glm-withhold");\nres(1, "needs-qa");'), []);
  });

  test("QA #5367: a member call named like a wrapper is not a wrapper call", () => {
    // red without the fix: `run` is a wrapper (arrow over addIssueLabel); `proc.run(a, b)` must not count.
    const src = 'const run = (n: number) => addIssueLabel(n, l);\nproc.run(a, b);';
    assert.deepEqual(ts(src), [1]);
    // sibling shape keeps its verdict: a bare wrapper call still counts; a member seam call still counts.
    assert.deepEqual(ts('const run = (n: number, l: string) => addIssueLabel(n, l);\nrun(1, x);'), [1, 2]);
    assert.deepEqual(ts("gh.addIssueLabel(1, x);"), [1]);
  });

  test("QA #5367: object shorthand and call-result bindings are not wrappers", () => {
    // red without the fix: the initializer merely mentions the seam fn.
    assert.deepEqual(ts("const deps = { addIssueLabel };\ndeps(1, x);"), []);
    assert.deepEqual(ts("const r = xs.map((x) => addIssueLabel(x, 'glm-withhold'));\nr(1, x);"), []);
    // sibling shape keeps its verdict: bare alias and `??` alias are still wrappers.
    assert.deepEqual(ts("const a = addIssueLabel;\na(1, x);"), [2]);
    assert.deepEqual(ts("const a = deps.addIssueLabel ?? addIssueLabel;\na(1, x);"), [2]);
  });

  test("isExemptPath: only the three transport files are exempt under src/github", () => {
    for (const f of ["src/github/issues.ts", "src/github/issue-actions.ts", "src/github/prs.ts"]) {
      assert.equal(isExemptPath(f), true, f);
    }
    for (const f of [
      "src/github/labels.ts",
      "src/github/gh.ts",
      "scripts/claude-hooks/gh-label-delete-guard.sh",
    ]) {
      assert.equal(isExemptPath(f), false, f);
    }
  });

  test("documented non-count: python %-formatting", () => {
    assert.deepEqual(md('cmd = "gh issue edit 5 --add-label %s" % x'), []);
  });

  test("documented non-count: arity-changing wrapper calls (definition line still counts)", () => {
    const src = 'const w = (l: string) => addIssueLabel(ISSUE, l);\nw("needs-qa");';
    assert.deepEqual(ts(src), [1]);
  });

  test("documented non-count: two-hop aliases and re-exports", () => {
    assert.deepEqual(ts('import { addIssueLabel as a } from "./x";\nconst b = a;\nb(1, "needs-qa");'), []);
    assert.deepEqual(ts('export { addIssueLabel as x } from "./y";\nx(1, "needs-qa");'), []);
  });

  test("documented non-count: flag assembled from a separately-bound string", () => {
    assert.deepEqual(ts('const FLAG = "--add-label";\nrun("gh", ["issue", "edit", "5", FLAG, "needs-qa"]);'), []);
  });

  test("documented non-count: .github/workflows is not a scan surface", () => {
    assert.equal(isSurface(".github/workflows/x.yml"), false);
  });
});

describe("lifecycle-seam-check: PR-context carve-out (#5428)", () => {
  const md = (text: string) => scanFileSites("docs/operator-playbooks/hydra-x.md", text);
  const ts = (text: string) => scanFileSites("src/x.ts", text);

  test("gh pr edit --add-label of a state is not a site", () => {
    assert.deepEqual(md("gh pr edit 5 --add-label ready-for-human"), []);
    assert.deepEqual(md('gh pr edit "${PR_NUMBER}" --repo o/r --add-label ready-for-human'), []);
  });

  test("gh pr create --label and -l are not sites", () => {
    assert.deepEqual(md("gh pr create --label needs-qa --title t"), []);
    assert.deepEqual(md("gh pr create -l needs-qa --title t"), []);
  });

  test("PR context is command-bounded: a following gh issue write is still a site", () => {
    assert.deepEqual(md("gh pr edit 5 --add-label x && gh issue edit 5 --add-label needs-qa"), [1]);
  });

  test("argv form gh pr edit is not a site", () => {
    assert.deepEqual(ts('run("gh", ["pr", "edit", "--add-label", "ready-for-human"]);'), []);
  });

  test("gh api on a PR-identifier label path is not a site", () => {
    assert.deepEqual(md('gh api -X DELETE "repos/o/r/issues/$PR/labels/$L"'), []);
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/${PR_NUMBER}/labels/ready-for-human"), []);
  });

  test("gh api on an issue identifier or literal number stays a site", () => {
    assert.deepEqual(md('gh api -X DELETE "repos/o/r/issues/$ISSUE/labels/$L"'), [1]);
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/42/labels/needs-qa"), [1]);
  });

  test("PR-path allowlist is exact: PR-prefixed issue identifiers stay sites", () => {
    assert.deepEqual(md('gh api -X DELETE "repos/o/r/issues/$PRD_ISSUE/labels/needs-qa"'), [1]);
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/${PRIORITY_ISSUE}/labels/needs-qa"), [1]);
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/$PROJECT_NUMBER/labels/needs-qa"), [1]);
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/${PR_NUM}/labels/ready-for-human"), []);
  });

  test("a gh pr nested in a gh issue command does not exempt the issue write", () => {
    assert.deepEqual(md('gh issue edit "$(gh pr view 5 --json number -q .number)" --add-label needs-qa'), [1]);
    assert.deepEqual(md("gh pr edit 5 --add-label ready-for-human"), []);
  });

  test("gh global flags (-R/--repo) before the subcommand do not hide the issue command", () => {
    assert.deepEqual(md("gh -R o/r issue edit $(gh pr view 5 -q .number) --add-label needs-qa"), [1]);
    assert.deepEqual(md("gh --repo o/r issue edit $(gh pr view 5 -q .number) --add-label needs-qa"), [1]);
    // sibling: a -R prefixed gh pr command keeps its PR-flag exemption
    assert.deepEqual(md("gh -R o/r pr edit 5 --add-label ready-for-human"), []);
  });

  test("a >2000-char body gh issue with a nested gh pr still counts (no fixed lookback)", () => {
    const body = "x".repeat(3000);
    assert.deepEqual(md(`gh issue edit 5 --body "${body} $(gh pr view 5 -q .number)" --add-label needs-qa`), [1]);
    // sibling: a >2000-char gh pr command keeps its PR-flag exemption
    assert.deepEqual(md(`gh pr edit 5 --body "${body}" --add-label ready-for-human`), []);
  });

  test("chained gh api calls are judged per invocation", () => {
    assert.deepEqual(
      md('gh api -X DELETE repos/o/r/issues/$PR/labels/x && gh api -X DELETE repos/o/r/issues/$ISSUE/labels/needs-qa'),
      [1],
    );
    assert.deepEqual(md("gh api -X DELETE repos/o/r/issues/$PR/labels/x && gh api -X DELETE repos/o/r/issues/${PR_NUMBER}/labels/y"), []);
  });

  test("documented non-count: PR aliased from an issue number", () => {
    assert.deepEqual(md("PR=$ISSUE; gh api -X DELETE repos/o/r/issues/$PR/labels/needs-qa"), []);
  });

  test("hydra-review and hydra-pr-rebase remain scan surfaces", () => {
    assert.deepEqual(scanFileSites("docs/operator-playbooks/hydra-review.md", "gh issue edit 5 --add-label needs-qa"), [1]);
    assert.deepEqual(scanFileSites("docs/operator-playbooks/hydra-pr-rebase.md", "gh issue edit 5 --add-label needs-qa"), [1]);
  });
});

describe("lifecycle-seam-check: Target-repo carve-out (#5673)", () => {
  const md = (text: string) => scanFileSites("docs/operator-playbooks/hydra-x.md", text);
  const ts = (text: string) => scanFileSites("src/x.ts", text);
  const py = (text: string) => scanFileSites("scripts/x.py", text);

  test("python argv with a Target --repo identifier is not a site", () => {
    assert.deepEqual(
      py('_gh_run(\n    "issue", "edit", n, "--repo", TARGET_REPO,\n    "--add-label", "ready-for-agent",\n)'),
      [],
    );
  });

  test("python argv with a target_repo parameter is not a site", () => {
    assert.deepEqual(
      py('_gh_run(\n    "issue", "edit", n, "--repo", target_repo,\n    "--add-label", "ready-for-agent",\n)'),
      [],
    );
  });

  test("TS multi-line argv with targetRepo is not a site", () => {
    assert.deepEqual(
      ts('x("gh", [\n  "issue",\n  "create",\n  "--repo",\n  targetRepo,\n  "--label",\n  "ready-for-agent",\n]);'),
      [],
    );
  });

  test("shell --repo with a quoted Target identifier is not a site", () => {
    assert.deepEqual(md('gh issue edit 5 --repo "$TARGET_GH_REPO" --add-label ready-for-agent'), []);
    assert.deepEqual(md("gh issue edit 5 --add-label ready-for-agent --repo ${TARGET_REPO}"), []);
  });

  test("an orchestrator --repo keeps the flag counted", () => {
    assert.deepEqual(md("gh issue edit 5 --repo $REPO --add-label ready-for-agent"), [1]);
    assert.deepEqual(md("gh issue edit 5 --repo gaberoo322/hydra --add-label ready-for-agent"), [1]);
    assert.deepEqual(md("gh issue edit 5 --repo REPO --add-label ready-for-agent"), [1]);
    assert.deepEqual(md("gh issue edit 5 --add-label ready-for-agent"), [1]);
  });

  test("a Target --repo on a nested command does not exempt the outer write", () => {
    assert.deepEqual(
      md("gh issue edit $(gh issue view 5 --repo $TARGET_REPO --json number -q .number) --add-label ready-for-agent"),
      [1],
    );
  });

  test("a Target --repo on a previous chained command does not exempt a later write", () => {
    assert.deepEqual(md("gh issue view 5 --repo $TARGET_REPO && gh issue edit 5 --add-label ready-for-agent"), [1]);
  });

  test("documented evasion: a variable aliased to the orchestrator repo is exempt by name", () => {
    assert.deepEqual(ts('const targetRepo = "gaberoo322/hydra";\nrun("gh issue edit 5 --repo " + targetRepo);'), []);
    assert.deepEqual(md("gh issue edit 5 --repo targetRepo --add-label ready-for-agent"), []);
  });

  test("a Target --repo operand inside a quoted --body does not exempt a state-label write", () => {
    const operand = [...TARGET_REPO_OPERANDS][0]!;
    assert.deepEqual(md(`gh issue edit 5 --body "see --repo ${operand}" --add-label needs-qa`), [1]);
    assert.deepEqual(md(`gh issue edit 5 --body '--repo ${operand}' --add-label needs-qa`), [1]);
    assert.deepEqual(md(`gh issue edit 5 --body "--repo ${operand} is the flag" --add-label needs-qa`), [1]);
    assert.deepEqual(md(`gh issue edit 5 --body "see --repo ${operand}" \\\n  --add-label needs-qa`), [1]);
    assert.deepEqual(
      ts(`run("gh", ["issue", "edit", "5", "--body", "see --repo ${operand}", "--add-label", "needs-qa"]);`),
      [1],
    );
  });

  test("a Target --repo that is a live argv element or a quoted shell operand stays exempt", () => {
    const operand = [...TARGET_REPO_OPERANDS].find((o) => /^[A-Za-z_]+$/.test(o))!;
    assert.deepEqual(ts(`run("gh", ["issue", "edit", "5", "--repo", ${operand}, "--add-label", "needs-qa"]);`), []);
    assert.deepEqual(ts(`run("gh", ["issue", "edit", "5", "--repo=${operand}", "--add-label", "needs-qa"]);`), []);
    assert.deepEqual(md(`gh issue edit 5 --body "a; b" --repo "${operand}" --add-label needs-qa`), []);
    assert.deepEqual(ts(`execSync("gh issue edit 5 --add-label needs-qa --repo ${operand}");`), []);
  });

  test("documented evasion: a command start inside a quoted string ahead of a non-gh-issue write is uncounted", () => {
    assert.deepEqual(md('echo "gh pr edit 7" && foo --add-label needs-qa'), []);
  });

  test("documented evasion: a quoted body that is exactly an =-joined Target flag is uncounted", () => {
    const operand = [...TARGET_REPO_OPERANDS][0]!;
    assert.deepEqual(md(`gh issue edit 5 --body "--repo=${operand}" --add-label needs-qa`), []);
  });
});

describe("lifecycle-seam-check: context exemptions agree on one command grammar (#6047)", () => {
  const WRITE = "--add-label needs-qa";
  const SHELL_OPERAND = [...TARGET_REPO_OPERANDS].find((o) => o.startsWith("$"))!;
  const ARGV_OPERAND = [...TARGET_REPO_OPERANDS].find((o) => /^[A-Za-z_]+$/.test(o))!;
  interface Fixture {
    write: string;
    /** The command carrying this exemption's token live; `extra` is spliced in before the token. */
    liveCmd: (extra: string) => string;
    /** A neutral command with no token. */
    other: string;
    /** Token text placed where it must be inert. */
    inertText: string;
    argvLive: string;
    argvInert: string;
  }
  const FIXTURES: Record<string, Fixture> = {
    pr: {
      write: WRITE,
      liveCmd: (extra) => `gh pr edit 5 ${extra}`,
      other: "gh issue edit 5",
      inertText: "gh pr edit 5",
      argvLive: 'run("gh", ["pr", "edit", "5", "--add-label", "needs-qa"]);',
      argvInert: 'run("gh", ["issue", "edit", "5", "--body", "gh pr edit 5", "--add-label", "needs-qa"]);',
    },
    "target-repo": {
      write: WRITE,
      liveCmd: (extra) => `gh issue edit 5 ${extra} --repo ${SHELL_OPERAND}`,
      other: "gh issue edit 5",
      inertText: `see --repo ${SHELL_OPERAND}`,
      argvLive: `run("gh", ["issue", "edit", "5", "--repo", ${ARGV_OPERAND}, "--add-label", "needs-qa"]);`,
      argvInert: `run("gh", ["issue", "edit", "5", "--body", "see --repo ${ARGV_OPERAND}", "--add-label", "needs-qa"]);`,
    },
    create: {
      write: "--label needs-qa",
      liveCmd: (extra) => `gh issue create --title t ${extra}`,
      other: "gh issue edit 5",
      inertText: "",
      argvLive: 'run("gh", ["issue", "create", "--title", "t", "--label", "needs-qa"]);',
      argvInert: "",
    },
  };
  interface Shape {
    name: string;
    live: (f: Fixture) => string;
    inert: (f: Fixture) => string;
  }
  const SHAPES: Shape[] = [
    {
      name: "double-quoted body",
      live: (f) => `${f.liveCmd('--body "x; y && z | w"')} ${f.write}`,
      inert: (f) => `${f.other} --body "${f.inertText}" ${f.write}`,
    },
    {
      name: "single-quoted body",
      live: (f) => `${f.liveCmd("--body 'x; y && z | w'")} ${f.write}`,
      inert: (f) => `${f.other} --body '${f.inertText}' ${f.write}`,
    },
    {
      name: "heredoc body",
      live: (f) => `${f.liveCmd(f.write)} --body-file - <<'EOF'\nbody; x && y\nEOF`,
      inert: (f) => `${f.other} <<'EOF'\n${f.inertText}\nEOF\n${f.write}`,
    },
    {
      name: "line continuation",
      live: (f) => f.liveCmd(`\\\n  ${f.write}`),
      inert: (f) => `${f.other} --body "${f.inertText}" \\\n  ${f.write}`,
    },
    {
      name: "nested $(...)",
      live: (f) => f.liveCmd(`${f.write} --title $(echo hi)`),
      inert: (f) => `${f.other} --title $(echo ${f.inertText}) ${f.write}`,
    },
    {
      name: "previous command chained by &&",
      live: (f) => `echo hi && ${f.liveCmd(f.write)}`,
      inert: (f) => `${f.liveCmd("")} && ${f.other} ${f.write}`,
    },
    {
      name: "previous command chained by ;",
      live: (f) => `echo hi; ${f.liveCmd(f.write)}`,
      inert: (f) => `${f.liveCmd("")}; ${f.other} ${f.write}`,
    },
    {
      name: "previous command piped by |",
      live: (f) => `echo hi | ${f.liveCmd(f.write)}`,
      inert: (f) => `${f.liveCmd("")} | ${f.other} ${f.write}`,
    },
    {
      name: "TS argv list",
      live: (f) => f.argvLive,
      inert: (f) => f.argvInert,
    },
  ];

  const reported = (text: string) => scanTextSites(text).length > 0;

  /** Names of the shapes whose verdict for `side` disagrees with `wantReported`. */
  const disagreeing = (fixture: Fixture, side: "live" | "inert", wantReported: boolean): string[] =>
    SHAPES.filter((shape) => reported(shape[side](fixture)) !== wantReported).map((shape) => shape.name);

  test("pr exemption: live in every shape is exempt", () => {
    assert.deepEqual(disagreeing(FIXTURES.pr!, "live", false), []);
  });
  test("pr exemption: the token in an inert position is reported in every shape", () => {
    assert.deepEqual(disagreeing(FIXTURES.pr!, "inert", true), []);
  });
  test("target-repo exemption: live in every shape is exempt", () => {
    assert.deepEqual(disagreeing(FIXTURES["target-repo"]!, "live", false), []);
  });
  test("target-repo exemption: the token in an inert position is reported in every shape", () => {
    assert.deepEqual(disagreeing(FIXTURES["target-repo"]!, "inert", true), []);
  });
  // The create predicate counts rather than exempts: a live create reaches the bare flag, so only the live side exists.
  test("create predicate: a live create reaches a bare --label in every shape", () => {
    assert.deepEqual(disagreeing(FIXTURES.create!, "live", true), []);
  });

  test("create predicate: a live create reaches a bare --label across every shape, quoted boundaries included", () => {
    assert.deepEqual(scanTextSites('gh issue create --title "a; b" -l needs-qa'), [1]);
    assert.deepEqual(scanTextSites('gh issue create --title "a && b | c" -l needs-qa'), [1]);
    assert.deepEqual(scanTextSites('gh issue create --title "a\nb" -l needs-qa'), [2]); // the flag sits on physical line 2
  });

  test("a live Target --repo does not exempt a concat / trailing-= unresolved operand (those loops take pr + create only)", () => {
    // those loops take only the pr and create exemptions, so a Target --repo never hides these sites.
    assert.deepEqual(scanTextSites(`"gh issue edit 5 --repo ${SHELL_OPERAND} --add-label " + x`), [1]);
    assert.deepEqual(scanTextSites(`gh issue edit 5 --repo ${SHELL_OPERAND} --add-label=`), [1]);
    // sibling shape keeps its verdict: a live gh pr command still exempts the same unresolved operand.
    assert.deepEqual(scanTextSites('"gh pr edit 5 --add-label " + x'), []);
    assert.deepEqual(scanTextSites("gh pr edit 5 --add-label="), []);
  });

  test("a whole gh command inside one string literal keeps its Target exemption", () => {
    assert.deepEqual(scanTextSites(`execSync("gh issue edit 5 --add-label needs-qa --repo ${SHELL_OPERAND}");`), []);
  });

  test("every exported context exemption has corpus tokens", () => {
    const names = CONTEXT_EXEMPTIONS.map((e) => e.name);
    assert.deepEqual(names.filter((n) => !(n in FIXTURES)), []);
    assert.deepEqual(Object.keys(FIXTURES).filter((n) => !names.includes(n)), []);
  });
});

describe("lifecycle-seam-check: module-const label operands (#5673)", () => {
  const ts = (text: string) => scanFileSites("src/x.ts", text);

  test("a bare argv const resolving to a non-state literal is not a site", () => {
    assert.deepEqual(
      ts('const FLAG = "meta-friction";\nrun("gh", ["issue", "create", "--label", FLAG]);'),
      [],
    );
  });

  test("a bare argv const resolving to a state literal is a site", () => {
    assert.deepEqual(
      ts('const FLIP = "ready-for-human";\nrun("gh", ["issue", "create", "--label", FLIP]);'),
      [2],
    );
  });

  test("a function-local or unresolvable identifier stays fail-closed", () => {
    assert.deepEqual(ts('function f(l: string) {\n  const x = "meta-friction";\n  run("gh", ["issue", "create", "--label", x]);\n}'), [3]);
    assert.deepEqual(ts('import { FLAG } from "./y.ts";\nrun("gh", ["issue", "create", "--label", FLAG]);'), [2]);
  });
});

describe("lifecycle-seam-check: fails closed", () => {
  test("an unreadable scan root throws instead of being skipped", async () => {
    // package.json is a file, so <root>/docs/... is ENOTDIR, not a missing dir.
    await assert.rejects(
      () => scanLifecycleSeam(`${REPO_ROOT}/package.json`),
      /cannot read dir docs\/operator-playbooks/,
    );
  });

  test("a missing scan root has no sites", async () => {
    assert.deepEqual(await scanLifecycleSeam(`${REPO_ROOT}/no-such-root-5311`), {});
  });
});
