/**
 * Reviewer commit, class B (issue #5268, ADR-0046 Decision 2 / Decision 6): the
 * A+B bucket of decideReviewerCommit(), countTestCases(), the case-count-check
 * subcommand, the vacuous-test proof refusal, commit graduation and the
 * hydra-qa playbook step 9.4 class-B pins.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

import { countTestCases, decideReviewerCommit, type ReviewerCommitInput } from "../src/qa/reviewer-commit.ts";
import { parseTapAssertionProof } from "../src/qa/fix-proof.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PLAYBOOK = readFileSync(join(ROOT, "docs", "operator-playbooks", "_fragments", "hydra-qa-reference.md"), "utf8");

const TWO_WAY_DIFF = [
  "diff --git a/docs/guide.md b/docs/guide.md",
  "--- a/docs/guide.md",
  "+++ b/docs/guide.md",
  "@@ -1,1 +1,1 @@",
  "-old",
  "+new",
  "diff --git a/src/widget.ts b/src/widget.ts",
  "--- a/src/widget.ts",
  "+++ b/src/widget.ts",
  "@@ -1,1 +1,1 @@",
  "-const a = 1;",
  "+const a = 2;",
  "diff --git a/test/widget.test.mts b/test/widget.test.mts",
  "--- a/test/widget.test.mts",
  "+++ b/test/widget.test.mts",
  "@@ -1,1 +1,1 @@",
  "-const t = 1;",
  "+const t = 2;",
  "",
].join("\n");

function input(over: Partial<ReviewerCommitInput> = {}): ReviewerCommitInput {
  return {
    stage: "A+B",
    tier: 3,
    changedPaths: ["docs/guide.md", "src/widget.ts", "test/widget.test.mts"],
    diff: TWO_WAY_DIFF,
    blocking: [{ location: "test/widget.test.mts:12" }],
    outOfScope: [],
    ...over,
  };
}

describe("decideReviewerCommit: class-B stage gating (INV-1)", () => {
  test("stage A refuses a class-B blocking row as ineligible-finding", () => {
    const d = decideReviewerCommit(input({ stage: "A" }));
    assert.equal(d.action, "none");
    assert.equal(d.reason, "ineligible-finding");
    assert.deepEqual(d.blockingTestPaths, []);
  });

  test("stage off answers stage-off before any read", () => {
    const d = decideReviewerCommit(input({ stage: "off" }));
    assert.equal(d.action, "none");
    assert.equal(d.reason, "stage-off");
  });

  test("stage A+B with only class-B rows is commit-b", () => {
    const d = decideReviewerCommit(input());
    assert.equal(d.action, "commit-b");
    assert.equal(d.reason, "class-b-fixable");
    assert.deepEqual(d.blockingTestPaths, ["test/widget.test.mts"]);
    assert.deepEqual(d.blockingPaths, []);
    assert.equal(d.bodyFix, false);
  });

  test("the shipped rollout config stays off", () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, "config", "orchestrator", "qa-rollout.json"), "utf8"));
    assert.equal(cfg["reviewer-commits"], "off");
  });
});

describe("decideReviewerCommit: all-or-nothing across classes (INV-2..4)", () => {
  test("a class-A and a class-B blocking row make commit-ab", () => {
    const d = decideReviewerCommit(
      input({ blocking: [{ location: "docs/guide.md:3" }, { location: "test/widget.test.mts:12" }] }),
    );
    assert.equal(d.action, "commit-ab");
    assert.equal(d.reason, "class-ab-fixable");
    assert.deepEqual(d.blockingPaths, ["docs/guide.md"]);
    assert.deepEqual(d.blockingTestPaths, ["test/widget.test.mts"]);
  });

  test("a PR-body row plus a class-B row is commit-ab with bodyFix", () => {
    const d = decideReviewerCommit(input({ blocking: [{ location: "PR body" }, { location: "test/widget.test.mts" }] }));
    assert.equal(d.action, "commit-ab");
    assert.equal(d.bodyFix, true);
  });

  test("one blocking row in src/ refuses the whole round (a test edit cannot satisfy it)", () => {
    const d = decideReviewerCommit(
      input({ blocking: [{ location: "test/widget.test.mts:12" }, { location: "src/widget.ts:1" }] }),
    );
    assert.equal(d.action, "none");
    assert.equal(d.reason, "ineligible-finding");
  });

  test("a class-B path listed under Files out of scope refuses", () => {
    const d = decideReviewerCommit(input({ outOfScope: ["test/widget.test.mts"] }));
    assert.equal(d.action, "none");
    assert.equal(d.reason, "out-of-scope");
  });

  test("an unreadable body (outOfScope null) refuses a class-B row", () => {
    const d = decideReviewerCommit(input({ outOfScope: null }));
    assert.equal(d.action, "none");
    assert.equal(d.reason, "out-of-scope");
  });

  test("test/helpers/ is not class B", () => {
    const d = decideReviewerCommit(input({ blocking: [{ location: "test/helpers/util.mts:1" }] }));
    assert.equal(d.action, "none");
    assert.equal(d.reason, "ineligible-finding");
  });

  test("a blocking row at an AB baseline stays in the class-A bucket", () => {
    const d = decideReviewerCommit(input({ blocking: [{ location: "test/fixtures/test-source-read-baseline.json" }] }));
    assert.equal(d.action, "commit-a");
    assert.deepEqual(d.blockingTestPaths, []);
    assert.deepEqual(d.blockingPaths, ["test/fixtures/test-source-read-baseline.json"]);
  });

  test("fences run before any class: Verifier Core and T4 refuse class B too", () => {
    assert.equal(decideReviewerCommit(input({ tier: 4 })).reason, "tier-fence");
    assert.equal(decideReviewerCommit(input({ changedPaths: ["src/untouchable.ts"] })).reason, "verifier-core");
  });

  test("low follow-ups at a test path ride along as optional, never widening the class set", () => {
    const d = decideReviewerCommit(
      input({
        blocking: [{ location: "docs/guide.md:3" }],
        followUps: [{ location: "test/widget.test.mts:9" }],
      }),
    );
    assert.equal(d.action, "commit-a");
    assert.deepEqual(d.followUpTestPaths, ["test/widget.test.mts"]);
    assert.deepEqual(d.blockingTestPaths, []);
  });

  test("a path both blocking and follow-up is required, not optional", () => {
    const d = decideReviewerCommit(input({ followUps: [{ location: "test/widget.test.mts:30" }] }));
    assert.deepEqual(d.followUpTestPaths, []);
  });

  test("a throwing input fails closed and never throws", () => {
    const d = decideReviewerCommit({ ...input(), blocking: null as unknown as [] });
    assert.equal(d.action, "none");
  });

  test("the decision takes no clean-fix count input (INV-11)", () => {
    const keys = Object.keys(input()).join(",");
    assert.ok(!/count|clean|graduat/i.test(keys));
  });
});

describe("countTestCases and case-count-check (INV-8)", () => {
  test("counts test( / it( / modifiers and ignores comments and identifiers", () => {
    const text = [
      'test("a", () => {});',
      '  it("b", () => {});',
      'test.skip("c", () => {});',
      '// test("commented", () => {});',
      "const latest = (x) => x;",
      "contest(1);",
      "",
    ].join("\n");
    assert.equal(countTestCases(text), 3);
  });

  test("never throws on non-string input", () => {
    assert.equal(countTestCases(undefined as unknown as string), 0);
  });

  function run(before: string, after: string): { status: number | null; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "qa-case-count-"));
    try {
      writeFileSync(join(dir, "before.mts"), before);
      writeFileSync(join(dir, "after.mts"), after);
      const r = spawnSync(
        process.execPath,
        ["--no-warnings", "--experimental-strip-types", join(ROOT, "scripts/ci/qa-commit-checks.ts"),
          "case-count-check", join(dir, "before.mts"), join(dir, "after.mts")],
        { encoding: "utf8" },
      );
      return { status: r.status, out: r.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("exit 0 when no case is lost, exit 1 when a case is deleted", () => {
    const two = 'test("a", () => {});\ntest("b", () => {});\n';
    const one = 'test("a", () => {});\n';
    assert.equal(run(one, two).status, 0);
    assert.equal(run(two, two).status, 0);
    const lost = run(two, one);
    assert.equal(lost.status, 1);
    assert.deepEqual(JSON.parse(lost.out), { ok: false, before: 2, after: 1 });
  });

  test("an unreadable input fails closed", () => {
    const r = spawnSync(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", join(ROOT, "scripts/ci/qa-commit-checks.ts"),
        "case-count-check", "/nonexistent/before", "/nonexistent/after"],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1);
  });
});

describe("class-B proof refuses a vacuous test (INV-7)", () => {
  const FILE = "test/widget.test.mts";
  const vacuousTap = ["TAP version 13", "ok 1 - widget", "  ---", `  location: '${FILE}:3:1'`, "  ..."].join("\n");
  const provenTap = [
    "TAP version 13",
    `not ok 1 - widget case`,
    "  ---",
    `  location: '${FILE}:3:1'`,
    "  code: 'ERR_ASSERTION'",
    "  ...",
  ].join("\n");
  const crashTap = [
    "TAP version 13",
    `not ok 1 - ${FILE}`,
    "  ---",
    "  exitCode: 1",
    "  code: 'ERR_MODULE_NOT_FOUND'",
    "  ...",
  ].join("\n");

  test("zero ERR_ASSERTION for the class-B file is unproven", () => {
    const r = parseTapAssertionProof(vacuousTap, [FILE]);
    assert.equal(r.ok, false);
    assert.deepEqual(r.unproven, [FILE]);
  });

  test("a sibling with one ERR_ASSERTION is proven", () => {
    const r = parseTapAssertionProof(provenTap, [FILE]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.unproven, []);
  });

  test("a file-level crash at the merge-base is unproven", () => {
    const r = parseTapAssertionProof(crashTap, [FILE]);
    assert.equal(r.ok, false);
  });
});

describe("playbook step 9.4 class-B pins (INV-5, INV-6, INV-13; the mechanics are tested in qa-reviewer-commit.test.mts, #5712)", () => {
  const start = PLAYBOOK.indexOf("### 9.4 Reviewer commit");
  const step94 = PLAYBOOK.slice(start, PLAYBOOK.indexOf("\n### ", start + 10));

  test("the step is retitled to cover classes A and B", () => {
    assert.ok(/### 9\.4 Reviewer commit \(class A\) and class B/.test(step94));
  });

  test("the prose keeps separate A and B trailers, never a combined one, and no force push", () => {
    assert.ok(step94.includes("QA-Fix: A") && step94.includes("QA-Fix: B"));
    assert.ok(!/QA-Fix: A,? ?B|QA-Fix: AB/.test(step94), "never a combined trailer");
    assert.ok(!/--force|force-with-lease/.test(step94.replace(/never force-push/g, "")));
  });

  test("the playbook has no step 9.5: route owns the trailer inputs", () => {
    assert.ok(!PLAYBOOK.includes("### 9.5 "), "route owns the trailer inputs; the sidecar section is gone");
  });
});

