/**
 * Review-findings retro policy (issue #5271, R2): due derivation, ladder,
 * caps, PR path allowlist, prune, cue grammar, the Redis-only route and the
 * Turn Snapshot fold. Pure + injected deps: no Redis, no gh.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  armSlug,
  deriveReviewRetroDue,
  hotSpotSlug,
  isReviewPrDiffAllowed,
  planReviewEmit,
  pruneCandidates,
  reviewCue,
  slugify,
  REVIEW_RETRIP_MIN_DAYS,
} from "../src/qa/review-retro.ts";
import type { ReviewFindingArm } from "../src/qa/review-findings-extract.ts";
import { KEBAB_CUE, REVIEW_CUE, parseArgs } from "../src/retro-inputs.ts";
import { computeReviewRetro } from "../src/api/review-retro.ts";
import { foldReviewRetroDue } from "../src/autopilot/turn-snapshot/afk-frontier.ts";
import type { RetroSeenEntry } from "../src/redis/retro-seen.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-03T00:00:00Z");

const ruleArm = (key: string): ReviewFindingArm => ({ arm: "rule-cross-pr", key, prs: [1, 2, 3] });
const entry = (cue: string, ref: string | null, ageDays: number): RetroSeenEntry => ({
  cue,
  decision: "issue",
  runId: "r1",
  ref,
  at: new Date(NOW - ageDays * DAY).toISOString(),
});
const seenOf = (...es: RetroSeenEntry[]): Record<string, RetroSeenEntry> =>
  Object.fromEntries(es.map((e) => [e.cue, e]));
const isoAgo = (ageDays: number): string => new Date(NOW - ageDays * DAY).toISOString();
const rowAt = (pr: number, rule: string | null, ageDays = 1) => ({
  kind: "finding",
  pr,
  round: 1,
  sha: "s",
  at: isoAgo(ageDays),
  source: "route",
  severity: "medium",
  axis: "standards",
  location: "src/x.ts:1",
  file: "src/x.ts",
  rule,
  finding: `${rule} problem`,
  reviewers: [],
});
/** Three distinct PRs citing `rule`, all `ageDays` old: enough to trip the extractor. */
const rowsFor = (rule: string, ageDays = 1) => [1, 2, 3].map((pr) => rowAt(pr, rule, ageDays));
const evidence = (...rules: string[]) => ({ rows: rules.flatMap((r) => rowsFor(r)), now: NOW });
/** Each ref closed `ageDays` ago. */
const closed = (ageDays: number, ...refs: string[]): Record<string, string> =>
  Object.fromEntries(refs.map((r) => [r, isoAgo(ageDays)]));

describe("review cue grammar and slugs", () => {
  test("REVIEW_CUE accepts review cues and KEBAB_CUE stays colon-free", () => {
    assert.ok(REVIEW_CUE.test("review:check:rule-cross-pr-std-x"));
    assert.ok(REVIEW_CUE.test("review:mechanical:cohort-trip-2026-11-03"));
    assert.ok(!REVIEW_CUE.test("review:bogus:x"));
    assert.ok(!REVIEW_CUE.test("review:check:Bad_Slug"));
    assert.ok(!KEBAB_CUE.test("review:check:x"));
  });

  test("slugify lowercases, collapses runs and trims", () => {
    assert.equal(slugify("STD-DESIGN-X"), "std-design-x");
    assert.equal(slugify("src/a/b.ts"), "src-a-b-ts");
    assert.equal(slugify("--A  B--"), "a-b");
  });

  test("armSlug is pure and deterministic per arm", () => {
    assert.equal(armSlug(ruleArm("STD-A")), "rule-cross-pr-std-a");
    assert.equal(armSlug({ arm: "file-cross-pr", key: "src/x.ts", prs: [] }), "file-cross-pr-src-x-ts");
    assert.equal(armSlug({ arm: "rule-same-pr-rounds", key: "STD-A", pr: 1, rounds: [1] }), "rule-same-pr-rounds-std-a");
    assert.equal(armSlug({ arm: "file-same-pr-rounds", key: "a.ts", pr: 1, rounds: [1] }), "file-same-pr-rounds-a-ts");
    assert.equal(armSlug({ arm: "pair-miss", prs: [1], count: 1 }), "pair-miss");
    assert.equal(armSlug({ arm: "detector-gap", key: "Gap_Class", prs: [] }), "detector-gap-gap-class");
    assert.equal(hotSpotSlug("src/x.ts"), "hot-spot-src-x-ts");
    assert.ok(REVIEW_CUE.test(reviewCue("fence", armSlug(ruleArm("STD-A")))));
  });

  test("parseArgs --review sets review only when present", () => {
    assert.deepEqual(parseArgs(""), { apply: false });
    assert.deepEqual(parseArgs("--apply --review"), { apply: true, review: true });
    assert.deepEqual(parseArgs("abc --review"), { apply: false, runId: "abc", review: true });
  });
});

describe("deriveReviewRetroDue", () => {
  test("unseen slug is due at the check rung", () => {
    const r = deriveReviewRetroDue([ruleArm("STD-A")], {}, NOW, []);
    assert.equal(r.due, true);
    assert.equal(r.candidates[0]?.nextRung, "check");
  });

  test("no arms is not due", () => {
    assert.deepEqual(deriveReviewRetroDue([], {}, NOW, []), { due: false, candidates: [] });
  });

  test("a fresh emit is not due; an old one is due one rung up", () => {
    const cue = reviewCue("check", "rule-cross-pr-std-a");
    const rows = rowsFor("STD-A");
    assert.equal(deriveReviewRetroDue([ruleArm("STD-A")], seenOf(entry(cue, "1", 1)), NOW, rows).due, false);
    const old = deriveReviewRetroDue([ruleArm("STD-A")], seenOf(entry(cue, "1", REVIEW_RETRIP_MIN_DAYS)), NOW, rows);
    assert.equal(old.due, true);
    assert.equal(old.candidates[0]?.nextRung, "standard");
  });

  test("fence is terminal even when old", () => {
    const cue = reviewCue("fence", "rule-cross-pr-std-a");
    assert.equal(deriveReviewRetroDue([ruleArm("STD-A")], seenOf(entry(cue, "1", 90)), NOW, rowsFor("STD-A")).due, false);
  });

  test("an aged emit is not due when the arm has not re-fired on rows newer than the seen entry", () => {
    const seen = seenOf(entry(reviewCue("check", "rule-cross-pr-std-a"), "1", 10));
    const arms = [ruleArm("STD-A")];
    assert.equal(deriveReviewRetroDue(arms, seen, NOW, rowsFor("STD-A", 12)).due, false);
    // The cut is strict, and two newer PRs are below the extractor's own threshold.
    assert.equal(deriveReviewRetroDue(arms, seen, NOW, rowsFor("STD-A", 10)).due, false);
    const twoNewer = [rowAt(1, "STD-A", 1), rowAt(2, "STD-A", 1), rowAt(3, "STD-A", 12)];
    assert.equal(deriveReviewRetroDue(arms, seen, NOW, twoNewer).due, false);
    assert.equal(deriveReviewRetroDue(arms, seen, NOW, rowsFor("STD-A", 9)).due, true);
  });
});

describe("planReviewEmit ladder and caps", () => {
  test("first emit is a check-rung issue", () => {
    const p = planReviewEmit([ruleArm("STD-A")], {}, {}, evidence());
    assert.equal(p.issues[0]?.cue, "review:check:rule-cross-pr-std-a");
    assert.equal(p.pr, null);
  });

  test("an open prior emit emits nothing (prior-emit-open)", () => {
    const cue = reviewCue("check", "rule-cross-pr-std-a");
    const p = planReviewEmit([ruleArm("STD-A")], seenOf(entry(cue, "7", 30)), {}, evidence("STD-A"));
    assert.deepEqual(p.skipped, [{ slug: "rule-cross-pr-std-a", reason: "prior-emit-open" }]);
    assert.equal(p.issues.length + (p.pr ? 1 : 0), 0);
  });

  test("an open prior emit is rechecked and, once re-stamped, is not due on consecutive days", () => {
    const cue = reviewCue("check", "rule-cross-pr-std-a");
    const arms = [ruleArm("STD-A")];
    const old = entry(cue, "7", 10);
    assert.equal(deriveReviewRetroDue(arms, seenOf(old), NOW, rowsFor("STD-A")).due, true);
    const p = planReviewEmit(arms, seenOf(old), {}, evidence("STD-A"));
    assert.equal(p.recheck.length, 1);
    const bumped = { ...p.recheck[0]!.entry, at: new Date(NOW).toISOString() };
    const later = rowsFor("STD-A", -1); // recorded a day after the re-stamp
    assert.equal(deriveReviewRetroDue(arms, seenOf(bumped), NOW + DAY, later).due, false);
    assert.equal(deriveReviewRetroDue(arms, seenOf(bumped), NOW + REVIEW_RETRIP_MIN_DAYS * DAY, later).due, true);
  });

  test("sibling: a closed prior emit and a first emit have no recheck", () => {
    const cue = reviewCue("check", "rule-cross-pr-std-a");
    const climbed = planReviewEmit([ruleArm("STD-A")], seenOf(entry(cue, "7", 30)), closed(20, "7"), evidence("STD-A"));
    assert.deepEqual(climbed.recheck, []);
    assert.deepEqual(planReviewEmit([ruleArm("STD-A")], {}, {}, evidence()).recheck, []);
  });

  test("a closed prior emit with post-close findings re-trips exactly one rung up", () => {
    const check = reviewCue("check", "rule-cross-pr-std-a");
    const p = planReviewEmit([ruleArm("STD-A")], seenOf(entry(check, "7", 30)), closed(20, "7"), evidence("STD-A"));
    assert.equal(p.pr?.rung, "standard");
    const std = reviewCue("standard", "rule-cross-pr-std-a");
    const seen2 = seenOf(entry(check, "7", 60), entry(std, "8", 30));
    const p2 = planReviewEmit([ruleArm("STD-A")], seen2, { ...closed(50, "7"), ...closed(20, "8") }, evidence("STD-A"));
    assert.equal(p2.pr?.rung, "fence");
  });

  test("fence is ladder-exhausted", () => {
    const fence = reviewCue("fence", "rule-cross-pr-std-a");
    const p = planReviewEmit([ruleArm("STD-A")], seenOf(entry(fence, "9", 30)), closed(20, "9"), evidence("STD-A"));
    assert.equal(p.skipped[0]?.reason, "ladder-exhausted");
  });

  test("caps: 2 issues and 1 PR, overflow is named", () => {
    const arms = [ruleArm("A"), ruleArm("B"), ruleArm("C")];
    const p = planReviewEmit(arms, {}, {}, evidence());
    assert.equal(p.issues.length, 2);
    assert.deepEqual(p.skipped, [{ slug: "rule-cross-pr-c", reason: "review-issue-cap-reached" }]);

    const seen = seenOf(
      entry(reviewCue("check", "rule-cross-pr-d"), "1", 30),
      entry(reviewCue("check", "rule-cross-pr-e"), "2", 30),
    );
    const q = planReviewEmit([ruleArm("D"), ruleArm("E")], seen, closed(20, "1", "2"), evidence("D", "E"));
    assert.equal(q.pr?.slug, "rule-cross-pr-d");
    assert.deepEqual(q.skipped, [{ slug: "rule-cross-pr-e", reason: "review-pr-cap-reached" }]);
  });
});

describe("planReviewEmit post-close evidence gate", () => {
  const slug = "rule-cross-pr-std-a";
  const prior = entry(reviewCue("check", slug), "#7", 30);

  test("a closed check emit whose rows all predate the close emits no PR and rechecks", () => {
    const p = planReviewEmit([ruleArm("STD-A")], seenOf(prior), closed(5, "#7"), {
      rows: rowsFor("STD-A", 6),
      now: NOW,
    });
    assert.equal(p.pr, null);
    assert.deepEqual(p.issues, []);
    assert.deepEqual(p.skipped, [{ slug, reason: "no-post-close-evidence" }]);
    assert.deepEqual(p.recheck, [{ slug, entry: prior }]);
  });

  test("the climbed item cites only the post-close PRs", () => {
    const rows = [...rowsFor("STD-A", 6), ...[11, 12, 13].map((pr) => rowAt(pr, "STD-A", 2))];
    const full: ReviewFindingArm = { arm: "rule-cross-pr", key: "STD-A", prs: [1, 2, 3, 11, 12, 13] };
    const p = planReviewEmit([full], seenOf(prior), closed(5, "#7"), { rows, now: NOW });
    assert.equal(p.pr?.rung, "standard");
    assert.deepEqual(p.pr?.arm, { arm: "rule-cross-pr", key: "STD-A", prs: [11, 12, 13] });
    assert.deepEqual(p.recheck, []);
  });

  test("the cut is the highest rung's close time, strictly after", () => {
    const std = entry(reviewCue("standard", slug), "8", 20);
    const closedAt = { ...closed(25, "#7"), ...closed(5, "8") };
    for (const age of [10, 5]) {
      const p = planReviewEmit([ruleArm("STD-A")], seenOf(prior, std), closedAt, { rows: rowsFor("STD-A", age), now: NOW });
      assert.deepEqual(p.skipped, [{ slug, reason: "no-post-close-evidence" }]);
    }
  });

  test("a same-PR-rounds rule arm climbs on three post-close rounds", () => {
    const arm: ReviewFindingArm = { arm: "rule-same-pr-rounds", key: "STD-A", pr: 4, rounds: [1, 2, 3] };
    const cue = reviewCue("check", "rule-same-pr-rounds-std-a");
    const rows = [1, 2, 3].map((round) => ({ ...rowAt(4, "STD-A", 2), round }));
    const p = planReviewEmit([arm], seenOf(entry(cue, "7", 30)), closed(5, "7"), { rows, now: NOW });
    assert.equal(p.pr?.rung, "standard");
  });

  test("a ref with a missing or unparseable close time counts as an open prior emit", () => {
    const bad: Array<Record<string, string>> = [{}, { "7": isoAgo(5) }, { "#7": "soon" }, { "#7": null as unknown as string }];
    for (const closedAt of bad) {
      const p = planReviewEmit([ruleArm("STD-A")], seenOf(prior), closedAt, evidence("STD-A"));
      assert.deepEqual(p.skipped, [{ slug, reason: "prior-emit-open" }]);
      assert.equal(p.recheck.length, 1);
    }
  });

  test("malformed rows are never post-close evidence and never throw", () => {
    const rows = [null, 7, "x", {}, ...rowsFor("STD-A").map((r) => ({ ...r, at: "not a date" }))];
    const p = planReviewEmit([ruleArm("STD-A")], seenOf(prior), closed(5, "#7"), { rows, now: NOW });
    assert.deepEqual(p.skipped, [{ slug, reason: "no-post-close-evidence" }]);
    assert.equal(deriveReviewRetroDue([ruleArm("STD-A")], seenOf(prior), NOW, rows).due, false);
    assert.equal(deriveReviewRetroDue([ruleArm("STD-A")], seenOf({ ...prior, at: "?" }), NOW, rows).due, false);
  });

  test("a non-rule arm tops out at check: ladder-exhausted and never due again", () => {
    const arms: ReviewFindingArm[] = [
      { arm: "file-cross-pr", key: "src/x.ts", prs: [1, 2, 3] },
      { arm: "file-same-pr-rounds", key: "src/x.ts", pr: 1, rounds: [1, 2, 3] },
      { arm: "pair-miss", prs: [1], count: 1 },
      { arm: "detector-gap", key: "gap", prs: [1, 2] },
    ];
    const rows = [
      ...[1, 2, 3].map((round) => ({ ...rowAt(1, null), round })),
      ...rowsFor("STD-A"),
      ...[1, 2].map((pr) => ({ ...rowAt(pr, null), kind: "pair-miss" })),
      ...[1, 2].map((pr) => ({ ...rowAt(pr, null), kind: "detector-gap", gapClass: "gap" })),
    ];
    for (const arm of arms) {
      const seen = seenOf(entry(reviewCue("check", armSlug(arm)), "7", 30));
      for (const closedAt of [closed(20, "7"), {}]) {
        const p = planReviewEmit([arm], seen, closedAt, { rows, now: NOW });
        assert.deepEqual(p.skipped, [{ slug: armSlug(arm), reason: "ladder-exhausted" }], arm.arm);
        assert.deepEqual(p.recheck, []);
        assert.equal(p.pr, null);
      }
      assert.deepEqual(deriveReviewRetroDue([arm], seen, NOW, rows).candidates, [], arm.arm);
      assert.equal(planReviewEmit([arm], {}, {}, { rows, now: NOW }).issues[0]?.rung, "check");
    }
  });
});

describe("isReviewPrDiffAllowed and pruneCandidates", () => {
  test("only CODING_STANDARDS.md and CLAUDE.md are allowed", () => {
    assert.equal(isReviewPrDiffAllowed(["CODING_STANDARDS.md"]), true);
    assert.equal(isReviewPrDiffAllowed(["CLAUDE.md", "CODING_STANDARDS.md"]), true);
    assert.equal(isReviewPrDiffAllowed([]), false);
    assert.equal(isReviewPrDiffAllowed(["CLAUDE.md", "docs/operator-playbooks/hydra-qa.md"]), false);
    assert.equal(isReviewPrDiffAllowed(["src/qa/fold.ts"]), false);
  });

  test("pruneCandidates returns uncited reviewer rules within the 90-day window", () => {
    const rows = [
      { kind: "finding", rule: "STD-A", at: new Date(NOW - DAY).toISOString() },
      { kind: "finding", rule: "STD-B", at: new Date(NOW - 100 * DAY).toISOString() },
      { kind: "pair-miss", rule: "STD-C", at: new Date(NOW).toISOString() },
    ];
    assert.deepEqual(pruneCandidates(["STD-A", "STD-B", "STD-C", "STD-B"], rows, NOW), ["STD-B", "STD-C"]);
  });
});

describe("the Redis-only route and the Turn Snapshot fold", () => {
  test("computeReviewRetro derives due from rows and seen only", async () => {
    const rows = [1, 2, 3].map((pr) => rowAt(pr, "STD-A"));
    const snap = await computeReviewRetro({ readRows: async () => rows, readSeen: async () => ({}), now: () => NOW });
    assert.equal(snap.due, true);
    assert.ok(snap.arms.some((a) => a.arm === "rule-cross-pr"));
    assert.ok(Array.isArray(snap.hotSpots) && Array.isArray(snap.warnings));
    const quiet = await computeReviewRetro({ readRows: async () => [], readSeen: async () => ({}), now: () => NOW });
    assert.equal(quiet.due, false);
  });

  test("computeReviewRetro gates a seen slug on rows newer than its entry", async () => {
    const seen = seenOf(entry(reviewCue("check", "rule-cross-pr-std-a"), "1", 10));
    const slugs = async (ageDays: number) => {
      const readRows = async () => rowsFor("STD-A", ageDays);
      const snap = await computeReviewRetro({ readRows, readSeen: async () => seen, now: () => NOW });
      return snap.candidates.map((c) => c.slug);
    };
    assert.ok(!(await slugs(12)).includes("rule-cross-pr-std-a"));
    assert.ok((await slugs(2)).includes("rule-cross-pr-std-a"));
  });

  test("foldReviewRetroDue is fail-closed", () => {
    assert.equal(foldReviewRetroDue(JSON.stringify({ due: true })), true);
    assert.equal(foldReviewRetroDue(JSON.stringify({ due: false })), false);
    assert.equal(foldReviewRetroDue(JSON.stringify({ due: "true" })), false);
    assert.equal(foldReviewRetroDue("not json"), false);
    assert.equal(foldReviewRetroDue(null), false);
  });
});
