import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scanSource, findingKey, reduceSubject, neverThrowRatchet } from "../scripts/ci/never-throw-scan.ts";

function kinds(src: string): string[] {
  const r = scanSource("x.ts", src);
  assert.equal(r.ok, true);
  return r.ok ? r.findings.map((f) => f.kind) : [];
}

describe("never-throw-scan scanSource", () => {
  it("ignores a file header comment before an import", () => {
    assert.deepEqual(
      kinds(`/** never throws */\nimport x from "y";\nasync function f() { await x(); }`),
      [],
    );
  });

  it("flags an unguarded await in a claiming function", () => {
    assert.deepEqual(kinds(`/** never throws */\nexport async function f() { await g(); }`), [
      "unguarded-await",
    ]);
  });

  it("does not flag awaits inside try/catch", () => {
    assert.deepEqual(
      kinds(`/** never raises */\nasync function f() { try { await g(); } catch (e) { return 1; } }`),
      [],
    );
  });

  it("treats try/finally without catch as unguarded", () => {
    assert.deepEqual(
      kinds(`/** never throws */\nasync function f() { try { await g(); } finally { await h(); } }`),
      ["unguarded-await", "unguarded-await"],
    );
  });

  it("flags awaits and throws in a catch body", () => {
    assert.deepEqual(
      kinds(`/** never throws */\nasync function f() { try { g(); } catch (e) { await h(); throw e; } }`),
      ["unguarded-await", "unguarded-throw"],
    );
  });

  it("flags known-thrower calls incl. member form", () => {
    assert.deepEqual(
      kinds(`/** returns a result object */\nfunction f(s: string) { JSON.parse(s); fs.readFileSync(s); }`),
      ["unguarded-call", "unguarded-call"],
    );
  });

  it("does not attribute nested function bodies to the outer function", () => {
    assert.deepEqual(
      kinds(`/** never throws */\nfunction f() { try { return async () => { await g(); }; } catch { return null; } }`),
      [],
    );
  });

  it("does not attribute an unguarded nested arrow body to the outer function", () => {
    // The nested arrow sits OUTSIDE any try/catch, so only the function
    // boundary check keeps its await/throw from being flagged on `f`.
    assert.deepEqual(
      kinds(`/** never throws */\nfunction f() { const h = async () => { await g(); throw new Error("x"); }; return h; }`),
      [],
    );
  });

  it("treats await x().catch() as guarded", () => {
    assert.deepEqual(kinds(`/** never throws */\nasync function f() { await g().catch(() => 1); }`), []);
  });

  it("attaches comments on export const arrows and class members", () => {
    assert.deepEqual(kinds(`/** never throws */\nexport const f = async () => { await g(); };`), [
      "unguarded-await",
    ]);
    assert.deepEqual(kinds(`class K { /** never raises */ async m() { await g(); } }`), [
      "unguarded-await",
    ]);
  });

  it("does not scan functions without their own claim", () => {
    assert.deepEqual(kinds(`async function f() { await g(); throw new Error("x"); }`), []);
  });

  it("returns ok:false rather than throwing on a crash input", () => {
    const r = scanSource("x.ts", undefined as unknown as string);
    assert.equal(r.ok, false);
  });
});

describe("never-throw-scan advisory wiring", () => {
  it("stays advisory: wired only in advisory-checks and never scans the live tree", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const advisory = readFileSync(join(root, ".github/workflows/advisory-checks.yml"), "utf8");
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    assert.match(advisory, /if: always\(\)\n\s+run: npx tsx scripts\/ci\/never-throw-scan\.ts/);
    assert.equal(ci.includes("never-throw-scan"), false);
    const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
    assert.equal(self.includes("scanTracked" + "Files("), false);
  });
});

function keysOf(src: string): string[] {
  const r = scanSource("a.ts", src);
  assert.equal(r.ok, true);
  return r.ok ? r.findings.map((f) => findingKey("a.ts", f)).sort() : [];
}

const CLAIM = "/** never throws */\n";

describe("never-throw-scan subject keys", () => {
  it("an argument edit inside an already-flagged await leaves the key multiset unchanged", () => {
    const before = keysOf(`${CLAIM}async function f() { await g("capacity", 1); }`);
    const after = keysOf(`${CLAIM}async function f() { await g(\n  "allocation",\n  resolveRepo(),\n); }`);
    assert.deepEqual(after, before);
    assert.deepEqual(before, ["unguarded-await\ta.ts\tf\tg"]);
  });

  it("an argument or message edit leaves throw and known-thrower call keys unchanged", () => {
    const a = keysOf(`${CLAIM}function f(s: string) { JSON.parse(s); throw new HydraError("one"); }`);
    const b = keysOf(`${CLAIM}function f(s: string) { JSON.parse(s + "x"); throw new HydraError("two", 2); }`);
    assert.deepEqual(b, a);
  });

  it("a new unguarded await with a new subject adds a key", () => {
    const before = keysOf(`${CLAIM}async function f() { await g(1); }`);
    const after = keysOf(`${CLAIM}async function f() { await g(1); await h(2); }`);
    assert.equal(new Set(after).size, new Set(before).size + 1);
  });

  it("a second unguarded await of the same subject raises the key's count", () => {
    const before = keysOf(`${CLAIM}async function f() { await g(1); }`);
    const after = keysOf(`${CLAIM}async function f() { await g(1); await g(2); }`);
    assert.equal(before.length, 1);
    assert.deepEqual(after, [before[0], before[0]]);
  });

  it("every row key has exactly four tab fields and the subject has no whitespace", () => {
    const keys = keysOf(
      `${CLAIM}async function f() { await (a.b ?? c)(\n 1\n); await r.get(1).then(x); throw new E("m  n"); }`,
    );
    assert.ok(keys.length >= 3);
    for (const k of keys) {
      const fields = k.split("\t");
      assert.equal(fields.length, 4);
      assert.doesNotMatch(fields[3], /\s/);
    }
  });
});

describe("never-throw-scan reduceSubject", () => {
  function reduceOf(expr: string, wrapAwait = true): string {
    const sf = ts.createSourceFile("m.ts", `async function f() { ${wrapAwait ? "await " : ""}${expr}; }`, ts.ScriptTarget.Latest, true);
    let out = "";
    const visit = (n: ts.Node): void => {
      if (out) return;
      if (ts.isAwaitExpression(n)) out = reduceSubject(n.expression);
      else if (!wrapAwait && ts.isExpressionStatement(n)) out = reduceSubject(n.expression);
      else ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  }

  it("reduces identifiers, property chains and calls, dropping receivers' arguments", () => {
    assert.equal(reduceOf("g(1)"), "g");
    assert.equal(reduceOf("r.get(1)"), "r.get");
    assert.equal(reduceOf("cache.get(1)"), "cache.get");
    assert.equal(reduceOf("a.b(1).c(2)"), "a.b().c");
    assert.equal(reduceOf("this.x.y(1)"), "this.x.y");
  });

  it("keeps new.<callee> and element-access markers and unwraps parens, non-null, as and satisfies", () => {
    assert.equal(reduceOf("new Promise(r)", false), "new.Promise");
    assert.equal(reduceOf("a[0].b(1)"), "a[].b");
    assert.equal(reduceOf("(g!)(1)"), "g");
    assert.equal(reduceOf("(g as F)<T>(1)"), "g");
    assert.equal(reduceOf("(g satisfies F)(1)"), "g");
  });

  it("falls back to <expr> for anything else instead of throwing", () => {
    assert.equal(reduceOf("(a ?? b)()"), "<expr>");
    assert.equal(reduceOf("(x ? y : z)"), "<expr>");
  });
});

describe("never-throw-scan baseline", () => {
  it("keys carry no line numbers", () => {
    const k = findingKey("a.ts", { kind: "unguarded-await", fnName: "f", subject: "g" });
    assert.equal(k, "unguarded-await\ta.ts\tf\tg");
  });

  it("is a counted ceiling ratchet that stays advisory", () => {
    const p = neverThrowRatchet.policy;
    assert.deepEqual([p.shape, p.polarity, p.enforcement], ["counted", "ceiling", "advisory"]);
  });

  it("verdict() reports a second identical finding as added", async () => {
    const dir = mkdtempSync(join(tmpdir(), "never-throw-"));
    try {
      const key = findingKey("a.ts", { kind: "unguarded-await", fnName: "f", subject: "g" });
      writeFileSync(join(dir, "b.json"), JSON.stringify({ [key]: 1 }));
      const { defineRatchet } = await import("../scripts/ci/ratchet.ts");
      const r = defineRatchet({ ...neverThrowRatchet.policy, baseline: "b.json", measure: async () => [key, key] });
      const v = await r.verdict(dir);
      assert.deepEqual(v.added, [key]);
      assert.match(v.advice, /a\.ts \| f \| g/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
