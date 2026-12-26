/**
 * test/target-reframe.test.mts — the Target build's single reframe write:
 * the pure label/event plan, and the CLI wrapper through PATH stubs
 * (non-destructive, fail-soft semantics the playbook prose asserts).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildReframePlan } from "../scripts/target/target-reframe.ts";
import { writeTargetRegistry } from "./_helpers/target-registry.mts";

const SCRIPT = resolve(import.meta.dirname, "..", "scripts", "target", "target-reframe.ts");

describe("buildReframePlan", () => {
  test("a board anchor plans a move to reframe through the board move command", () => {
    const plan = buildReframePlan({ anchorNum: "431", anchorRef: "issue-431", reason: "r", hits: "a\nb\n" });
    assert.deepEqual(plan.move, { issue: 431, to: "reframe", fromAny: true });
    assert.deepEqual(plan.event.payload, { anchorRef: "issue-431", reason: "r", hits: "a;b;" });
    assert.equal(plan.event.type, "target:reframe-save");
  });

  test("a Target id rides on the planned move so the reframe lands on that Target's board", () => {
    const plan = buildReframePlan({ targetId: "beta", anchorNum: "431", anchorRef: "issue-431", reason: "r", hits: "" });
    assert.deepEqual(plan.move, { issue: 431, targetId: "beta", to: "reframe", fromAny: true });
  });

  test("no anchor number means no relabel, and a missing ref reads as unknown", () => {
    const plan = buildReframePlan({ reason: "r", hits: "x" });
    assert.equal(plan.move, null);
    assert.equal(plan.event.payload.anchorRef, "unknown");
  });
});

function runCli(opts: { ghExit: number; hydraExit: number; anchor: string; hits: string }) {
  const dir = mkdtempSync(join(tmpdir(), "reframe-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const [name, code] of [["gh", opts.ghExit], ["hydra", opts.hydraExit]] as const) {
      const p = join(bin, name);
      // gh answers the board move's GET (an in-progress issue) and PUT (echoes the new label set).
      const body =
        name === "gh"
          ? `case "$*" in\n*"-X GET"*) echo '{"state":"open","labels":[{"name":"in-progress"},{"name":"money-critical"}]}';;\n*"-X PUT"*) echo '[{"name":"money-critical"},{"name":"reframe"}]';;\nesac\n`
          : "";
      writeFileSync(p, `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> "\${LOG_DIR:?}/${name}.log"\n${body}exit ${code}\n`);
      chmodSync(p, 0o755);
    }
    const res = spawnSync(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", SCRIPT, "--repo", "o/t", "--anchor", opts.anchor,
        "--anchor-ref", "issue-431", "--reason", "why", "--hits-stdin"],
      { input: opts.hits, encoding: "utf8", env: { ...process.env, HYDRA_TARGET_REGISTRY_PATH: writeTargetRegistry([{ id: "target", repo: "o/t" }]), PATH: `${bin}:${process.env.PATH}`, LOG_DIR: dir } },
    );
    const read = (n: string) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : "");
    return { status: res.status, stderr: res.stderr, gh: read("gh.log"), hydra: read("hydra.log") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("target-reframe CLI", () => {
  test("relabels the anchor and publishes the reframe event", () => {
    const r = runCli({ ghExit: 0, hydraExit: 0, anchor: "431", hits: "mod-a\nmod-b\n" });
    assert.equal(r.status, 0);
    assert.match(r.gh, /api -X GET .* repos\/o\/t\/issues\/431/);
    assert.match(r.gh, /api -X PUT .* repos\/o\/t\/issues\/431\/labels --input -/);
    assert.match(r.hydra, /raw POST \/events\/publish .*target:reframe-save/);
    assert.match(r.hydra, /mod-a;mod-b;/);
  });

  test("an absent anchor makes no gh call but still publishes", () => {
    const r = runCli({ ghExit: 0, hydraExit: 0, anchor: "", hits: "x" });
    assert.equal(r.status, 0);
    assert.equal(r.gh, "");
    assert.match(r.hydra, /target:reframe-save/);
  });

  test("a failing gh or hydra call warns and still exits 0", () => {
    const r = runCli({ ghExit: 1, hydraExit: 1, anchor: "431", hits: "x" });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /reframe relabel failed \(non-fatal\)/);
    assert.match(r.stderr, /event publish failed \(non-fatal\)/);
  });
});
