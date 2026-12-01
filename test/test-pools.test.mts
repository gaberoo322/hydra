/**
 * Serial/parallel pool classification (issue #5199, amends ADR-0038).
 *
 * Pools are computed at run time by scripts/test/test-pools.mjs (static scan);
 * `test/fixtures/test-pools.json` holds only human `serialPinned` overrides.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildPoolInvocations,
  codeOnly,
  joinTap,
  runPools,
  DEFAULT_PARALLEL_CONCURRENCY,
  MANIFEST_PATH,
  parallelConcurrency,
  REDIS_MARKERS,
  REPO_ROOT,
  resolvePools,
  scanPools,
  splitPools,
} from "../scripts/test/test-pools.mjs";

describe("test-pools — pins-only manifest, pools resolved at run time", () => {
  const mkRoot = (files: Record<string, string>, manifest: unknown): { root: string; manifestPath: string } => {
    const root = mkdtempSync(join(tmpdir(), "pools-resolve-"));
    mkdirSync(join(root, "test"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "test", name), text);
    const manifestPath = join(root, "manifest.json");
    writeFileSync(manifestPath, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
    return { root, manifestPath };
  };

  test("the committed manifest holds only a serialPinned key", () => {
    const committed = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
    assert.deepEqual(Object.keys(committed), ["serialPinned"]);
  });

  test("the committed manifest resolves against the real tree", () => {
    const r = resolvePools();
    assert.equal(r.ok, true, r.ok ? "" : r.reason);
  });

  test("no resolved parallel file mentions a Redis marker in its code (comments and type-only imports excluded)", () => {
    const r = resolvePools();
    assert.equal(r.ok, true);
    if (!r.ok) return;
    for (const f of r.pools.parallel) {
      assert.equal(REDIS_MARKERS.test(codeOnly(readFileSync(f, "utf8"), f)), false, `${f} reaches Redis`);
    }
  });

  test("a file is never both parallel and serial-pinned", () => {
    const r = resolvePools();
    assert.equal(r.ok, true);
    if (!r.ok) return;
    for (const f of Object.keys(r.pools.serialPinned)) assert.equal(r.pools.parallel.includes(f), false, f);
  });

  test("a new hazard-free unpinned file resolves parallel with no manifest edit", () => {
    const { root, manifestPath } = mkRoot({ "fresh.test.mts": "export const x = 1;\n" }, { serialPinned: {} });
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, true);
      if (r.ok) assert.deepEqual(r.pools.parallel, ["test/fresh.test.mts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a pinned file resolves serial and keeps the committed reason", () => {
    const { root, manifestPath } = mkRoot(
      { "fresh.test.mts": "export const x = 1;\n" },
      { serialPinned: { "test/fresh.test.mts": "human says serial" } },
    );
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.deepEqual(r.pools.parallel, []);
      assert.equal(r.pools.serialPinned["test/fresh.test.mts"], "human says serial");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Redis-touching unpinned file stays serial and is listed nowhere", () => {
    const { root, manifestPath } = mkRoot({ "r.test.mts": 'import Redis from "ioredis";\n' }, { serialPinned: {} });
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, true);
      if (r.ok) assert.deepEqual(r.pools.parallel, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a scan hazard is merged into serialPinned, and the committed reason wins on collision", () => {
    const { root, manifestPath } = mkRoot(
      { "h.test.mts": 'const p = "/dev/shm/x";\n' },
      { serialPinned: { "test/h.test.mts": "mine" } },
    );
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.pools.serialPinned["test/h.test.mts"], "mine");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a stray parallel key fails naming the key", () => {
    const { root, manifestPath } = mkRoot({}, { parallel: [], serialPinned: {} });
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.reason, /parallel/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a pin for a missing file fails naming the file", () => {
    const { root, manifestPath } = mkRoot({}, { serialPinned: { "test/gone.test.mts": "why" } });
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.reason, /test\/gone\.test\.mts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a malformed manifest returns a reason and never throws", () => {
    for (const bad of ["{not json", "[]", "null", '{"serialPinned": []}', '{"serialPinned": {"test/a.test.mts": 3}}']) {
      const { root, manifestPath } = mkRoot({ "a.test.mts": "export {};\n" }, bad);
      try {
        const r = resolvePools(root, manifestPath);
        assert.equal(r.ok, false, bad);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("the pool CLI has no --update writer: it prints the computed pools and leaves the manifest untouched", () => {
    const before = readFileSync(MANIFEST_PATH, "utf8");
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "test", "test-pools.mjs"), "--update"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(MANIFEST_PATH, "utf8"), before);
    const printed = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(printed).sort(), ["parallel", "serialPinned"]);
  });

  test("a missing manifest file returns a reason and never throws", () => {
    const r = resolvePools(REPO_ROOT, join(tmpdir(), "no-such-manifest-5779.json"));
    assert.equal(r.ok, false);
  });

  test("a root with no test/ dir returns a reason and never throws (INV-5)", () => {
    const root = mkdtempSync(join(tmpdir(), "pools-notest-"));
    const manifestPath = join(root, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ serialPinned: {} }));
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.reason, /cannot scan/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sibling: a root with an empty test/ dir still resolves ok with no files", () => {
    const { root, manifestPath } = mkRoot({}, { serialPinned: {} });
    try {
      const r = resolvePools(root, manifestPath);
      assert.equal(r.ok, true);
      if (r.ok) assert.deepEqual(r.pools.parallel, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("test-pools — splitPools default-serial (INV-2)", () => {
  const manifest = { parallel: ["test/a.test.mts", "test/pinned.test.mts"], serialPinned: { "test/pinned.test.mts": "why" } };

  test("unlisted and pinned files run serial; only listed files go parallel", () => {
    const r = splitPools(["test/a.test.mts", "test/new.test.mts", "test/pinned.test.mts"], manifest);
    assert.deepEqual(r.parallel, ["test/a.test.mts"]);
    assert.deepEqual(r.serial, ["test/new.test.mts", "test/pinned.test.mts"]);
  });

  test("the union of both pools is the original file list", () => {
    const files = ["test/a.test.mts", "test/b.test.mts", "test/pinned.test.mts"];
    const r = splitPools(files, manifest);
    assert.deepEqual([...r.serial, ...r.parallel].sort(), [...files].sort());
  });
});

describe("test-pools — buildPoolInvocations (INV-5, INV-8, INV-9)", () => {
  const manifest = { parallel: ["test/b.test.mts"], serialPinned: {} };
  const args = [
    "node",
    "--test",
    "--test-reporter-destination=stdout",
    "--test-reporter-destination=cap.ndjson",
    "test/a.test.mts",
    "test/b.test.mts",
  ];

  test("each pool gets its own concurrency flag and file list", () => {
    const r = buildPoolInvocations(args, manifest, 3);
    assert.ok(r.serial.argv.includes("--test-concurrency=1"));
    assert.ok(r.serial.argv.includes("test/a.test.mts"));
    assert.ok(!r.serial.argv.includes("test/b.test.mts"));
    assert.ok(r.parallel?.argv.includes("--test-concurrency=3"));
    assert.ok(r.parallel?.argv.includes("test/b.test.mts"));
  });

  test("non-stdout reporter destinations are rewritten per pool and listed for merging", () => {
    const r = buildPoolInvocations(args, manifest, 3);
    assert.deepEqual(r.merged, ["cap.ndjson"]);
    assert.ok(r.serial.argv.includes("--test-reporter-destination=cap.ndjson.serial"));
    assert.ok(r.parallel?.argv.includes("--test-reporter-destination=cap.ndjson.parallel"));
    assert.ok(r.serial.argv.includes("--test-reporter-destination=stdout"));
    assert.ok(!r.serial.argv.includes("--test-reporter-destination=cap.ndjson"));
  });

  test("no parallel-eligible file yields a single serial invocation", () => {
    const r = buildPoolInvocations(args, { parallel: [], serialPinned: {} }, 3);
    assert.equal(r.parallel, null);
    assert.ok(r.serial.argv.includes("test/b.test.mts"));
  });

  test("parallel concurrency defaults to 4 and honours the env override (never availableParallelism)", () => {
    assert.equal(DEFAULT_PARALLEL_CONCURRENCY, 4);
    assert.equal(parallelConcurrency({}), 4);
    assert.equal(parallelConcurrency({ HYDRA_TEST_PARALLEL_CONCURRENCY: "2" }), 2);
    assert.equal(parallelConcurrency({ HYDRA_TEST_PARALLEL_CONCURRENCY: "nope" }), 4);
  });
});

describe("test-pools — package.json wiring (INV-9)", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));

  test("`test` and `test:debug` opt in via --pools and no longer hard-code concurrency", () => {
    for (const k of ["test", "test:debug"]) {
      assert.match(pkg.scripts[k], /redis-db-launch\.mjs --pools /);
      assert.doesNotMatch(pkg.scripts[k], /--test-concurrency/);
    }
  });

  test("`test:file` keeps the single-child behaviour", () => {
    assert.doesNotMatch(pkg.scripts["test:file"], /--pools/);
  });
});

// ---------------------------------------------------------------------------
// QA round-2 forward-fix (#5340): launcher orchestration, footer merge, and
// transitive hazard scan, exercised against stub children / synthetic trees.
// ---------------------------------------------------------------------------

const NODE = process.execPath;
const footerJs = (t: number, p: number, d: number) =>
  `console.log("# tests ${t}\\n# suites 0\\n# pass ${p}\\n# fail ${t - p}\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms ${d}")`;

function inv(serialJs: string, parallelJs: string | null, merged: string[] = []) {
  const mk = (pool: string, js: string) => ({ pool, argv: [NODE, "-e", js], files: ["test/x.test.mts"] });
  return { serial: mk("serial", serialJs), parallel: parallelJs === null ? null : mk("parallel", parallelJs), merged };
}

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s: string) => ((out += s), true) } as unknown as NodeJS.WriteStream,
    stderr: { write: (s: string) => ((err += s), true) } as unknown as NodeJS.WriteStream,
    get out() { return out; },
    get err() { return err; },
  };
}

describe("test-pools — TAP footer merge (reflection-deposit takes the LAST footer)", () => {
  test("joinTap strips per-pool footers and ends with ONE summed footer", () => {
    const a = "ok 1\n# tests 10\n# pass 9\n# fail 1\n# duration_ms 100.5\n";
    const b = "ok 2\n# tests 5\n# pass 5\n# fail 0\n# duration_ms 40\n";
    const merged = joinTap([a, b]);
    assert.equal(merged.match(/^# tests /gm)?.length, 1);
    assert.match(merged, /^# tests 15$/m);
    assert.match(merged, /^# pass 14$/m);
    assert.match(merged, /^# fail 1$/m);
    assert.match(merged, /^# duration_ms 100.5$/m);
    assert.ok(merged.indexOf("ok 2") < merged.indexOf("# tests 15"));
  });

  test("sibling shape: a single footer-less or single-footer text is unchanged in content", () => {
    assert.equal(joinTap(["ok 1\n"]), "ok 1\n");
    assert.equal(joinTap(["ok 1\n# tests 2\n# pass 2\n"]), "ok 1\n# tests 2\n# pass 2\n");
  });

  test("the deposit parser's last-footer read sees the combined total", () => {
    const merged = joinTap(["# tests 10\n# pass 10\n", "# tests 5\n# pass 4\n"]);
    const last = [...merged.matchAll(/^# tests (\d+)$/gm)].pop()![1];
    assert.equal(last, "15");
  });
});

describe("test-pools — runPools orchestration (INV-5/6/7)", () => {
  test("both pools pass: exit 0, parallel stdout appended after serial, one summed footer last", async () => {
    const c = capture();
    const r = await runPools({
      invocations: inv(`console.log("SERIAL-LINE"); ${footerJs(3, 3, 100)}`, `console.log("PARALLEL-LINE"); ${footerJs(2, 2, 50)}`),
      env: process.env, stdout: c.stdout, stderr: c.stderr,
    });
    assert.equal(r.code, 0);
    assert.equal(r.signal, null);
    assert.ok(c.out.indexOf("SERIAL-LINE") < c.out.indexOf("PARALLEL-LINE"));
    assert.equal(c.out.match(/^# tests /gm)?.length, 1);
    assert.match(c.out, /^# tests 5$/m);
    assert.ok(c.out.trimEnd().endsWith("# duration_ms 100"));
  });

  test("a failing child propagates its exit code even when the sibling passes", async () => {
    const c = capture();
    const r = await runPools({
      invocations: inv(`${footerJs(1, 1, 1)}`, `console.log("x"); process.exit(3)`),
      env: process.env, stdout: c.stdout, stderr: c.stderr,
    });
    assert.equal(r.code, 3);
    assert.equal(r.signal, null);
  });

  test("signal death of one child terminates the sibling and reports the killed pool", async () => {
    const c = capture();
    const t0 = Date.now();
    const r = await runPools({
      invocations: inv(`setTimeout(() => {}, 30000)`, `process.kill(process.pid, "SIGKILL")`),
      env: process.env, stdout: c.stdout, stderr: c.stderr,
    });
    assert.equal(r.killedPool, "parallel");
    assert.equal(r.signal, "SIGKILL");
    assert.ok(Date.now() - t0 < 15000, "sibling must be killed, not waited out");
    assert.match(c.err, /INFRA-KILL source: the parallel pool child/);
  });

  test("per-pool reporter destination files are concatenated into one footer and the parts removed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pools-dest-"));
    try {
      const w = (n: number) => `require("fs").writeFileSync(process.env.DEST_BASE + "${n === 1 ? ".serial" : ".parallel"}", "tap ${n}\\n# tests ${n}\\n# pass ${n}\\n")`;
      const c = capture();
      const env = { ...process.env, DEST_BASE: join(dir, "out.tap") };
      const r = await runPools({ invocations: inv(w(1), w(2), ["out.tap"]), env, cwd: dir, stdout: c.stdout, stderr: c.stderr });
      assert.equal(r.code, 0);
      const text = readFileSync(join(dir, "out.tap"), "utf8");
      assert.match(text, /tap 1\ntap 2\n/);
      assert.equal(text.match(/^# tests /gm)?.length, 1);
      assert.match(text, /^# tests 3$/m);
      assert.equal(existsSync(join(dir, "out.tap.serial")), false);
      assert.equal(existsSync(join(dir, "out.tap.parallel")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the private buffer directory is removed on success and on signal death", async () => {
    const root = mkdtempSync(join(tmpdir(), "pools-tmproot-"));
    const prev = process.env.TMPDIR;
    process.env.TMPDIR = root;
    try {
      const c = capture();
      await runPools({ invocations: inv(`1`, `console.log("p")`), env: process.env, stdout: c.stdout, stderr: c.stderr });
      assert.deepEqual(readdirSync(root), []);
      await runPools({ invocations: inv(`setTimeout(()=>{},30000)`, `process.kill(process.pid,"SIGKILL")`), env: process.env, stdout: c.stdout, stderr: c.stderr });
      assert.deepEqual(readdirSync(root), []);
    } finally {
      if (prev === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prev;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sibling shape: a lone serial pool passes through with its own footer", async () => {
    const c = capture();
    const r = await runPools({ invocations: inv(`console.log("only"); ${footerJs(4, 4, 9)}`, null), env: process.env, stdout: c.stdout, stderr: c.stderr });
    assert.equal(r.code, 0);
    assert.match(c.out, /only/);
    assert.match(c.out, /^# tests 4$/m);
  });
});

describe("test-pools — hazard scan is transitive (QA round 2)", () => {
  function tree(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "pools-tree-"));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    return root;
  }

  test("a fixed /tmp path in an imported helper pins the importing test serial", () => {
    const root = tree({
      "test/a.test.mts": 'import "../scripts/h.mjs";\n',
      "test/b.test.mts": 'import "../scripts/clean.mjs";\n',
      "scripts/h.mjs": 'export const p = "/tmp/shared-thing";\n',
      "scripts/clean.mjs": "export const x = 1;\n",
    });
    try {
      const m = scanPools(root);
      assert.deepEqual(m.parallel, ["test/b.test.mts"]);
      assert.ok("test/a.test.mts" in m.serialPinned);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a mkdtemp-wrapped tmpdir() prefix is unique per call and is not a hazard; a bare constant path is", () => {
    const root = tree({
      "test/a.test.mts": 'const d = mkdtempSync(join(tmpdir(), "a-test-"));\n',
      "test/b.test.mts": 'const p = join(tmpdir(), "shared-name");\n',
    });
    try {
      const m = scanPools(root);
      assert.deepEqual(m.parallel, ["test/a.test.mts"]);
      assert.ok("test/b.test.mts" in m.serialPinned);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a spawned slashless script that the scan cannot resolve fails toward serial", () => {
    const root = tree({
      "test/a.test.mts": 'spawn("mystery.mjs");\n',
      "test/b.test.mts": 'spawn("known.mjs");\n',
      "scripts/known.mjs": "export const x = 1;\n",
    });
    try {
      const m = scanPools(root);
      assert.ok("test/a.test.mts" in m.serialPinned);
      assert.deepEqual(m.parallel, ["test/b.test.mts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a hazard mentioned only in a comment still pins serial; a hazard-free sibling stays parallel", () => {
    const root = tree({
      "test/a.test.mts": "// uses git worktree add and /tmp/shared-thing\nexport const x = 1;\n",
      "test/b.test.mts": "export const y = 1;\n",
    });
    try {
      const m = scanPools(root);
      assert.ok("test/a.test.mts" in m.serialPinned);
      assert.deepEqual(m.parallel, ["test/b.test.mts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Redis marker reached through a slashless script literal keeps the test out of both lists", () => {
    const root = tree({
      "test/a.test.mts": 'spawn("db.mjs");\n',
      "scripts/db.mjs": 'import Redis from "ioredis";\n',
    });
    try {
      const m = scanPools(root);
      assert.deepEqual(m.parallel, []);
      assert.deepEqual(m.serialPinned, {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("test-pools — narrowed scan (#5275, INV-2/4/5)", () => {
  function tree(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "pools-narrow-"));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    return root;
  }
  function scan(files: Record<string, string>) {
    const root = tree(files);
    try {
      return scanPools(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("real Redis reach still classes serial: direct ioredis, transitive ioredis, spawned redis-cli", () => {
    const m = scan({
      "test/a.test.mts": 'import Redis from "ioredis";\n',
      "test/b.test.mts": 'import "../src/mid.ts";\n',
      "src/mid.ts": 'import Redis from "ioredis";\nexport const r = Redis;\n',
      "test/c.test.mts": 'spawn("probe.sh");\n',
      "scripts/probe.sh": "#!/bin/bash\nredis-cli ping\n",
    });
    assert.deepEqual(m.parallel, []);
    assert.deepEqual(m.serialPinned, {});
  });

  test("a marker only in a comment, or in a whole import-type statement, classes parallel", () => {
    const m = scan({
      "test/a.test.mts": "/**\n * mentions new Redis() and ioredis\n */\nexport const x = 1;\n",
      "test/b.test.mts": 'import type { X } from "../src/redis/foo.ts";\nexport const y = 1;\n',
      "test/c.test.mts": "// ioredis redis-cli\nexport const z = 1;\n",
    });
    assert.deepEqual(m.parallel, ["test/a.test.mts", "test/b.test.mts", "test/c.test.mts"]);
  });

  test("an inline-type import is still followed (Node evaluates the module)", () => {
    const m = scan({
      "test/a.test.mts": 'import { type A, b } from "../src/redis/foo.ts";\n',
      "src/redis/foo.ts": "export const b = 1;\n",
    });
    assert.deepEqual(m.parallel, []);
  });

  test("codeOnly is line-anchored: a mid-line block opener never hides code, #! is kept", () => {
    assert.match(codeOnly('const g = "test/*.test.mts";\nnew Redis();\n/* x */\n', "a.ts"), /new Redis\(\)/);
    assert.doesNotMatch(codeOnly("/**\n * new Redis()\n */\nok();\n", "a.ts"), /Redis/);
    assert.match(codeOnly("#!/bin/bash\n# redis-cli note\nredis-cli ping\n", "a.sh"), /^#!\/bin\/bash\n\s*redis-cli ping/);
    assert.doesNotMatch(codeOnly("# redis-cli note\nok\n", "a.sh"), /note/);
  });
});

describe("test-durations — aggregateDurations (#5275)", () => {
  test("sums per file, sorts descending, labels pools from the manifest", async () => {
    const { aggregateDurations } = await import("../scripts/test/test-durations.mjs");
    const manifest = { parallel: ["test/p.test.mts"], serialPinned: {} };
    const r = aggregateDurations(
      [
        { file: "test/s.test.mts", name: "a", ok: true, duration_ms: 10 },
        { file: "test/p.test.mts", name: "a", ok: true, duration_ms: 5 },
        { file: "test/s.test.mts", name: "b", ok: true, duration_ms: 30 },
        { file: "test/s.test.mts", name: "no-dur", ok: true },
      ],
      manifest,
    );
    assert.deepEqual(r.entries, [
      { file: "test/s.test.mts", pool: "serial", ms: 40 },
      { file: "test/p.test.mts", pool: "parallel", ms: 5 },
    ]);
    assert.deepEqual(r.totals, { serial: { files: 1, ms: 40 }, parallel: { files: 1, ms: 5 } });
  });
});

describe("test-durations — zero-row count and absent capture", () => {
  test("zeroRows counts baselined files with no capture row and renderReport prints it", async () => {
    const { aggregateDurations, renderReport } = await import("../scripts/test/test-durations.mjs");
    const manifest = { parallel: [], serialPinned: {} };
    const rows = [{ file: "test/a.test.mts", duration_ms: 5 }];
    const agg = aggregateDurations(rows, manifest, ["test/a.test.mts", "test/b.test.mts", "test/c.test.mts"]);
    assert.equal(agg.zeroRows, 2);
    assert.match(renderReport(agg), /2 test file\(s\) with zero capture rows/);
    // sibling shape: every baselined file has rows -> zero
    assert.equal(aggregateDurations(rows, manifest, ["test/a.test.mts"]).zeroRows, 0);
  });

  test("parseNdjson skips a torn trailing line", async () => {
    const { parseNdjson } = await import("../scripts/test/test-durations.mjs");
    assert.deepEqual(parseNdjson('{"file":"a","duration_ms":1}\n{"file":"b","dur'), [{ file: "a", duration_ms: 1 }]);
  });

  test("CLI with a nonexistent capture exits 0 with a message; an invalid --pool exits 2", () => {
    const script = join(process.cwd(), "scripts", "test", "test-durations.mjs");
    const ok = spawnSync(process.execPath, [script, "--capture", join(tmpdir(), "no-such-capture-5275.ndjson")], { encoding: "utf8" });
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /no capture at/);
    const bad = spawnSync(process.execPath, [script, "--pool", "bogus"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});

describe("test-pools — codeOnly edge arms", () => {
  test("a semicolon-less type-only export does not swallow a following real import", () => {
    const out = codeOnly('export type { A }\nimport Redis from "ioredis"\nconst x = 1\n', "a.ts");
    assert.match(out, /ioredis/);
    // sibling shape: a real single type-only statement is still erased
    assert.doesNotMatch(codeOnly('import type { A } from "ioredis"\nconst x = 1\n', "a.ts"), /ioredis/);
    assert.doesNotMatch(codeOnly('export type { A } from "ioredis"\n', "a.ts"), /ioredis/);
  });

  test("code after a block comment closer on the same line is kept", () => {
    assert.match(codeOnly("/* c */ new Redis()\n", "a.ts"), /new Redis\(\)/);
    assert.match(codeOnly('/* x */ import Redis from "ioredis"\n', "a.ts"), /ioredis/);
  });
});
