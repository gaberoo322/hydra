import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { findDoubledBlankLines, scanDoubledBlankLines } from "../scripts/ci/doubled-blank-lines.ts";

describe("findDoubledBlankLines", () => {
  test("reports a doubled blank at the second blank's line", () => {
    assert.deepEqual(findDoubledBlankLines("a\n\n\nb\n"), [3]);
  });
  test("reports two sites for a tripled blank", () => {
    assert.deepEqual(findDoubledBlankLines("a\n\n\n\nb\n"), [3, 4]);
  });
  test("counts a whitespace-only line as blank", () => {
    assert.deepEqual(findDoubledBlankLines("a\n\n  \t\nb\n"), [3]);
  });
  test("does not report a single blank line between code", () => {
    assert.deepEqual(findDoubledBlankLines("a\n\nb\n"), []);
  });
  test("does not report a file ending in one blank line", () => {
    assert.deepEqual(findDoubledBlankLines("a\n\n"), []);
  });
  test("handles CRLF text the same as LF", () => {
    assert.deepEqual(findDoubledBlankLines("a\r\n\r\n\r\nb\r\n"), [3]);
  });
});

describe("repo scan", () => {
  test("tracked src/ and scripts/ TypeScript holds no doubled blank line", async () => {
    const sites = await scanDoubledBlankLines();
    assert.deepEqual(
      sites,
      [],
      `doubled blank lines found — delete the extra blank line at each:\n${sites.map((s) => `${s.file}:${s.line}`).join("\n")}`,
    );
  });
});
