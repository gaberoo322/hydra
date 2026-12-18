/**
 * The cross-Target promotion planner (ADR-0048 D8, issue #6075): a canonical cue
 * that crossed its promotion threshold on two or more distinct Targets is
 * builder evidence. Pure: ledger rows and the retro seen-list in, a plan out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { PROMOTION_THRESHOLD } from "../src/pattern-memory/constants.ts";
import { canonicalizeCue, escalationThresholdForCue } from "../src/pattern-memory/cue-policy.ts";
import {
  MAX_PROMOTION_EXAMPLES,
  planCrossTargetPromotion,
  promoteSeenCue,
  promotionBody,
  promotionTitle,
  type LedgerRow,
} from "../src/pattern-memory/cross-target-promotion.ts";
import { frictionStoreName, parseFrictionStoreName } from "../src/pattern-memory/friction-pattern.ts";
import { FROM_TARGET_LABEL_PREFIX, fromTargetLabel } from "../src/board-labels.ts";

const NONE: ReadonlySet<string> = new Set();
const hit = (targetId: string, cue: string, count = PROMOTION_THRESHOLD): LedgerRow => ({ targetId, cue, count });

/** A cue that CUE_ALIAS_TABLE maps onto a different canonical cue. */
const ALIAS = "edit-tool-ghost-writes-to-main-checkout-not-worktree";

test("a cue at threshold on one Target yields no candidate", () => {
  const plan = planCrossTargetPromotion([hit("alpha", "solo-cue")], NONE);
  assert.deepEqual(plan.candidates, []);
});

test("a cue at threshold on two Targets yields exactly one candidate naming both", () => {
  const plan = planCrossTargetPromotion([hit("beta", "shared-cue"), hit("alpha", "shared-cue")], NONE);
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].cue, "shared-cue");
  assert.deepEqual(plan.candidates[0].targets.map((t) => t.targetId), ["alpha", "beta"]);
});

test("a second Target below the threshold does not qualify the cue", () => {
  const plan = planCrossTargetPromotion(
    [hit("alpha", "shared-cue"), hit("beta", "shared-cue", PROMOTION_THRESHOLD - 1)],
    NONE,
  );
  assert.deepEqual(plan.candidates, []);
});

test("a promote cue already on the seen-list is skipped as already-promoted", () => {
  const rows = [hit("alpha", "shared-cue"), hit("beta", "shared-cue")];
  const plan = planCrossTargetPromotion(rows, new Set([promoteSeenCue("shared-cue")]));
  assert.deepEqual(plan.candidates, []);
  assert.deepEqual(plan.skipped, [{ cue: "shared-cue", reason: "already-promoted" }]);
});

test("two cues aliased in the alias table count as one cue across Targets", () => {
  const canonical = canonicalizeCue(ALIAS);
  assert.notEqual(canonical, ALIAS, "fixture must be an alias");
  const plan = planCrossTargetPromotion([hit("alpha", ALIAS), hit("beta", canonical)], NONE);
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].cue, canonical);
});

test("counts for aliased spellings on one Target sum toward that Target's threshold", () => {
  const canonical = canonicalizeCue(ALIAS);
  const half = Math.ceil(PROMOTION_THRESHOLD / 2);
  const plan = planCrossTargetPromotion(
    [hit("alpha", ALIAS, half), hit("alpha", canonical, PROMOTION_THRESHOLD - half), hit("beta", canonical)],
    NONE,
  );
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].targets.find((t) => t.targetId === "alpha")?.count, PROMOTION_THRESHOLD);
});

test("a never-escalate cue (infinite threshold) never promotes however often it fires", () => {
  const cue = "no-agent-spawn-tool-run-inline";
  assert.equal(escalationThresholdForCue(cue, PROMOTION_THRESHOLD), Number.POSITIVE_INFINITY);
  const plan = planCrossTargetPromotion([hit("alpha", cue, 10_000), hit("beta", cue, 10_000)], NONE);
  assert.deepEqual(plan.candidates, []);
});

test("a raised-bar cue needs its own threshold, not the default, on every Target", () => {
  const cue = "acceptance-criterion-unmet";
  const bar = escalationThresholdForCue(cue, PROMOTION_THRESHOLD);
  assert.ok(bar > PROMOTION_THRESHOLD);
  assert.deepEqual(planCrossTargetPromotion([hit("alpha", cue, bar - 1), hit("beta", cue, bar)], NONE).candidates, []);
  assert.equal(planCrossTargetPromotion([hit("alpha", cue, bar), hit("beta", cue, bar)], NONE).candidates.length, 1);
});

test("candidates are sorted by canonical cue and the plan is order-independent", () => {
  const rows = [hit("beta", "zeta-cue"), hit("alpha", "alpha-cue"), hit("alpha", "zeta-cue"), hit("beta", "alpha-cue")];
  const plan = planCrossTargetPromotion(rows, NONE);
  assert.deepEqual(plan.candidates.map((c) => c.cue), ["alpha-cue", "zeta-cue"]);
  assert.deepEqual(planCrossTargetPromotion([...rows].reverse(), NONE), plan);
});

test("a retired Target's ledger rows still count as evidence", () => {
  // The planner takes no registry: every Target id present in the ledger counts.
  const plan = planCrossTargetPromotion([hit("alpha", "shared-cue"), hit("long-gone", "shared-cue")], NONE);
  assert.equal(plan.candidates.length, 1);
});

test("the promotion title is anchored on the canonical cue and names the Targets", () => {
  const [candidate] = planCrossTargetPromotion([hit("alpha", "shared-cue"), hit("beta", "shared-cue")], NONE).candidates;
  assert.equal(promotionTitle(candidate), "promote(cross-target): shared-cue on alpha, beta");
});

test("the promotion body cites each Target's id, repo and count, capping examples per Target", () => {
  const [candidate] = planCrossTargetPromotion([hit("alpha", "shared-cue"), hit("beta", "shared-cue")], NONE).candidates;
  const many = Array.from({ length: MAX_PROMOTION_EXAMPLES + 2 }, (_, i) => `line-${i}`);
  const body = promotionBody(candidate, {
    repoOf: (id) => (id === "alpha" ? "acme/alpha" : null),
    examplesOf: () => many,
  });
  assert.ok(body.includes("### alpha (acme/alpha)"));
  assert.ok(body.includes("### beta\n"));
  assert.ok(body.includes(`Hit count: ${PROMOTION_THRESHOLD}`));
  assert.equal(body.split("- Example: line-0").length - 1, 2, "the first example is cited once per Target");
  assert.ok(!body.includes(`line-${MAX_PROMOTION_EXAMPLES}`));
});

test("the from-target label is one prefix plus the Target id", () => {
  assert.equal(fromTargetLabel("alpha"), `${FROM_TARGET_LABEL_PREFIX}alpha`);
});

test("a friction store name round-trips through its one grammar", () => {
  assert.equal(frictionStoreName("hydra-dev"), "hydra-dev");
  assert.equal(frictionStoreName("hydra-target-build", "alpha"), "hydra-target-build@alpha");
  assert.deepEqual(parseFrictionStoreName("hydra-target-build@alpha"), { skill: "hydra-target-build", targetId: "alpha" });
  assert.deepEqual(parseFrictionStoreName("hydra-dev"), { skill: "hydra-dev", targetId: null });
});
