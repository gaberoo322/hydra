/**
 * test/ratchets-tighten.test.mts — the registry-wide tighten walker (scripts/ci/ratchets-tighten.ts)
 * over a fixture registry of stub ratchets, never the live tree. The per-ratchet file semantics
 * (lowering, idempotence, never loosening) are pinned in test/ratchet.test.mts.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

const { tightenAll, main } = await import("../scripts/ci/ratchets-tighten.ts");

type Tighten = {
  crashed?: true;
  advice: string;
  lowered: Array<{ key: string; from: number; to: number }>;
  removed: string[];
  blocked: Array<{ key: string; baseline: number; measured: number }>;
  written: boolean;
};

function stub(id: string, result: Partial<Tighten>, polarity: "ceiling" | "floor" = "ceiling") {
  const calls: string[] = [];
  const row = {
    kind: "ratchet" as const,
    ratchet: {
      policy: { id, baseline: `${id}.json`, polarity },
      tighten: async (root?: string): Promise<Tighten> => {
        calls.push(root ?? "");
        return { advice: "", lowered: [], removed: [], blocked: [], written: false, ...result };
      },
    },
  };
  return { row: row as never, calls };
}

describe("ratchets-tighten: tightenAll over a fixture registry", () => {
  test("changes are printed per ratchet and summed; exit 0 when nothing is blocked", async () => {
    const a = stub("a", { written: true, lowered: [{ key: "k", from: 3, to: 1 }], removed: ["gone"] });
    const b = stub("b", {});
    const lines: string[] = [];
    const res = await tightenAll([a.row, b.row], "/root", (l) => lines.push(l));
    assert.equal(res.code, 0);
    assert.deepEqual([res.written, res.lowered, res.removed, res.blocked, res.crashed], [1, 1, 1, 0, 0]);
    assert.ok(lines.includes("[a] a.json: lowered k 3 -> 1"));
    assert.ok(lines.includes("[a] a.json: removed gone"));
    assert.deepEqual(a.calls, ["/root"]);
  });

  test("a blocked row is named with baseline and measured counts and the exit is 1", async () => {
    const a = stub("a", { blocked: [{ key: "up", baseline: 1, measured: 2 }] });
    const lines: string[] = [];
    const res = await tightenAll([a.row], "/root", (l) => lines.push(l));
    assert.equal(res.code, 1);
    assert.equal(res.blocked, 1);
    assert.ok(lines.includes("[a] a.json: 1 row(s) over the ceiling left untouched:"));
    assert.ok(lines.includes("  - up (baseline 1, measured 2)"));
  });

  test("external, fixture and floor rows are skipped and never tightened", async () => {
    const floor = stub("f", {}, "floor");
    const rows = [
      floor.row,
      { kind: "external", id: "e", baseline: "e.json", polarity: "ceiling", enforcement: "required", owner: "x" } as never,
      { kind: "fixture", id: "q", baseline: "q.json", owner: "x" } as never,
    ];
    const res = await tightenAll(rows, "/root", () => {});
    assert.equal(res.code, 0);
    assert.equal(res.skipped, 3);
    assert.deepEqual(floor.calls, []);
  });

  test("a crashed ratchet is reported, the walk continues, and the exit is 2 over a blocked 1", async () => {
    const boom = stub("boom", { crashed: true, advice: "[boom] measure exploded" });
    const blocked = stub("c", { blocked: [{ key: "k", baseline: 1, measured: 2 }] });
    const after = stub("d", { written: true, removed: ["x"] });
    const lines: string[] = [];
    const res = await tightenAll([boom.row, blocked.row, after.row], "/root", (l) => lines.push(l));
    assert.equal(res.code, 2);
    assert.equal(res.crashed, 1);
    assert.equal(res.written, 1);
    assert.ok(lines.includes("[boom] measure exploded"));
    assert.deepEqual(after.calls, ["/root"]);
  });

  test("the result names the written files, every walked ceiling baseline and the crashed ids", async () => {
    const wrote = stub("w", { written: true, removed: ["x"] });
    const clean = stub("c", {});
    const boom = stub("boom", { crashed: true, advice: "[boom] exploded" });
    const floor = stub("f", {}, "floor");
    const res = await tightenAll([wrote.row, clean.row, boom.row, floor.row], "/root", () => {});
    assert.deepEqual(res.files, ["w.json"]);
    assert.deepEqual(res.baselines, ["w.json", "c.json", "boom.json"]);
    assert.deepEqual(res.crashedIds, ["boom"]);
  });

  test("main rejects any flag with exit 2 before touching a ratchet", async () => {
    assert.equal(await main(["--dry-run"]), 2);
  });

  async function captureMain(argv: string[], rows: unknown[]) {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void out.push(a.join(" "));
    console.error = (...a: unknown[]) => void err.push(a.join(" "));
    try {
      const code = await main(argv, rows as never, "/root");
      return { code, out, err };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  test("main --json prints exactly one parseable result line on stdout and the human lines on stderr", async () => {
    const a = stub("a", { written: true, lowered: [{ key: "k", from: 3, to: 1 }] });
    const { code, out, err } = await captureMain(["--json"], [a.row]);
    assert.equal(code, 0);
    assert.equal(out.length, 1);
    const parsed = JSON.parse(out[0]);
    assert.deepEqual(parsed.files, ["a.json"]);
    assert.deepEqual(parsed.baselines, ["a.json"]);
    assert.deepEqual(parsed.crashedIds, []);
    assert.ok(err.includes("[a] a.json: lowered k 3 -> 1"));
  });

  test("main without --json keeps the human lines on stdout and prints no JSON line", async () => {
    const a = stub("a", { written: true, lowered: [{ key: "k", from: 3, to: 1 }] });
    const { out, err } = await captureMain([], [a.row]);
    assert.ok(out.includes("[a] a.json: lowered k 3 -> 1"));
    assert.ok(out.every((l) => !l.startsWith("{")));
    assert.deepEqual(err, []);
  });
});
