/**
 * test/commit-sha.test.mts — the commit-SHA shape predicates
 * (src/github/commit-sha.ts), the single home of the rule.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { isAbbreviatedCommitSha, isFullCommitSha } from "../src/github/commit-sha.ts";

const hex = (n: number): string => "a".repeat(n);

describe("isFullCommitSha", () => {
  test("rejects 39 hex characters", () => assert.equal(isFullCommitSha(hex(39)), false));
  test("accepts exactly 40 hex characters", () => assert.equal(isFullCommitSha(hex(40)), true));
  test("rejects 41 hex characters", () => assert.equal(isFullCommitSha(hex(41)), false));
  test("accepts uppercase 40-hex", () => assert.equal(isFullCommitSha(hex(40).toUpperCase()), true));
  test("does not trim whitespace or accept non-hex", () => {
    assert.equal(isFullCommitSha(` ${hex(40)}`), false);
    assert.equal(isFullCommitSha(`${hex(39)}g`), false);
  });
});

describe("isAbbreviatedCommitSha", () => {
  test("rejects 6 hex characters", () => assert.equal(isAbbreviatedCommitSha(hex(6)), false));
  test("accepts 7 hex characters", () => assert.equal(isAbbreviatedCommitSha(hex(7)), true));
  test("accepts 40 hex characters", () => assert.equal(isAbbreviatedCommitSha(hex(40)), true));
  test("rejects 41 hex characters", () => assert.equal(isAbbreviatedCommitSha(hex(41)), false));
  test("accepts uppercase hex", () => assert.equal(isAbbreviatedCommitSha("ABCDEF1"), true));
  test("does not trim whitespace or accept non-hex", () => {
    assert.equal(isAbbreviatedCommitSha(` ${hex(12)}`), false);
    assert.equal(isAbbreviatedCommitSha("zzzzzzz"), false);
  });
});
