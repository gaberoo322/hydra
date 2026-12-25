/**
 * test/baseline-raise-check.test.mts — unit test of the pure baseline-raise
 * guard (issue #5553) over synthetic base/head pairs, and of the CLI's `main()`
 * over a temporary git repository. The required `test` job has no PR body and no
 * origin/master, so this file never checks the live PR. Polarity comes from the Ratchet registry
 * (scripts/ci/ratchets.ts): a ceiling loosens by growing, a floor by shrinking.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  evaluateBaselineRaise,
  buildFixturePairs,
  formatPacketUnavailable,
  formatPacketVerdict,
  main,
  parseBaselineRaiseLines,
  withRegistryPolarity,
} from "../scripts/ci/baseline-raise-check.ts";
import { findingKey, scanSource } from "../scripts/ci/never-throw-scan.ts";
import { toRows } from "../scripts/ci/zizmor-ratchet.ts";
import { diffBaselineJson, type RatchetPolarity } from "../scripts/ci/ratchet.ts";
import { duplicateRatchet } from "../scripts/ci/playbook-duplicate-ratchet.ts";
import { listBaselineFixtures, registryRowFor, rowEnforcement, rowPolarity } from "../scripts/ci/ratchets.ts";

const FX = "scripts/ci/skill-size-baseline.json";
const FLOOR = "test/fixtures/suite-total-baseline.json";
const pair = (base: unknown, head: unknown, path = FX, polarity: RatchetPolarity | "none" = "ceiling") => ({
  path,
  base: base === null ? null : JSON.stringify(base),
  head: head === null ? null : JSON.stringify(head),
  ...(polarity === "none" ? {} : { polarity }),
});
const run = (base: unknown, head: unknown, changedFiles: string[] = [], prBody = "") =>
  evaluateBaselineRaise({ fixtures: [pair(base, head)], changedFiles, prBody });
const runFloor = (base: unknown, head: unknown, changedFiles: string[] = [], prBody = "") =>
  evaluateBaselineRaise({ fixtures: [pair(base, head, FLOOR, "floor")], changedFiles, prBody });

describe("tab-keyed counted rows (zizmor <workflow>\\t<ident>)", () => {
  const WF = ".github/workflows/ci.yml";
  const ZZ = "scripts/ci/zizmor-baseline.json";
  const zz = (base: unknown, head: unknown, changedFiles: string[] = [], prBody = "") =>
    evaluateBaselineRaise({ fixtures: [pair(base, head, ZZ, "ceiling")], changedFiles, prBody });
  const base = { [`${WF}\tartipacked`]: 1 };
  const raised = { [`${WF}\tartipacked`]: 2 };

  test("a raise with no Baseline-raise line is a finding, and an out-of-diff workflow is detected", () => {
    const r = zz(base, raised, ["scripts/ci/zizmor-baseline.json"]);
    assert.equal(r.ok, false);
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].outOfDiff, true);
    assert.equal(zz(base, raised, [WF]).findings[0].outOfDiff, false);
  });

  test("a tab-free <path>:<ident> Baseline-raise line clears it", () => {
    const r = zz(base, raised, [WF], `Baseline-raise: ${ZZ} ${WF}:artipacked - reviewed`);
    assert.equal(r.ok, true);
    assert.equal(r.cleared.length, 1);
  });

  test("sibling: a line naming a different ident does not clear it", () => {
    const r = zz(base, raised, [WF], `Baseline-raise: ${ZZ} ${WF}:unpinned-uses - reviewed`);
    assert.equal(r.ok, false);
  });

  test("sibling: an in-diff shrink of a tab-keyed row passes silently", () => {
    assert.equal(zz(raised, base, [WF]).ok, true);
  });
});

describe("evaluateBaselineRaise", () => {
  test("unaccompanied raise is reported with fixture and row", () => {
    const r = run({ a: 1 }, { a: 2 });
    assert.equal(r.ok, false);
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].fixture, FX);
    assert.equal(r.findings[0].key, "a");
    assert.equal(r.findings[0].kind, "raised");
  });

  test("matching Baseline-raise line clears it", () => {
    const r = run({ a: 1 }, { a: 2 }, [], `Baseline-raise: ${FX} a - needed`);
    assert.equal(r.ok, true);
    assert.equal(r.cleared.length, 1);
  });

  test("hyphen, en dash and em dash separators all match", () => {
    for (const sep of ["-", "–", "—"]) {
      const { lines } = parseBaselineRaiseLines(`Baseline-raise: ${FX} a ${sep} why`);
      assert.equal(lines.length, 1, sep);
      assert.equal(lines[0].reason, "why");
    }
  });

  test("added key and added element are growth; element cleared by array path", () => {
    const r = run({ files: {}, hits: ["x"] }, { files: { k: 1 }, hits: ["x", "y"] });
    assert.deepEqual(r.findings.map((f) => `${f.key}:${f.kind}`).sort(), ["files/k:added-key", "hits:added-element"]);
    const c = run({ hits: ["x"] }, { hits: ["x", "y", "z"] }, [], `Baseline-raise: ${FX} hits - two hits`);
    assert.equal(c.ok, true);
    assert.equal(c.cleared.length, 2);
  });

  test("root key / names a bare-array fixture", () => {
    const r = run(["a"], ["a", "b"], [], `Baseline-raise: ${FX} / - r`);
    assert.equal(r.ok, true);
  });

  test("row moved for a file outside the diff is reported, even a shrink", () => {
    const r = run({ "src/a.ts": 5 }, { "src/a.ts": 3 }, ["src/other.ts"]);
    assert.equal(r.ok, false);
    assert.equal(r.findings[0].kind, "lowered");
    assert.equal(r.findings[0].outOfDiff, true);
    const k = run({ "src/a.ts": 5 }, {}, ["src/other.ts"]);
    assert.equal(k.findings[0].kind, "removed-key");
  });

  test("tab-separated element subject uses the second field", () => {
    const el = "catch\tsrc/a.ts\tfoo";
    const r = run({ hits: [el] }, { hits: [] }, ["src/b.ts"]);
    assert.equal(r.findings[0].kind, "removed-element");
    assert.equal(run({ hits: [el] }, { hits: [] }, ["src/a.ts"]).ok, true);
  });

  test("removed element longer than 120 chars still derives its subject (out-of-diff reported)", () => {
    const el = `catch\tsrc/a.ts\t${"x".repeat(200)}`;
    const r = run({ hits: [el] }, { hits: [] }, ["src/b.ts"]);
    assert.equal(r.findings[0].kind, "removed-element");
    assert.equal(r.findings[0].outOfDiff, true);
    // sibling shape: same long element, subject file in the diff, passes silently
    assert.equal(run({ hits: [el] }, { hits: [] }, ["src/a.ts"]).ok, true);
  });

  test("shrink of an in-diff row and unchanged baseline pass silently", () => {
    assert.deepEqual(run({ "src/a.ts": 5 }, { "src/a.ts": 3 }, ["src/a.ts"]).findings, []);
    const same = run({ a: 1, "src/a.ts": 2 }, { a: 1, "src/a.ts": 2 });
    assert.equal(same.ok, true);
    assert.equal(same.cleared.length, 0);
  });

  test("a row with no derivable subject skips the out-of-diff rule on shrink", () => {
    assert.equal(run({ total: 9 }, { total: 7 }).ok, true);
  });

  test("added row for a file added in the diff is still growth (no carve-out)", () => {
    const r = run({ "test/a.test.mts": 1 }, { "test/a.test.mts": 1, "test/b.test.mts": 2 }, ["test/b.test.mts"]);
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].kind, "added-key");
  });

  test("blanket * clears every finding and is reported separately", () => {
    const r = run({ a: 1, b: 1 }, { a: 2, b: 2 }, [], `Baseline-raise: ${FX} * - bulk`);
    assert.equal(r.ok, true);
    assert.equal(r.cleared.length, 2);
    assert.deepEqual(r.blanket, [FX]);
  });

  test("malformed lines (empty reason, unknown fixture) clear nothing", () => {
    const body = [`Baseline-raise: ${FX} a -`, "Baseline-raise: nope.json a - why"].join("\n");
    const r = run({ a: 1 }, { a: 2 }, [], body);
    assert.equal(r.ok, false);
    assert.equal(r.malformedLines.length, 2);
  });

  test("absent-at-base or absent-at-head yields no findings; unparseable is a finding", () => {
    assert.equal(run(null, { a: 1 }).ok, true);
    assert.equal(run({ a: 1 }, null).ok, true);
    const r = evaluateBaselineRaise({
      fixtures: [{ path: FX, base: "{", head: "{}", polarity: "ceiling" }],
      changedFiles: [],
      prBody: "",
    });
    assert.equal(r.findings[0].kind, "unparseable");
  });

  test("never throws on junk input", () => {
    const r = evaluateBaselineRaise({
      fixtures: [{ path: FX, base: "1", head: "[1]", polarity: "ceiling" }],
      changedFiles: [],
      prBody: undefined as unknown as string,
    });
    assert.equal(typeof r.ok, "boolean");
  });
});

function baselinesOnDisk(): string[] {
  const root = join(import.meta.dirname, "..");
  const disk: string[] = [];
  for (const f of readdirSync(join(root, "scripts/ci"))) if (f.endsWith("-baseline.json")) disk.push(`scripts/ci/${f}`);
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else if (e.name.endsWith("-baseline.json")) disk.push(`${rel}/${e.name}`);
    }
  };
  walk("test/fixtures");
  return disk.sort();
}

describe("listBaselineFixtures inventory", () => {
  test("lists every on-disk *-baseline.json, with no hand-kept exclusion list", async () => {
    const root = join(import.meta.dirname, "..");
    assert.deepEqual(listBaselineFixtures(root), baselinesOnDisk());
    assert.ok(listBaselineFixtures(root).includes("test/fixtures/turn-snapshot/pr-gate-baseline.json"));
  });
});

describe("Ratchet registry", () => {
  test("registryRowFor finds each kind and nothing else", () => {
    assert.equal(registryRowFor("scripts/ci/skill-size-baseline.json")?.kind, "ratchet");
    assert.equal(registryRowFor("test/fixtures/adr-area-baseline.json")?.kind, "external");
    assert.equal(registryRowFor("test/fixtures/turn-snapshot/pr-gate-baseline.json")?.kind, "fixture");
    assert.equal(registryRowFor("scripts/ci/nope-baseline.json"), undefined);
  });

  test("polarity and enforcement are recorded per row: suite-total is a required floor, fixtures have neither", () => {
    const suite = registryRowFor(FLOOR)!;
    assert.equal(rowPolarity(suite), "floor");
    assert.equal(rowEnforcement(suite), "required");
    assert.equal(rowPolarity(registryRowFor("scripts/ci/skill-size-baseline.json")!), "ceiling");
    assert.equal(rowEnforcement(registryRowFor("scripts/ci/never-throw-baseline.json")!), "advisory");
    const fixture = registryRowFor("test/fixtures/turn-snapshot/pr-gate-baseline.json")!;
    assert.equal(rowPolarity(fixture), undefined);
    assert.equal(rowEnforcement(fixture), undefined);
  });
});

describe("polarity-aware guard", () => {
  test("a floor: an added test row or a raised count is not a finding", () => {
    const base = { "test/a.test.mts": 4 };
    assert.equal(runFloor(base, { ...base, "test/b.test.mts": 2 }, ["test/b.test.mts"]).ok, true);
    assert.equal(runFloor(base, { "test/a.test.mts": 6 }, ["test/a.test.mts"]).ok, true);
  });

  test("a floor: a lowered count or a removed row is a finding, cleared by a Baseline-raise line", () => {
    const base = { "test/a.test.mts": 4, "test/b.test.mts": 2 };
    const lowered = runFloor(base, { ...base, "test/a.test.mts": 3 }, ["test/a.test.mts"]);
    assert.equal(lowered.ok, false);
    assert.equal(lowered.findings[0].kind, "lowered");
    const removed = runFloor(base, { "test/a.test.mts": 4 }, ["test/b.test.mts"]);
    assert.equal(removed.findings[0].kind, "removed-key");
    const cleared = runFloor(base, { "test/a.test.mts": 4 }, [], `Baseline-raise: ${FLOOR} test/b.test.mts - file deleted`);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared.length, 1);
  });

  test("a floor: a tightened row for a file outside the diff is still reported", () => {
    const r = runFloor({ "test/a.test.mts": 4 }, { "test/a.test.mts": 5 }, ["src/other.ts"]);
    assert.equal(r.ok, false);
    assert.equal(r.findings[0].outOfDiff, true);
  });

  test("a duplicate-baseline partner row tightened outside the diff is reported; the in-diff row is silent", () => {
    const a = "docs/operator-playbooks/a.md";
    const b = "docs/operator-playbooks/b.md";
    const fixture = withRegistryPolarity({
      path: duplicateRatchet.policy.baseline,
      base: JSON.stringify({ [a]: 2, [b]: 3, [`${b}\tintra`]: 2 }),
      head: JSON.stringify({ [a]: 1, [b]: 2, [`${b}\tintra`]: 1 }),
    });
    const r = evaluateBaselineRaise({ fixtures: [fixture], changedFiles: [a], prBody: "" });
    assert.equal(r.ok, false);
    assert.equal(r.findings.length, 2);
    assert.ok(r.findings.every((f) => f.outOfDiff === true && f.kind === "lowered"));
    assert.ok(r.findings.every((f) => !f.key.includes("a.md")));
  });

  test("a shape change is a finding under either polarity", () => {
    assert.equal(runFloor({ a: 1 }, ["a"]).findings[0].kind, "shape-changed");
    assert.equal(run({ a: 1 }, ["a"]).findings[0].kind, "shape-changed");
  });

  test("a pair with no polarity produces no finding", () => {
    const r = evaluateBaselineRaise({
      fixtures: [pair({ a: 1 }, { a: 9, b: 1 }, "test/fixtures/turn-snapshot/pr-gate-baseline.json", "none")],
      changedFiles: [],
      prBody: "",
    });
    assert.deepEqual(r.findings, []);
  });
});

describe("diffBaselineJson", () => {
  test("reports both directions in one pass", () => {
    const d = diffBaselineJson({ a: 1, b: 5, gone: 1, hits: ["x", "y"] }, { a: 2, b: 3, new: 1, hits: ["x", "z"] });
    assert.deepEqual(d.grown.map((r) => `${r.path}:${r.kind}`).sort(), ["a:raised", "hits:added-element", "new:added-key"]);
    assert.deepEqual(d.shrunk.map((r) => `${r.path}:${r.kind}`).sort(), ["b:lowered", "gone:removed-key", "hits:removed-element"]);
  });

  test("strings are neither grown nor shrunk and a duplicate element counts", () => {
    assert.deepEqual(diffBaselineJson({ note: "a" }, { note: "b" }), { grown: [], shrunk: [] });
    assert.deepEqual(diffBaselineJson(["a"], ["a", "a"]).grown.map((r) => r.kind), ["added-element"]);
  });
});

describe("commit-pinned head reads and nested-row subjects", () => {
  test("nested count row for a file outside the diff is reported", () => {
    const row = "files/docs/operator-playbooks/x.md/issue-cite";
    const r = run({ files: { "docs/operator-playbooks/x.md": { "issue-cite": 5 } } }, { files: { "docs/operator-playbooks/x.md": { "issue-cite": 3 } } }, ["src/other.ts"]);
    assert.equal(r.ok, false);
    assert.equal(r.findings[0].key, row);
    assert.equal(r.findings[0].outOfDiff, true);
  });

  test("nested count row for a file in the diff keeps passing silently on shrink", () => {
    const r = run({ files: { "docs/x.md": { "issue-cite": 5 } } }, { files: { "docs/x.md": { "issue-cite": 3 } } }, ["docs/x.md"]);
    assert.equal(r.ok, true);
  });

  test("fixture pairs read head from the head commit, not the working tree", () => {
    const calls: string[] = [];
    const show = (sha: string, path: string) => {
      calls.push(`${sha}:${path}`);
      return sha === "MB" ? "base" : sha === "HEAD1" ? "head" : "working-tree";
    };
    const [p] = buildFixturePairs([FX], "MB", "HEAD1", show);
    assert.deepEqual(p, { path: FX, base: "base", head: "head" });
    assert.deepEqual(calls, [`MB:${FX}`, `HEAD1:${FX}`]);
  });

  test("path absent at head commit yields null head (retired fixture)", () => {
    const [p] = buildFixturePairs([FX], "MB", "H", (sha) => (sha === "MB" ? "{}" : null));
    assert.equal(p.head, null);
  });
});

describe("packet verdict block", () => {
  const SR = "test/fixtures/test-source-read-baseline.json";
  const HEAD_LINE = "Baseline-raise check (informational):";
  const judge = (key: string, prBody = "") =>
    evaluateBaselineRaise({ fixtures: [pair({ [key]: 1 }, { [key]: 2 }, SR)], changedFiles: [], prBody });
  const disclosure = (block: string) => block.split("disclose with: ")[1].replace("<reason>", "reviewed");

  test("no unmatched row prints the header alone", () => {
    assert.equal(
      formatPacketVerdict(run({ a: 1 }, { a: 1 }, [], "Baseline-raise: nope.json k - r")),
      `${HEAD_LINE} unmatched=0 cleared=0 malformed=1`,
    );
  });

  test("the paste-ready line of a multi-tab key clears the row it was printed for", () => {
    const key = "pins\ttest/a.test.mts\tcode";
    const block = formatPacketVerdict(judge(key));
    assert.equal(
      block,
      `${HEAD_LINE} unmatched=1 cleared=0 malformed=0\n` +
        `- unmatched: ${SR} pins:test/a.test.mts:code raised 1->2 out-of-diff=no; disclose with: Baseline-raise: ${SR} pins:test/a.test.mts:code — <reason>`,
    );
    assert.equal(judge(key, disclosure(block)).ok, true);
  });

  test("a key holding whitespace is offered the per-fixture `*`, which clears it", () => {
    const key = "title\ttest/a.test.mts\ta title with spaces";
    const block = formatPacketVerdict(judge(key));
    assert.ok(block.endsWith(`Baseline-raise: ${SR} * — <reason>`), block);
    assert.equal(judge(key, disclosure(block)).ok, true);
  });

  test("a `*` clearance is named in the verdict, one line per blanket fixture, after the unmatched rows", () => {
    const key = "title\ttest/a.test.mts\ta title with spaces";
    const first = formatPacketVerdict(judge(key));
    assert.ok(!first.includes("- blanket:"), first);
    const cleared = formatPacketVerdict(judge(key, `Baseline-raise: ${SR} * — reviewed`));
    const lines = cleared.split("\n");
    assert.equal(lines[0], `${HEAD_LINE} unmatched=0 cleared=1 malformed=0`);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].startsWith(`- blanket: ${SR} `), cleared);
  });

  test("blanket lines come after every unmatched line, one per blanket fixture, even with several rows under one `*`", () => {
    const SB = "scripts/ci/skill-size-baseline.json";
    const SC = "test/fixtures/suite-total-baseline.json";
    const ws = (a: number) => ({ "t1\tx\ta b": a, "t2\tx\tc d": a });
    const r = evaluateBaselineRaise({
      fixtures: [pair(ws(1), ws(2), SR), pair({ "k\tx\ta b": 1 }, { "k\tx\ta b": 2 }, SB), pair({ plain: 1 }, { plain: 2 }, SC)],
      changedFiles: [],
      prBody: `Baseline-raise: ${SR} * — reviewed\nBaseline-raise: ${SB} * — reviewed`,
    });
    assert.equal(r.findings.length, 1);
    const lines = formatPacketVerdict(r).split("\n");
    const unmatchedAt = lines.map((l, i) => (l.startsWith("- unmatched:") ? i : -1)).filter((i) => i >= 0);
    const blanketAt = lines.map((l, i) => (l.startsWith("- blanket:") ? i : -1)).filter((i) => i >= 0);
    assert.equal(unmatchedAt.length, 1);
    assert.equal(blanketAt.length, 2);
    assert.ok(Math.min(...blanketAt) > Math.max(...unmatchedAt), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith(`- blanket: ${SR} `)) && lines.some((l) => l.startsWith(`- blanket: ${SB} `)));
  });

  test("the unavailable block names the reason and no rows", () => {
    assert.equal(formatPacketUnavailable("PR body unreadable"), `${HEAD_LINE} unavailable — PR body unreadable`);
  });

  test("withRegistryPolarity attaches a polarity to a registered ratchet only", () => {
    assert.equal(withRegistryPolarity({ path: FLOOR, base: null, head: null }).polarity, "floor");
    assert.equal("polarity" in withRegistryPolarity({ path: "src/a.ts", base: null, head: null }), false);
  });
});

describe("Baseline-raise disclosure round-trip (printed line fed back as the PR body)", () => {
  const FA = "test/fixtures/test-source-read-baseline.json";
  const FB = "scripts/ci/skill-size-baseline.json";
  const FC = "test/fixtures/suite-total-baseline.json";
  const FU = "scripts/ci/zizmor-baseline.json";

  const rowsOf = (n: number) => ({
    "src/plain.ts": n,
    files: { "docs/x.md": { "issue-cite": n } },
    ...toRows({ ".github/workflows/ci.yml": { artipacked: n } }),
    ...toRows({ pins: { "test/a.test.mts\tcode": n } }),
    ...toRows({ title: { "a title with spaces": n } }),
    hits: n === 1 ? ["x"] : ["x", "y", "z"],
  });
  const fixtures = [
    pair(rowsOf(1), rowsOf(2), FA),
    pair({ "src/other.ts": 1 }, { "src/other.ts": 2 }, FB),
    pair(["a"], ["a", "b"], FC),
    { path: FU, base: "{", head: "{}", polarity: "ceiling" as const },
  ];
  const evaluate = (prBody = "") => evaluateBaselineRaise({ fixtures, changedFiles: [], prBody });
  const first = evaluate();
  const block = formatPacketVerdict(first);
  const printed = block
    .split("\n")
    .filter((l) => l.startsWith("- unmatched: "))
    .map((l) => l.split("disclose with: ")[1].replace("<reason>", "reviewed"));
  const tokenOf = (line: string, fixture: string) => line.slice(`Baseline-raise: ${fixture} `.length).replace(/ — reviewed$/, "");
  const groups = new Map<string, number>();
  for (const line of printed) groups.set(line, (groups.get(line) ?? 0) + 1);

  test("each shape is offered its expected token: only the whitespace key takes `*`", () => {
    const tokens = (fixture: string) => printed.filter((l) => l.startsWith(`Baseline-raise: ${fixture} `)).map((l) => tokenOf(l, fixture));
    assert.deepEqual(tokens(FA).sort(), [
      "*",
      ".github/workflows/ci.yml:artipacked",
      "files/docs/x.md/issue-cite",
      "hits",
      "hits",
      "pins:test/a.test.mts:code",
      "src/plain.ts",
    ]);
    assert.deepEqual(tokens(FB), ["src/other.ts"]);
    assert.deepEqual(tokens(FC), ["/"]);
    assert.deepEqual(tokens(FU), ["/"]);
  });

  test("an exact-leg line clears exactly the findings printed under the same key", () => {
    let checked = 0;
    for (const [line, size] of groups) {
      const fixture = line.split(" ")[1];
      if (tokenOf(line, fixture) === "*" || fixture === FU) continue;
      const r = evaluate(line);
      assert.equal(r.cleared.length, size, line);
      assert.equal(r.findings.length, first.findings.length - size, line);
      assert.deepEqual(r.blanket, [], line);
      assert.ok(!formatPacketVerdict(r).includes("- blanket:"), line);
      checked++;
    }
    assert.equal(checked, 7);
  });

  test("an unparseable fixture stays unmatched under its own printed `/` line and under a `*` line (existing evaluator behaviour)", () => {
    const line = `Baseline-raise: ${FU} / — reviewed`;
    assert.ok(printed.includes(line), "the unparseable fixture is offered the `/` token");
    for (const body of [line, `Baseline-raise: ${FU} * — reviewed`]) {
      const r = evaluate(body);
      assert.ok(r.findings.some((f) => f.fixture === FU && f.kind === "unparseable"), body);
      assert.ok(!r.cleared.some((f) => f.fixture === FU), body);
      assert.deepEqual(r.blanket, [], body);
    }
  });

  test("every object-key shape clears one finding and the array path clears its two element rows", () => {
    const size = (token: string, fixture = FA) => groups.get(`Baseline-raise: ${fixture} ${token} — reviewed`);
    for (const t of ["src/plain.ts", "files/docs/x.md/issue-cite", ".github/workflows/ci.yml:artipacked", "pins:test/a.test.mts:code"]) {
      assert.equal(size(t), 1, t);
    }
    assert.equal(size("hits"), 2);
  });

  test("the `*` line clears every raise of its own fixture, none of another, and the verdict names it", () => {
    const line = `Baseline-raise: ${FA} * — reviewed`;
    assert.ok(printed.includes(line), "the whitespace key must be offered the per-fixture `*`");
    const r = evaluate(line);
    const inFa = first.findings.filter((f) => f.fixture === FA);
    assert.equal(r.cleared.length, inFa.length);
    assert.ok(r.cleared.every((f) => f.fixture === FA));
    assert.deepEqual(r.findings.map((f) => f.fixture).sort(), first.findings.filter((f) => f.fixture !== FA).map((f) => f.fixture).sort());
    assert.deepEqual(r.blanket, [FA]);
    assert.ok(formatPacketVerdict(r).includes(`- blanket: ${FA} `));
  });
});

describe("author-side strict CLI (main) over a temporary git repository", () => {
  const VOCAB = "scripts/ci/playbook-vocabulary-baseline.json";
  const ROW = "docs/operator-playbooks/hydra-qa.md";
  const repoWith = (baseRow: unknown, headRow: unknown, fixturePath: string = VOCAB) => {
    const root = mkdtempSync(join(tmpdir(), "baseline-raise-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(root, dirname(fixturePath)), { recursive: true });
    writeFileSync(join(root, fixturePath), JSON.stringify(baseRow));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("branch", "base");
    writeFileSync(join(root, fixturePath), JSON.stringify(headRow));
    writeFileSync(join(root, "docs.md"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    return root;
  };
  const rows = (n: number) => ({ [ROW]: { "shell-lines": n } });
  const withBody = (root: string, body: string) => {
    const bodyFile = join(root, "body.txt");
    writeFileSync(bodyFile, body);
    return bodyFile;
  };
  const exec = (argv: string[], env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void out.push(a.join(" "));
    try {
      return { code: main(argv, env), out: out.join("\n") };
    } finally {
      console.log = log;
      console.error = err;
    }
  };
  const strict = (root: string, bodyFile: string, base = "base") =>
    exec(["--base", base, "--head", "HEAD", "--root", root, "--strict", "--body-file", bodyFile]);
  const cleanup = (root: string) => rmSync(root, { recursive: true, force: true });

  test("strict: a raised row with no Baseline-raise line exits 1 and prints the paste-ready line", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const r = strict(root, withBody(root, "no disclosure"));
      assert.equal(r.code, 1);
      assert.match(r.out, /disclose with: Baseline-raise: scripts\/ci\/playbook-vocabulary-baseline\.json /);
    } finally {
      cleanup(root);
    }
  });

  test("strict: a line whose fixture and key are separated by a pipe exits 1 and is listed malformed", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const r = strict(root, withBody(root, `Baseline-raise: ${VOCAB} | ${ROW}/shell-lines — reviewed`));
      assert.equal(r.code, 1);
      assert.match(r.out, /malformed line: Baseline-raise: .* \| /);
    } finally {
      cleanup(root);
    }
  });

  test("strict: a well-formed line for the raised row exits 0", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const r = strict(root, withBody(root, `Baseline-raise: ${VOCAB} ${ROW}/shell-lines — one new fenced line`));
      assert.equal(r.code, 0);
    } finally {
      cleanup(root);
    }
  });

  test("--body-file wins over env PR_BODY", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const good = withBody(root, `Baseline-raise: ${VOCAB} ${ROW}/shell-lines — reason`);
      const r = exec(["--base", "base", "--head", "HEAD", "--root", root, "--strict", "--body-file", good], { PR_BODY: "none" });
      assert.equal(r.code, 0);
    } finally {
      cleanup(root);
    }
  });

  test("strict: the tab-free <path>:<counter> spelling clears a raised tab-joined flat key, and an unrelated line does not", () => {
    const fixture = duplicateRatchet.policy.baseline;
    const file = "docs/operator-playbooks/b.md";
    const root = repoWith({ [`${file}\tintra`]: 1 }, { [`${file}\tintra`]: 2 }, fixture);
    try {
      const cleared = strict(root, withBody(root, `Baseline-raise: ${fixture} ${file}:intra — reviewed`));
      assert.equal(cleared.code, 0);
      const wrong = strict(root, withBody(root, `Baseline-raise: ${fixture} ${file}:other — reviewed`));
      assert.equal(wrong.code, 1);
    } finally {
      cleanup(root);
    }
  });

  test("strict: env PR_BODY is read when --body-file is absent", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const line = `Baseline-raise: ${VOCAB} ${ROW}/shell-lines — reason`;
      assert.equal(exec(["--base", "base", "--head", "HEAD", "--root", root, "--strict"], { PR_BODY: line }).code, 0);
      assert.equal(exec(["--base", "base", "--head", "HEAD", "--root", root, "--strict"], { PR_BODY: "" }).code, 1);
    } finally {
      cleanup(root);
    }
  });

  test("strict: an unresolvable --base exits 3, never 0", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const r = strict(root, withBody(root, ""), "no-such-ref");
      assert.equal(r.code, 3);
    } finally {
      cleanup(root);
    }
  });

  test("strict: an unreadable --body-file exits 3", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      assert.equal(strict(root, join(root, "missing.txt")).code, 3);
    } finally {
      cleanup(root);
    }
  });

  test("strict: --body-file with no value is a usage error, never a fallback to env PR_BODY", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const env = { PR_BODY: `Baseline-raise: ${VOCAB} ${ROW}/shell-lines — reason` };
      const common = ["--base", "base", "--head", "HEAD", "--root", root];
      assert.equal(exec([...common, "--strict", "--body-file"], env).code, 2);
      assert.equal(exec([...common, "--body-file", "--strict"], env).code, 2);
    } finally {
      cleanup(root);
    }
  });

  test("non-strict: an unresolvable --base still exits 0 with a could-not-run warning", () => {
    const root = repoWith(rows(1), rows(2));
    try {
      const r = exec(["--base", "no-such-ref", "--head", "HEAD", "--root", root], { PR_BODY: "" });
      assert.equal(r.code, 0);
      assert.match(r.out, /::warning title=baseline-raise::check could not run/);
    } finally {
      cleanup(root);
    }
  });
});

describe("never-throw baseline rows keyed on an argument-free subject (end to end)", () => {
  const NT = "scripts/ci/never-throw-baseline.json";
  const FILE = "scripts/x.ts";
  const counts = (src: string): Record<string, number> => {
    const r = scanSource(FILE, src);
    assert.equal(r.ok, true);
    const out: Record<string, number> = {};
    if (r.ok) for (const f of r.findings) out[findingKey(FILE, f)] = (out[findingKey(FILE, f)] ?? 0) + 1;
    return out;
  };
  const nt = (base: string, head: string) =>
    evaluateBaselineRaise({ fixtures: [pair(counts(base), counts(head), NT, "ceiling")], changedFiles: [FILE], prBody: "" });

  test("an edit confined to an argument list of a flagged await raises no finding", () => {
    const base = "/** never throws */\nasync function main() { await run(1); }";
    assert.equal(Object.keys(counts(base)).length, 1, "the fixture must carry a flagged await");
    const r = nt(base, "/** never throws */\nasync function main() { await run(2, { retry: true }); }");
    assert.equal(r.ok, true);
    assert.equal(r.findings.length, 0);
  });

  test("an added unguarded await is one loosening finding", () => {
    const r = nt("/** never throws */\nasync function main() { await run(1); }", "/** never throws */\nasync function main() { await run(1); await other(); }");
    assert.equal(r.ok, false);
    assert.equal(r.findings.length, 1);
  });
});
