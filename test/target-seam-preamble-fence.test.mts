/**
 * The Target seam preamble's bash fence, run for real under a fake `npx`
 * (STD-TEST-RUN-THE-CODE): fail-closed abort, no eval of a failed seam's output,
 * exported facts on success, scratch hygiene, and the `--target` arm.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createPlaybookSandbox, soleBashFence } from "./_helpers/playbook-fence.mts";
import { tmpDirTracker } from "./_helpers/tmp-dir.mts";

const ROOT = resolve(import.meta.dirname, "..");
const makeTmpDir = tmpDirTracker();
const FRAGMENT = readFileSync(join(ROOT, "docs/operator-playbooks/_fragments/target-seam-preamble.md"), "utf8");
const FENCE = soleBashFence(FRAGMENT, "print-target-facts.ts");

/** Bind the fence's id placeholder line; fails the test if the placeholder is not found exactly once. */
function bindTargetId(fence: string, id: string): string {
  const re = /^TARGET_ID='[^\n]*'$/gm;
  assert.equal(fence.match(re)?.length, 1, "TARGET_ID placeholder line must appear exactly once");
  return fence.replace(re, () => `TARGET_ID='${id}'`);
}

function sandbox() {
  const sb = createPlaybookSandbox(makeTmpDir);
  mkdirSync(join(sb.home, "hydra"), { recursive: true });
  return sb;
}

const AFTER = `\necho REACHED_AFTER\necho "name=$TARGET_NAME"\nsh -c 'echo child=$TARGET_NAME'\necho "scratch=\${_target_seam_sh-unset}/\${_target_seam_rc-unset}"\n`;

describe("target seam preamble fence", () => {
  test("seam failing with empty stdout aborts non-zero and nothing after the fence runs", () => {
    const sb = sandbox();
    sb.fake("npx", "exit 1");
    const r = sb.run(bindTargetId(FENCE, "") + AFTER);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ABORT/);
    assert.ok(!r.stdout.includes("REACHED_AFTER"));
  });

  test("seam failing after writing shell to stdout never evaluates that output and still aborts", () => {
    const sb = sandbox();
    const marker = join(sb.home, "evaluated");
    sb.fake("npx", `echo "touch '${marker}'"\nexit 1`);
    const r = sb.run(bindTargetId(FENCE, "") + AFTER);
    assert.notEqual(r.status, 0);
    assert.ok(!existsSync(marker), "failed seam stdout was evaluated");
    assert.ok(!r.stdout.includes("REACHED_AFTER"));
  });

  test("successful seam exports its facts to the shell and to children, and unsets both scratch variables", () => {
    const sb = sandbox();
    sb.fake("npx", `echo "export TARGET_NAME='alpha'"`);
    const r = sb.run(bindTargetId(FENCE, "") + AFTER);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^name=alpha$/m);
    assert.match(r.stdout, /^child=alpha$/m);
    assert.match(r.stdout, /^scratch=unset\/unset$/m);
  });

  test("a bound id reaches the seam as --target <id>; an empty id passes no --target", () => {
    const bound = sandbox();
    bound.fake("npx", `echo "export TARGET_NAME='beta'"`);
    assert.equal(bound.run(bindTargetId(FENCE, "beta")).status, 0);
    const argv = bound.calls("npx")[0].split(" ");
    assert.ok(argv.includes("--sh"));
    assert.equal(argv[argv.indexOf("--target") + 1], "beta");

    const unbound = sandbox();
    unbound.fake("npx", `echo "export TARGET_NAME='beta'"`);
    assert.equal(unbound.run(bindTargetId(FENCE, "")).status, 0);
    const bare = unbound.calls("npx")[0].split(" ");
    assert.ok(bare.includes("--sh"));
    assert.ok(!bare.includes("--target"));
  });
});
