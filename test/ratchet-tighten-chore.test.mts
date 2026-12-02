/**
 * test/ratchet-tighten-chore.test.mts — the scheduled ratchet-tighten chore (issue #5775).
 *
 * Every dependency is a fake: no test creates a real worktree, pushes, or opens a PR.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

const {
  runRatchetTighten,
  launchRatchetTighten,
  resetRatchetTightenLatch,
  parseTightenJson,
  parsePorcelainPaths,
  TIGHTEN_BRANCH,
} = await import("../src/scheduler/chores/ratchet-tighten.ts");

const BASELINES = ["scripts/ci/a-baseline.json", "test/fixtures/b-baseline.json", "scripts/ci/c-baseline.json"];

interface Opts {
  files?: string[];
  baselines?: string[];
  exitCode?: number;
  timedOut?: boolean;
  stdout?: string;
  status?: string; // porcelain stdout override
  openPrs?: Array<{ number: number; url: string }>;
  lookupFails?: boolean;
  branchDiff?: string; // stdout of the FETCH_HEAD diff
  failGit?: string; // first git subcommand name that should fail
  throwIn?: "runTighten" | "createPr";
}

/** The git subcommand of an argv (`-C <dir> <sub> ...`). */
const sub = (a: string[]) => (a[0] === "-C" ? a[2] : a[0]);

function harness(o: Opts = {}) {
  const files = o.files ?? [BASELINES[0], BASELINES[1]];
  const calls = { git: [] as string[][], createPr: [] as unknown[], removed: [] as string[], removedDirs: [] as string[], bodies: [] as string[] };
  const json = JSON.stringify({ files, baselines: o.baselines ?? BASELINES, crashedIds: ["zizmor-ratchet"], blocked: 2 });
  const deps = {
    repoRoot: "/repo",
    tmpRoot: "/tmp-root",
    makeTempDir: async (parent: string) => `${parent}/rt-1`,
    linkNodeModules: async () => {},
    writeBody: async (_path: string, body: string) => {
      calls.bodies.push(body);
    },
    removeDir: async (p: string) => {
      calls.removedDirs.push(p);
    },
    git: async (args: string[]) => {
      calls.git.push(args);
      if (o.failGit === sub(args)) return { ok: false as const, code: "gh-failed" as const, stderr: "boom" };
      let stdout = "";
      if (sub(args) === "status") stdout = o.status ?? files.map((f) => ` M ${f}`).join("\n") + "\n?? node_modules\n";
      if (sub(args) === "diff") stdout = o.branchDiff ?? "";
      return { ok: true as const, data: { stdout, stderr: "" } };
    },
    runTighten: async () => {
      if (o.throwIn === "runTighten") throw new Error("explode");
      return { exitCode: o.exitCode ?? 2, stdout: o.stdout ?? `noise\n${json}\n`, timedOut: o.timedOut ?? false };
    },
    listOpenPrs: async () =>
      o.lookupFails
        ? ({ ok: false, code: "gh-failed" } as never)
        : ({ ok: true, rows: o.openPrs ?? [] } as never),
    createPr: async (input: unknown) => {
      if (o.throwIn === "createPr") throw new Error("explode");
      calls.createPr.push(input);
      return { ok: true as const, url: "https://github.com/x/y/pull/9" };
    },
    worktreeRemove: async (p: string) => {
      calls.removed.push(p);
      return { ok: true as const, data: { stdout: "", stderr: "" } };
    },
  };
  const mutations = () =>
    calls.git.filter((a) => ["add", "commit", "push"].includes(sub(a)));
  return { deps: deps as never, calls, mutations };
}

describe("runRatchetTighten (issue #5775)", () => {
  test("stale rows and no open PR open exactly one PR from baseline files only", async () => {
    const h = harness();
    const res = await runRatchetTighten(h.deps);
    assert.equal(res.outcome, "opened");
    assert.equal(res.prUrl, "https://github.com/x/y/pull/9");
    assert.deepEqual(res.files, [BASELINES[0], BASELINES[1]]);
    assert.deepEqual(res.crashedRatchets, ["zizmor-ratchet"]);
    assert.equal(res.blocked, 2);
    assert.equal(h.calls.createPr.length, 1);
    const input = h.calls.createPr[0] as { head: string; base: string; label: string };
    assert.equal(input.head, TIGHTEN_BRANCH);
    assert.equal(input.base, "master");
    assert.equal(input.label, "skip-changelog");
    const add = h.calls.git.find((a) => sub(a) === "add");
    assert.deepEqual(add?.slice(-3), ["--", BASELINES[0], BASELINES[1]], "staged by explicit path, never -A");
    assert.ok(!h.calls.git.some((a) => a.includes("-A") || a.includes("--all")));
  });

  test("PR body carries a '## Files in scope' section with one bullet per baseline (INV-11)", async () => {
    const h = harness();
    await runRatchetTighten(h.deps);
    assert.equal(h.calls.bodies.length, 1);
    const body = h.calls.bodies[0];
    const section = body.split("## Files in scope")[1] ?? "";
    assert.ok(body.includes("## Files in scope"), "scope-check needs the section heading");
    const bullets = section.split("\n").filter((l) => l.startsWith("- `"));
    assert.deepEqual(bullets, BASELINES.map((b) => `- \`${b}\``), "every baseline path, one bullet each");
    assert.match(body, /^Tier: 3/m);
    assert.match(body, /^Merge danger: /m);
  });

  test("an open tighten PR is force-updated and no second PR is created", async () => {
    const h = harness({ openPrs: [{ number: 7, url: "u7" }], branchDiff: "scripts/ci/a-baseline.json\n" });
    const res = await runRatchetTighten(h.deps);
    assert.equal(res.outcome, "updated");
    assert.equal(res.prNumber, 7);
    assert.equal(h.calls.createPr.length, 0);
    const push = h.calls.git.find((a) => sub(a) === "push");
    assert.ok(push?.includes("--force"));
    assert.ok(push?.includes(`HEAD:refs/heads/${TIGHTEN_BRANCH}`));
  });

  test("an open PR whose branch already holds identical baselines is left alone", async () => {
    const h = harness({ openPrs: [{ number: 7, url: "u7" }], branchDiff: "" });
    const res = await runRatchetTighten(h.deps);
    assert.equal(res.outcome, "unchanged");
    assert.equal(h.mutations().length, 0, "no add, commit or push");
    assert.equal(h.calls.createPr.length, 0);
  });

  test("no written file means no-slack with zero git mutations and no gh call", async () => {
    const h = harness({ files: [], exitCode: 0, openPrs: [{ number: 7, url: "u7" }] });
    const res = await runRatchetTighten(h.deps);
    assert.equal(res.outcome, "no-slack");
    assert.equal(res.blocked, 2);
    assert.equal(h.mutations().length, 0);
    assert.equal(h.calls.createPr.length, 0);
  });

  test("exit 1 and 2 are not failures; an exit outside 0..2, a timeout or bad JSON is", async () => {
    assert.equal((await runRatchetTighten(harness({ exitCode: 1 }).deps)).outcome, "opened");
    for (const o of [{ exitCode: 3 }, { timedOut: true }, { stdout: "not json\n" }, { stdout: "{}\n" }] as Opts[]) {
      const h = harness(o);
      const res = await runRatchetTighten(h.deps);
      assert.equal(res.outcome, "failed", JSON.stringify(o));
      assert.equal(h.mutations().length, 0);
      assert.equal(h.calls.createPr.length, 0);
    }
  });

  test("a path outside the written set, outside the baselines, or in Verifier Core is refused", async () => {
    const cases: Array<[Opts, string]> = [
      [{ status: " M scripts/ci/a-baseline.json\n M src/other.ts\n" }, "extra changed path"],
      [{ files: ["src/other.ts"], status: " M src/other.ts\n" }, "not a ceiling baseline"],
      [
        { files: [".github/workflows/ci.yml"], baselines: [".github/workflows/ci.yml"], status: " M .github/workflows/ci.yml\n" },
        "verifier core",
      ],
      [{ status: "R  a -> b\n" }, "rename row"],
    ];
    for (const [o, label] of cases) {
      const h = harness(o);
      const res = await runRatchetTighten(h.deps);
      assert.equal(res.outcome, "refused", label);
      assert.equal(h.mutations().length, 0, label);
      assert.equal(h.calls.createPr.length, 0, label);
    }
  });

  test("a failed open-PR lookup is failed and never opens a new PR", async () => {
    const h = harness({ lookupFails: true });
    const res = await runRatchetTighten(h.deps);
    assert.equal(res.outcome, "failed");
    assert.equal(h.calls.createPr.length, 0);
    assert.equal(h.mutations().length, 0);
  });

  test("never throws: a failing git step or a throwing dep resolves to failed", async () => {
    for (const failGit of ["fetch", "worktree", "status", "add", "commit", "push"]) {
      const res = await runRatchetTighten(harness({ failGit }).deps);
      assert.equal(res.outcome, "failed", failGit);
    }
    for (const throwIn of ["runTighten", "createPr"] as const) {
      const res = await runRatchetTighten(harness({ throwIn }).deps);
      assert.equal(res.outcome, "failed", throwIn);
    }
  });

  test("the worktree and temp dir are removed on every path", async () => {
    const scenarios: Opts[] = [
      {},
      { files: [], exitCode: 0 },
      { status: " M src/other.ts\n" },
      { timedOut: true },
      { throwIn: "runTighten" },
      { openPrs: [{ number: 7, url: "u" }], branchDiff: "" },
    ];
    for (const o of scenarios) {
      const h = harness(o);
      await runRatchetTighten(h.deps);
      assert.deepEqual(h.calls.removed, ["/tmp-root/rt-1/wt"], JSON.stringify(o));
      assert.deepEqual(h.calls.removedDirs, ["/tmp-root/rt-1"], JSON.stringify(o));
    }
  });

  test("a worktree equal to the main tree is refused before any git call", async () => {
    const h = harness();
    const res = await runRatchetTighten({ ...(h.deps as object), repoRoot: "/tmp-root/rt-1/wt" } as never);
    assert.equal(res.outcome, "failed");
    assert.equal(h.calls.git.length, 0);
  });
});

describe("parsers", () => {
  test("parseTightenJson reads the last stdout line and rejects other shapes", () => {
    const line = JSON.stringify({ files: ["a"], baselines: ["a", "b"], crashedIds: [], blocked: 1 });
    assert.deepEqual(parseTightenJson(`warn\n${line}\n`), { files: ["a"], baselines: ["a", "b"], crashedIds: [], blocked: 1 });
    assert.equal(parseTightenJson(""), null);
    assert.equal(parseTightenJson("nope"), null);
    assert.equal(parseTightenJson('{"files":"a"}'), null);
  });

  test("parsePorcelainPaths strips status columns and flags renames", () => {
    assert.deepEqual(parsePorcelainPaths(" M a/b.json\n?? c.json\n"), ["a/b.json", "c.json"]);
    assert.equal(parsePorcelainPaths("R  a -> b\n"), null);
  });
});

describe("launchRatchetTighten single-flight latch", () => {
  test("a second launch while a run is in flight returns false; the stamp is written when it settles", async () => {
    resetRatchetTightenLatch();
    const stamps: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = async () => {
      await gate;
      return { outcome: "no-slack", files: [], crashedRatchets: [], blocked: 0 } as never;
    };
    const setLastRun = async (v: string) => {
      stamps.push(v);
    };
    assert.equal(launchRatchetTighten({ run, setLastRun, now: () => 42 }), true);
    assert.equal(launchRatchetTighten({ run, setLastRun, now: () => 42 }), false);
    assert.deepEqual(stamps, [], "no stamp while in flight");
    release();
    for (let i = 0; i < 50 && stamps.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(stamps, ["42"]);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(launchRatchetTighten({ run, setLastRun, now: () => 43 }), true, "latch cleared after settling");
    release();
    for (let i = 0; i < 50 && stamps.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(stamps, ["42", "43"]);
    resetRatchetTightenLatch();
  });

  test("under the test runner an un-injected launch never starts the real run (INV-12 structural guard)", async () => {
    resetRatchetTightenLatch();
    const stamps: string[] = [];
    assert.equal(launchRatchetTighten({ setLastRun: async (v) => void stamps.push(v), now: () => 1 }), false);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(stamps, [], "no run settled, so no stamp");
    // Sibling shape: an injected run still launches under the runner.
    assert.equal(
      launchRatchetTighten({
        run: async () => ({ outcome: "no-slack", files: [], crashedRatchets: [], blocked: 0 }),
        setLastRun: async (v) => void stamps.push(v),
        now: () => 2,
      }),
      true,
    );
    for (let i = 0; i < 50 && stamps.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(stamps, ["2"]);
    resetRatchetTightenLatch();
  });

  test("a failing run still writes the stamp and clears the latch", async () => {
    resetRatchetTightenLatch();
    const stamps: string[] = [];
    launchRatchetTighten({
      run: async () => {
        throw new Error("boom");
      },
      setLastRun: async (v) => {
        stamps.push(v);
      },
      now: () => 7,
    });
    for (let i = 0; i < 50 && stamps.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(stamps, ["7"]);
    resetRatchetTightenLatch();
  });
});
