import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scanSource, scanSources, findingKey, reduceSubject, neverThrowRatchet } from "../scripts/ci/never-throw-scan.ts";

function kinds(src: string): string[] {
  const r = scanSource("x.ts", src);
  assert.equal(r.ok, true);
  return r.ok ? r.findings.map((f) => f.kind) : [];
}

const SAFE = `export async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n`;
const USER = (spec: string) => `import { safe } from "${spec}";\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
const SAFE_KEY = findingKey("u.ts", { kind: "unguarded-await", fnName: "f", subject: "safe" });

function treeKeys(files: Record<string, string>): string[] {
  const r = scanSources(new Map(Object.entries(files)));
  assert.equal(r.ok, true);
  return r.ok ? r.keys : [];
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

  it("treats an await of a same-file helper that catches around its callback as guarded", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      [],
    );
  });

  it("still reports an await of a same-shaped helper with no catch", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } finally { cleanup(); } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("still reports a helper whose catch arm rethrows", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch (e) { throw e; } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("does not trust a helper name alone when the try never runs a callback parameter", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { log(); } catch { /* x */ } return await fn(); }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("honours a helper imported from the file where it is proven", () => {
    assert.deepEqual(treeKeys({ "h.ts": SAFE, "u.ts": USER("./h.ts") }), []);
  });

  it("resolves a .js import specifier to the tracked .ts file", () => {
    assert.deepEqual(treeKeys({ "h.ts": SAFE, "u.ts": USER("./h.js") }), []);
  });

  it("does not trust a method of the same name as an imported proven helper", () => {
    const user = `import { safe } from "./h.ts";\n/** never throws */\nasync function f(o: any) { await o.safe(1); }`;
    assert.deepEqual(treeKeys({ "h.ts": SAFE, "u.ts": user }), [findingKey("u.ts", { kind: "unguarded-await", fnName: "f", subject: "o.safe" })]);
  });

  it("does not trust a proven name the file neither imports nor declares", () => {
    const user = `/** never throws */\nasync function f() { return await safe(() => g()); }`;
    assert.deepEqual(treeKeys({ "h.ts": SAFE, "u.ts": user }), [SAFE_KEY]);
  });

  it("trusts an import only from the file its specifier resolves to, not another file that proves the same name", () => {
    const notCatching = `export const safe = async (fn: () => Promise<number>) => await fn();\n`;
    assert.deepEqual(treeKeys({ "h.ts": notCatching, "p.ts": SAFE, "u.ts": USER("./h.ts") }), [SAFE_KEY]);
  });

  it("does not trust a bare package specifier even when a tracked file proves that name", () => {
    assert.deepEqual(treeKeys({ "h.ts": SAFE, "u.ts": USER("some-package") }), [SAFE_KEY]);
  });

  it("still reports an await of a helper whose callback call is not awaited inside the try", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return fn(); } catch { return 0; } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("still reports an await of a helper that also calls its callback outside the try", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { await fn(); } catch { /* x */ } return await fn(); }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("still reports an await of a helper that returns its callback outside the try", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { await fn(); } catch { /* x */ } return fn; }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("still reports an await of a helper that calls a callback synchronously in its catch arm", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>, fb: () => number) { try { return await fn(); } catch { return fb(); } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g(), () => 0); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("does not trust a parameter that shares the name of a proven helper", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n` +
          `/** never throws */\nasync function f(safe: (fn: () => Promise<number>) => Promise<number>) { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("does not trust a destructured local that shares the name of a proven helper", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n` +
          `/** never throws */\nasync function f(deps: any) { const { safe } = deps; return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("trusts a local arrow helper declared inside the claiming function when it proves catching", () => {
    assert.deepEqual(
      kinds(
        `/** never throws */\nasync function f() { const guard = async (fn: () => Promise<number>) => { try { return await fn(); } catch { return 0; } }; return await guard(() => g()); }`,
      ),
      [],
    );
  });

  it("reports an await of a local arrow helper that does not catch", () => {
    assert.deepEqual(
      kinds(
        `/** never throws */\nasync function f() { const guard = async (fn: () => Promise<number>) => await fn(); return await guard(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("trusts an arrow-function helper declared at file level", () => {
    assert.deepEqual(
      kinds(
        `const safe = async (fn: () => Promise<number>) => { try { return await fn(); } catch { return 0; } };\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      [],
    );
  });

  it("an unguarded await in a helper's catch arm disqualifies it", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return await cleanup(); } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("vetoes a name when any same-file declaration of it does not catch", () => {
    const good = `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n`;
    const bad = `const safe = async (fn: () => Promise<number>) => await fn();\n`;
    assert.deepEqual(
      kinds(good + bad + `/** never throws */\nasync function f() { return await safe(() => g()); }`),
      ["unguarded-await"],
    );
  });

  for (const [label, other] of [
    ["a call-result const", `export const safe = makeThrowingWrapper();\n`],
    ["an export alias", `async function thrower() { throw new Error("x"); }\nexport { thrower as safe };\n`],
    ["a class", `export class safe {}\n`],
    ["a non-catching arrow", `export const safe = async (fn: () => Promise<number>) => await fn();\n`],
  ] as const) {
    it(`reports an await of an import whose declaring file binds the name as ${label}`, () => {
      assert.deepEqual(treeKeys({ "h.ts": other, "u.ts": USER("./h.ts") }), [SAFE_KEY]);
    });
  }

  it("keeps a local catching helper trusted when it is exported by a plain specifier list", () => {
    const helper = `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\nexport { safe };\n`;
    assert.deepEqual(treeKeys({ "h.ts": helper, "u.ts": USER("./h.ts") }), []);
  });

  it("does not trust a helper imported through an export alias", () => {
    const helper = `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\nexport { safe as safe2 };\n`;
    const user = `import { safe2 as safe } from "./h.ts";\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
    assert.deepEqual(treeKeys({ "h.ts": helper, "u.ts": user }), [SAFE_KEY]);
  });

  it("a helper that returns an un-awaited call outside its try is not proven catching", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { await fn(); } catch { /* x */ } return riskyAsync(); }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("a helper that returns a parameter is not proven catching", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>, p: Promise<number>) { try { await fn(); } catch { /* x */ } return p; }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g(), h()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("a helper that returns a plain data parameter stays proven catching", () => {
    assert.deepEqual(
      kinds(
        `async function safe<T>(fn: () => Promise<T>, fallback: T) { try { return await fn(); } catch { return fallback; } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g(), 0); }`,
      ),
      [],
    );
  });

  it("a helper whose catch arm returns Promise.reject is not proven catching", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch (e) { return Promise.reject(e); } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      ["unguarded-await"],
    );
  });

  it("a helper that returns only awaited calls and plain values stays proven catching", () => {
    assert.deepEqual(
      kinds(
        `async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n` +
          `/** never throws */\nasync function f() { return await safe(() => g()); }`,
      ),
      [],
    );
  });

  it("terminates on a nested helper that awaits itself and reports the await", () => {
    const src = `/** never throws */\nasync function f() {\n  const loop = async (fn: () => Promise<number>) => { try { await fn(); } catch { /* x */ } return await loop(fn); };\n  return await loop(() => g());\n}`;
    assert.deepEqual(kinds(src), ["unguarded-await"]);
  });

  it("a catching helper alongside an unrelated differently-named const stays trusted", () => {
    const helper = `export async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\nexport const other = makeThing();\n`;
    const user = `import { safe } from "./h.ts";\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
    assert.deepEqual(treeKeys({ "h.ts": helper, "u.ts": user }), []);
  });

  it("a file that declares a name itself never inherits trust for it from another file", () => {
    const helper = `export async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n`;
    const user = `const safe = async (fn: () => Promise<number>) => await fn();\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
    assert.deepEqual(treeKeys({ "h.ts": helper, "u.ts": user }), [SAFE_KEY]);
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
