import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fenceStep, type OpenFence } from "../scripts/ci/markdown-fence.ts";

const TICKS: OpenFence = { char: "`", len: 3 };

test("fenceStep opens on a fence marker and reports the lower-cased info word", () => {
  const step = fenceStep("```Bash", null);
  assert.deepEqual(step, { kind: "open", fence: TICKS, info: "bash" });
});

test("fenceStep opens through blockquote prefixes", () => {
  assert.equal(fenceStep("> > ~~~~", null).kind, "open");
});

test("fenceStep closes only on the same marker, at least as long, with nothing after it", () => {
  assert.equal(fenceStep("```", TICKS).kind, "close");
  assert.equal(fenceStep("`````", TICKS).kind, "close");
  assert.equal(fenceStep("~~~", TICKS).kind, "inner");
  assert.equal(fenceStep("``", TICKS).kind, "text");
  assert.equal(fenceStep("```js", TICKS).kind, "inner");
});

test("fenceStep treats a backtick fence line containing another backtick as text", () => {
  assert.equal(fenceStep("```foo`bar", null).kind, "text");
});

test("markdown-fence.ts is a leaf module that imports nothing", () => {
  const src = readFileSync(new URL("../scripts/ci/markdown-fence.ts", import.meta.url), "utf8");
  assert.equal(/^\s*import\b/m.test(src), false);
});
