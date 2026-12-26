import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import {
  resolveRolloutSwitches,
  resolveReviewerCommitsStageFromTexts,
  loadRolloutSwitches,
  REVIEWER_COMMITS_VALUES,
} from "../src/qa/rollout-switches.ts";

describe("qa rollout switch", () => {
  it("the reviewer-commits stages are exactly off, A, A+B", () => {
    assert.deepEqual([...REVIEWER_COMMITS_VALUES], ["off", "A", "A+B"]);
  });

  it("missing config, key, or malformed value resolve off", () => {
    assert.equal(resolveRolloutSwitches(undefined)["reviewer-commits"], "off");
    assert.equal(resolveRolloutSwitches({})["reviewer-commits"], "off");
    for (const bad of ["a", "A+b", "on", "shadow", 1, null, ["A"]]) {
      assert.equal(resolveRolloutSwitches({ "reviewer-commits": bad })["reviewer-commits"], "off");
    }
    assert.equal(resolveRolloutSwitches([])["reviewer-commits"], "off");
    assert.equal(resolveRolloutSwitches("x")["reviewer-commits"], "off");
  });

  it("valid values pass through and unknown keys are reported but ignored", () => {
    for (const v of ["off", "A", "A+B"] as const) {
      assert.equal(resolveRolloutSwitches({ "reviewer-commits": v })["reviewer-commits"], v);
    }
    const r = resolveRolloutSwitches({ "reviewer-commits": "A+B", extra: 1 });
    assert.equal(r["reviewer-commits"], "A+B");
    assert.ok(r.reasons.includes("key-unknown:extra"));
  });

  it("a retired two-way-pair key is ignored, never read as a switch", () => {
    const r = resolveRolloutSwitches({ "two-way-pair": "on", "reviewer-commits": "A" });
    assert.equal(r["reviewer-commits"], "A");
    assert.ok(r.reasons.includes("key-unknown:two-way-pair"));
    assert.equal("two-way-pair" in r, false);
  });

  it("reasons name the fallback code", () => {
    assert.deepEqual(resolveRolloutSwitches(undefined).reasons, ["config-missing", ]);
    assert.ok(resolveRolloutSwitches("x").reasons.includes("config-malformed"));
    assert.ok(resolveRolloutSwitches({}).reasons.includes("key-missing:reviewer-commits"));
    assert.ok(resolveRolloutSwitches({ "reviewer-commits": "zz" }).reasons.includes("value-malformed:reviewer-commits"));
  });

  it("loader: reads the config and handles errors", async () => {
    const mk = (conf: string | Error) => async () => {
      if (conf instanceof Error) throw conf;
      return conf;
    };
    const enoent = Object.assign(new Error("nf"), { code: "ENOENT" });
    const on = await loadRolloutSwitches("/r", { readFile: mk(JSON.stringify({ "reviewer-commits": "A+B" })) });
    assert.equal(on["reviewer-commits"], "A+B");
    const missing = await loadRolloutSwitches("/r", { readFile: mk(enoent) });
    assert.equal(missing["reviewer-commits"], "off");
    assert.ok(missing.reasons.includes("config-missing"));
    const origErr = console.error;
    console.error = () => {};
    try {
      const bad = await loadRolloutSwitches("/r", { readFile: mk(new Error("EACCES")) });
      assert.equal(bad["reviewer-commits"], "off");
      assert.ok(bad.reasons.includes("config-read-failed"));
      assert.ok(!bad.reasons.includes("config-missing"));
      const junk = await loadRolloutSwitches("/r", { readFile: mk("{oops") });
      assert.equal(junk["reviewer-commits"], "off");
      assert.ok(junk.reasons.includes("config-malformed"));
    } finally {
      console.error = origErr;
    }
  });

  it("the committed config resolves every switch off with no reasons", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const r = await loadRolloutSwitches(root);
    assert.deepEqual(r, { "reviewer-commits": "off", "pre-pr-review": "off", reasons: [] });
  });
});

describe("resolveReviewerCommitsStageFromTexts (shared fixed-point reader)", () => {
  it("resolves the configured stage", () => {
    assert.equal(resolveReviewerCommitsStageFromTexts(JSON.stringify({ "reviewer-commits": "A" })), "A");
  });
  it("resolves off for missing or malformed config", () => {
    assert.equal(resolveReviewerCommitsStageFromTexts(undefined), "off");
    assert.equal(resolveReviewerCommitsStageFromTexts("{not json"), "off");
    assert.equal(resolveReviewerCommitsStageFromTexts(JSON.stringify({ "reviewer-commits": "on" })), "off");
  });
});
