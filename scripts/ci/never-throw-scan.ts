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
import { posix, resolve } from "node:path";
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
  /** Argument-free reduction of the flagged node (see `reduceSubject`). */
  subject: string;
}

type ScanSourceResult =
  | { ok: true; findings: Finding[] }
  | { ok: false; error: string };

export type ScanTrackedResult =
  | { ok: true; keys: string[] }
  | { ok: false; error: string };

/**
 * Argument-free, whitespace-free name of an expression, used as the baseline-row subject so an
 * edit inside an argument list never re-keys a row. Identifier -> its text; `a.b` -> `<a>.b`;
 * a call -> `<callee>()` inside a chain and bare `<callee>` at the outermost node; `new X(..)`
 * -> `new.<X>`; `a[i]` -> `<a>[]`; parens, `!`, `as` and `satisfies` are unwrapped; anything
 * else -> `<expr>`. Total: never throws on any node shape.
 */
export function reduceSubject(e: ts.Node, inChain = false): string {
  if (ts.isIdentifier(e)) return e.text;
  if (e.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (
    ts.isParenthesizedExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    return reduceSubject(e.expression, inChain);
  }
  if (ts.isPropertyAccessExpression(e)) return `${reduceSubject(e.expression, true)}.${e.name.text}`;
  if (ts.isCallExpression(e)) return reduceSubject(e.expression, true) + (inChain ? "()" : "");
  if (ts.isNewExpression(e)) return `new.${reduceSubject(e.expression, true)}`;
  if (ts.isElementAccessExpression(e)) return `${reduceSubject(e.expression, true)}[]`;
  return "<expr>";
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

/** Add every identifier a binding name (plain or destructured) introduces to `out`. */
function bindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
}

/**
 * How `name` is bound by `fn`'s own parameters or body (nested functions excluded):
 * `undefined` when not bound there, otherwise whether EVERY such binding is a
 * function that is proven catching. A parameter or destructured binding is `false`.
 */
function localVerdict(fn: ts.FunctionLikeDeclaration, name: string): boolean | undefined {
  let verdict: boolean | undefined;
  const note = (v: boolean): void => {
    verdict = (verdict ?? true) && v;
  };
  for (const p of fn.parameters) {
    const names = new Set<string>();
    bindingNames(p.name, names);
    if (names.has(name)) note(false);
  }
  const visit = (n: ts.Node): void => {
    if (isFnLike(n)) {
      if (ts.isFunctionDeclaration(n) && n.name?.text === name) note(isCatchingHelper(n));
      return;
    }
    if (ts.isVariableDeclaration(n)) {
      const names = new Set<string>();
      bindingNames(n.name, names);
      if (names.has(name)) {
        const init = n.initializer;
        note(
          ts.isIdentifier(n.name) && init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
            ? isCatchingHelper(init)
            : false,
        );
      }
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) ts.forEachChild(fn.body, visit);
  return verdict;
}

/**
 * Whether the callee `name` at `node` is a proven catching helper: the nearest
 * enclosing function that binds it decides (a parameter or unproven local is not
 * trusted); an unbound name falls back to the file-level `helpers`.
 */
function resolvesToCatchingHelper(node: ts.Node, name: string, helpers: ReadonlySet<string>): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (!isFnLike(p)) continue;
    const v = localVerdict(p as ts.FunctionLikeDeclaration, name);
    if (v !== undefined) return v;
  }
  return helpers.has(name);
}

/** `await helper(...)` where `helper` resolves to a binding proven to catch internally (see {@link isCatchingHelper}). */
function isCatchingHelperAwait(a: ts.AwaitExpression, helpers: ReadonlySet<string>): boolean {
  const op = a.expression;
  return ts.isCallExpression(op) && ts.isIdentifier(op.expression) && resolvesToCatchingHelper(a, op.expression.text, helpers);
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
        out.push({ kind: "unguarded-await", fnName, subject: reduceSubject(n.expression) });
      } else if (ts.isThrowStatement(n)) {
        out.push({ kind: "unguarded-throw", fnName, subject: reduceSubject(n.expression) });
      } else if (ts.isCallExpression(n) && RISKY_CALLS.has(calleeName(n))) {
        out.push({ kind: "unguarded-call", fnName, subject: reduceSubject(n) });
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

/** The subset of `params` that `fn` calls anywhere, nested functions included: its callback parameters. */
function calledParams(fn: ts.FunctionLikeDeclaration, params: ReadonlySet<string>): Set<string> {
  const called = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && params.has(n.expression.text)) {
      called.add(n.expression.text);
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return called;
}

/**
 * A guard helper is proven from its own body: a callback parameter is only ever
 * called as `await cb(...)` inside a `try` that has a `catch`, never referenced
 * any other way (returned, stored, closed over, called outside the try), and the
 * rest of the body (catch arm included) has no unguarded await, throw or
 * known-thrower call. A name alone proves nothing.
 */
function isCatchingHelper(fn: ts.FunctionLikeDeclaration): boolean {
  // Re-entry (a helper whose own body awaits itself) is unproven, so the proof terminates.
  if (provingNow.has(fn)) return false;
  provingNow.add(fn);
  try {
    return proveCatchingHelper(fn);
  } finally {
    provingNow.delete(fn);
  }
}

const provingNow = new Set<ts.Node>();

/** `return <expr>` whose value can be a promise that rejects later: an un-awaited call (`Promise.reject(e)` included) or a parameter that can itself be a promise. */
function returnsPendingValue(r: ts.ReturnStatement, params: ReadonlySet<string>): boolean {
  let e = r.expression;
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e))) {
    e = e.expression;
  }
  if (!e) return false;
  return ts.isCallExpression(e) || (ts.isIdentifier(e) && params.has(e.text));
}

function proveCatchingHelper(fn: ts.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  if (!body) return false;
  const params = paramNames(fn);
  const callbacks = calledParams(fn, params);
  // A returned parameter hands back a rejecting promise only when it can BE one: untyped, a
  // Promise/PromiseLike type, or a callback. A plain data parameter (`fallback: T`) cannot.
  const pendingParams = new Set<string>();
  for (const p of fn.parameters) {
    if (!ts.isIdentifier(p.name)) continue;
    if (callbacks.has(p.name.text) || !p.type || /Promise/.test(p.type.getText())) pendingParams.add(p.name.text);
  }
  let wraps = false;
  let escapes = false;
  const visit = (n: ts.Node, inTry: boolean): void => {
    if (escapes) return;
    if (ts.isReturnStatement(n) && returnsPendingValue(n, pendingParams)) {
      escapes = true;
      return;
    }
    if (isFnLike(n)) {
      const closesOver = (c: ts.Node): void => {
        if (ts.isIdentifier(c) && callbacks.has(c.text)) escapes = true;
        ts.forEachChild(c, closesOver);
      };
      ts.forEachChild(n, closesOver);
      return;
    }
    if (ts.isTryStatement(n)) {
      visit(n.tryBlock, inTry || n.catchClause !== undefined);
      if (n.catchClause) visit(n.catchClause, inTry);
      if (n.finallyBlock) visit(n.finallyBlock, inTry);
      return;
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && callbacks.has(n.expression.text)) {
      if (inTry && ts.isAwaitExpression(n.parent)) wraps = true;
      else escapes = true;
      for (const arg of n.arguments) visit(arg, inTry);
      return;
    }
    if (ts.isIdentifier(n) && callbacks.has(n.text)) {
      escapes = true;
      return;
    }
    ts.forEachChild(n, (c) => visit(c, inTry));
  };
  ts.forEachChild(body, (c) => visit(c, false));
  if (callbacks.size === 0 || !wraps || escapes) return false;
  const leaks: Finding[] = [];
  walkBody(fn, body, "<helper>", leaks, new Set());
  return leaks.length === 0;
}

/**
 * Per top-level name in `sf`: true only when EVERY top-level declaration of that
 * name is a catching helper, so a same-named non-catching function can never
 * launder an await. The boolean means "proven catching", not merely "seen".
 */
function declaredHelpers(sf: ts.SourceFile): Map<string, boolean> {
  const seen = new Map<string, boolean>();
  const note = (name: string, fn: ts.FunctionLikeDeclaration): void => {
    seen.set(name, (seen.get(name) ?? true) && isCatchingHelper(fn));
  };
  // Any other top-level binding of a name (a call-result const, a class, an export alias) is never proven catching.
  const noteUnproven = (name: string): void => {
    seen.set(name, false);
  };
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) note(st.name.text, st);
    else if (ts.isClassDeclaration(st) && st.name) noteUnproven(st.name.text);
    else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        // `export { safe }` of a local binding keeps that binding's own verdict; an alias or a re-export is unproven.
        if (st.moduleSpecifier || el.propertyName) noteUnproven(el.name.text);
      }
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        if (ts.isIdentifier(d.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          note(d.name.text, init);
        } else {
          const names = new Set<string>();
          bindingNames(d.name, names);
          for (const n of names) noteUnproven(n);
        }
      }
    }
  }
  return seen;
}

/** Resolve a relative import specifier to a tracked file (`.js` spelling and `index` files included); `undefined` when unresolvable. */
function resolveImport(from: string, spec: string, known: ReadonlySet<string>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "");
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}.ts`, `${base}/index.ts`];
  return candidates.find((c) => known.has(c));
}

/**
 * The helper names trusted inside one file: its own proven top-level helpers,
 * plus imported bindings whose declaring file (resolved from the import specifier)
 * proves that exported name catching. A name the file declares itself never
 * inherits trust from another file.
 */
function trustedInFile(
  sf: ts.SourceFile,
  local: Map<string, boolean>,
  declared: ReadonlyMap<string, Map<string, boolean>>,
): Set<string> {
  const trusted = new Set([...local].filter(([, v]) => v).map(([k]) => k));
  const known = new Set(declared.keys());
  for (const st of sf.statements) {
    const bindings = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (!bindings || !ts.isNamedImports(bindings) || !ts.isStringLiteral((st as ts.ImportDeclaration).moduleSpecifier)) continue;
    const target = resolveImport(sf.fileName, ((st as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral).text, known);
    if (target === undefined) continue;
    for (const spec of bindings.elements) {
      const imported = (spec.propertyName ?? spec.name).text;
      if (declared.get(target)?.get(imported) === true && !local.has(spec.name.text)) trusted.add(spec.name.text);
    }
  }
  return trusted;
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

function parseSource(file: string, source: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

function scanParsed(sf: ts.SourceFile, local: Map<string, boolean>, declared: ReadonlyMap<string, Map<string, boolean>>): Finding[] {
  const known = trustedInFile(sf, local, declared);
  const findings: Finding[] = [];
  const visit = (n: ts.Node): void => {
    scanNode(sf, n, findings, known);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return findings;
}

/**
 * Scan one source text. Returns a result object; a parse crash is `ok:false`, never a throw.
 * Imports cannot resolve to another file here, so no cross-file trust applies.
 */
export function scanSource(file: string, source: string): ScanSourceResult {
  try {
    const sf = parseSource(file, source);
    const local = declaredHelpers(sf);
    return { ok: true, findings: scanParsed(sf, local, new Map([[file, local]])) };
  } catch (err) { /* intentional: surfaced as an ok:false result, printed by the CLI */
    return { ok: false, error: `scan of ${file} crashed: ${String(err)}` };
  }
}

/** Baseline key: kind, file, fnName, argument-free subject — never a line number or argument text. */
export function findingKey(file: string, f: Finding): string {
  return [f.kind, file, f.fnName, f.subject].join("\t");
}

/**
 * Scan a set of sources (path → text) as one tree: each file parses once, and an
 * imported helper is trusted only when the file its relative specifier resolves to
 * declares that exported name as a proven catching helper. Returns a result object; a crash is `ok:false`, never a throw.
 */
export function scanSources(sources: ReadonlyMap<string, string>): ScanTrackedResult {
  try {
    const parsed = new Map<string, { sf: ts.SourceFile; local: Map<string, boolean> }>();
    for (const [rel, source] of sources) {
      const sf = parseSource(rel, source);
      parsed.set(rel, { sf, local: declaredHelpers(sf) });
    }
    const declared = new Map([...parsed].map(([rel, p]) => [rel, p.local] as const));
    const keys: string[] = [];
    for (const [rel, { sf, local }] of parsed) {
      for (const f of scanParsed(sf, local, declared)) keys.push(findingKey(rel, f));
    }
    return { ok: true, keys: keys.sort() };
  } catch (err) { /* intentional: surfaced as an ok:false result, printed by the CLI */
    return { ok: false, error: `tree scan crashed: ${String(err)}` };
  }
}

/** Scan every tracked file. Returns a result object; an unreadable file is `ok:false`, never a skip. */
export async function scanTrackedFiles(root: string = REPO_ROOT): Promise<ScanTrackedResult> {
  try {
    const files = await listTrackedFiles(GLOBS);
    const sources = new Map<string, string>();
    for (const rel of files) sources.set(rel, await readFile(resolve(root, rel), "utf8"));
    return scanSources(sources);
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
