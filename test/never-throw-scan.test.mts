import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSource, scanSources, findingKey, neverThrowRatchet } from "../scripts/ci/never-throw-scan.ts";

function kinds(src: string): string[] {
  const r = scanSource("x.ts", src);
  assert.equal(r.ok, true);
  return r.ok ? r.findings.map((f) => f.kind) : [];
}

function kinds2(src: string, treeWide: ReadonlySet<string>): string[] {
  const r = scanSource("x.ts", src, treeWide);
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

  it("honours a helper imported from a file where it is proven, but not a method of the same name", () => {
    const src =
      `import { guarded } from "./g.ts";\n/** never throws */\nasync function f(o: any) { await guarded(1); await o.guarded(1); }`;
    const r = scanSource("x.ts", src, new Set(["guarded"]));
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok ? r.findings.map((x) => x.text) : [], ["await o.guarded(1)"]);
  });

  it("does not trust a tree-proven name the file neither imports nor declares", () => {
    const src = `/** never throws */\nasync function f() { await guarded(1); }`;
    assert.deepEqual(kinds2(src, new Set(["guarded"])), ["unguarded-await"]);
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

  it("vetoes a cross-file import when another file declares the same name without catching", () => {
    const helper = `export async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n`;
    const user = `import { safe } from "./h.ts";\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
    const other = `export const safe = async (fn: () => Promise<number>) => await fn();\n`;
    const clean = scanSources(new Map([["h.ts", helper], ["u.ts", user]]));
    assert.deepEqual(clean.ok ? clean.keys : ["crash"], []);
    const vetoed = scanSources(new Map([["h.ts", helper], ["u.ts", user], ["o.ts", other]]));
    assert.equal(vetoed.ok ? vetoed.keys.length : -1, 1);
  });

  it("a file that declares a name itself never inherits trust for it from another file", () => {
    const helper = `export async function safe(fn: () => Promise<number>) { try { return await fn(); } catch { return 0; } }\n`;
    const user = `const safe = async (fn: () => Promise<number>) => await fn();\n/** never throws */\nasync function f() { return await safe(() => g()); }`;
    const r = scanSources(new Map([["h.ts", helper], ["u.ts", user]]));
    assert.equal(r.ok ? r.keys.length : -1, 1);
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

describe("never-throw-scan baseline", () => {
  it("keys carry no line numbers", () => {
    const k = findingKey("a.ts", { kind: "unguarded-await", fnName: "f", text: "await g()" });
    assert.equal(k, "unguarded-await\ta.ts\tf\tawait g()");
  });

  it("is a counted ceiling ratchet that stays advisory", () => {
    const p = neverThrowRatchet.policy;
    assert.deepEqual([p.shape, p.polarity, p.enforcement], ["counted", "ceiling", "advisory"]);
  });

  it("verdict() reports a second identical finding as added", async () => {
    const dir = mkdtempSync(join(tmpdir(), "never-throw-"));
    try {
      const key = findingKey("a.ts", { kind: "unguarded-await", fnName: "f", text: "await g()" });
      writeFileSync(join(dir, "b.json"), JSON.stringify({ [key]: 1 }));
      const { defineRatchet } = await import("../scripts/ci/ratchet.ts");
      const r = defineRatchet({ ...neverThrowRatchet.policy, baseline: "b.json", measure: async () => [key, key] });
      const v = await r.verdict(dir);
      assert.deepEqual(v.added, [key]);
      assert.match(v.advice, /a\.ts \| f \| await g\(\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
