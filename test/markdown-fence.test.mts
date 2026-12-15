import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  // Node's permission model grants read access to this one file only, so loading it
  // fails with ERR_ACCESS_DENIED the moment it imports any other repo file.
  const file = fileURLToPath(new URL("../scripts/ci/markdown-fence.ts", import.meta.url));
  const loader = `import(${JSON.stringify(pathToFileURL(file).href)}).then((m) => console.log(Object.keys(m).join(",")))`;
  const run = spawnSync(
    process.execPath,
    ["--permission", `--allow-fs-read=${file}`, "--experimental-strip-types", "--input-type=module", "-e", loader],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "fenceStep");
});
