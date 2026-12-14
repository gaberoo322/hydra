/**
 * qa-merge-guard production fetcher over the sync gh seam (#6042 INV-10):
 * `ghApiLines` maps gh failures and non-JSON lines to result codes, and
 * `createGhQaMergeGuardFetcher` fails closed (null) when any read fails.
 * A fake `gh` binary (HYDRA_GH_BIN) answers by path substring.
 */
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createGhQaMergeGuardFetcher, ghApiLines } from "../scripts/ci/qa-merge-guard.ts";

const FAKE = `#!/usr/bin/env bash
args="$*"
if [ -n "$FAKE_FAIL" ] && [[ "$args" == *"$FAKE_FAIL"* ]]; then echo "boom" >&2; exit 1; fi
if [ -n "$FAKE_MALFORMED" ] && [[ "$args" == *"$FAKE_MALFORMED"* ]]; then echo "not json {"; exit 0; fi
case "$args" in
  *"/files"*) echo '"src/x.ts"' ;;
  *"/comments"*) echo '{"body":"c","at":"2026-01-01T00:00:00Z"}' ;;
  *"/reviews"*) ;;
  *"check-runs"*) echo '"absent"' ;;
  *"/commits?"*) echo '{"sha":"abc","message":"m"}' ;;
  *) echo '"deadbeef"' ;;
esac
`;

describe("qa-merge-guard gh reads (#6042)", () => {
  let dir = "";
  const saved: Record<string, string | undefined> = {};
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "qmg-gh-"));
    const bin = join(dir, "gh");
    writeFileSync(bin, FAKE);
    chmodSync(bin, 0o755);
    for (const k of ["HYDRA_GH_BIN", "FAKE_FAIL", "FAKE_MALFORMED"]) saved[k] = process.env[k];
    process.env.HYDRA_GH_BIN = bin;
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const reset = () => {
    delete process.env.FAKE_FAIL;
    delete process.env.FAKE_MALFORMED;
  };

  test("a non-JSON output line maps to gh-malformed-json", () => {
    reset();
    process.env.FAKE_MALFORMED = "pulls/1";
    const r = ghApiLines("repos/o/r/pulls/1", ".x", false);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "gh-malformed-json");
  });

  test("a nonzero gh exit carries the seam failure through ghApiLines", () => {
    reset();
    process.env.FAKE_FAIL = "pulls/1";
    const r = ghApiLines("repos/o/r/pulls/1", ".x", false);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.stderr, /boom/);
  });

  test("sibling: well-formed newline-delimited JSON parses to rows", () => {
    reset();
    const r = ghApiLines("repos/o/r/pulls/1/files", ".x", true);
    assert.deepEqual(r.ok && r.data, ["src/x.ts"]);
  });

  test("fetcher fails closed (null) when the head read fails", () => {
    reset();
    process.env.FAKE_FAIL = "pulls/7";
    assert.equal(createGhQaMergeGuardFetcher("o/r")(7), null);
  });

  test("fetcher fails closed (null) when a later read returns malformed JSON", () => {
    reset();
    process.env.FAKE_MALFORMED = "/comments";
    assert.equal(createGhQaMergeGuardFetcher("o/r")(7), null);
  });

  test("sibling: every read healthy yields the fetched head sha and files", () => {
    reset();
    const f = createGhQaMergeGuardFetcher("o/r")(7);
    assert.equal(f?.headSha, "deadbeef");
    assert.deepEqual(f?.changedFiles, ["src/x.ts"]);
  });
});
