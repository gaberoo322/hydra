#!/usr/bin/env -S npx tsx
/**
 * STD-VERIFY-NEVER-THROW scanner — issue #5490 (hydra-retro --review check rung).
 *
 * A function whose OWN attached comment claims the never-throw contract (the
 * claim regex below) must not let an `await`, a `throw`, or a known-thrower call
 * escape outside a `try` that has a `catch`. Reviewers flagged that shape on 14
 * PRs in 30 days; this scanner makes the checkable half deterministic. The
 * reviewer still owns which modules SHOULD make the claim.
 *
 * Advisory only: one `if: always()` step in .github/workflows/advisory-checks.yml,
 * a shrink-only baseline (scripts/ci/never-throw-baseline.json). There is no
 * annotation escape: a function may not both claim never-throw and throw — guard
 * the call, return a result object, or drop the claim.
 *
 * CLI:  npx tsx scripts/ci/never-throw-scan.ts [--write-baseline [--allow-grow]]
 *   exit 0 clean, 1 new findings, 2 infrastructure failure. The baseline is a
 *   sorted {key: count} object (scripts/ci/ratchet.ts, shape `counted`).
 *
 * Syntactic only (TypeScript compiler API, no type-checker). Scan set is
 * git-tracked src/ and scripts/ .ts/.mts; test/, dashboard/ and Python excluded.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import { GateInvariantError } from "../../src/errors.ts";
import { defineRatchet, runIfCli } from "./ratchet.ts";
import { REPO_ROOT, listTrackedFiles } from "./seam-check-lib.ts";

const GLOBS = ["src/*.ts", "src/*.mts", "scripts/*.ts", "scripts/*.mts"];

const CLAIM_RE =
  /never[- ]throws?|never raises|returns? (a )?result object|STD-VERIFY-NEVER-THROW/i;
const RISKY_CALLS = new Set([
  "JSON.parse",
  "readFileSync",
  "readdirSync",
  "statSync",
  "execSync",
  "execFileSync",
]);

export type FindingKind = "unguarded-await" | "unguarded-throw" | "unguarded-call";

export interface Finding {
  kind: FindingKind;
  fnName: string;
  text: string;
}

type ScanSourceResult =
  | { ok: true; findings: Finding[] }
  | { ok: false; error: string };

export type ScanTrackedResult =
  | { ok: true; keys: string[] }
  | { ok: false; error: string };

function norm(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isFnLike(n: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n) ||
    ts.isConstructorDeclaration(n)
  );
}

/** The raw text of comments attached to `node` (leading; plus trailing for class members). */
function ownComment(sf: ts.SourceFile, node: ts.Node, isMember: boolean): string {
  const text = sf.getFullText();
  const start = node.getFullStart();
  const ranges = [
    ...(ts.getLeadingCommentRanges(text, start) ?? []),
    ...(isMember ? (ts.getTrailingCommentRanges(text, start) ?? []) : []),
  ];
  return ranges.map((r) => text.slice(r.pos, r.end)).join("\n");
}

function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const obj = ts.isIdentifier(e.expression) ? e.expression.text : "";
    return obj === "JSON" ? `JSON.${e.name.text}` : e.name.text;
  }
  return "";
}

function isCatchAwait(a: ts.AwaitExpression): boolean {
  const op = a.expression;
  return (
    ts.isCallExpression(op) &&
    ts.isPropertyAccessExpression(op.expression) &&
    op.expression.name.text === "catch"
  );
}

/** `await helper(...)` where `helper` is a bare identifier proven to catch internally (see {@link collectCatchingHelpers}). */
function isCatchingHelperAwait(a: ts.AwaitExpression, helpers: ReadonlySet<string>): boolean {
  const op = a.expression;
  return ts.isCallExpression(op) && ts.isIdentifier(op.expression) && helpers.has(op.expression.text);
}

function walkBody(
  fn: ts.Node,
  body: ts.Node,
  fnName: string,
  out: Finding[],
  helpers: ReadonlySet<string>,
): void {
  const visit = (n: ts.Node, guarded: boolean): void => {
    if (n !== fn && isFnLike(n)) return; // nested function boundary
    if (ts.isTryStatement(n)) {
      visit(n.tryBlock, guarded || n.catchClause !== undefined);
      if (n.catchClause) visit(n.catchClause, guarded);
      if (n.finallyBlock) visit(n.finallyBlock, guarded);
      return;
    }
    if (!guarded) {
      if (ts.isAwaitExpression(n) && !isCatchAwait(n) && !isCatchingHelperAwait(n, helpers)) {
        out.push({ kind: "unguarded-await", fnName, text: norm(n.getText()) });
      } else if (ts.isThrowStatement(n)) {
        out.push({ kind: "unguarded-throw", fnName, text: norm(n.getText()) });
      } else if (ts.isCallExpression(n) && RISKY_CALLS.has(calleeName(n))) {
        out.push({ kind: "unguarded-call", fnName, text: norm(n.getText()) });
      }
    }
    ts.forEachChild(n, (c) => visit(c, guarded));
  };
  visit(body, false);
}

/** The names of a function-like's plain identifier parameters. */
function paramNames(fn: ts.FunctionLikeDeclaration): Set<string> {
  const names = new Set<string>();
  for (const p of fn.parameters) if (ts.isIdentifier(p.name)) names.add(p.name.text);
  return names;
}

/** True when `n` holds a call to one of `params` outside any nested function. */
function callsParam(n: ts.Node, params: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (c: ts.Node): void => {
    if (found || isFnLike(c)) return;
    if (ts.isCallExpression(c) && ts.isIdentifier(c.expression) && params.has(c.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(c, visit);
  };
  ts.forEachChild(n, visit);
  return found;
}

/**
 * A guard helper is proven from its own body: a `try` with a `catch` runs one of
 * its callback parameters, and the rest of the body (catch arm included) has no
 * unguarded await, throw or known-thrower call. A name alone proves nothing.
 */
function isCatchingHelper(fn: ts.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  if (!body) return false;
  const params = paramNames(fn);
  let wraps = false;
  const visit = (n: ts.Node): void => {
    if (isFnLike(n)) return;
    if (ts.isTryStatement(n) && n.catchClause && callsParam(n.tryBlock, params)) wraps = true;
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(body, visit);
  if (!wraps) return false;
  const leaks: Finding[] = [];
  walkBody(fn, body, "<helper>", leaks, new Set());
  return leaks.length === 0;
}

/**
 * Per name: true only when EVERY declaration of that name in `sf` is a catching
 * helper, so a same-named non-catching function can never launder an await.
 */
export function declaredHelpers(sf: ts.SourceFile): Map<string, boolean> {
  const seen = new Map<string, boolean>();
  const note = (name: string, fn: ts.FunctionLikeDeclaration): void => {
    seen.set(name, (seen.get(name) ?? true) && isCatchingHelper(fn));
  };
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) note(n.name.text, n);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = n.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) note(n.name.text, init);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return seen;
}

/** Fold per-file declaration maps into the set of names proven catching everywhere they are declared. */
function provenHelpers(maps: Iterable<Map<string, boolean>>): Set<string> {
  const all = new Map<string, boolean>();
  for (const m of maps) for (const [k, v] of m) all.set(k, (all.get(k) ?? true) && v);
  return new Set([...all].filter(([, v]) => v).map(([k]) => k));
}

function scanNode(sf: ts.SourceFile, node: ts.Node, out: Finding[], helpers: ReadonlySet<string>): void {
  let fn: ts.Node | undefined;
  let carrier: ts.Node = node;
  let name = "<anonymous>";
  let isMember = false;
  if (ts.isFunctionDeclaration(node)) {
    fn = node;
    name = node.name?.text ?? "default";
  } else if (
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    fn = node;
    name = node.name.getText(sf);
    isMember = true;
  } else if (ts.isVariableStatement(node)) {
    for (const d of node.declarationList.declarations) {
      const init = d.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        fn = init;
        carrier = node;
        name = d.name.getText(sf);
      }
    }
  }
  if (fn && CLAIM_RE.test(ownComment(sf, carrier, isMember))) {
    const body = (fn as ts.FunctionLikeDeclaration).body;
    if (body) walkBody(fn, body, name, out, helpers);
  }
}

function parse(file: string, source: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

/**
 * Scan one source text. Returns a result object; a parse crash is `ok:false`, never a throw.
 * `helpers` are catching-helper names proven elsewhere in the tree; the file's own are always added.
 */
export function scanSource(file: string, source: string, helpers: ReadonlySet<string> = new Set()): ScanSourceResult {
  try {
    const sf = parse(file, source);
    const known = new Set([...helpers, ...provenHelpers([declaredHelpers(sf)])]);
    const findings: Finding[] = [];
    const visit = (n: ts.Node): void => {
      scanNode(sf, n, findings, known);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { ok: true, findings };
  } catch (err) { /* intentional: surfaced as an ok:false result, printed by the CLI */
    return { ok: false, error: `scan of ${file} crashed: ${String(err)}` };
  }
}

/** Baseline key: kind, file, fnName, normalised text — never a line number. */
export function findingKey(file: string, f: Finding): string {
  return [f.kind, file, f.fnName, f.text].join("\t");
}

/** Scan every tracked file. Returns a result object; an unreadable file is `ok:false`, never a skip. */
export async function scanTrackedFiles(root: string = REPO_ROOT): Promise<ScanTrackedResult> {
  try {
    const files = await listTrackedFiles(GLOBS);
    const keys: string[] = [];
    const sources = new Map<string, string>();
    const maps: Map<string, boolean>[] = [];
    for (const rel of files) {
      const source = await readFile(resolve(root, rel), "utf8");
      sources.set(rel, source);
      maps.push(declaredHelpers(parse(rel, source)));
    }
    const helpers = provenHelpers(maps);
    for (const [rel, source] of sources) {
      const r = scanSource(rel, source, helpers);
      if ("error" in r) return { ok: false, error: r.error };
      for (const f of r.findings) keys.push(findingKey(rel, f));
    }
    return { ok: true, keys: keys.sort() };
  } catch (err) { /* intentional: surfaced as an ok:false result, printed by the CLI */
    return { ok: false, error: `tracked-file scan failed: ${String(err)}` };
  }
}

/** Every finding key in the tree; a repeated identical finding appears once per occurrence. */
async function measure(root: string): Promise<string[]> {
  const scan = await scanTrackedFiles(root);
  if (scan.ok === false) throw new GateInvariantError(scan.error);
  return scan.keys;
}

export const neverThrowRatchet = defineRatchet({
  id: "never-throw-scan",
  baseline: "scripts/ci/never-throw-baseline.json",
  shape: "counted",
  polarity: "ceiling",
  // INV-4 exception (disclosed in PR #5681 body): hint, not fail. Migration parity (INV-8): the pre-Ratchet script only hinted on stale rows.
  stale: "hint",
  enforcement: "advisory",
  measure,
});

runIfCli(import.meta.url, neverThrowRatchet);
