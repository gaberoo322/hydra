/**
 * test/playbook-reference-check.test.mts — the playbook reference check
 * (issue #5499): every path, route, npm script, ADR number and attributed code
 * symbol an operator playbook cites must resolve, or sit in the shrink-only
 * baseline.
 *
 * The unit cases feed synthetic playbook text through the exported pure
 * functions against a fake World, so the scanner is proven non-vacuous without
 * touching the filesystem. The last case runs the real check over the real
 * playbooks: that is the gate.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

const {
  extractReferences,
  findUnresolved,
  routeResolves,
  looksLikeSymbol,
  attributedSymbols,
  referenceRatchet,
  listPlaybooks,
  EXAMPLE_MARKER,
} = await import("../scripts/ci/playbook-reference-check.ts");

const PB = "docs/operator-playbooks/hydra-example.md";
const TARGET_PB = "docs/operator-playbooks/hydra-target-example.md";

const FILES: Record<string, string> = {
  "src/live.ts": "export const LIVE_CONSTANT = 1;\nexport function liveHelper() {}\n",
  "scripts/tool.py": "def handle_stall():\n    pass\n",
  "docs/notes.md": "notes",
};
const world = {
  pathExists: (p: string) => p in FILES || p === "src/redis/",
  fileText: (p: string) => FILES[p] ?? null,
  routes: ["/api/health", "/api/tier", "/api/design-concepts/:slug", "/api/autopilot/board/promote"],
  npmScripts: new Set(["test", "test:file"]),
  adrNumbers: new Set(["0004", "0005", "0047"]),
  supersededAdrs: new Set(["0004"]),
};

function unresolved(text: string, file = PB): string[] {
  return findUnresolved(file, text, world).map((r) => `${r.kind} ${r.ref}`);
}

describe("playbook-reference-check: dead references are caught", () => {
  test("a dead path fails; a live one passes", () => {
    assert.deepEqual(unresolved("Read `src/live.ts` then `src/gone.ts`."), ["path src/gone.ts"]);
  });

  test("a dead directory cite in a code span fails; a live one passes", () => {
    assert.deepEqual(unresolved("Under `src/redis/` and `src/vanished/`."), [
      "path src/vanished/",
    ]);
  });

  test("a dead route fails; a live one passes, including behind a host and port", () => {
    assert.deepEqual(
      unresolved("curl http://localhost:4000/api/health and http://localhost:4000/api/backlog"),
      ["route /api/backlog"],
    );
  });

  test("a dead npm script fails; a live one passes", () => {
    assert.deepEqual(unresolved("Run `npm run test:file` not `npm run deadcode:ledger`."), [
      "npm deadcode:ledger",
    ]);
  });

  test("a missing ADR number fails; a present one passes", () => {
    assert.deepEqual(unresolved("See ADR-0005 and ADR-9999."), ["adr 9999"]);
  });

  test("a symbol the named file no longer contains fails, in either order", () => {
    assert.deepEqual(
      unresolved(
        "`LIVE_CONSTANT` in `src/live.ts`, `GONE_CONSTANT` in `src/live.ts`.\n" +
          "`scripts/tool.py`'s `_handle_removed`; `scripts/tool.py`'s `handle_stall`.\n" +
          "`liveHelper()` (in `src/live.ts`) and `deadHelper()` (in `src/live.ts`).",
      ),
      [
        "symbol src/live.ts#GONE_CONSTANT",
        "symbol scripts/tool.py#_handle_removed",
        "symbol src/live.ts#deadHelper",
      ],
    );
  });

  test("a cite of a superseded ADR fails; an accepted one passes", () => {
    assert.deepEqual(unresolved("Per ADR-0004 and ADR-0005."), ["superseded-adr 0004"]);
  });

  test("a symbol must match as a whole identifier, not a substring", () => {
    assert.deepEqual(unresolved("`LIVE_CONST` in `src/live.ts`"), ["symbol src/live.ts#LIVE_CONST"]);
  });

  test("the reported line is the 1-based line of the first cite", () => {
    const [ref] = findUnresolved(PB, "ok\n\nsee `src/gone.ts`\nagain `src/gone.ts`\n", world);
    assert.deepEqual(ref, { kind: "path", ref: "src/gone.ts", line: 3 });
  });
});

describe("playbook-reference-check: what is deliberately not a reference", () => {
  test("an opt-out-marked example line passes", () => {
    assert.deepEqual(unresolved("Bad: `src/gone.ts` <!-- ref-check: example -->"), []);
    assert.deepEqual(unresolved("touch src/gone.ts  # ref-check: example"), []);
  });

  test("an opt-out block passes, and checking resumes after it", () => {
    assert.deepEqual(
      unresolved(
        "<!-- ref-check: example-start -->\n`src/gone.ts`\nnpm run nope\n" +
          "<!-- ref-check: example-end -->\n`src/after.ts`\n",
      ),
      ["path src/after.ts"],
    );
  });

  test("templates and placeholders are not paths", () => {
    assert.deepEqual(
      unresolved("`docs/adr/NNNN-kebab-slug.md`, `test/<name>.test.mts`, `test/*.test.mts`"),
      [],
    );
  });

  test("a path under another root is not a repo cite; one under the main checkout is", () => {
    assert.deepEqual(unresolved('"$TARGET_WS/docs/agents/domain.md" and <target>/docs/x.md'), []);
    assert.deepEqual(unresolved("cat ~/hydra/docs/missing.md $HOME/hydra/docs/notes.md"), [
      "path docs/missing.md",
    ]);
  });

  test("a source path under src/api/ is a path, never a route", () => {
    assert.deepEqual(unresolved("`src/api/autopilot.ts`"), ["path src/api/autopilot.ts"]);
  });

  test("a route with a placeholder segment matches a parameterised route", () => {
    assert.deepEqual(unresolved("GET /api/design-concepts/issue-$N and /api/tier?files=a,b"), []);
  });

  test("a route family prefix resolves; a response-field suffix is dropped", () => {
    assert.equal(routeResolves("/api/autopilot", world.routes), true);
    assert.equal(routeResolves("/api/autopilot/board/demote", world.routes), false);
    assert.deepEqual(unresolved("compare `/api/health.deployedSha`"), []);
  });

  test("Target-side npm scripts and Target routes are not checked", () => {
    assert.deepEqual(unresolved("Run `npm run e2e:smoke`.", TARGET_PB), []);
    assert.deepEqual(unresolved("a Target-side `npm run deadcode:ledger` concern"), []);
    assert.deepEqual(unresolved('(cd "$TARGET_APP_DIR" && npm run deadcode:ledger)'), []);
    assert.deepEqual(unresolved("the Target board: `npm run deadcode:ledger`"), [
      "npm deadcode:ledger",
    ]);
    assert.deepEqual(unresolved('curl "$TARGET_WEB_URL/api/health/full"'), []);
    assert.deepEqual(unresolved('curl "${TARGET_WEB_URL}/api/health/full"'), []);
  });

  test("an ordinary lowercase word next to a file is not a symbol", () => {
    assert.equal(looksLikeSymbol("model"), false);
    assert.equal(looksLikeSymbol("VERIFIER_CORE_PATHS"), true);
    assert.equal(looksLikeSymbol("stuckSignalKey"), true);
    assert.equal(looksLikeSymbol("decide()"), true);
    assert.deepEqual(unresolved("the `model` column of `src/live.ts`"), []);
  });

  test("a symbol merely listed beside a file is not attributed to it", () => {
    assert.deepEqual(
      unresolved(
        "`GONE_CONSTANT`, `src/live.ts` and `OTHER_GONE` and `src/live.ts`.\n" +
          "`src/live.ts`, `GONE_CONSTANT`; `src/live.ts` and `OTHER_GONE`.",
      ),
      [],
    );
  });

  test("a metasyntactic placeholder name is not a reference", () => {
    assert.deepEqual(
      unresolved("`src/foo.ts`, `src/foo/bar.ts`, `test/foo.test.mts`, GET /api/foo"),
      [],
    );
    assert.deepEqual(unresolved("`src/foobar.ts`, `src/x/real.ts`"), [
      "path src/foobar.ts",
      "path src/x/real.ts",
    ]);
  });

  test("an unterminated example block exempts nothing", () => {
    assert.deepEqual(unresolved("<!-- ref-check: example-start -->\n`src/gone.ts`\n"), [
      "path src/gone.ts",
    ]);
  });

  test("a symbol attributed to a missing file is reported once, as the path", () => {
    assert.deepEqual(unresolved("`GONE_CONSTANT` in `src/gone.ts`"), ["path src/gone.ts"]);
  });

  test("a JSON key the cited file lacks fails, in either attribution order; present keys pass", () => {
    const jw = {
      ...world,
      fileText: (p: string) =>
        p === "config/rows.json" ? JSON.stringify({ rows: [{ model: "x", nested: { cooldownSeconds: 1 } }] }) : FILES[p] ?? null,
      pathExists: (p: string) => p === "config/rows.json" || world.pathExists(p),
    };
    const run = (t: string) => findUnresolved(PB, t, jw).map((r) => `${r.kind} ${r.ref}`);
    assert.deepEqual(run("the `model` column in `config/rows.json`, `cooldownSeconds` in `config/rows.json`"), []);
    assert.deepEqual(run("the `body` count in `config/rows.json`"), ["json-key config/rows.json#body"]);
    assert.deepEqual(run("`config/rows.json`'s `body`"), ["json-key config/rows.json#body"]);
  });

  test("a JSON key is not extracted from the paren form or from a values-only match", () => {
    const jw = { ...world, fileText: () => "{}", pathExists: () => true };
    assert.deepEqual(findUnresolved(PB, "`config/rows.json` (`jq` over the row)", jw), []);
  });

  test("an unparseable JSON file falls back to a whole-word text match", () => {
    const jw = { ...world, fileText: () => "{ // c\n \"present\": 1 }", pathExists: () => true };
    const run = (t: string) => findUnresolved(PB, t, jw).map((r) => `${r.kind} ${r.ref}`);
    assert.deepEqual(run("`present` in `config/x.json`"), []);
    assert.deepEqual(run("`absent` in `config/x.json`"), ["json-key config/x.json#absent"]);
  });

  test("a JSON key attributed to a missing file is reported once, as the path", () => {
    assert.deepEqual(unresolved("`body` in `config/gone.json`"), ["path config/gone.json"]);
  });

  test("a repeated cite is one reference", () => {
    assert.equal(extractReferences(PB, "`src/a.ts` `src/a.ts`\n`src/a.ts`").length, 1);
  });
});

describe("playbook-reference-check: ratchet policy", () => {
  test("one required set ceiling ratchet, stale rows hint, on its own baseline", () => {
    const p = referenceRatchet.policy;
    assert.equal(p.id, "playbook-reference-check");
    assert.equal(p.shape, "set");
    assert.equal(p.polarity, "ceiling");
    assert.notEqual(p.stale, "fail");
    assert.equal(p.enforcement, "required");
    assert.equal(p.baseline, "scripts/ci/playbook-reference-baseline.json");
  });

  test("the remedy the module prints names the example marker and every reference kind", () => {
    const help = (referenceRatchet.policy.help ?? []).join("\n");
    assert.ok(help.includes(EXAMPLE_MARKER));
    for (const kind of ["path", "route", "npm", "adr", "superseded-adr", "symbol", "json-key"]) assert.ok(help.includes(kind), kind);
  });
});

describe("playbook-reference-check: retired scoped flags", () => {
  test("--files is refused as an unknown flag (exit 2)", async () => {
    assert.equal(await referenceRatchet.main(["--files", "a.md"]), 2);
  });
});

describe("playbook-reference-check: the real playbooks", () => {
  test("every playbook and fragment is scanned", () => {
    const files = listPlaybooks();
    assert.ok(files.includes("docs/operator-playbooks/hydra-autopilot.md"));
    assert.ok(files.some((f: string) => f.startsWith("docs/operator-playbooks/_fragments/")));
    assert.ok(!files.some((f: string) => f.endsWith("README.md")));
  });
});

describe("playbook-reference-check: attribution has one home", () => {
  const CORPUS = [
    "The `liveHelper()` in `src/live.ts` does it.",
    "See `LIVE_CONSTANT` of `src/live.ts` here.",
    "`src/live.ts`'s `liveHelper` is the entry.",
    "`src/live.ts` — the `LIVE_CONSTANT` constant.",
    "`handle_stall` (in `scripts/tool.py`) runs.",
    "`handle_stall()` from `scripts/tool.py` runs.",
    "`src/live.ts` exports `liveHelper()` for callers.",
    "`model` in `src/live.ts` is a plain word.",
    "`LIVE_CONSTANT` in `docs/notes.md` is not source.",
    "`someKey` in `config/thing.json` is not source.",
    "`liveHelper`, `src/live.ts` and `LIVE_CONSTANT` are a list.",
    "Nothing attributed on this line at all.",
  ];

  for (const line of CORPUS) {
    test(`attributedSymbols and extractReferences agree on: ${line}`, () => {
      const attributed = [...attributedSymbols(line)].map((ident: string) => ident.replace("()", ""));
      const extracted = extractReferences(PB, line)
        .filter((r: { kind: string }) => r.kind === "symbol")
        .map((r: { ref: string }) => r.ref.slice(r.ref.lastIndexOf("#") + 1));
      assert.deepEqual([...new Set(attributed)].sort(), [...new Set(extracted)].sort());
    });
  }

  test("the corpus holds both attributed and unattributed lines", () => {
    const hits = CORPUS.map((l) => attributedSymbols(l).size > 0);
    assert.ok(hits.some(Boolean), "some line is attributed");
    assert.ok(hits.some((h) => !h), "some line is not attributed");
  });
});
