import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideReviewerFanout, maxDoor, selectReviewDepth } from "../src/qa/fanout.ts";
import type { OneWayDoorResult } from "../src/qa/one-way-door.ts";

type Door = OneWayDoorResult["door"];
const CODE = ["src/foo.ts"];
const DOCS = ["docs/x.md"];
const TIERS = [1, 2, 3, 4, null] as const;
const DOORS: (Door | null)[] = ["two-way", "one-way", "unknown", null];

describe("selectReviewDepth matrix", () => {
  for (const tier of TIERS) {
    for (const door of DOORS) {
      it(`code T${tier} door ${door}`, () => {
        const { mode } = selectReviewDepth({ tier, shape: "code", door });
        assert.notEqual(mode, "single");
        if (tier === null || tier >= 4) assert.equal(mode, "adversarial");
        else if (door === "one-way" || door === "unknown") assert.equal(mode, "adversarial");
        else if (door === "two-way") assert.equal(mode, "standard");
        else assert.equal(mode, tier >= 3 ? "adversarial" : "standard");
      });
      it(`non-code T${tier} door ${door}`, () => {
        const { mode } = selectReviewDepth({ tier, shape: "docs-only", door });
        if (tier === null || tier >= 4 || door === "one-way" || door === "unknown") {
          assert.equal(mode, "adversarial");
        } else {
          assert.equal(mode, "single");
        }
      });
    }
  }
});

describe("decideReviewerFanout reversibility", () => {
  it("legacy 2-arg call has no reversibility key and unchanged mode", () => {
    const d = decideReviewerFanout(3, CODE);
    assert.equal(d.mode, "adversarial");
    assert.equal("reversibility" in d, false);
    assert.match(d.reason, /\(issue #4733\)\.$/);
  });
  it("T3 two-way code stays adversarial: the axis never reduces depth", () => {
    const d = decideReviewerFanout(3, CODE, { door: "two-way" });
    assert.equal(d.mode, "adversarial");
    assert.equal(d.reviewers.length, 4);
    assert.equal(d.reversibility?.selectedMode, "standard");
    assert.equal(d.reversibility?.escalated, false);
  });
  it("escalation is ungated, even under off", () => {
    const d = decideReviewerFanout(2, CODE, { door: "one-way" });
    assert.equal(d.mode, "adversarial");
    assert.equal(d.reversibility?.escalated, true);
    assert.equal(decideReviewerFanout(1, DOCS, { door: "unknown" }).mode, "adversarial");
  });
  it("T4 and unknown tier never lowered", () => {
    assert.equal(decideReviewerFanout(4, CODE, { door: "two-way" }).mode, "adversarial");
    assert.equal(decideReviewerFanout(null, CODE, { door: "two-way" }).mode, "adversarial");
  });
  it("door null matches legacy even under on", () => {
    for (const t of [1, 2, 3]) {
      assert.equal(
        decideReviewerFanout(t, CODE, { door: null }).mode,
        decideReviewerFanout(t, CODE).mode,
      );
    }
  });
  it("reason names the door and no retired switch", () => {
    const d = decideReviewerFanout(3, CODE, { door: "two-way" });
    assert.match(d.reason, /door `two-way` \(issue/);
    assert.doesNotMatch(d.reason, /two-way-pair|pair would run/);
    assert.match(d.reason, /#5263/);
  });
});

describe("decideReviewerFanout reason text", () => {
  it("escalated non-code PR does not reuse the legacy single-reviewer rationale", () => {
    const d = decideReviewerFanout(2, DOCS, { door: "one-way" });
    assert.equal(d.mode, "adversarial");
    assert.match(d.reason, /one-way depth/);
    assert.doesNotMatch(d.reason, /one reviewer is sized/);
  });
  it("unchanged live mode keeps the legacy rationale (sibling shape)", () => {
    const d = decideReviewerFanout(3, CODE, { door: "two-way" });
    assert.match(d.reason, /the diff touches code, so the tier sets the depth/);
    const n = decideReviewerFanout(2, DOCS, { door: "two-way" });
    assert.match(n.reason, /one reviewer is sized/);
  });
});

describe("fanout purity", () => {
  it("selector is pure: repeated calls are deep-equal and inputs are not mutated", () => {
    const paths = Object.freeze([...CODE]);
    const rev = Object.freeze({ door: "two-way" as const });
    const a = decideReviewerFanout(3, paths, rev);
    const b = decideReviewerFanout(3, paths, rev);
    assert.deepEqual(a, b);
    assert.deepEqual(rev, { door: "two-way" });
  });
});

describe("maxDoor", () => {
  it("ranks one-way > unknown > two-way > null", () => {
    assert.equal(maxDoor("two-way", "one-way", null), "one-way");
    assert.equal(maxDoor("two-way", "unknown"), "unknown");
    assert.equal(maxDoor(null, "two-way", undefined), "two-way");
    assert.equal(maxDoor(null, undefined), null);
    assert.equal(maxDoor(), null);
  });
});
