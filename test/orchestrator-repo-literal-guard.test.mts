/**
 * Drift guard for the Orchestrator repo handle (issue #5898): TypeScript under
 * `src/` and `scripts/` gets the handle from `src/github/repo-handle.ts`.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

import { DEFAULT_GITHUB_REPO } from "../src/github/repo-handle.ts";

const ROOT = join(import.meta.dirname, "..");
const HOME_FILE = "src/github/repo-handle.ts";
const REPO_ENV_NAMES = new Set(["HYDRA_GITHUB_REPO", "HYDRA_AUTOPILOT_REPO", "HYDRA_GH_REPO"]);

/** Complete-string handle literals and repo-env reads in one TypeScript source. */
function findViolations(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const hit = (node: ts.Node, what: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`${fileName}:${line + 1} ${what}`);
  };
  const envName = (name: string, node: ts.Node) => {
    if (REPO_ENV_NAMES.has(name)) hit(node, `reads ${name}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && node.text === DEFAULT_GITHUB_REPO) hit(node, "repo handle literal");
    if (ts.isPropertyAccessExpression(node)) envName(node.name.text, node);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      envName(node.argumentExpression.text, node);
    }
    if (ts.isBindingElement(node)) envName((node.propertyName ?? node.name).getText(sf), node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("Orchestrator repo handle drift guard", () => {
  test("no TypeScript outside repo-handle.ts spells the handle or reads a repo env", () => {
    const files = ["src", "scripts"].flatMap((dir) =>
      readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf-8" })
        .filter((f) => f.endsWith(".ts") && !f.split("/").includes("node_modules"))
        .map((f) => `${dir}/${f}`),
    );
    assert.ok(files.includes(HOME_FILE), "scan must cover the home module");
    const violations = files
      .filter((f) => f !== HOME_FILE)
      .flatMap((f) => findViolations(f, readFileSync(join(ROOT, f), "utf-8")));
    assert.deepEqual(violations, [], "import from src/github/repo-handle.ts instead");
  });

  test("the scanner rejects handle literals and repo-env reads", () => {
    const bad = [
      `const a = "${DEFAULT_GITHUB_REPO}";`,
      `const b = \`${DEFAULT_GITHUB_REPO}\`;`,
      "const c = process.env.HYDRA_GH_REPO;",
      'const d = env["HYDRA_AUTOPILOT_REPO"];',
      "const { HYDRA_GITHUB_REPO } = process.env;",
    ];
    for (const source of bad) assert.equal(findViolations("x.ts", source).length, 1, source);
  });

  test("the scanner ignores comments and longer strings containing the handle", () => {
    const fine = [
      `// ${DEFAULT_GITHUB_REPO} and process.env.HYDRA_GITHUB_REPO`,
      `const url = "https://github.com/${DEFAULT_GITHUB_REPO}";`,
      `const hint = "gh issue view 1 --repo ${DEFAULT_GITHUB_REPO}";`,
    ];
    for (const source of fine) assert.deepEqual(findViolations("x.ts", source), [], source);
  });
});
