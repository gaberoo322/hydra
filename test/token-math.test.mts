/**
 * Test home for the pure functions of `src/cost/token-math.ts` (issue #4785,
 * epic #4780 — the test-topology split of ADR-0042 Decision 8): parseUsageLine,
 * modelToFamily, cacheHitRatio, projectResetWindow, parseObservedResetMs, and
 * parseSessionLimitReset, so the suites live inside token-math.ts's mutation
 * related-test set (#4504 cap of 8, basename rank) instead of the tracker's.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  cacheHitRatio,
  modelToFamily,
  CREDITS_EXHAUSTED_BLOCK_MS,
  isModelExhaustionNotice,
  isModelScopedExhaustionKind,
  parseExhaustionBlock,
  parseObservedResetMs,
  parseSessionLimitReset,
  parseUsageLine,
  projectResetWindow,
} from "../src/cost/token-math.ts";
import type { TokenBreakdown } from "../src/cost/token-math.ts";
// Shared Cost-module test fixtures (issue #4784): every suite in this file —
// the resident #3825 set and the suites moved in #4785 — builds its inputs
// through the shared object-form `breakdown` / `assistantLine` helpers, so
// there is exactly one `breakdown` definition across the Cost test topology.
import { assistantLine, breakdown } from "./_helpers/cost-fixtures.mts";

// ---------------------------------------------------------------------------
// The unit suites below moved here VERBATIM from test/usage-tracker.test.mts
// (issue #4785): their subjects are the pure functions this file's module
// under test exports. They are top-level describes with their own hooks (the
// pure suites need none), so they never piggyback on another suite's
// lifecycle. Bodies are unchanged — only the nesting level was.
// ---------------------------------------------------------------------------

describe("parseUsageLine", () => {
  test("returns null on malformed JSON", () => {
    assert.equal(parseUsageLine("{not json"), null);
  });

  test("skips non-assistant lines without usage block", () => {
    const line = JSON.stringify({
      type: "user",
      timestamp: "2026-05-25T00:00:00Z",
      message: { role: "user" },
    });
    assert.equal(parseUsageLine(line), "skip");
  });

  test("skips lines without timestamp", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { usage: { input_tokens: 1 } },
    });
    assert.equal(parseUsageLine(line), "skip");
  });

  test("skips lines with all-zero token counts", () => {
    const line = assistantLine("2026-05-25T00:00:00Z", {});
    assert.equal(parseUsageLine(line), "skip");
  });

  test("parses standard usage block (input + output + cache reads + cache writes)", () => {
    const line = assistantLine("2026-05-25T12:00:00Z", {
      in: 100,
      out: 200,
      cacheRead: 300,
      cacheCreation: 400,
    });
    const result = parseUsageLine(line);
    assert.ok(result !== null && result !== "skip");
    assert.equal(result.tokens.input, 100);
    assert.equal(result.tokens.output, 200);
    assert.equal(result.tokens.cacheRead, 300);
    assert.equal(result.tokens.cacheCreation, 400);
    assert.equal(result.tokens.total, 1000);
    assert.equal(result.tsMs, Date.parse("2026-05-25T12:00:00Z"));
  });

  test("treats missing token fields as zero (not NaN)", () => {
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-05-25T12:00:00Z",
      message: { usage: { output_tokens: 50 } },
    });
    const result = parseUsageLine(line);
    assert.ok(result !== null && result !== "skip");
    assert.equal(result.tokens.input, 0);
    assert.equal(result.tokens.output, 50);
    assert.equal(result.tokens.total, 50);
  });

  test("surfaces the model string when present", () => {
    const line = assistantLine("2026-05-25T12:00:00Z", { in: 10 }, "claude-opus-4-7");
    const result = parseUsageLine(line);
    assert.ok(result !== null && result !== "skip");
    assert.equal(result.model, "claude-opus-4-7");
  });

  test("model defaults to empty string when absent", () => {
    const line = assistantLine("2026-05-25T12:00:00Z", { in: 10 });
    const result = parseUsageLine(line);
    assert.ok(result !== null && result !== "skip");
    assert.equal(result.model, "");
  });
});

describe("modelToFamily", () => {
  test("maps observed opus/sonnet/haiku strings by prefix", () => {
    assert.equal(modelToFamily("claude-opus-4-6"), "opus");
    assert.equal(modelToFamily("claude-opus-4-7"), "opus");
    assert.equal(modelToFamily("claude-sonnet-4-6"), "sonnet");
    assert.equal(modelToFamily("claude-haiku-4-5"), "haiku");
  });

  test("maps claude-fable strings into the opus (frontier) family", () => {
    assert.equal(modelToFamily("claude-fable-5"), "opus");
    assert.equal(modelToFamily("claude-fable-5[1m]"), "opus");
  });

  test("is case-insensitive on the prefix", () => {
    assert.equal(modelToFamily("Claude-Opus-4-7"), "opus");
  });

  test("falls back to unknown for non-claude / synthetic / missing strings", () => {
    assert.equal(modelToFamily("<synthetic>"), "unknown");
    assert.equal(modelToFamily("gpt-5.5"), "unknown");
    assert.equal(modelToFamily(""), "unknown");
    assert.equal(modelToFamily(null), "unknown");
    assert.equal(modelToFamily(undefined), "unknown");
  });
});

describe("cacheHitRatio", () => {
  // Formula: cacheRead / (cacheRead + cacheCreation + input).
  // Output tokens are NEVER in the denominator.

  test("all-cache-read → ratio = 1", () => {
    // Pure cache reads with no creation and no fresh input: every
    // cache-eligible token was a hit.
    const ratio = cacheHitRatio(breakdown({ cacheRead: 1000, output: 500 }));
    assert.equal(ratio, 1);
  });

  test("all-uncached-input → ratio = 0", () => {
    const ratio = cacheHitRatio(breakdown({ input: 1000, output: 500 }));
    assert.equal(ratio, 0);
  });

  test("mixed-realistic case → cacheRead / (cacheRead + cacheCreation + input)", () => {
    // 800 read, 100 created, 100 fresh input, 1000 output (excluded).
    // 800 / (800 + 100 + 100) = 0.8
    const ratio = cacheHitRatio(
      breakdown({ cacheRead: 800, cacheCreation: 100, input: 100, output: 1000 }),
    );
    assert.equal(ratio, 0.8);
  });

  test("zero-total → ratio = 0 (no division by zero)", () => {
    const ratio = cacheHitRatio(breakdown({}));
    assert.equal(ratio, 0);
    assert.ok(Number.isFinite(ratio));
  });

  test("output tokens are NOT in the denominator", () => {
    // Same input/cacheRead, wildly different output: ratio must not move.
    const a = cacheHitRatio(breakdown({ cacheRead: 50, input: 50, output: 0 }));
    const b = cacheHitRatio(breakdown({ cacheRead: 50, input: 50, output: 1_000_000 }));
    assert.equal(a, 0.5);
    assert.equal(b, 0.5);
  });

  test("cacheCreation IS in the denominator (cache-warming cost counted)", () => {
    // 100 read vs 100 created, no input → 100 / 200 = 0.5, not 1.
    const ratio = cacheHitRatio(breakdown({ cacheRead: 100, cacheCreation: 100 }));
    assert.equal(ratio, 0.5);
  });

  test("ratio is always within the closed interval [0, 1]", () => {
    const cases: TokenBreakdown[] = [
      breakdown({}),
      breakdown({ cacheRead: 1 }),
      breakdown({ input: 1 }),
      breakdown({ cacheRead: 3, cacheCreation: 7, input: 13, output: 999 }),
    ];
    for (const c of cases) {
      const r = cacheHitRatio(c);
      assert.ok(r >= 0 && r <= 1, `ratio ${r} out of [0,1] for ${JSON.stringify(c)}`);
    }
  });
});

describe("projectResetWindow", () => {
  const D7 = 7 * 86_400_000;

  test("now exactly on the anchor: current=anchor, next=anchor+7d", () => {
    const anchor = Date.parse("2026-06-01T00:00:00Z");
    const w = projectResetWindow(anchor, anchor);
    assert.equal(w.currentMs, anchor);
    assert.equal(w.nextMs, anchor + D7);
  });

  test("now mid-window: snaps back to the most recent boundary", () => {
    const anchor = Date.parse("2026-06-01T00:00:00Z");
    const now = anchor + 3 * 86_400_000; // 3 days in
    const w = projectResetWindow(anchor, now);
    assert.equal(w.currentMs, anchor);
    assert.equal(w.nextMs, anchor + D7);
  });

  test("projects forward across MULTIPLE 7d periods", () => {
    const anchor = Date.parse("2026-06-01T00:00:00Z");
    // ~23 days later → 3 full weeks elapsed (k=3).
    const now = anchor + 23 * 86_400_000;
    const w = projectResetWindow(anchor, now);
    assert.equal(w.currentMs, anchor + 3 * D7);
    assert.equal(w.nextMs, anchor + 4 * D7);
    assert.ok(w.currentMs <= now && now < w.nextMs);
  });

  test("anchor in the FUTURE: k is negative, current is still <= now", () => {
    const anchor = Date.parse("2026-06-15T00:00:00Z");
    const now = Date.parse("2026-06-01T00:00:00Z"); // 14 days before anchor
    const w = projectResetWindow(anchor, now);
    // k = floor(-14d / 7d) = -2 → current = anchor - 14d = 2026-06-01
    assert.equal(w.currentMs, anchor - 2 * D7);
    assert.equal(w.nextMs, anchor - 1 * D7);
    assert.ok(w.currentMs <= now && now < w.nextMs);
  });
});

describe("parseObservedResetMs", () => {
  test("returns null on malformed JSON", () => {
    assert.equal(parseObservedResetMs("{nope"), null);
  });

  test("returns null when no reset field present", () => {
    assert.equal(
      parseObservedResetMs(JSON.stringify({ timestamp: "2026-06-01T00:00:00Z", message: {} })),
      null,
    );
  });

  test("reads message.usage.resets_at (ISO)", () => {
    const line = JSON.stringify({
      message: { usage: { resets_at: "2026-06-02T00:00:00Z" } },
    });
    assert.equal(parseObservedResetMs(line), Date.parse("2026-06-02T00:00:00Z"));
  });

  test("reads message.rate_limit.resets_at (ISO)", () => {
    const line = JSON.stringify({
      message: { rate_limit: { resets_at: "2026-06-03T12:00:00Z" } },
    });
    assert.equal(parseObservedResetMs(line), Date.parse("2026-06-03T12:00:00Z"));
  });

  test("reads top-level usageLimitResetTime", () => {
    const line = JSON.stringify({ usageLimitResetTime: "2026-06-04T06:00:00Z" });
    assert.equal(parseObservedResetMs(line), Date.parse("2026-06-04T06:00:00Z"));
  });

  test("coerces numeric epoch-SECONDS to ms", () => {
    const secs = Math.floor(Date.parse("2026-06-05T00:00:00Z") / 1000);
    const line = JSON.stringify({ resetsAt: secs });
    assert.equal(parseObservedResetMs(line), secs * 1000);
  });

  test("coerces numeric epoch-MS as-is", () => {
    const ms = Date.parse("2026-06-06T00:00:00Z");
    const line = JSON.stringify({ reset_at: ms });
    assert.equal(parseObservedResetMs(line), ms);
  });
});

describe("parseSessionLimitReset (issue #1089)", () => {
  // 2026-06-06 12:00:00 PDT == 19:00:00Z (PDT is UTC-7 in June).
  const nowMs = Date.parse("2026-06-06T19:00:00.000Z");

  test("parses the real CLI/journal line and resolves to a future instant", () => {
    const line =
      "Jun 06 14:41:18 gabenuc env[1522365]: You've hit your session limit · resets 4:40pm (America/Los_Angeles)";
    const ms = parseSessionLimitReset(line, nowMs);
    assert.ok(ms !== null);
    // 4:40pm PDT on 2026-06-06 == 23:40:00Z, which is after nowMs (19:00Z).
    assert.equal(new Date(ms!).toISOString(), "2026-06-06T23:40:00.000Z");
    assert.ok(ms! > nowMs);
  });

  test("a wall-clock time already passed today resolves to tomorrow", () => {
    // 9:00am PDT on 2026-06-06 == 16:00Z, BEFORE nowMs (19:00Z) → next day.
    const line = "You've hit your session limit · resets 9:00am (America/Los_Angeles)";
    const ms = parseSessionLimitReset(line, nowMs);
    assert.ok(ms !== null);
    assert.equal(new Date(ms!).toISOString(), "2026-06-07T16:00:00.000Z");
  });

  test("tolerates AM/PM casing and a missing-minutes form", () => {
    const ms = parseSessionLimitReset(
      "hit your session limit · resets 5PM (America/Los_Angeles)",
      nowMs,
    );
    assert.ok(ms !== null);
    assert.equal(new Date(ms!).toISOString(), "2026-06-07T00:00:00.000Z"); // 5pm PDT
  });

  test("12am/12pm boundary handling", () => {
    const noon = parseSessionLimitReset(
      "hit your session limit · resets 12:00pm (America/Los_Angeles)",
      nowMs,
    );
    assert.equal(new Date(noon!).toISOString(), "2026-06-07T19:00:00.000Z"); // next-day noon PDT
    const midnight = parseSessionLimitReset(
      "hit your session limit · resets 12:00am (America/Los_Angeles)",
      nowMs,
    );
    assert.equal(new Date(midnight!).toISOString(), "2026-06-07T07:00:00.000Z"); // midnight PDT
  });

  test("a UTC timezone resolves with no offset", () => {
    const ms = parseSessionLimitReset(
      "hit your session limit · resets 11:30pm (UTC)",
      nowMs,
    );
    assert.equal(new Date(ms!).toISOString(), "2026-06-06T23:30:00.000Z");
  });

  test("non-session-limit / generic lines return null", () => {
    assert.equal(parseSessionLimitReset("ordinary log line", nowMs), null);
    assert.equal(parseSessionLimitReset("rate_limit resets soon", nowMs), null);
    assert.equal(parseSessionLimitReset("", nowMs), null);
  });

  test("an unknown timezone returns null (no throw)", () => {
    assert.equal(
      parseSessionLimitReset(
        "hit your session limit · resets 4:40pm (Not/AZone)",
        nowMs,
      ),
      null,
    );
  });

  test("an out-of-range hour returns null", () => {
    assert.equal(
      parseSessionLimitReset(
        "hit your session limit · resets 13:40pm (America/Los_Angeles)",
        nowMs,
      ),
      null,
    );
  });
});

describe("parseExhaustionBlock - model-limit (issue #5955)", () => {
  const now = Date.parse("2026-12-07T20:00:00Z");
  const OBSERVED =
    "You've hit your Fable limit · resets Dec 9, 9am (America/Los_Angeles). Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
  const limit = (reset: string) => `You've hit your Fable limit · resets ${reset}`;
  const stated = (line: string, at = now) => parseExhaustionBlock(line, at)?.statedResetMs;

  test("the observed line classifies as model-limit at its stated reset", () => {
    const reset = Date.parse("2026-12-09T17:00:00Z");
    assert.deepEqual(parseExhaustionBlock(OBSERVED, now), {
      kind: "model-limit",
      blockedUntilMs: reset,
      statedResetMs: reset,
    });
  });

  test("the time-only form resolves to the next such wall-clock time", () => {
    assert.equal(stated(limit("4:40pm (America/Los_Angeles)")), Date.parse("2026-12-08T00:40:00Z"));
  });

  test("a January reset seen in December resolves into the next year", () => {
    const at = Date.parse("2026-12-30T00:00:00Z");
    assert.equal(stated(limit("Jan 2, 9am (America/Los_Angeles)"), at), Date.parse("2027-01-02T17:00:00Z"));
  });

  test("a dated reset past a DST change uses the offset in force at the reset", () => {
    const at = Date.parse("2027-03-12T00:00:00Z");
    assert.equal(stated(limit("Mar 15, 9am (America/Los_Angeles)"), at), Date.parse("2027-03-15T16:00:00Z"));
  });

  for (const [name, reset] of Object.entries({
    "more than 7 days out": "Dec 20, 9am (America/Los_Angeles)",
    "on a day the month lacks": "Feb 30, 9am (America/Los_Angeles)",
    "in an unknown zone": "Dec 9, 9am (Not/AZone)",
    "absent": "soon",
  })) {
    test(`a reset that is ${name} keeps the kind and states no reset`, () => {
      assert.deepEqual(parseExhaustionBlock(limit(reset), now), {
        kind: "model-limit",
        blockedUntilMs: now + CREDITS_EXHAUSTED_BLOCK_MS,
        statedResetMs: null,
      });
    });
  }

  test("a weekly limit is not model-scoped and stays unrecognised", () => {
    assert.equal(parseExhaustionBlock("You've hit your weekly limit · resets Dec 9, 9am (UTC)", now), null);
  });

  test("a session-limit line with an unparseable time does not fall through to model-limit", () => {
    assert.equal(parseExhaustionBlock("You've hit your session limit · resets 13:99pm (UTC)", now), null);
  });

  test("only out-of-credits and model-limit are model-scoped", () => {
    assert.deepEqual(
      ["out-of-credits", "model-limit", "session-limit", "crash-streak", null].map(isModelScopedExhaustionKind),
      [true, true, false, false, false],
    );
  });

  test("a notice that opens with the CLI wording is a model death", () => {
    assert.equal(isModelExhaustionNotice(OBSERVED, now), true);
    assert.equal(isModelExhaustionNotice("You’re out of usage credits. Switch to another model", now), true);
  });

  test("a summary that merely mentions the phrase is not a model death", () => {
    assert.equal(isModelExhaustionNotice(`PR #12 recognises "You've hit your Fable limit"`, now), false);
    assert.equal(isModelExhaustionNotice("Done.\nYou've hit your Fable limit", now), false);
  });

  test("a session-limit notice is not a model death", () => {
    assert.equal(isModelExhaustionNotice("You've hit your session limit · resets 4pm (UTC)", now), false);
  });
});
