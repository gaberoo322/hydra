/**
 * Dispatch-Class Taxonomy tests (epic #1669, slice #1670).
 *
 * `scripts/autopilot/classes.json` is the single machine-readable table that
 * owns the autopilot dispatch-class alphabet. Two derived views exist:
 *
 *   - Python: `decide.py` derives PIPELINE_SLOTS / SIGNAL_CLASSES /
 *     SIGNAL_COOLDOWNS from it at import time (fail-loud, no fallback).
 *   - TS: `src/taxonomy/classes.ts` re-exports typed rows + lookups.
 *
 * These tests pin three things:
 *
 *   1. The TS view and the JSON row set agree (the issue's acceptance
 *      criterion), and the alphabet is exactly the 17 classes decide.py
 *      embedded before this slice — same names, same order.
 *   2. Python ↔ TS parity: decide.py's derived tuples (slot order AND
 *      cooldown values) equal the TS module's derived views, byte-for-byte
 *      through JSON. This is the "decide.py observable behavior unchanged"
 *      criterion made mechanical.
 *   3. Fail-loud: a missing/malformed/contract-violating table makes
 *      decide.py exit non-zero at import (no silent fallback tuples), and
 *      makes the TS parser throw `InvariantViolationError`.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { DURATION_PATTERNS } from "../scripts/ci/playbook-vocabulary-ratchet.ts";
import { ledgerState, runDecide } from "./_helpers/decide-harness.mts";
import { withTurnSnapshot } from "./_helpers/turn-snapshot-state.mts";

import {
  BRAIN_BASE,
  BRAIN_ENTRY,
  BRAIN_SELECTORS_DIR,
  brainSourcePaths,
  readBrainSource,
} from "../scripts/ci/brain-source.ts";

import {
  CLASSES_WITHOUT_CYCLE_RECORD,
  CLASSES_WITH_CYCLE_RECORD,
  DISPATCH_CLASSES,
  PIPELINE_SLOT_NAMES,
  PROVENANCE_LABELS,
  RESIDUAL_PROVENANCE_LABELS,
  SIGNAL_CLASS_NAMES,
  SIGNAL_CLASS_COOLDOWNS,
  classByName,
  classBySkill,
  parseClassTaxonomy,
  parseDispatchCycleId,
  producerClassFromCycleId,
  provenanceFromLabels,
  CLASS_STAGES,
  DISPATCH_CLASS_MODELS,
  SKILL_ONLY_STAGES,
} from "../src/taxonomy/classes.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLASSES_JSON = join(REPO_ROOT, "scripts", "autopilot", "classes.json");
const DECIDE_PY = join(REPO_ROOT, "scripts", "autopilot", "decide.py");
const TURN_SNAPSHOT_PY = join(REPO_ROOT, "scripts", "autopilot", "turn_snapshot.py");
const RUN_LEDGER_PY = join(REPO_ROOT, "scripts", "autopilot", "run_ledger.py");
const TAXONOMY_PY = join(REPO_ROOT, "scripts", "autopilot", "taxonomy.py");
const ADMISSION_PY = join(REPO_ROOT, "scripts", "autopilot", "admission.py");
const DECIDE_LANES_PY = join(REPO_ROOT, "scripts", "autopilot", "decide_lanes.py");
const REAP_PY = join(REPO_ROOT, "scripts", "autopilot", "reap.py");

// The exact alphabet decide.py embedded before slice #1670 — order matters
// (it is the derived-tuple / file row order, NOT the pipeline dispatch order:
// that is decide.py's hardcoded pipeline_priority — issue #4468). Any change
// here is a deliberate taxonomy edit.
const EXPECTED_PIPELINE = [
  "dev_orch",
  "qa_orch",
  "research_orch",
  "dev_target",
  "qa_target",
  "research_target",
  "experiment_target",
  "design_concept_orch",
];
const EXPECTED_SIGNAL = [
  "health",
  "sweep_orch",
  "sweep_target",
  "discover_orch",
  "discover_target",
  "scout_orch",
  "architecture_orch",
  "retro_orch",
  "cleanup_orch",
  "cleanup_target",
  // issue #2722, epic #2720 — the Target wire-or-retire resolver (24h).
  "wire_or_retire_target",
  // issue #2739, parent #2732 — the Target design-QA visual pass (7d).
  "design_qa_target",
  // issue #2949, epic #2944 — the eval-gated skill pruner (orch, 7d).
  "skill_prune",
  // issue #3351, epic #3350, ADR-0029 — the wayfinder-map AFK working class
  // (orch, 1h; works the next unblocked frontier ticket).
  "wayfinder_orch",
  // issue #3421, epic #3419, ADR-0030 Decision 2 — the tickets-stage producer
  // class (orch, 1h; dispatches the composed hydra-tickets skill = vendored
  // to-tickets base + Hydra overlay;
  // hydra-prd is demoted to the called renderer library).
  "tickets_orch",
];
const EXPECTED_COOLDOWNS: Record<string, number> = {
  health: 0,
  sweep_orch: 900,
  sweep_target: 900,
  discover_orch: 3600,
  discover_target: 1800,
  scout_orch: 7 * 24 * 60 * 60,
  architecture_orch: 3600,
  retro_orch: 24 * 60 * 60,
  cleanup_orch: 3600,
  cleanup_target: 3600,
  wire_or_retire_target: 24 * 60 * 60,
  design_qa_target: 7 * 24 * 60 * 60,
  skill_prune: 7 * 24 * 60 * 60,
  wayfinder_orch: 3600,
  tickets_orch: 3600,
};

const REQUIRED_COLUMNS = [
  "name",
  "kind",
  "skill",
  "stage",
  "model",
  "costClass",
  "learningAgent",
  "cooldownSeconds",
  "scope",
  "provenanceLabel",
];

/** Mutate the committed table, parse it, and assert the failure shape. */
function assertThrowsInvariant(
  mutate: (t: { classes: Record<string, unknown>[] }) => void,
  re: RegExp,
) {
  const table = JSON.parse(readFileSync(CLASSES_JSON, "utf-8")) as {
    classes: Record<string, unknown>[];
  };
  mutate(table);
  assert.throws(
    () => parseClassTaxonomy(JSON.stringify(table)),
    (err: unknown) => {
      assert.ok(err instanceof Error, "throws an Error");
      assert.equal(
        (err as { code?: string }).code,
        "invariant-violation",
        "carries the machine-readable code",
      );
      assert.match((err as Error).message, re);
      return true;
    },
  );
}

// ---------------------------------------------------------------------------
// 1. TS view ↔ JSON row set agreement + the pinned 21-class alphabet
// ---------------------------------------------------------------------------

describe("taxonomy: TS view agrees with classes.json", () => {
  const rawRows = (
    JSON.parse(readFileSync(CLASSES_JSON, "utf-8")) as {
      classes: Record<string, unknown>[];
    }
  ).classes;

  test("row names + order are identical between file and TS view", () => {
    assert.deepEqual(
      DISPATCH_CLASSES.map((r) => r.name),
      rawRows.map((r) => r.name),
    );
  });

  test("every column survives the parse verbatim", () => {
    for (const [i, row] of DISPATCH_CLASSES.entries()) {
      for (const col of REQUIRED_COLUMNS) {
        assert.deepEqual(
          (row as unknown as Record<string, unknown>)[col],
          rawRows[i][col],
          `${row.name}.${col}`,
        );
      }
    }
  });

  test("exactly the 23 known classes, in file (declaration) order — not the dispatch order (#4468)", () => {
    assert.deepEqual(PIPELINE_SLOT_NAMES, EXPECTED_PIPELINE);
    assert.deepEqual(SIGNAL_CLASS_NAMES, EXPECTED_SIGNAL);
    assert.equal(DISPATCH_CLASSES.length, 23);
  });

  // Regression for issue #3421 (epic #3419, ADR-0030 Decision 2): the
  // tickets-stage class row. The row binds the Pocock `tickets` stage to the
  // composed `hydra-tickets` skill (vendored to-tickets base + AFK overlay); hydra-prd is
  // demoted to the called PrdInput→issue renderer library and deliberately
  // has NO class row of its own. Expand step only — decide.py's hardcoded
  // pipeline_priority / signal iteration tuples do not dispatch this class
  // yet (that wiring is delta #3423's contract phase).
  test("tickets_orch row: the ADR-0030 tickets-stage class shape (#3421)", () => {
    const row = classByName("tickets_orch");
    assert.ok(row, "tickets_orch row must exist");
    assert.equal(row.kind, "signal");
    assert.equal(row.skill, "hydra-tickets");
    assert.equal(row.costClass, "other");
    assert.equal(row.learningAgent, null);
    assert.equal(row.cooldownSeconds, 3600);
    assert.equal(row.scope, "orch");
    assert.equal(row.provenanceLabel, null);
    // classBySkill resolves the upstream skill name to the same row.
    assert.equal(classBySkill("hydra-tickets")?.name, "tickets_orch");
    // hydra-prd itself must NOT (re)gain a dispatch-class row — it is the
    // callee renderer library, not a dispatch identity.
    assert.equal(classBySkill("hydra-prd"), undefined);
  });

  test("cooldown values match the pre-#1670 embedded SIGNAL_COOLDOWNS", () => {
    assert.deepEqual({ ...SIGNAL_CLASS_COOLDOWNS }, EXPECTED_COOLDOWNS);
  });

  test("nullable columns are explicit null, never absent (file-level)", () => {
    for (const row of rawRows) {
      for (const col of REQUIRED_COLUMNS) {
        assert.ok(col in row, `${String(row.name)} is missing column ${col}`);
      }
    }
  });

  test("lookups: classByName / classBySkill resolve the documented examples", () => {
    assert.equal(classByName("dev_orch")?.skill, "hydra-dev");
    assert.equal(classByName("cleanup_orch")?.skill, "hydra-cleanup");
    assert.equal(classByName("cleanup_orch")?.provenanceLabel, "cleanup-scan");
    assert.equal(
      classByName("architecture_orch")?.provenanceLabel,
      "architecture-scan",
    );
    assert.equal(classByName("scout_orch")?.provenanceLabel, "tool-scout");
    assert.equal(classByName("qa_orch")?.learningAgent, "planner");
    assert.equal(classByName("dev_target")?.learningAgent, "executor");
    assert.equal(classByName("health")?.scope, "both");
    assert.equal(classBySkill("hydra-target-build")?.name, "dev_target");
    assert.equal(classByName("nope_no_such_class"), undefined);
  });
});

// ---------------------------------------------------------------------------
// 2. Python ↔ TS parity (decide.py derives the same alphabet)
// ---------------------------------------------------------------------------

describe("taxonomy: decide.py derives identical tuples from the same file", () => {
  test("PIPELINE_SLOTS / SIGNAL_CLASSES / SIGNAL_COOLDOWNS parity", () => {
    const res = spawnSync(
      "python3",
      [
        "-c",
        [
          "import json, sys",
          `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, "scripts", "autopilot"))})`,
          "import decide",
          "print(json.dumps({",
          "  'pipeline': list(decide.PIPELINE_SLOTS),",
          "  'signal': list(decide.SIGNAL_CLASSES),",
          "  'cooldowns': decide.SIGNAL_COOLDOWNS,",
          "}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    assert.equal(res.status, 0, `decide.py import failed: ${res.stderr}`);
    const py = JSON.parse(res.stdout) as {
      pipeline: string[];
      signal: string[];
      cooldowns: Record<string, number>;
    };
    assert.deepEqual(py.pipeline, [...PIPELINE_SLOT_NAMES]);
    assert.deepEqual(py.signal, [...SIGNAL_CLASS_NAMES]);
    assert.deepEqual(py.cooldowns, { ...SIGNAL_CLASS_COOLDOWNS });
    // And against the pinned pre-#1670 values, so a same-bug-both-sides
    // regression in the shared file cannot pass silently.
    assert.deepEqual(py.pipeline, EXPECTED_PIPELINE);
    assert.deepEqual(py.signal, EXPECTED_SIGNAL);
    assert.deepEqual(py.cooldowns, EXPECTED_COOLDOWNS);
  });

  test("per-class selector registries cover exactly the taxonomy alphabet (#4265)", () => {
    // Registry completeness is a TEST invariant, not an import-time assertion:
    // at runtime an unregistered class idles (None), so a class added to
    // classes.json without a handler would silently never dispatch. Pin
    // set(_SLOT_SELECTORS) == set(PIPELINE_SLOTS) and
    // set(_SIGNAL_SELECTORS) == set(SIGNAL_CLASSES).
    const res = spawnSync(
      "python3",
      [
        "-c",
        [
          "import json, sys",
          `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, "scripts", "autopilot"))})`,
          "import decide",
          "print(json.dumps({",
          "  'slot': sorted(decide._SLOT_SELECTORS),",
          "  'signal': sorted(decide._SIGNAL_SELECTORS),",
          "  'pipeline': sorted(decide.PIPELINE_SLOTS),",
          "  'signalClasses': sorted(decide.SIGNAL_CLASSES),",
          "  'handlerNames': sorted(",
          "    [f'slot:{k}={v.__name__}' for k, v in decide._SLOT_SELECTORS.items()]",
          "    + [f'signal:{k}={v.__name__}' for k, v in decide._SIGNAL_SELECTORS.items()]",
          "  ),",
          "}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    assert.equal(res.status, 0, `decide.py import failed: ${res.stderr}`);
    const py = JSON.parse(res.stdout) as {
      slot: string[];
      signal: string[];
      pipeline: string[];
      signalClasses: string[];
      handlerNames: string[];
    };
    assert.deepEqual(py.slot, py.pipeline, "_SLOT_SELECTORS keys must equal PIPELINE_SLOTS");
    assert.deepEqual(py.signal, py.signalClasses, "_SIGNAL_SELECTORS keys must equal SIGNAL_CLASSES");
    assert.deepEqual(py.slot, [...PIPELINE_SLOT_NAMES].sort());
    assert.deepEqual(py.signal, [...SIGNAL_CLASS_NAMES].sort());
    // Each class maps to its own `_select_<kind>_<class>` handler.
    const expected = [
      ...py.slot.map((c) => `slot:${c}=_select_slot_${c}`),
      ...py.signal.map((c) => `signal:${c}=_select_signal_${c}`),
    ].sort();
    assert.deepEqual(py.handlerNames, expected);
  });

  test("dispatch ORDER stays the rule-loop tuples, never the selector registries (#4265)", () => {
    // The registries are lookups only. Pipeline order is the hardcoded
    // `pipeline_priority` tuple (qa_orch first), which deliberately differs
    // from classes.json's pipeline row order (dev_orch first, see #4468);
    // deriving order from the registry/taxonomy would reorder dispatch.
    // Issue #4511: the ordering tuples must stay in decide.py itself (the
    // composition root); the forbidden-iteration pins cover the whole brain
    // source corpus so a selector module can never become an ordering source.
    const brain = readBrainSource();
    const src = brain.files.find((f) => f.path === BRAIN_ENTRY)?.text ?? "";
    // #5472 hoisted the tuple to module level so an import-time check can compare it
    // with the rows (taxonomy.check_order_tuple); it still lives in decide.py.
    const tuple = /\nPIPELINE_PRIORITY = \(([\s\S]*?)\n\)\n/.exec(src);
    assert.ok(tuple, "could not locate the PIPELINE_PRIORITY tuple in decide.py");
    const order = [...tuple[1].matchAll(/^\s*"([a-z_]+)",/gm)].map((m) => m[1]);
    assert.deepEqual(order, [
      "qa_orch", "qa_target", "design_concept_orch", "dev_orch",
      "dev_target", "experiment_target", "research_orch", "research_target",
    ]);
    assert.notDeepEqual(order, [...PIPELINE_SLOT_NAMES],
      "pipeline_priority must not collapse onto the taxonomy's row order");
    assert.match(src, /\n    pipeline_priority = PIPELINE_PRIORITY\n/);
    assert.match(src, /\nSIGNAL_LOOP_ORDER = \(\n    "health",\n/);
    for (const forbidden of [
      /for \w+ in _SLOT_SELECTORS/,
      /for \w+ in _SIGNAL_SELECTORS/,
      /_SLOT_SELECTORS\.(keys|items|values)\(/,
      /_SIGNAL_SELECTORS\.(keys|items|values)\(/,
    ]) {
      assert.doesNotMatch(brain.joined, forbidden, `a selector registry must never become an ordering source (${forbidden})`);
    }
  });

  test("both rule loops decide classes in ordering-tuple order, every Target of a class before the next class", () => {
    const [pipeline, signal] = runBrainProbe([
      "import decide",
      "print(json.dumps([list(decide.PIPELINE_PRIORITY), list(decide.SIGNAL_LOOP_ORDER)]))",
    ]) as string[][];
    const state = withTurnSnapshot(ledgerState());
    state.turn_snapshot.targets = { alpha: { signals: {}, paused: false }, beta: { signals: {}, paused: false } };
    const decided: string[] = runDecide(state, null)
      .events.filter((e: any) => e.event === "dispatch_decision")
      .map((e: any) => e.class);
    assert.ok(decided.filter((c) => c === "dev_target").length === 2, "fixture must decide dev_target once per Target");
    // Collapsing adjacent repeats leaves each class once only if the walk is class-major.
    const walked = decided.filter((c, i) => c !== decided[i - 1]);
    assert.deepEqual(walked, [...pipeline, ...signal]);
  });
});

// ---------------------------------------------------------------------------
// 2b. Brain file layout (issue #4511): decide.py -> decide_selectors/ -> decide_base
// ---------------------------------------------------------------------------

/** Run a python3 snippet with scripts/autopilot on sys.path; parse its JSON stdout. */
function runBrainProbe(lines: string[]): unknown {
  const res = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, "scripts", "autopilot"))})`,
        ...lines,
      ].join("\n"),
    ],
    { encoding: "utf-8", cwd: REPO_ROOT },
  );
  assert.equal(res.status, 0, `brain probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe("decide.py brain layout: selectors live in decide_selectors/, imports point down (#4511)", () => {
  test("decide.py defines no selector handler — every _select_slot_/_select_signal_ def lives in decide_selectors/", () => {
    const src = readFileSync(DECIDE_PY, "utf-8");
    assert.doesNotMatch(
      src,
      /^def _select_(slot|signal)_/m,
      "a selector handler is defined in decide.py — move it into its family's decide_selectors/<family>.py module (issue #4511)",
    );
  });

  test("every registered handler comes from decide_selectors, and every selector module registers one", () => {
    const py = runBrainProbe([
      "import decide",
      "handlers = list(decide._SLOT_SELECTORS.values()) + list(decide._SIGNAL_SELECTORS.values())",
      "print(json.dumps(sorted({h.__module__ for h in handlers})))",
    ]) as string[];
    for (const mod of py) {
      assert.ok(
        mod.startsWith("decide_selectors."),
        `a registered selector handler comes from module '${mod}', not decide_selectors.<family> (issue #4511)`,
      );
    }
    const modules = brainSourcePaths()
      .filter((p) => p.startsWith(`${BRAIN_SELECTORS_DIR}/`) && !p.endsWith("/__init__.py"))
      .map((p) => `decide_selectors.${p.slice(BRAIN_SELECTORS_DIR.length + 1, -".py".length)}`)
      .sort();
    assert.ok(modules.length >= 16, `expected the 16 family modules, found ${modules.join(", ")}`);
    assert.deepEqual(
      py,
      modules,
      "every decide_selectors module must contribute at least one registered handler, and nothing else may (issue #4511)",
    );
  });

  test("imports point down only: decide_base is stdlib-only; selector modules import only stdlib + decide_base", () => {
    // AST over the real files — every Import/ImportFrom anywhere in the module,
    // not just the top level, so a function-local import cannot slip past.
    const files = brainSourcePaths().filter((p) => p !== BRAIN_ENTRY);
    const violations = runBrainProbe([
      "import ast, os",
      `files = ${JSON.stringify(files)}`,
      `root = ${JSON.stringify(REPO_ROOT)}`,
      "stdlib = set(sys.stdlib_module_names) | {'__future__', 'turn_snapshot'}",
      "out = []",
      "for rel in files:",
      "    tree = ast.parse(open(os.path.join(root, rel)).read())",
      "    is_init = rel.endswith('/__init__.py')",
      "    allowed = stdlib if rel.endswith('/decide_base.py') else stdlib | {'decide_base'}",
      "    for node in ast.walk(tree):",
      "        if isinstance(node, ast.Import):",
      "            mods = [a.name for a in node.names]",
      "        elif isinstance(node, ast.ImportFrom):",
      "            mods = ['.' * node.level + (node.module or '')]",
      "        else:",
      "            continue",
      "        for mod in mods:",
      "            if is_init or mod.startswith('.') or mod.split('.')[0] not in allowed:",
      "                out.append(f'{rel}:{node.lineno} imports {mod}')",
      "print(json.dumps(out))",
    ]) as string[];
    assert.ok(files.includes(BRAIN_BASE), `the corpus must include ${BRAIN_BASE}`);
    assert.ok(files.length >= 18, `expected decide_base.py + __init__.py + 16 family modules, got ${files.length}`);
    assert.deepEqual(
      violations,
      [],
      "brain imports must point DOWN only (issue #4511): decide_base.py imports the standard library and the turn_snapshot leaf accessor (ADR-0043) only; a decide_selectors module imports those and decide_base only — never decide, never another selector module; decide_selectors/__init__.py imports nothing",
    );
  });

  test("decide_selectors/__init__.py is docstring-only and the package is never named selectors/", () => {
    const init = readBrainSource().files.find((f) => f.path === `${BRAIN_SELECTORS_DIR}/__init__.py`);
    assert.ok(init, "decide_selectors/__init__.py must exist");
    const kinds = runBrainProbe([
      "import ast",
      `tree = ast.parse(${JSON.stringify(init.text)})`,
      "print(json.dumps([type(n).__name__ for n in tree.body]))",
    ]);
    assert.deepEqual(kinds, ["Expr"], "decide_selectors/__init__.py must hold a docstring and nothing else — no imports, no re-exports");
    assert.ok(
      !brainSourcePaths().some((p) => p.startsWith("scripts/autopilot/selectors/")),
      "a scripts/autopilot/selectors/ package would shadow the stdlib selectors module that subprocess imports",
    );
  });

  test("ESCALATION_POLICY is one dict object shared by decide, decide_base and the selector modules", () => {
    // #4821 retired the dev_orch selector's own read, so no selector module
    // binds the name today; any that does (now or later) must share the object.
    const same = runBrainProbe([
      "import decide, decide_base, importlib, pkgutil, decide_selectors",
      "mods = [importlib.import_module('decide_selectors.' + m.name) for m in pkgutil.iter_modules(decide_selectors.__path__)]",
      "print(json.dumps(decide.ESCALATION_POLICY is decide_base.ESCALATION_POLICY and all(getattr(m, 'ESCALATION_POLICY', decide_base.ESCALATION_POLICY) is decide_base.ESCALATION_POLICY for m in mods)))",
    ]);
    assert.equal(same, true, "an in-place ESCALATION_POLICY mutation through decide must reach decide_base and every selector module that binds it (issue #4511 INV-9)");
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-loud: no fallback tuples on either side
// ---------------------------------------------------------------------------

/**
 * Copy the full brain file set (decide.py, decide_base.py, decide_selectors/)
 * into `dir`, taken from the corpus definition rather than a hand list (issue
 * #4511) — but never classes.json, which each case below supplies (or omits)
 * itself. A brain file missing from the corpus surfaces here as a
 * ModuleNotFoundError instead of the TaxonomyError the case asserts.
 */
function copyBrainInto(dir: string) {
  for (const rel of brainSourcePaths()) {
    const dest = join(dir, rel.slice("scripts/autopilot/".length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), dest);
  }
  // decide.py's sibling Turn Snapshot accessor (ADR-0043 slice 6, #4934).
  copyFileSync(TURN_SNAPSHOT_PY, join(dir, "turn_snapshot.py"));
  copyFileSync(RUN_LEDGER_PY, join(dir, "run_ledger.py"));
  // The one classes.json loader (#5472) — decide.py, run_ledger.py import it.
  copyFileSync(TAXONOMY_PY, join(dir, "taxonomy.py"));
  // The pure dispatch-admission verdict (#5478) — decide.py imports it.
  copyFileSync(ADMISSION_PY, join(dir, "admission.py"));
  // The per-Target decision lanes (#6067) — decide.py imports them.
  copyFileSync(DECIDE_LANES_PY, join(dir, "decide_lanes.py"));
}

/** Import decide.py from `dir` (a tempdir copy) and return the spawn result. */
function importDecideFrom(dir: string) {
  return spawnSync(
    "python3",
    ["-c", `import sys\nsys.path.insert(0, ${JSON.stringify(dir)})\nimport decide`],
    { encoding: "utf-8" },
  );
}

describe("taxonomy: decide.py hard-fails without a valid classes.json", () => {
  test("missing file → non-zero exit, clear message, no fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-missing-"));
    try {
      copyBrainInto(dir);
      // No classes.json copied alongside.
      const res = importDecideFrom(dir);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /dispatch-class taxonomy/);
      assert.match(res.stderr, /missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed JSON → non-zero exit naming the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-malformed-"));
    try {
      copyBrainInto(dir);
      writeFileSync(join(dir, "classes.json"), "{ not json", "utf-8");
      const res = importDecideFrom(dir);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /malformed JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("row lacking a required column → non-zero exit naming the column", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-column-"));
    try {
      copyBrainInto(dir);
      const table = JSON.parse(readFileSync(CLASSES_JSON, "utf-8")) as {
        classes: Record<string, unknown>[];
      };
      delete table.classes[0].costClass;
      writeFileSync(join(dir, "classes.json"), JSON.stringify(table), "utf-8");
      const res = importDecideFrom(dir);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /lacks required column/);
      assert.match(res.stderr, /costClass/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("taxonomy: TS parser hard-fails with InvariantViolationError", () => {
  const validText = readFileSync(CLASSES_JSON, "utf-8");

  test("valid file parses clean", () => {
    assert.equal(parseClassTaxonomy(validText).length, 23);
  });

  test("malformed JSON throws", () => {
    assert.throws(
      () => parseClassTaxonomy("{ not json"),
      (err: unknown) =>
        (err as { code?: string }).code === "invariant-violation" &&
        /malformed JSON/.test((err as Error).message),
    );
  });

  test("missing required column throws, naming the column", () => {
    assertThrowsInvariant((t) => {
      delete t.classes[3].learningAgent;
    }, /lacks required column.*learningAgent/);
  });

  test("duplicate class name throws", () => {
    assertThrowsInvariant((t) => {
      t.classes[1].name = t.classes[0].name;
    }, /duplicate class name/);
  });

  test("signal row with null cooldown throws", () => {
    assertThrowsInvariant((t) => {
      const sig = t.classes.find((r) => r.kind === "signal")!;
      sig.cooldownSeconds = null;
    }, /non-negative integer cooldownSeconds/);
  });

  test("pipeline row with a cooldown throws", () => {
    assertThrowsInvariant((t) => {
      const slot = t.classes.find((r) => r.kind === "pipeline")!;
      slot.cooldownSeconds = 900;
    }, /pipeline rows must carry cooldownSeconds: null/);
  });

  test("unknown kind / scope / learningAgent throw", () => {
    assertThrowsInvariant((t) => {
      t.classes[0].kind = "cron";
    }, /kind must be one of/);
    assertThrowsInvariant((t) => {
      t.classes[0].scope = "everywhere";
    }, /scope must be one of/);
    assertThrowsInvariant((t) => {
      t.classes[0].learningAgent = "critic";
    }, /learningAgent must be null or/);
  });
});

// ---------------------------------------------------------------------------
// Issue #4592 — the stage / model / skill_by_ticket_type columns.
//
// Both parsers (parseClassTaxonomy here, _load_class_taxonomy in decide.py)
// gain stage and model as REQUIRED columns and reject every value outside the
// closed enums; skill_by_ticket_type is optional with a fail-loud shape
// contract. decide.py's DISPATCH BEHAVIOUR is untouched — it validates the
// three columns and derives nothing from model or skill_by_ticket_type.
// ---------------------------------------------------------------------------

describe("taxonomy: stage / model / skill_by_ticket_type columns (#4592)", () => {
  test("stage is target iff scope is target; each spine stage has exactly one class", () => {
    for (const row of DISPATCH_CLASSES) {
      assert.equal(
        row.stage === "target",
        row.scope === "target",
        `${row.name}: stage ${row.stage} vs scope ${row.scope} — every scope-target class is stage target and nothing else is`,
      );
    }
    for (const stage of ["plan", "spec", "tickets", "implement", "review"] as const) {
      const holders = DISPATCH_CLASSES.filter((r) => r.stage === stage).map((r) => r.name);
      assert.equal(holders.length, 1, `stage ${stage} must be held by exactly one class`);
    }
    // The committed assignment, verbatim (ADR-0030 Decision 2 + Decision 6).
    const stageOf = (name: string) => classByName(name)?.stage;
    assert.equal(stageOf("wayfinder_orch"), "plan");
    assert.equal(stageOf("design_concept_orch"), "spec");
    assert.equal(stageOf("tickets_orch"), "tickets");
    assert.equal(stageOf("dev_orch"), "implement");
    assert.equal(stageOf("qa_orch"), "review");
    for (const name of [
      "research_orch",
      "discover_orch",
      "architecture_orch",
      "cleanup_orch",
      "scout_orch",
    ]) {
      assert.equal(stageOf(name), "pre-plan-producer", `${name} is a pre-plan producer`);
    }
    for (const name of ["sweep_orch", "retro_orch", "skill_prune", "health"]) {
      assert.equal(stageOf(name), "ops", `${name} is an ops/observability exception`);
    }
  });

  test("the committed model column reproduces the playbook's routing table with zero behaviour change", () => {
    const expected: Record<string, string> = {
      dev_orch: "sonnet",
      qa_orch: "sonnet",
      research_orch: "sonnet",
      research_target: "sonnet",
      experiment_target: "fable",
      sweep_orch: "sonnet",
      sweep_target: "sonnet",
      health: "sonnet",
      architecture_orch: "sonnet",
      scout_orch: "sonnet",
      dev_target: "fable",
      qa_target: "fable",
      retro_orch: "fable",
      design_concept_orch: "fable",
      cleanup_orch: "haiku",
      cleanup_target: "haiku",
      discover_orch: "haiku",
      discover_target: "haiku",
      wire_or_retire_target: "inherit",
      design_qa_target: "inherit",
      wayfinder_orch: "inherit",
      skill_prune: "inherit",
      tickets_orch: "inherit",
    };
    for (const row of DISPATCH_CLASSES) {
      assert.equal(row.model, expected[row.name], `${row.name}.model`);
    }
  });

  test("skill_by_ticket_type: only wayfinder_orch, keyed by decide.py's accepted ticket types", () => {
    const carriers = DISPATCH_CLASSES.filter((r) => r.skill_by_ticket_type !== undefined);
    assert.deepEqual(carriers.map((r) => r.name), ["wayfinder_orch"]);
    const mapping = carriers[0].skill_by_ticket_type as Record<string, string>;
    // The key set is pinned to the ticket types decide.py's wayfinder selector
    // accepts (text-scanned, so a selector change forces this pin along).
    const decideSrc = readBrainSource().joined;
    const accepted = /if ticket_type not in \(([^)]*)\):/.exec(decideSrc);
    assert.ok(accepted, "could not locate the wayfinder ticket_type acceptance tuple");
    assert.deepEqual(
      Object.keys(mapping).sort(),
      [...accepted[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort(),
    );
    // The default stays reachable: one value equals the row's skill.
    assert.ok(Object.values(mapping).includes(carriers[0].skill));
  });

  test("TS parser rejects a missing stage / model column", () => {
    assertThrowsInvariant((t) => {
      delete t.classes[0].stage;
    }, /lacks required column.*stage/);
    assertThrowsInvariant((t) => {
      delete t.classes[0].model;
    }, /lacks required column.*model/);
  });

  test("TS parser rejects unknown + skill-only stage values on a class row", () => {
    assertThrowsInvariant((t) => {
      t.classes[0].stage = "deploy";
    }, /stage must be one of/);
    for (const skillOnly of SKILL_ONLY_STAGES) {
      assertThrowsInvariant((t) => {
        t.classes[0].stage = skillOnly;
      }, new RegExp(`skill-only.*${skillOnly}`));
    }
  });

  test("TS parser rejects unknown / missing model values", () => {
    assertThrowsInvariant((t) => {
      t.classes[0].model = "gpt-5";
    }, /model must be one of/);
    assertThrowsInvariant((t) => {
      t.classes[0].model = null;
    }, /model must be one of/);
  });

  test("TS parser rejects malformed skill_by_ticket_type shapes", () => {
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = {};
    }, /non-empty object/);
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = ["research", "hydra-dev"];
    }, /non-empty object/);
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = { "": "hydra-dev" };
    }, /non-empty strings/);
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = { research: "" };
    }, /must be a non-empty skill name/);
    // A mapping whose values never include the row's own skill strands the
    // default — rejected.
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = { research: "hydra-nope", task: "hydra-also-nope" };
    }, /default stays reachable/);
    // The committed wayfinder mapping on a row whose skill it does NOT name
    // is likewise rejected (default unreachable) — row 0 is dev_orch
    // (skill hydra-dev), and neither value names it.
    assertThrowsInvariant((t) => {
      t.classes[0].skill_by_ticket_type = { research: "hydra-issue-research", task: "hydra-tickets" };
    }, /default stays reachable/);
  });

  test("decide.py rejects a bad stage / model / skill_by_ticket_type at import", () => {
    const cases: Array<[mutate: (t: { classes: Record<string, unknown>[] }) => void, re: RegExp]> = [
      [(t) => { delete t.classes[0].stage; }, /lacks required column.*stage/],
      [(t) => { t.classes[0].stage = "brain"; }, /skill-only values.*brain/],
      [(t) => { t.classes[0].model = "gpt-5"; }, /model must be one of/],
      [(t) => { t.classes[0].skill_by_ticket_type = { research: "hydra-nope" }; }, /default stays reachable/],
    ];
    for (const [mutate, re] of cases) {
      const dir = mkdtempSync(join(tmpdir(), "taxonomy-4592-"));
      try {
        copyBrainInto(dir);
        const table = JSON.parse(readFileSync(CLASSES_JSON, "utf-8")) as {
          classes: Record<string, unknown>[];
        };
        mutate(table);
        writeFileSync(join(dir, "classes.json"), JSON.stringify(table), "utf-8");
        const res = importDecideFrom(dir);
        assert.notEqual(res.status, 0, `decide.py must refuse to start: ${re}`);
        assert.match(res.stderr, re);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("the two parsers' stage / model enums cannot drift (text-scan parity)", () => {
    const decideSrc = readFileSync(TAXONOMY_PY, "utf-8");
    const tupleValues = (name: string): string[] => {
      const m = new RegExp(`${name} = \\(([^)]*)\\)`, "s").exec(decideSrc);
      assert.ok(m, `could not locate ${name} in taxonomy.py`);
      return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    };
    assert.deepEqual(tupleValues("_TAXONOMY_STAGES"), [...CLASS_STAGES]);
    assert.deepEqual(tupleValues("_TAXONOMY_MODELS"), [...DISPATCH_CLASS_MODELS]);
  });

  test("decide.py derives no dispatch projection from the model column (#4592 INV-6; skill routing moved to the brain by #5384)", () => {
    // Whole brain corpus (decide.py + decide_base.py + decide_selectors/*.py):
    // a selector module adding a model projection must not pass undetected.
    const src = readBrainSource().joined;
    // The loader validates the columns; nothing outside the loader may read
    // them, and no dispatch action may gain a model key. The ONE sanctioned
    // reader is the pre-existing ESCALATION_POLICY path (policy["model"] /
    // ESCALATION_POLICY[class]["model"]) — that table predates #4592 and is
    // keyed by escalation pattern, not by the taxonomy row.
    // Issue #5384 (INV-4) lifted the old ban on `skill_by_ticket_type`: the brain
    // (decide.py step 7) now owns wayfinder's ticket-typed skill routing via
    // CLASS_SKILL_BY_TICKET_TYPE (the renderer's own copy was deleted). The ban on
    // a `model` projection onto dispatch actions is unchanged.
    // The loader (taxonomy.py since #5472) is outside the brain corpus, so the
    // brain source needs no loader carve-out.
    assert.ok(
      readFileSync(TAXONOMY_PY, "utf-8").includes("_TAXONOMY_MODELS"),
      "the loader lives in taxonomy.py and validates the model column",
    );
    const outside = src
      // sanctioned: the ESCALATION_POLICY table itself — pre-#4592, keyed by
      // escalation pattern; its rows carry a model HINT (issue #1093 purity),
      // they are not the taxonomy's model column and not a dispatch action.
      .replace(/^ESCALATION_POLICY: dict\[str, dict\] = \{[\s\S]*?\n\}/m, "")
      // sanctioned: ESCALATION_POLICY["dev_orch"]["model"] (incl. f-string reads)
      .replace(/ESCALATION_POLICY\s*\[\s*[^[\]]*\]\s*\[\s*["']model["']\s*\]/g, "")
      // sanctioned: policy["model"] / policy['model']
      .replace(/\bpolicy\s*\[\s*["']model["']\s*\]/g, "");
    for (const forbidden of [
      /\bCLASS_MODEL\b/,
      /\[\s*["']model["']\s*\]/,
      /^\s*["']model["']\s*:/m,
    ]) {
      assert.doesNotMatch(
        outside,
        forbidden,
        `decide.py must not consume the column outside the taxonomy loader (${forbidden})`,
      );
    }
  });
});


// ---------------------------------------------------------------------------
// Slice #1671 — the three TS projections derive from the table.
//
// These pins make the consolidation mechanical: changing a row's costClass /
// learningAgent / cooldownSeconds column must be reflected by the projection
// with NO edit to the projection module, and (for subagent-capture) the
// hand-written SubagentSkill literal union cannot silently drift from the
// table's learningAgent rows.
// ---------------------------------------------------------------------------

describe("TS projections read the taxonomy (slice #1671)", () => {
  test("skillToCostClass returns each row's costClass column verbatim", async () => {
    const { skillToCostClass } = await import("../src/cost/index.ts");
    for (const row of DISPATCH_CLASSES) {
      assert.equal(
        skillToCostClass(row.skill),
        row.costClass,
        `costClass projection drifted for class "${row.name}" (${row.skill})`,
      );
    }
  });

  test("every taxonomy costClass is a declared CostClass bucket", async () => {
    const { COST_CLASS_ORDER } = await import("../src/cost/index.ts");
    const buckets: readonly string[] = COST_CLASS_ORDER;
    for (const row of DISPATCH_CLASSES) {
      assert.ok(
        buckets.includes(row.costClass),
        `class "${row.name}" carries undeclared costClass "${row.costClass}"`,
      );
    }
  });

  test("agentForSkill / isValidSkill mirror the learningAgent column", async () => {
    const mod = await import("../src/pattern-memory/subagent-capture.ts");
    for (const row of DISPATCH_CLASSES) {
      if (row.learningAgent !== null) {
        assert.equal(
          mod.isValidSkill(row.skill),
          true,
          `${row.skill} has a learningAgent row but isValidSkill rejects it`,
        );
        assert.equal(
          mod.agentForSkill(row.skill as never),
          row.learningAgent,
          `agentForSkill projection drifted for class "${row.name}"`,
        );
      } else {
        assert.equal(
          mod.isValidSkill(row.skill),
          false,
          `${row.skill} has no learningAgent row but isValidSkill accepts it`,
        );
      }
    }
  });

  // ADR-0030 delta seam (issue #3423, epic #3419, Decision 5). The learning loop
  // must not be silently severed when the stage identities move. The
  // hand-enumerated learning seam — subagent-capture.ts's SubagentSkill union
  // (which learningAgent rows train pattern-memory) — is the "break silently on
  // a rename" surface Decision 5 flags. Demotion's store list is no longer
  // hand-enumerated (ADR-0048 D8): it scans the friction namespace. The
  // tickets-stage producer (`tickets_orch` → `hydra-tickets`) is a NON-learning
  // producer (learningAgent null; it renders issues, POSTs no
  // /memory/subagent-friction), so it is CORRECTLY excluded from the union.
  test("ADR-0030: hydra-tickets is a non-learning producer, absent from the learning seam (#3423)", async () => {
    const cap = await import("../src/pattern-memory/subagent-capture.ts");
    // Learning seam #1 — subagent-capture.ts: hydra-tickets is NOT a valid
    // lesson-producing skill (learningAgent null → isValidSkill false).
    assert.equal(
      cap.isValidSkill("hydra-tickets"),
      false,
      "hydra-tickets renders issues (learningAgent null) — it must not be a lesson skill",
    );
    const ticketsRow = classBySkill("hydra-tickets");
    assert.ok(ticketsRow, "tickets_orch row must resolve by its hydra-tickets skill");
    assert.equal(
      ticketsRow.learningAgent,
      null,
      "the tickets producer trains no pattern-memory agent",
    );
  });

  test("scout CLASS_COOLDOWN_DAYS equals the scout_orch row's cooldownSeconds", async () => {
    const { CLASS_COOLDOWN_DAYS } = await import("../src/scout/calendar-walk.ts");
    const row = classByName("scout_orch");
    assert.ok(row, "taxonomy must carry a scout_orch row");
    assert.equal(CLASS_COOLDOWN_DAYS * 24 * 60 * 60, row!.cooldownSeconds);
  });

  test('no "mirrors decide.py" hand-mirror comment remains in calendar-walk', () => {
    const src = readFileSync(
      join(REPO_ROOT, "src", "scout", "calendar-walk.ts"),
      "utf-8",
    );
    assert.equal(
      /mirrors\s+`?decide\.py/i.test(src),
      false,
      "calendar-walk.ts still claims to hand-mirror decide.py",
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Provenance vocabulary + classifier (slice #1672)
// ---------------------------------------------------------------------------

describe("taxonomy: provenance labels derive from the provenanceLabel column (slice #1672)", () => {
  test("PROVENANCE_LABELS equals exactly the non-null provenanceLabel rows, in file order", () => {
    const expected = DISPATCH_CLASSES.filter((r) => r.provenanceLabel !== null).map(
      (r) => r.provenanceLabel,
    );
    assert.deepEqual([...PROVENANCE_LABELS], expected);
    // The live column today: scout, architecture, cleanup. A change here is a
    // deliberate classes.json taxonomy edit, not drift.
    assert.deepEqual([...PROVENANCE_LABELS], [
      "tool-scout",
      "architecture-scan",
      "cleanup-scan",
    ]);
  });

  test("residual list carries sentry — a filing label with no owning class", () => {
    assert.deepEqual([...RESIDUAL_PROVENANCE_LABELS], ["sentry"]);
    // sentry must NOT gain a fake classes.json row (it would pollute the
    // decide.py PIPELINE_SLOTS/SIGNAL_CLASSES derivations).
    assert.equal(
      DISPATCH_CLASSES.some((r) => r.provenanceLabel === "sentry"),
      false,
    );
  });

  test("provenanceFromLabels matches column labels and residual labels alike", () => {
    assert.equal(provenanceFromLabels(["ready-for-agent", "cleanup-scan"]), "cleanup-scan");
    assert.equal(provenanceFromLabels(["tool-scout"]), "tool-scout");
    assert.equal(provenanceFromLabels(["architecture-scan", "tier:3"]), "architecture-scan");
    assert.equal(provenanceFromLabels(["sentry", "bug"]), "sentry");
  });

  test("provenanceFromLabels returns null for no-match — including the dead class alphabet", () => {
    assert.equal(provenanceFromLabels([]), null);
    assert.equal(provenanceFromLabels(["bug", "needs-info"]), null);
    // The pre-#1672 fictional class labels never classify: no writer stamps them.
    assert.equal(provenanceFromLabels(["dev_orch", "qa", "sweep_target"]), null);
  });

  test("first matching label wins and non-string entries are skipped", () => {
    assert.equal(
      provenanceFromLabels(["cleanup-scan", "tool-scout"]),
      "cleanup-scan",
    );
    assert.equal(
      provenanceFromLabels([undefined as unknown as string, "sentry"]),
      "sentry",
    );
  });
});

// ---------------------------------------------------------------------------
// producerClassFromCycleId — the third class lookup (cycleId → class name).
// Relocated here from test/outcome-attribution-subscribe.test.mts (issue #2920),
// so the pure classification invariant lives with the Taxonomy Module it now
// belongs to — no I/O-coordinator dependency graph loaded to assert it.
// ---------------------------------------------------------------------------

describe("taxonomy: producerClassFromCycleId (cycleId → class name, #2920)", () => {
  test("extracts the trailing signal-class token", () => {
    assert.equal(producerClassFromCycleId("worktree-agent-abc-t8-dev_orch"), "dev_orch");
    assert.equal(producerClassFromCycleId("run-1-dev_target"), "dev_target");
    assert.equal(producerClassFromCycleId("sweep_orch"), "sweep_orch");
  });
  test("defaults to unknown for unparseable / empty", () => {
    assert.equal(producerClassFromCycleId("random-id"), "unknown");
    assert.equal(producerClassFromCycleId(""), "unknown");
    assert.equal(producerClassFromCycleId(null), "unknown");
    assert.equal(producerClassFromCycleId(undefined), "unknown");
  });
});

// ---------------------------------------------------------------------------
// parseDispatchCycleId — the fourth cycleId lookup (issue #2942): the full
// {runIdPrefix, turn, className} attribution triple the per-dispatch outcome
// record persists. PURE — string in, parsed triple or null out.
// ---------------------------------------------------------------------------

describe("taxonomy: parseDispatchCycleId (cycleId → attribution triple, #2942)", () => {
  test("parses the harness-stamped worktree-agent-<prefix>-t<N>-<class> form", () => {
    assert.deepEqual(parseDispatchCycleId("worktree-agent-277e4476-t4-dev_orch"), {
      runIdPrefix: "277e4476",
      turn: 4,
      className: "dev_orch",
    });
    assert.deepEqual(parseDispatchCycleId("worktree-agent-deadbeef-t12-dev_target"), {
      runIdPrefix: "deadbeef",
      turn: 12,
      className: "dev_target",
    });
  });

  test("captures multi-underscore class tokens in full (unlike the suffix regex)", () => {
    assert.deepEqual(
      parseDispatchCycleId("worktree-agent-0a1b2c3d-t2-wire_or_retire_target"),
      { runIdPrefix: "0a1b2c3d", turn: 2, className: "wire_or_retire_target" },
    );
  });

  test("lowercases prefix + class and tolerates surrounding whitespace", () => {
    assert.deepEqual(parseDispatchCycleId("  worktree-agent-ABCDEF01-t7-QA_ORCH "), {
      runIdPrefix: "abcdef01",
      turn: 7,
      className: "qa_orch",
    });
  });

  test("returns null for bare-UUID / legacy / malformed ids (dark-tolerant arm)", () => {
    assert.equal(parseDispatchCycleId("8f1c2d3e-aaaa-bbbb-cccc-000000000000"), null);
    assert.equal(parseDispatchCycleId("worktree-agent-277e4476-dev_orch"), null); // no -t<N>-
    assert.equal(parseDispatchCycleId("worktree-agent-277e447-t4-dev_orch"), null); // 7-char prefix
    assert.equal(parseDispatchCycleId("worktree-agent-277e4476-t4-devorch"), null); // no _orch/_target
    assert.equal(parseDispatchCycleId("cycle-2026-05-01T00:00:00"), null);
    assert.equal(parseDispatchCycleId(""), null);
    assert.equal(parseDispatchCycleId(null), null);
    assert.equal(parseDispatchCycleId(undefined), null);
  });
});

// ---------------------------------------------------------------------------
// 7. Cycle-record coverage mirror (issue #4392)
// ---------------------------------------------------------------------------

describe("taxonomy: cycle-record coverage from the cycleRecord column (issues #4392, #5473)", () => {
  // #5473: the obligations are per-SKILL facts in classes.json; the hand-kept
  // TS mirror and its reap.py parity test are gone.
  test("the three obligation columns reproduce the pre-#5473 sets exactly", () => {
    const pick = (col: "cycleRecord" | "worktreeGc" | "reflectionDeposit") =>
      [...new Set(DISPATCH_CLASSES.filter((r) => r[col]).map((r) => r.skill))].sort();
    assert.deepEqual(pick("cycleRecord"), ["hydra-dev", "hydra-grill", "hydra-qa", "hydra-target-build", "hydra-target-qa"]);
    assert.deepEqual(pick("worktreeGc"), ["hydra-dev", "hydra-qa", "hydra-target-build", "hydra-target-experiment", "hydra-target-qa"]);
    assert.deepEqual(pick("reflectionDeposit"), ["hydra-dev", "hydra-target-build"]);
  });

  test("qa_target (hydra-target-qa) is cycle-recorded and swept, no reflection deposit (#5474)", () => {
    const row = DISPATCH_CLASSES.find((r) => r.name === "qa_target");
    assert.ok(row);
    assert.deepEqual([row.cycleRecord, row.worktreeGc, row.reflectionDeposit], [true, true, false]);
  });

  // Issue #4730: hydra-qa is cycle-recorded (so qa_orch lands in the
  // dispatch-outcome ledger and the class scoreboard) but runs no
  // planning-time reflection-source deposit, so listing it would emit a false
  // refl_deposit_broken WARN on QA completions.
  test("hydra-qa is cycle-recorded but NOT a reflection-deposit skill (issue #4730)", () => {
    const qa = DISPATCH_CLASSES.find((r) => r.name === "qa_orch");
    assert.ok(qa);
    assert.equal(qa.cycleRecord, true);
    assert.equal(qa.reflectionDeposit, false);
    assert.ok(CLASSES_WITH_CYCLE_RECORD.includes("qa_orch"), "qa_orch must be a recorded class");
  });

  test("parseClassTaxonomy rejects a row missing an obligation column or carrying a non-boolean", () => {
    const rows = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "autopilot", "classes.json"), "utf-8"));
    for (const col of ["cycleRecord", "worktreeGc", "reflectionDeposit"]) {
      const missing = structuredClone(rows);
      delete missing.classes[0][col];
      assert.throws(() => parseClassTaxonomy(JSON.stringify(missing)), new RegExp(`lacks required column.*${col}`));
      const wrongType = structuredClone(rows);
      wrongType.classes[0][col] = "yes";
      assert.throws(() => parseClassTaxonomy(JSON.stringify(wrongType)), new RegExp(`${col} must be a boolean`));
    }
  });

  test("ALLOCATION_OVERHEAD_CLASS_NAMES is exactly the rows carrying allocationOverhead, and the ledger list derives from it", async () => {
    const { ALLOCATION_OVERHEAD_CLASS_NAMES } = await import("../src/taxonomy/classes.ts");
    const { ALLOCATION_OVERHEAD_CLASSES } = await import("../src/allocation/ledger.ts");
    const fromFile = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "autopilot", "classes.json"), "utf-8")).classes
      .filter((r: { allocationOverhead?: boolean }) => r.allocationOverhead === true)
      .map((r: { name: string }) => r.name);
    assert.deepEqual([...ALLOCATION_OVERHEAD_CLASS_NAMES], fromFile);
    assert.deepEqual([...ALLOCATION_OVERHEAD_CLASSES], fromFile);
    assert.ok(fromFile.length > 0);
  });

  test("parseClassTaxonomy rejects a non-boolean allocationOverhead and accepts its absence", () => {
    const rows = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "autopilot", "classes.json"), "utf-8"));
    const wrongType = structuredClone(rows);
    wrongType.classes[0].allocationOverhead = "yes";
    assert.throws(() => parseClassTaxonomy(JSON.stringify(wrongType)), /allocationOverhead must be a boolean/);
    const absent = structuredClone(rows);
    for (const r of absent.classes) delete r.allocationOverhead;
    assert.deepEqual(parseClassTaxonomy(JSON.stringify(absent)).filter((r) => r.allocationOverhead), []);
  });

  test("CLASSES_WITHOUT_CYCLE_RECORD is the exact complement, in file order", () => {
    const expected = DISPATCH_CLASSES.filter(
      (r) => !r.cycleRecord,
    ).map((r) => r.name);
    assert.deepEqual([...CLASSES_WITHOUT_CYCLE_RECORD], expected);

    // The cycle-recorded classes (dev / target-build / grill / qa) are absent…
    // qa_orch joined in issue #4730 so per-review cost lands in the ledger.
    for (const recorded of ["dev_orch", "dev_target", "design_concept_orch", "qa_orch"]) {
      assert.equal(
        CLASSES_WITHOUT_CYCLE_RECORD.includes(recorded),
        false,
        `${recorded} writes cycle-records — it must not be listed as not-recorded`,
      );
    }
    // …and the producer family the issue names is present — including the
    // pipeline research class (it never writes cycle-records either) and the
    // Target QA class (hydra-target-qa is a different skill from hydra-qa).
    for (const notRecorded of [
      "discover_orch",
      "architecture_orch",
      "cleanup_orch",
      "scout_orch",
      "retro_orch",
      "research_orch",
      "tickets_orch",
    ]) {
      assert.ok(
        CLASSES_WITHOUT_CYCLE_RECORD.includes(notRecorded),
        `${notRecorded} must be labelled not-recorded`,
      );
    }
  });

  test("qa_target is in CLASSES_WITH_CYCLE_RECORD, not CLASSES_WITHOUT_CYCLE_RECORD (#5474)", () => {
    assert.ok(CLASSES_WITH_CYCLE_RECORD.includes("qa_target"));
    assert.ok(!CLASSES_WITHOUT_CYCLE_RECORD.includes("qa_target"));
  });

  // Design-concept INV-3 (issue #4392): the two lists are a PARTITION of the
  // taxonomy — union == every row name, disjoint — so a class added to
  // classes.json can never land in neither list.
  test("recorded ∪ not-recorded partitions DISPATCH_CLASSES (INV-3)", () => {
    assert.deepEqual(
      [...CLASSES_WITH_CYCLE_RECORD],
      DISPATCH_CLASSES.filter((r) => r.cycleRecord).map((r) => r.name),
      "recordedClasses is the cycleRecord column, in file order",
    );
    const union = [...CLASSES_WITH_CYCLE_RECORD, ...CLASSES_WITHOUT_CYCLE_RECORD];
    assert.deepEqual(
      [...union].sort(),
      DISPATCH_CLASSES.map((r) => r.name).sort(),
      "union must cover every taxonomy class exactly",
    );
    for (const cls of CLASSES_WITH_CYCLE_RECORD) {
      assert.equal(
        CLASSES_WITHOUT_CYCLE_RECORD.includes(cls),
        false,
        `${cls} appears in BOTH partition halves`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #5472 — ONE Python loader (taxonomy.py); scope exclusion DERIVED from the
// `scope` column; order tuples checked against the rows at import.
// ---------------------------------------------------------------------------

const AUTOPILOT_DIR = join(REPO_ROOT, "scripts", "autopilot");

/** Run a python probe from scripts/autopilot (so sibling modules import); returns parsed stdout JSON. */
function probeAutopilot(body: string, env: Record<string, string> = {}): any {
  const r = spawnSync("python3", ["-c", `import sys, json\nsys.path.insert(0, ${JSON.stringify(AUTOPILOT_DIR)})\n${body}`], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

describe("taxonomy.py: the one loader (#5472)", () => {
  // The hand-kept tuples this ticket deleted (decide.py SCOPE_*_EXCLUDE), pinned
  // here as the expected answer the `scope` column must keep producing.
  const ORCH_ONLY_EXCLUDED = [
    "dev_target", "research_target", "experiment_target", "qa_target", "sweep_target", "discover_target",
    "cleanup_target", "wire_or_retire_target", "design_qa_target",
  ];
  const TARGET_ONLY_EXCLUDED = [
    "dev_orch", "research_orch", "qa_orch", "sweep_orch", "discover_orch",
    "design_concept_orch", "scout_orch", "architecture_orch", "retro_orch", "cleanup_orch",
    "skill_prune", "wayfinder_orch", "tickets_orch",
  ];

  test("derived scope exclusion equals the retired hand-kept lists for every class and scope", () => {
    const got = probeAutopilot(`
import decide, taxonomy
names = [r["name"] for r in decide.CLASS_TAXONOMY]
out = {}
for sc in ("all", "orch-only", "target-only"):
    d = [n for n in names if decide.scope_excluded(sc, n)]
    t = [n for n in names if taxonomy.scope_excluded(sc, n)]
    assert d == t, (sc, d, t)
    out[sc] = d
print(json.dumps(out))
`);
    assert.deepEqual(got["all"], []);
    assert.deepEqual([...got["orch-only"]].sort(), [...ORCH_ONLY_EXCLUDED].sort());
    assert.deepEqual([...got["target-only"]].sort(), [...TARGET_ONLY_EXCLUDED].sort());
  });

  test("scope `both` rows (health) are never excluded; an unknown class is never excluded", () => {
    const got = probeAutopilot(`
import taxonomy
print(json.dumps([taxonomy.scope_excluded(s, c) for s in ("orch-only", "target-only", "all") for c in ("health", "no_such_class")]))
`);
    assert.deepEqual(got, [false, false, false, false, false, false]);
  });

  test("INV-008 flags a wrong-scope dispatch of every non-both class, including cleanup_target and wayfinder_orch", () => {
    const flagged = probeAutopilot(`
import taxonomy, assert_invariants as a
out = {}
for r in taxonomy.load_taxonomy():
    for scope, bad in (("orch-only", "target"), ("target-only", "orch")):
        if r["scope"] != bad:
            continue
        try:
            a.check_inv008([{"type": "dispatch", "slot": r["name"]}], {"limits": {"scope": scope}})
            out[r["name"]] = False
        except a.InvariantError as e:
            out[r["name"]] = e.code == "INV-008"
print(json.dumps(out))
`);
    assert.equal(flagged["cleanup_target"], true);
    assert.equal(flagged["wayfinder_orch"], true);
    for (const [name, ok] of Object.entries(flagged)) assert.equal(ok, true, `${name} must trip INV-008 under the wrong scope`);
    assert.equal(Object.keys(flagged).length, ORCH_ONLY_EXCLUDED.length + TARGET_ONLY_EXCLUDED.length);
  });

  test("no Python file but taxonomy.py parses classes.json; taxonomy.py imports neither decide nor decide_base", () => {
    const offenders: string[] = [];
    for (const f of readdirSync(AUTOPILOT_DIR).filter((n) => n.endsWith(".py") && n !== "taxonomy.py")) {
      const src = readFileSync(join(AUTOPILOT_DIR, f), "utf-8");
      if (/open\([^)]*classes\.json|CLASSES_PATH\b|os\.path\.join\([^)]*"classes\.json"/.test(src)) offenders.push(f);
    }
    assert.deepEqual(offenders, [], "a reader opens classes.json itself instead of calling taxonomy.load_taxonomy");
    const own = readFileSync(TAXONOMY_PY, "utf-8");
    assert.doesNotMatch(own, /^\s*(import|from)\s+(decide|decide_base)\b/m);
    assert.doesNotMatch(own, /^\s*(import|from)\s+(?!__future__|json|os|typing)\w+/m, "stdlib only");
  });

  test("run_ledger.load_classes honours HYDRA_CLASSES_JSON and a missing override raises naming the path", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-ledger-"));
    try {
      const doc = JSON.parse(readFileSync(CLASSES_JSON, "utf-8"));
      doc.classes = doc.classes.slice(0, 3);
      const fixture = join(dir, "fixture.json");
      writeFileSync(fixture, JSON.stringify(doc));
      const n = probeAutopilot("import run_ledger\nprint(json.dumps(len(run_ledger.load_classes())))", { HYDRA_CLASSES_JSON: fixture });
      assert.equal(n, 3);
      const missing = join(dir, "nope.json");
      const r = spawnSync("python3", ["-c", `import sys\nsys.path.insert(0, ${JSON.stringify(AUTOPILOT_DIR)})\nimport run_ledger\nrun_ledger.load_classes()`], {
        encoding: "utf-8",
        env: { ...process.env, HYDRA_CLASSES_JSON: missing },
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /TaxonomyError/);
      assert.ok(r.stderr.includes(missing), "stderr names the override path");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing HYDRA_CLASSES_JSON fails carry-classes cleanly (exit 1, no traceback) and INV-008 as InvariantError; the default file still works", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-carry-"));
    try {
      const missing = join(dir, "nope.json");
      const ledger = join(AUTOPILOT_DIR, "run_ledger.py");
      const bad = spawnSync("python3", [ledger, "carry-classes"], { encoding: "utf-8", env: { ...process.env, HYDRA_CLASSES_JSON: missing } });
      assert.equal(bad.status, 1, bad.stderr);
      assert.match(bad.stderr, /carry-classes failed/);
      assert.doesNotMatch(bad.stderr, /Traceback/);
      const inv = probeAutopilot(`
import assert_invariants as a
try:
    a.check_inv008([{"type": "dispatch", "slot": "dev_target"}], {"limits": {"scope": "orch-only"}})
    print(json.dumps("no-raise"))
except a.InvariantError as e:
    print(json.dumps(e.code))
`, { HYDRA_CLASSES_JSON: missing });
      assert.equal(inv, "INV-008");
      // Sibling shape: the default taxonomy keeps its old verdict.
      const ok = spawnSync("python3", [ledger, "carry-classes"], { encoding: "utf-8", env: { ...process.env, HYDRA_CLASSES_JSON: "" } });
      assert.equal(ok.status, 0, ok.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an order tuple that is not exactly the rows of its kind fails at import with TaxonomyError naming tuple and class", () => {
    const cases: Array<[string, (rows: Array<Record<string, unknown>>) => void, RegExp]> = [
      ["extra pipeline row", (rows) => rows.push({ ...rows.find((r) => r.kind === "pipeline" && r.scope === "orch")!, name: "extra_pipeline" }), /PIPELINE_PRIORITY.*missing pipeline class 'extra_pipeline'/],
      ["extra signal row", (rows) => rows.push({ ...rows.find((r) => r.kind === "signal" && r.scope === "orch")!, name: "extra_signal" }), /SIGNAL_LOOP_ORDER.*missing signal class 'extra_signal'/],
    ];
    for (const [label, mutate, re] of cases) {
      const dir = mkdtempSync(join(tmpdir(), "taxonomy-order-"));
      try {
        copyBrainInto(dir);
        const doc = JSON.parse(readFileSync(CLASSES_JSON, "utf-8"));
        mutate(doc.classes);
        writeFileSync(join(dir, "classes.json"), JSON.stringify(doc));
        const res = importDecideFrom(dir);
        assert.notEqual(res.status, 0, label);
        assert.match(res.stderr, /TaxonomyError/, label);
        assert.match(res.stderr, re, label);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("check_order_tuple rejects an unknown class, a duplicate and a missing class, naming the tuple and the class", () => {
    const got = probeAutopilot(`
import taxonomy
rows = list(taxonomy.load_taxonomy())
pipes = list(taxonomy.pipeline_slots(rows))
def msg(order):
    try:
        taxonomy.check_order_tuple("T", order, rows, "pipeline")
        return None
    except taxonomy.TaxonomyError as e:
        return str(e)
print(json.dumps([msg(pipes), msg(pipes + ["ghost"]), msg(pipes + [pipes[0]]), msg(pipes[1:]), pipes[0]]))
`);
    assert.equal(got[0], null);
    assert.match(got[1], /order tuple T: unknown class 'ghost'/);
    assert.match(got[2], new RegExp(`order tuple T: duplicate class '${got[4]}'`));
    assert.match(got[3], new RegExp(`order tuple T: missing pipeline class '${got[4]}'`));
  });
});

// ---------------------------------------------------------------------------
// Issue #5473 — completion obligations are taxonomy columns reap.py resolves by skill
// ---------------------------------------------------------------------------

describe("taxonomy.py: per-skill completion obligations (#5473)", () => {
  test("every skill in the table plus an unknown skill resolves to the #5474 sets", () => {
    const got = probeAutopilot(`
import taxonomy
rows = taxonomy.load_taxonomy()
skills = sorted({r["skill"] for r in rows}) + ["hydra-nonexistent"]
print(json.dumps({s: list(taxonomy.skill_obligations(s, rows)) for s in skills}))
`);
    const CR = new Set(["hydra-dev", "hydra-target-build", "hydra-grill", "hydra-qa", "hydra-target-qa"]);
    const GC = new Set(["hydra-dev", "hydra-target-build", "hydra-qa", "hydra-target-qa", "hydra-target-experiment"]);
    const RD = new Set(["hydra-dev", "hydra-target-build"]);
    assert.ok(Object.keys(got).length > 10);
    for (const [skill, flags] of Object.entries(got)) {
      assert.deepEqual(flags, [CR.has(skill), GC.has(skill), RD.has(skill)], skill);
    }
    assert.deepEqual(got["hydra-nonexistent"], [false, false, false]);
  });

  test("skill_obligations loads classes.json once per file state, and reloads when the file changes", () => {
    const got = probeAutopilot(`
import os, tempfile, taxonomy
calls = []
real = taxonomy.load_taxonomy
taxonomy.load_taxonomy = lambda p=None: (calls.append(p), real(p))[1]
taxonomy.skill_obligations("hydra-dev"); taxonomy.skill_obligations("hydra-qa"); taxonomy.skill_obligations("hydra-grill")
first = len(calls)
d = json.load(open(taxonomy.taxonomy_path()))
f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False); json.dump(d, f); f.close()
os.environ["HYDRA_CLASSES_JSON"] = f.name
taxonomy.skill_obligations("hydra-dev")
os.unlink(f.name)
print(json.dumps([first, len(calls)]))
`);
    assert.deepEqual(got, [1, 2]);
  });

  test("reap.py: a corrupt classes.json logs and owes nothing instead of aborting; a valid one still resolves", () => {
    const got = probeAutopilot(`
import os, io, contextlib
os.environ["HYDRA_CLASSES_JSON"] = "/nonexistent/classes.json"
import reap
err = io.StringIO()
with contextlib.redirect_stderr(err):
    bad = list(reap._obligations_for("hydra-dev"))
del os.environ["HYDRA_CLASSES_JSON"]
good = list(reap._obligations_for("hydra-dev"))
print(json.dumps([bad, good, "taxonomy-unavailable" in err.getvalue()]))
`);
    assert.deepEqual(got, [[false, false, false], [true, true, true], true]);
  });

  test("reap.py: a non-UTF-8 classes.json (UnicodeDecodeError) also logs and owes nothing instead of aborting a reap", () => {
    const got = probeAutopilot(`
import os, io, tempfile, contextlib
d = tempfile.mkdtemp()
bad_path = os.path.join(d, "classes.json")
open(bad_path, "wb").write(b"\\xff\\xfe\\x80not json")
os.environ["HYDRA_CLASSES_JSON"] = bad_path
import reap
err = io.StringIO()
with contextlib.redirect_stderr(err):
    bad = list(reap._obligations_for("hydra-dev"))
print(json.dumps([bad, "taxonomy-unavailable" in err.getvalue()]))
`);
    assert.deepEqual(got, [[false, false, false], true]);
  });

  test("reap.py no longer hand-keeps the three skill sets", () => {
    const text = readFileSync(REAP_PY, "utf-8");
    for (const name of ["CYCLE_RECORD_SKILLS", "WORKTREE_GC_SKILLS", "REFLECTION_DEPOSIT_SKILLS"]) {
      assert.equal(text.includes(`${name} =`), false, `${name} must not be defined in reap.py`);
      assert.equal(text.includes(`${name}:`), false, `${name} must not be defined in reap.py`);
    }
  });

  test("a wayfinder_orch task ticket (skill hydra-dev) still fires the cycle record and worktree sweep", () => {
    const got = probeAutopilot(`
import taxonomy
rows = taxonomy.load_taxonomy()
wf = next(r for r in rows if r["name"] == "wayfinder_orch")
routed = wf["skill_by_ticket_type"]["task"]
o = taxonomy.skill_obligations(routed, rows)
print(json.dumps([routed, o.cycle_record, o.worktree_gc, o.reflection_deposit]))
`);
    assert.deepEqual(got, ["hydra-dev", true, true, true]);
  });

  test("the loader rejects a row missing a column, a non-boolean, a skill disagreement and a routed skill no row defaults to", () => {
    const got = probeAutopilot(`
import copy, json, os, tempfile, taxonomy
base = json.load(open(taxonomy.taxonomy_path()))
def load(mut):
    d = copy.deepcopy(base)
    mut(d["classes"])
    f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
    json.dump(d, f); f.close()
    try:
        taxonomy.load_taxonomy(f.name)
        return None
    except taxonomy.TaxonomyError as e:
        return str(e)
    finally:
        os.unlink(f.name)
def drop(rs): del rs[0]["cycleRecord"]
def wrong(rs): rs[0]["worktreeGc"] = "yes"
def disagree(rs):
    twin = copy.deepcopy(rs[0]); twin["name"] = "dev_twin"; twin["cycleRecord"] = not twin["cycleRecord"]
    rs.append(twin)
def stray(rs):
    next(r for r in rs if r["name"] == "wayfinder_orch")["skill_by_ticket_type"]["bogus"] = "hydra-ghost"
print(json.dumps([load(drop), load(wrong), load(disagree), load(stray), load(lambda rs: None)]))
`);
    assert.match(got[0], /lacks required column\(s\): cycleRecord/);
    assert.match(got[1], /worktreeGc must be a boolean/);
    assert.match(got[2], /share skill 'hydra-dev' but disagree/);
    assert.match(got[3], /'hydra-ghost' is not any row's default skill/);
    assert.equal(got[4], null);
  });
});

/**
 * STD-PLAYBOOK-POINT-DONT-RESTATE over the `notes` column (issue #5952): a note
 * names the owner of a value (a column or a constant), never the value itself.
 */
const RESTATED_VALUE = new RegExp([...DURATION_PATTERNS, String.raw`HYDRA_[A-Z0-9_]+`].join("|"), "g");

const restatedValues = (notes: string): string[] => notes.match(RESTATED_VALUE) ?? [];

describe("classes.json notes point at owned values instead of restating them", () => {
  test("no row's notes states a duration or a HYDRA_* env var name", () => {
    const offenders = DISPATCH_CLASSES.flatMap((row) => {
      const hits = restatedValues(row.notes ?? "");
      return hits.length > 0 ? [`${row.name}: ${hits.join(", ")}`] : [];
    });
    assert.deepEqual(
      offenders,
      [],
      "STD-PLAYBOOK-POINT-DONT-RESTATE: name the owning column or constant " +
        "(e.g. `cooldownSeconds`, decide.py's PIPELINE_REFIRE_SEC) without its value:\n" +
        offenders.join("\n"),
    );
  });

  test("the predicate flags durations and HYDRA_* env var names", () => {
    const missed = [
      "15 min cooldown",
      "1h backfill cadence",
      "Dropped from 30m to 3600s",
      "7d class cooldown",
      "per-tool (90d seen-list)",
      "45-day wiring grace",
      "env HYDRA_EXPERIMENT_TARGET_REFIRE_SEC",
    ].filter((text) => restatedValues(text).length === 0);
    assert.deepEqual(missed, []);
  });

  test("the predicate ignores issue numbers, dates, names and constant pointers", () => {
    const flagged = [
      "issue #466",
      "ADR-0030 Decision 2",
      "re-promoted 2026-09-02",
      "Fable 5",
      "slice-1 screenshot set",
      "#3352-#3356",
      "≤2 issues, ≤1 gated PR",
      "decide.py's PIPELINE_REFIRE_SEC['experiment_target']",
      "BACKFILL_SIGNAL_CLASSES",
      "SIGNAL_COOLDOWNS",
    ].filter((text) => restatedValues(text).length > 0);
    assert.deepEqual(flagged, []);
  });
});

/**
 * The same rule over Python comments (issue #5976). Durations only: decide.py
 * reads its own HYDRA_* overrides, so a comment naming one points at the owner.
 */
const RESTATED_DURATION = new RegExp(DURATION_PATTERNS.join("|"), "g");

/**
 * `<line>: <match>` for every duration inside a COMMENT token. `sourceExpr` is a
 * Python expression yielding the source text; `tokenize` decides what a comment
 * is, so strings and docstrings are never counted.
 */
function commentDurations(sourceExpr: string): string[] {
  const comments: [number, string][] = probeAutopilot(`
import io, tokenize
tokens = tokenize.generate_tokens(io.StringIO(${sourceExpr}).readline)
print(json.dumps([[t.start[0], t.string] for t in tokens if t.type == tokenize.COMMENT]))
`);
  return comments.flatMap(([line, text]) => (text.match(RESTATED_DURATION) ?? []).map((hit) => `${line}: ${hit}`));
}

/** Allowed duration copies per file. Shrink-only: lower a number when you remove one. */
const COMMENT_DURATION_BASELINE: Record<string, number> = {
  "decide.py": 25,
  "heartbeat.py": 1,
};

describe("autopilot Python comments point at owned durations instead of restating them", () => {
  for (const [file, allowed] of Object.entries(COMMENT_DURATION_BASELINE)) {
    test(`${file} states exactly its baselined number of durations in comments`, () => {
      const hits = commentDurations(`open(${JSON.stringify(join(AUTOPILOT_DIR, file))}, encoding="utf-8").read()`);
      const advice =
        hits.length > allowed
          ? `STD-PLAYBOOK-POINT-DONT-RESTATE: ${file} comments state ${hits.length} durations, ${allowed} allowed. ` +
            `Name the owning column or constant without its value. Every hit (line: text):\n${hits.join("\n")}`
          : `${file} comments state ${hits.length} durations, baseline says ${allowed}: lower its COMMENT_DURATION_BASELINE number.`;
      assert.equal(hits.length, allowed, advice);
    });
  }

  test("a duration in a comment is counted with its line number", () => {
    assert.deepEqual(commentDurations(JSON.stringify("x = 1\n# 7d cooldown\ny = 2  # then 45-day grace\n")), [
      "2: 7d",
      "3: 45-day",
    ]);
  });

  test("a duration inside a string literal or docstring is not counted", () => {
    const source = 'def f():\n    """Waits 24h."""\n    return "#1 retries in 15 min"\n';
    assert.deepEqual(commentDurations(JSON.stringify(source)), []);
  });

  test("a HYDRA_* env var name in a comment is not counted", () => {
    assert.deepEqual(commentDurations(JSON.stringify("# override: HYDRA_EXAMPLE_REFIRE_SEC\n")), []);
  });
});
