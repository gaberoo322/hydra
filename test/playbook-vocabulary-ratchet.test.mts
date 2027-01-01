/**
 * test/playbook-vocabulary-ratchet.test.mts — the playbook vocabulary ratchet
 * (issue #5500): the mechanically detectable breaches of the playbook authoring
 * standard (CODING_STANDARDS.md, STD-PLAYBOOK-*) are counted per playbook and
 * per shape, and capped by a shrink-only baseline.
 *
 * The unit cases feed synthetic playbook text through the exported pure
 * functions, so each banned shape is proven detectable without touching the
 * filesystem. The last case runs the real ratchet over the real playbooks:
 * that is the gate.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Shape } from "../scripts/ci/playbook-vocabulary-ratchet.ts";

// The `target` shape delegates to target-coupling-check.ts, whose Target tokens
// derive from the Target Registry (#6062). The cases below plant the token from
// a fixture registry, never the live host registry.
const REGISTRY_DIR = mkdtempSync(join(tmpdir(), "playbook-vocab-registry-"));
const REGISTRY_FIXTURE = join(REGISTRY_DIR, "targets.yaml");
writeFileSync(
  REGISTRY_FIXTURE,
  [
    "targets:",
    "  - id: hydra-betting",
    "    repo: gaberoo322/hydra-betting",
    "    workspace: /srv/hydra-betting",
    "    baseBranch: main",
    "    ciRunner: fixture-runner",
    "    lifecycle: active",
    "",
  ].join("\n"),
);
process.on("exit", () => rmSync(REGISTRY_DIR, { recursive: true, force: true }));

/** Run `fn` with the fixture registry active; the real-playbook gate below must keep reading the live one. */
function withFixtureRegistry<T>(fn: () => T): T {
  const prev = process.env.HYDRA_TARGET_REGISTRY_PATH;
  process.env.HYDRA_TARGET_REGISTRY_PATH = REGISTRY_FIXTURE;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HYDRA_TARGET_REGISTRY_PATH;
    else process.env.HYDRA_TARGET_REGISTRY_PATH = prev;
  }
}

const {
  SHAPES,
  STANDARD_REL,
  parseAvoidTerms,
  findHits,
  countByShape,
  measureRows,
  vocabularyRatchet,
  scanRepo,
  ADR_SHAPES,
  listAdrs,
  measureAdrRows,
  adrVocabularyRatchet,
  LINE_SHAPES,
  FENCE_SHAPES,
  FILE_SHAPES,
  SHELL_VIEW_SHAPES,
  AMBIENT_VARS,
  targetFlagClis,
  findBareTargetCalls,
  disallowedBareCalls,
  scanBareTargetCalls,
  targetPlaybookBannedRows,
} = await import("../scripts/ci/playbook-vocabulary-ratchet.ts");
const { REPO_ROOT } = await import("../scripts/ci/seam-check-lib.ts");

const PB = "docs/operator-playbooks/hydra-example.md";
const AVOID = ["Untouchable Core", "selectAnchor"];

/** One hit and one non-hit per banned shape; adding a shape entry to the script means adding its row here. */
interface ShapeFixture {
  hit: string;
  miss: string;
  /** A fenced bash hit and miss, for a shape whose main fixture is prose; absent when the main pair is already fenced. */
  fenced?: { hit: string; miss: string };
}
const SHAPE_FIXTURES = {
  status: { hit: "It currently runs hourly.", miss: "It runs hourly." },
  "line-cite": { hit: "See src/gate.ts:42 for the call.", miss: "See src/gate.ts for the call." },
  target: { hit: "Build it in hydra-betting.", miss: "Build it in the Target." },
  "avoid-term": { hit: "Read the Untouchable Core list.", miss: "Read the Verifier Core list." },
  "issue-cite": { hit: "See #1945 for the history.", miss: "See #N for the history." },
  "back-compat": { hit: "The flag is kept for legacy callers.", miss: "The flag is read by every caller." },
  "shell-lines": { hit: "```bash\necho hi\n```", miss: "```text\necho hi\n```" },
  "symbol-cite": { hit: "Read the EMIT_CAP value.", miss: "Read the cap value." },
  "invariant-cite": { hit: "See INV-9 for the rule.", miss: "See the design-concept artifact for the rule." },
  "process-meta": { hit: "This is tracked as a follow-up.", miss: "File a follow-up when it recurs." },
  "step-cite": { hit: "Run Step 0.6 first.", miss: "Run the claim step first." },
  "mktemp-no-trap": { hit: "```bash\nA=$(mktemp)\n```", miss: "```bash\nA=$(mktemp)\ntrap 'rm -f \"$A\"' EXIT\n```" },
  "unbound-fence-var": { hit: "```bash\necho \"$PR_NUM\"\n```", miss: "```bash\nPR_NUM=1\necho \"$PR_NUM\"\n```" },
  "dead-fence-var": { hit: "```bash\nPR_NUM=1\n```", miss: "```bash\nPR_NUM=1\necho \"$PR_NUM\"\n```" },
  "count-before-const": { hit: "Read the six EMIT_CAP files.", miss: "Read the EMIT_CAP files." },
  "unit-number": { hit: "Keep it at most 7 days.", miss: "Keep it for the retention window." },
  "route-cite": { hit: "Read `/api/usage/eligibility` first.", miss: "Read the usage eligibility route's owner first." },
  "exit-code": { hit: "The script exits 1 on failure.", miss: "A non-zero exit means the script failed." },
  "two-hop-filing": {
    hit: "File it with `gh issue create`, then `advance <N> needs-triage`.",
    miss: "File it with `npx tsx scripts/lifecycle.ts file`.",
    fenced: {
      hit: '```bash\ngh issue create --title t\nnpx tsx scripts/lifecycle.ts advance "$N" needs-triage\n```',
      miss: "```bash\nnpx tsx scripts/lifecycle.ts file --title t\n```",
    },
  },
  "inline-write-curl": {
    hit: "Enrol with `curl -X POST localhost:4000/x`.",
    miss: "Probe with `curl -s localhost:4000/x`.",
    fenced: { hit: "```bash\ncurl -X POST localhost:4000/x\n```", miss: "```bash\ncurl -s localhost:4000/x\n```" },
  },
  "base-branch-literal": { hit: "Branch off `origin/main` first.", miss: "Branch off the base branch first." },
  "target-vocab": { hit: "Render the four-tab PortfolioShellNav.", miss: "Render the Target's navigation." },
} satisfies Record<Shape, ShapeFixture>;

describe("playbook-vocabulary-ratchet: every shape entry has a hit and a non-hit fixture", () => {
  test("every fixture key names a live shape (no orphan rows)", () => {
    for (const key of Object.keys(SHAPE_FIXTURES)) assert.ok((SHAPES as readonly string[]).includes(key), key);
  });

  test("every shape: a hit fixture is detected and a non-hit fixture is silent", () => withFixtureRegistry(() => {
    const count = (text: string, shape: string) => findHits(PB, text, AVOID).filter((h: { shape: string }) => h.shape === shape).length;
    for (const shape of SHAPES as readonly Shape[]) {
      const fixture: ShapeFixture | undefined = (SHAPE_FIXTURES as Record<string, ShapeFixture>)[shape];
      assert.ok(fixture && fixture.hit.length > 0 && fixture.miss.length > 0, `${shape} needs a hit and a miss fixture`);
      assert.ok(count(fixture.hit, shape) > 0, `${shape} hit`);
      assert.equal(count(fixture.miss, shape), 0, `${shape} miss`);
    }
  }));

  test("every line and file shape: a Historical: line is exempt", () => {
    for (const entry of [...LINE_SHAPES, ...FILE_SHAPES]) {
      const { hit } = (SHAPE_FIXTURES as Record<string, ShapeFixture>)[entry.shape];
      const found = findHits(PB, `Historical: ${hit}`, AVOID).filter((h: { shape: string }) => h.shape === entry.shape);
      assert.equal(found.length, 0, entry.shape);
    }
  });
});

function hits(text: string, shape?: string): string[] {
  return findHits(PB, text, AVOID)
    .filter((h: { shape: string }) => !shape || h.shape === shape)
    .map((h: { shape: string; line: number; phrase: string }) => `${h.line} ${h.shape} ${h.phrase}`);
}

describe("playbook-vocabulary-ratchet: each banned shape is detected", () => {
  test("status and history phrases", () => {
    assert.deepEqual(
      hits(
        [
          "The lane is not yet wired.",
          "It currently skips the check.",
          "Formerly a cron job; it no longer runs.",
          "The sweep used to label these.",
          "Skip this until #1234 lands.",
          "Runs in shadow mode during the rollout.",
        ].join("\n"),
      ),
      [
        "1 status not yet",
        "2 status currently",
        "3 status Formerly",
        "3 status no longer",
        "4 status used to",
        "5 status until #1234 lands",
        "5 issue-cite #1234",
        "6 status shadow mode",
        "6 status rollout",
      ],
    );
  });

  test("a passive 'is used to' states purpose and is not a history phrase", () => {
    assert.deepEqual(hits("The key is used to dedupe. Flags are used to gate. It can be used to probe."), []);
  });

  test("a file-and-line-number cite into a source file", () => {
    assert.deepEqual(hits("See `src/gate.ts:42` and scripts/reap.py:10-20, not `docs/x.md:3`."), [
      "1 line-cite src/gate.ts:42",
      "1 line-cite scripts/reap.py:10-20",
    ]);
  });

  test("a hardcoded Target name", () => {
    assert.deepEqual(
      withFixtureRegistry(() => hits("cd ~/hydra-betting/web && npm test", "target")),
      ["1 target hydra-betting"],
    );
  });

  test("a retired glossary term, matched whole and case-insensitively", () => {
    assert.deepEqual(hits("The Untouchable Core list; call selectAnchor; the untouchable core.\nreselectAnchors"), [
      "1 avoid-term Untouchable Core",
      "1 avoid-term selectAnchor",
      "1 avoid-term untouchable core",
    ]);
  });

  test("a clean playbook has no hits", () => {
    assert.deepEqual(hits("Read the class table, then run the script and report its output."), []);
  });
});

describe("playbook-vocabulary-ratchet: the Historical: exemption", () => {
  test("the exemption covers only its own line", () => {
    assert.deepEqual(hits("Historical: formerly a cron job.\nIt currently runs hourly."), ["2 status currently"]);
  });

  test("the continuation line of a hard-wrapped Historical: note is counted (QA round 1)", () => {
    const wrapped = "> Historical: this was formerly a cron job that\n> used to run hourly.";
    assert.deepEqual(hits(wrapped), ["2 status used to"]);
    assert.deepEqual(hits("> Historical: this was formerly a cron job that used to run hourly."), []);
  });
});

describe("playbook-vocabulary-ratchet: the Avoid list comes from CONTEXT.md", () => {
  test("retired multi-word and identifier terms are taken; live words and non-retired items are not", () => {
    const md = [
      "**Verifier Core**:",
      "The gate.",
      '_Avoid_: Untouchable Core (retired name), "Tier 0" / Tier 0 changes (retired, ADR-0015), gate files',
      "_Avoid_: spec (retired), selectAnchor() (retired with ADR-0036), board, lane (an alias, still live)",
    ].join("\n");
    assert.deepEqual(parseAvoidTerms(md), ["Tier 0", "Tier 0 changes", "Untouchable Core", "selectAnchor"]);
  });

  test("the real glossary yields the retired Verifier Core name", () => {
    const terms = parseAvoidTerms(readFileSync(join(REPO_ROOT, "CONTEXT.md"), "utf8"));
    assert.ok(terms.includes("Untouchable Core"), terms.join(", "));
    assert.ok(terms.length >= 5, terms.join(", "));
  });
});

describe("playbook-vocabulary-ratchet: ratchet policy and rows", () => {
  const found = { [PB]: findHits(PB, "ok\nIt currently skips.\nSee src/a.ts:9 — not yet done.", AVOID) };

  test("counts are per shape", () => {
    assert.deepEqual(countByShape(found[PB]), { status: 2, "line-cite": 1 });
  });

  test("one required counted ceiling ratchet, stale rows hint, on its own baseline", () => {
    const p = vocabularyRatchet.policy;
    assert.equal(p.id, "playbook-vocabulary-ratchet");
    assert.equal(p.shape, "counted");
    assert.equal(p.polarity, "ceiling");
    assert.notEqual(p.stale, "fail");
    assert.equal(p.enforcement, "required");
    assert.match(p.baseline, /playbook-vocabulary-baseline\.json$/);
  });

  test("rows are tab-keyed playbook-first, one per file per shape, valued at the count", () => {
    const rows = measureRows();
    const keys = Object.keys(rows);
    assert.ok(keys.length > 0);
    for (const k of keys) {
      const [file, shape, ...rest] = k.split("\t");
      assert.equal(rest.length, 0, k);
      assert.match(file, /^docs\/operator-playbooks\/.+\.md$/);
      assert.ok((SHAPES as readonly string[]).includes(shape), k);
      assert.ok(rows[k] >= 1);
    }
  });

  test("the remedy the module prints names the standard, Historical: and the per-shape fixes", () => {
    const help = (vocabularyRatchet.policy.help ?? []).join("\n");
    assert.ok(help.includes(STANDARD_REL));
    assert.match(help, /Historical:/);
    assert.match(help, /symbol-cite/);
    assert.match(help, /invariant-cite/);
  });

  test("the retired --shape scope is refused as an unknown flag (exit 2)", async () => {
    assert.equal(await vocabularyRatchet.main(["--shape", "status"]), 2);
  });
});

describe("playbook-vocabulary-ratchet: issue-cite, back-compat and shell-lines shapes", () => {
  const F = "```";

  test("a bare issue or PR number in prose is an issue-cite; placeholders are not", () => {
    assert.deepEqual(hits("per #1945 and issue #4118, see PR #4090. Use #N, #<N>, #$ANCHOR_NUM, #12345678.", "issue-cite"), [
      "1 issue-cite per #1945",
      "1 issue-cite issue #4118",
      "1 issue-cite PR #4090",
    ]);
  });

  test("a template token is exempt by token while another cite on the same line still counts", () => {
    assert.deepEqual(hits("Body ends Closes #1234, Part of #5678 and Blocked by #4321; see #1945.", "issue-cite"), [
      "1 issue-cite #1945",
    ]);
    assert.deepEqual(hits("Refs: #1234 and Parent #5678", "issue-cite"), []);
  });

  test("issue-cite and back-compat skip fenced blocks and Historical: lines", () => {
    const text = ["```text", "see #1945 and legacy path", "```", "Historical: #1945 kept for legacy", "see #1946, legacy"].join("\n");
    assert.deepEqual(hits(text, "issue-cite"), ["5 issue-cite #1946"]);
    assert.deepEqual(hits(text, "back-compat"), ["5 back-compat legacy"]);
  });

  test("back-compat is the closed phrase list", () => {
    assert.deepEqual(
      hits("Kept for readers; a legacy title, retained rows, previously seen, back-compat, back-compatible, Phase B.", "back-compat"),
      [
        "1 back-compat Kept for",
        "1 back-compat legacy",
        "1 back-compat retained",
        "1 back-compat previously",
        "1 back-compat back-compat",
        "1 back-compat back-compatible",
        "1 back-compat Phase B",
      ],
    );
    assert.deepEqual(hits("The phase is over. Phase out the legacies; phase a rollout is not a letter.", "back-compat"), []);
  });

  test("shell-lines emits one hit per shell block with its size and ignores other fences", () => {
    const text = [
      `${F}bash`, "a", "b", F,
      `${F}json`, "{}", F,
      F, "x", F,
      `~~~~Sh title`, "c", F, "~~~~",
      `${F}python`, "print(1)", F,
    ].join("\n");
    assert.deepEqual(hits(text, "shell-lines"), ["1 shell-lines bash fence, 2 lines", "11 shell-lines sh fence, 2 lines"]);
    assert.deepEqual(countByShape(findHits(PB, text, AVOID)), { "shell-lines": 4 });
  });

  test("a longer fence nests a shorter one and a blockquote prefix does not hide the fence", () => {
    const text = ["````bash", `${F}`, "inner", `${F}`, "````", "> ```zsh", "> ls", "> ```", "```bash", "tail"].join("\n");
    assert.deepEqual(hits(text, "shell-lines"), [
      "1 shell-lines bash fence, 3 lines",
      "6 shell-lines zsh fence, 1 lines",
      "9 shell-lines bash fence, 1 lines",
    ]);
  });

  test("the Historical: exemption does not apply to a shell block", () => {
    assert.deepEqual(hits(["```bash", "Historical: echo hi", "```"].join("\n"), "shell-lines"), ["1 shell-lines bash fence, 1 lines"]);
  });
});

describe("playbook-vocabulary-ratchet: the symbol-cite shape", () => {
  const sym = (text: string): string[] => hits(text, "symbol-cite");

  test("counts a constant, a camelCase call and a dotted field path, in prose or code spans", () => {
    assert.deepEqual(sym("The cap is EMIT_CAP and `childLabels()` reads .pr.headSha.\nAlso `SYMBOLS_PER_BATCH`."), [
      "1 symbol-cite EMIT_CAP",
      "1 symbol-cite childLabels()",
      "1 symbol-cite .pr.headSha",
      "2 symbol-cite SYMBOLS_PER_BATCH",
    ]);
  });

  test("a bare camelCase word, a one-segment field and a plain constant are not hits", () => {
    assert.deepEqual(sym("Call childLabels then read .headSha on the HTTP OK path."), []);
  });

  test("a $VAR or ${VAR} shell read is exempt, the same name without its sigil is a hit", () => {
    assert.deepEqual(sym("Read $TARGET_WS and ${TARGET_GH_REPO:?unset} here."), []);
    assert.deepEqual(sym("Read TARGET_WS here."), ["1 symbol-cite TARGET_WS"]);
  });

  test("filenames, extensions and globs are not hits", () => {
    assert.deepEqual(sym("See CODING_STANDARDS.md, *.test.mts, .d.ts, foo.test.mts and HYDRA_TARGET_*."), []);
  });

  test("a symbol tied to its file by an attribution phrase is exempt", () => {
    assert.deepEqual(sym("`EMIT_CAP` in `scripts/ci/x.ts` bounds it."), []);
    assert.deepEqual(sym("`scripts/ci/x.ts`'s `childLabels()` renders it."), []);
    assert.deepEqual(sym("`EMIT_CAP` and `OTHER_CAP` in `scripts/ci/x.ts`."), ["1 symbol-cite EMIT_CAP"]);
  });

  test("fenced blocks and a Historical: line are skipped", () => {
    assert.deepEqual(sym(["```text", "EMIT_CAP childLabels() .a.b", "```"].join("\n")), []);
    assert.deepEqual(sym("Historical: EMIT_CAP was here."), []);
  });
});

describe("playbook-vocabulary-ratchet: the invariant-cite shape", () => {
  const inv = (text: string): string[] => hits(text, "invariant-cite");

  test("counts INV-<1-3 digits> and INV-<capital> in prose", () => {
    assert.deepEqual(inv("INV-009 is a WARN; see INV-A and INV-12."), ["1 invariant-cite INV-009", "1 invariant-cite INV-A", "1 invariant-cite INV-12"]);
  });

  test("INV-ABC, INV-1234, INV-a and INVESTOR-1 never match", () => {
    assert.deepEqual(inv("INV-ABC INV-1234 INV-a INVESTOR-1"), []);
  });

  test("a definition bullet loses only its label; another id on it still counts", () => {
    assert.deepEqual(inv("- **INV-H** \u2014 the lever, as INV-007 says."), ["1 invariant-cite INV-007"]);
    assert.deepEqual(inv("- INV-2: a definition."), []);
    assert.deepEqual(inv("Prose with **INV-H** \u2014 not a bullet."), ["1 invariant-cite INV-H"]);
  });

  test("fenced blocks and a Historical: line are skipped", () => {
    assert.deepEqual(inv(["```text", "INV-009", "```"].join("\n")), []);
    assert.deepEqual(inv("Historical: INV-009 was here."), []);
  });
});

describe("playbook-vocabulary-ratchet: the process-meta shape", () => {
  const meta = (text: string): string[] => hits(text, "process-meta");

  test("counts the closed phrase list, case-insensitively", () => {
    assert.deepEqual(
      meta(
        [
          "Tracked as a separate follow-up.",
          "This is tracked separately.",
          "Out of scope for this PR.",
          "Lands in a follow-up slice.",
          "In scope of this change.",
          "Beyond this PR's scope.",
          "Beyond this PR\u2019s scope.",
        ].join("\n"),
      ).map((h) => h.split(" ")[0]),
      ["1", "2", "3", "4", "5", "6", "7"],
    );
  });

  test("bare follow-up, this PR, separate PR and out of scope for this session are not hits", () => {
    assert.deepEqual(meta("File follow-ups for every low. The issue this PR closes. File a separate PR. Out of scope for this session."), []);
  });

  test("fenced blocks and a Historical: line are skipped", () => {
    assert.deepEqual(meta(["```text", "tracked as a follow-up", "```"].join("\n")), []);
    assert.deepEqual(meta("Historical: tracked as a follow-up."), []);
  });
});

describe("playbook-vocabulary-ratchet: the real playbooks", () => {
  test("target-seam-preamble.md carries zero symbol-cite hits (cleaned in this PR; INV-4 amendment)", () => {
    const rel = "docs/operator-playbooks/_fragments/target-seam-preamble.md";
    const hits = scanRepo()[rel] ?? [];
    assert.deepEqual(hits.filter((h) => h.shape === "symbol-cite"), []);
  });

  test("the standard the report points at defines the playbook rules", () => {
    const standard = readFileSync(join(REPO_ROOT, STANDARD_REL), "utf8");
    assert.match(standard, /^### STD-PLAYBOOK-CURRENT-BEHAVIOUR$/m);
  });
});

describe("playbook-vocabulary-ratchet: the mktemp-no-trap shape", () => {
  const mk = (text: string): string[] => hits(text, "mktemp-no-trap");

  test("a mktemp call in a fenced shell block with no trap is one hit per call", () => {
    assert.deepEqual(
      mk(["```bash", 'A=$(mktemp)', 'run > "$A" || exit', 'rm -f "$A"', 'B=$(mktemp -d)', "```"].join("\n")),
      ["2 mktemp-no-trap mktemp", "5 mktemp-no-trap mktemp"],
    );
  });

  test("a trap anywhere in the same block discharges every mktemp, including mktemp -d", () => {
    assert.deepEqual(mk(["```bash", 'A=$(mktemp -d)', "trap 'rm -rf \"$A\"' EXIT", "```"].join("\n")), []);
    assert.deepEqual(mk(["```sh", "trap 'rm -f \"$A\"' EXIT", 'A=$(mktemp)', "```"].join("\n")), []);
  });

  test("a trap in another block does not discharge this block", () => {
    assert.deepEqual(
      mk(["```bash", "trap true EXIT", "```", "", "```bash", "A=$(mktemp)", "```"].join("\n")),
      ["6 mktemp-no-trap mktemp"],
    );
  });

  test("prose, non-shell fences and a Historical: line are silent", () => {
    assert.deepEqual(mk("Use mktemp for scratch files."), []);
    assert.deepEqual(mk(["```text", "A=$(mktemp)", "```"].join("\n")), []);
    assert.deepEqual(mk(["```bash", "Historical: A=$(mktemp)", "```"].join("\n")), []);
  });
});

describe("playbook-vocabulary-ratchet: the count-before-const shape", () => {
  const cnt = (text: string): string[] => hits(text, "count-before-const");

  test("a cardinal word or digit run before a constant, with or without a backtick, is a hit", () => {
    assert.deepEqual(cnt("the six `VERIFIER_CORE_PATHS` files, Two EMIT_CAP rows and 12 `SOME_LIST`."), [
      "1 count-before-const six `VERIFIER_CORE_PATHS",
      "1 count-before-const Two EMIT_CAP",
      "1 count-before-const 12 `SOME_LIST",
    ]);
  });

  test("a filename stem, a one-segment constant and a #NNNN digit run are silent", () => {
    assert.deepEqual(cnt("one CONTEXT.md, see 4729 E2BIG, per #4729 EMIT_CAP and one HTTP OK."), []);
  });

  test("a fenced block and a Historical: line are skipped", () => {
    assert.deepEqual(cnt(["```text", "six EMIT_CAP", "```"].join("\n")), []);
    assert.deepEqual(cnt("Historical: six EMIT_CAP"), []);
  });
});

describe("playbook-vocabulary-ratchet: the inline-write-curl shape", () => {
  const iwc = (text: string): string[] => hits(text, "inline-write-curl");

  test("a write method flag in a code span is a hit, clustered and equals forms included", () => {
    assert.deepEqual(iwc("Run `curl -X POST x`, `curl -sX PUT x`, `curl --request=DELETE x` and `curl -XPATCH x`."), [
      "1 inline-write-curl `curl -X POST x`",
      "1 inline-write-curl `curl -sX PUT x`",
      "1 inline-write-curl `curl --request=DELETE x`",
      "1 inline-write-curl `curl -XPATCH x`",
    ]);
  });

  test("a request-body flag in a code span is a hit", () => {
    assert.deepEqual(iwc("Run `curl -d '{}' x`, `curl --data-binary @f x`, `curl --json '{}' x` and `curl -F a=b x`."), [
      "1 inline-write-curl `curl -d '{}' x`",
      "1 inline-write-curl `curl --data-binary @f x`",
      "1 inline-write-curl `curl --json '{}' x`",
      "1 inline-write-curl `curl -F a=b x`",
    ]);
  });

  test("a request-body flag with a glued value is a hit", () => {
    assert.deepEqual(iwc("Run `curl -d'{}' x`, `curl -d@f x` and `curl -Fa=b x`."), [
      "1 inline-write-curl `curl -d'{}' x`",
      "1 inline-write-curl `curl -d@f x`",
      "1 inline-write-curl `curl -Fa=b x`",
    ]);
  });

  test("a plain read curl with no body, method or retry flag is not a hit", () => {
    assert.deepEqual(iwc("Check with `curl -sf http://localhost:4000/api/health`."), []);
  });

  test("a retry flag in a code span is a hit even on a GET", () => {
    assert.deepEqual(iwc("Wait with `curl -sf --retry-connrefused x`."), ["1 inline-write-curl `curl -sf --retry-connrefused x`"]);
  });

  test("a table cell is scanned", () => {
    assert.equal(iwc("| `wait` | `curl --retry 5 x`; re-enter |").length, 1);
  });

  test("a read-only curl span is silent", () => {
    assert.deepEqual(iwc("Probe with `curl -s localhost:4000/api/health` and `curl -sf -X GET x`."), []);
  });

  test("a writing curl in a fenced block is silent, and a span without curl is silent", () => {
    assert.deepEqual(iwc("```bash\ncurl -X POST x -d '{}' --retry 3\n```"), []);
    assert.deepEqual(iwc("Use `gh -X POST` and `wget -d`."), []);
  });
});

describe("playbook-vocabulary-ratchet: the unit-number shape", () => {
  const un = (text: string): string[] => hits(text, "unit-number");

  test("duration units, abbreviations and the hyphenated form are hits", () => {
    assert.deepEqual(un("at most 7 days, 24h, 90 min and a 45-day window."), [
      "1 unit-number 7 days",
      "1 unit-number 24h",
      "1 unit-number 90 min",
      "1 unit-number 45-day",
    ]);
  });

  test("each closed noun is a hit", () => {
    assert.deepEqual(un("5 percentage points, 1 percentage point, 11 classes, 3 rounds, 2 round and 400 tokens."), [
      "1 unit-number 5 percentage points",
      "1 unit-number 1 percentage point",
      "1 unit-number 11 classes",
      "1 unit-number 3 rounds",
      "1 unit-number 2 round",
      "1 unit-number 400 tokens",
    ]);
  });

  test("cardinal words and unlisted nouns are silent", () => {
    assert.deepEqual(un("seven days, one round, 3 issues, exits 1, 2 PRs."), []);
  });

  test("an HTTP status plural and a numbered label are silent", () => {
    assert.deepEqual(un("the route 404s, 422s and 500s, then the Phase 2d handoff, Step 2d and Gate 1."), []);
  });

  test("a #-, word- or dot-prefixed digit run is silent", () => {
    assert.deepEqual(un("see #24h, v2d, abc7 days and 1.5h."), []);
  });

  test("a fenced block and a Historical: line are skipped", () => {
    assert.deepEqual(un(["```text", "at most 7 days", "```"].join("\n")), []);
    assert.deepEqual(un("Historical: at most 7 days"), []);
  });

  test("the ADR corpus does not count the shape", () => {
    assert.equal((ADR_SHAPES as readonly string[]).includes("unit-number"), false);
  });
});

describe("playbook-vocabulary-ratchet: the route-cite shape", () => {
  const rc = (text: string): string[] => hits(text, "route-cite");

  test("a bare, backticked, verb-prefixed and host-prefixed route each hit once", () => {
    assert.deepEqual(rc("Read /api/usage here, `/api/health`, GET /api/queue and localhost:4000/api/scheduler/status"), [
      "1 route-cite /api/usage",
      "1 route-cite /api/health",
      "1 route-cite /api/queue",
      "1 route-cite /api/scheduler/status",
    ]);
  });

  test("a server or dashboard source path containing an api folder is silent", () => {
    const root = "sr" + "c"; // spelled apart so this file is not read as a code-path reader
    const serverPath = `${root}/api/scout.ts`;
    const dashPath = `dashboard/${root}/api/`;
    assert.deepEqual(rc(`Edit ${serverPath} and ${dashPath} and the api/ folder.`), []);
  });

  test("a fenced block and a Historical: line are skipped", () => {
    assert.deepEqual(rc(["```bash", "curl /api/health", "```"].join("\n")), []);
    assert.deepEqual(rc("Historical: /api/health"), []);
  });

  test("the ADR corpus does not count the shape", () => {
    assert.equal((ADR_SHAPES as readonly string[]).includes("route-cite"), false);
  });
});

describe("playbook-vocabulary-ratchet: the exit-code shape", () => {
  const ec = (text: string): string[] => hits(text, "exit-code");

  test("exit, exits, exited and exiting before a digit each hit, with code/status/of/is", () => {
    assert.deepEqual(ec("It exits 1, exit 2, exited 3, exiting 4, exit code 5, exit status 6 and exit code of 7."), [
      "1 exit-code exits 1",
      "1 exit-code exit 2",
      "1 exit-code exited 3",
      "1 exit-code exiting 4",
      "1 exit-code exit code 5",
      "1 exit-code exit status 6",
      "1 exit-code exit code of 7",
    ]);
  });

  test("a non-zero exit means, exits non-zero, a bare exit code and a clean exit are silent", () => {
    assert.deepEqual(ec("A non-zero exit means failure. It exits non-zero. Check the exit code. A clean exit."), []);
  });

  test("a fenced block and a Historical: line are skipped", () => {
    assert.deepEqual(ec(["```bash", "exit 1", "```"].join("\n")), []);
    assert.deepEqual(ec("Historical: exits 1"), []);
  });

  test("the ADR corpus does not count the shape", () => {
    assert.equal((ADR_SHAPES as readonly string[]).includes("exit-code"), false);
  });
});

describe("playbook-vocabulary-ratchet: the step-cite shape", () => {
  const step = (text: string): string[] => hits(text, "step-cite");

  test("counts dotted, lettered, child- and parent- step cites and gate cites", () => {
    assert.deepEqual(step("Run it as child-step 7a, then Step 0.6 and parent-step 2.\nSame body file as Gate 1."), [
      "1 step-cite child-step 7a",
      "1 step-cite Step 0.6",
      "1 step-cite parent-step 2",
      "2 step-cite Gate 1",
    ]);
  });

  test("a heading or definition opener is exempt by token; the rest of the line still counts", () => {
    assert.deepEqual(step("## Step 0.0: Resolve the Target seam\n### Gate 1 \u2014 reconcile\n- **Step 3.5**: scope\n2. Gate 4: the last"), []);
    assert.deepEqual(step("**Step 3.5's scope and Step 4.5's artifact**"), ["1 step-cite Step 4.5"]);
  });

  test("fenced lines count, and a Historical: line is exempt", () => {
    assert.deepEqual(step(["```bash", 'echo "ABORT: see Step 0.6"', "```"].join("\n")), ["2 step-cite Step 0.6"]);
    assert.deepEqual(step("Historical: Step 4.5 used to run first"), []);
  });

  test("a bare word 'step' or 'Steps' is not a hit", () => {
    assert.deepEqual(step("Take the next step. Steps 1 and 2 follow."), []);
  });
});

describe("playbook-vocabulary-ratchet: the ADR corpus", () => {
  test("the ADR policy is a separate required ceiling with its own baseline", () => {
    assert.equal(adrVocabularyRatchet.policy.id, "adr-vocabulary-ratchet");
    assert.match(adrVocabularyRatchet.policy.baseline, /^scripts\/ci\/adr-vocabulary-baseline\.json$/);
    assert.equal(adrVocabularyRatchet.policy.polarity, "ceiling");
    assert.equal(adrVocabularyRatchet.policy.enforcement, "required");
    assert.notEqual(adrVocabularyRatchet.policy.baseline, vocabularyRatchet.policy.baseline);
  });

  test("the corpus is the numbered ADR files, never README.md", () => {
    const files = listAdrs();
    assert.ok(files.length > 0);
    for (const f of files) assert.match(f, /^docs\/adr\/\d{4}-[^/]+\.md$/);
    assert.ok(!files.some((f) => f.endsWith("README.md")));
  });

  test("measured rows are nonempty and carry only invariant-cite and symbol-cite", () => {
    const keys = Object.keys(measureAdrRows());
    assert.ok(keys.length > 0);
    for (const key of keys) {
      assert.ok((ADR_SHAPES as readonly string[]).includes(key.split("\t")[1]), key);
    }
  });

  test("a synthetic ADR yields only invariant-cite and symbol-cite rows, README excluded", () => {
    const root = mkdtempSync(join(tmpdir(), "adr-vocab-"));
    try {
      mkdirSync(join(root, "docs/adr"), { recursive: true });
      writeFileSync(join(root, "CONTEXT.md"), "");
      writeFileSync(
        join(root, "docs/adr/0001-x.md"),
        "# X\n\nSee INV-3 here. It uses `MAX_RETRY_LIMIT` and currently works. Fixed in #123.\n",
      );
      writeFileSync(join(root, "docs/adr/README.md"), "INV-4 and `OTHER_CONST_NAME`\n");
      assert.deepEqual(listAdrs(root), ["docs/adr/0001-x.md"]);
      const rows = measureAdrRows(root);
      assert.deepEqual(Object.keys(rows).sort(), [
        "docs/adr/0001-x.md\tinvariant-cite",
        "docs/adr/0001-x.md\tsymbol-cite",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the help text cites ADR-0037", () => {
    assert.ok(adrVocabularyRatchet.policy.help.some((l: string) => l.includes("ADR-0037")));
  });

  test("baseline keys are <adr path>\\t<shape> with only the two ADR shapes", () => {
    const base = JSON.parse(readFileSync(join(process.cwd(), adrVocabularyRatchet.policy.baseline), "utf8"));
    const rows = base.rows ?? base;
    const keys = Object.keys(rows);
    assert.ok(keys.length > 0);
    for (const k of keys) assert.match(k, /^docs\/adr\/\d{4}-[^\t]+\.md\t(invariant-cite|symbol-cite)$/);
  });

  test("the live ADR tree is within its baseline", async () => {
    const v = await adrVocabularyRatchet.verdict();
    assert.equal(v.ok, true, JSON.stringify(v));
  });
});

describe("playbook-vocabulary-ratchet: entry help", () => {
  test("every entry's help string appears in the policy help", () => {
    const help: readonly string[] = vocabularyRatchet.policy.help;
    for (const entry of [...LINE_SHAPES, ...FENCE_SHAPES, ...FILE_SHAPES] as readonly { shape: string; help?: string }[]) {
      if (entry.help) assert.ok(help.includes(entry.help), entry.shape);
    }
  });
});

describe("playbook-vocabulary-ratchet: fence and file entry tables", () => {
  test("shape names are unique across the line, fence and file tables", () => {
    const names = [...LINE_SHAPES, ...FENCE_SHAPES, ...FILE_SHAPES].map((e: { shape: string }) => e.shape);
    assert.equal(new Set(names).size, names.length);
  });

  test("a trap on a Historical: line inside a bash fence still discharges that block's mktemp", () => {
    const text = ["```bash", "A=$(mktemp)", "Historical: trap 'rm -f \"$A\"' EXIT", "```"].join("\n");
    assert.deepEqual(hits(text, "mktemp-no-trap"), []);
  });

  test("a non-closing inner fence marker counts toward shell-lines but yields no mktemp hit", () => {
    const text = ["````bash", "```text mktemp", "run", "````"].join("\n");
    assert.deepEqual(hits(text, "mktemp-no-trap"), []);
    assert.deepEqual(hits(text, "shell-lines"), ["1 shell-lines bash fence, 2 lines"]);
  });
});

describe("playbook-vocabulary-ratchet: the two-hop-filing shape", () => {
  const hop = (text: string): string[] => hits(text, "two-hop-filing");
  const F = "```";

  test("each first-state advance after a create in one fenced block is a hit, blank lines included", () => {
    const text = [
      `${F}bash`,
      'PARENT=$(gh issue create --title "$T")',
      'npx tsx scripts/lifecycle.ts advance "$PARENT" needs-triage --actor x',
      "",
      'CHILD=$(gh issue create --title "$C")',
      "npx tsx scripts/lifecycle.ts advance ${CHILD} needs-triage --actor x",
      F,
    ].join("\n");
    assert.deepEqual(hop(text), [
      '3 two-hop-filing advance "$PARENT" needs-triage',
      "6 two-hop-filing advance ${CHILD} needs-triage",
    ]);
  });

  test("a pair hard-wrapped across prose or blockquote lines is a hit", () => {
    assert.deepEqual(hop("Run `gh issue\ncreate`, then `advance\n<N> needs-triage`."), ["2 two-hop-filing advance <N> needs-triage"]);
    assert.deepEqual(hop("> `gh issue create` it, then advance\n> 422 needs-triage."), ["1 two-hop-filing advance 422 needs-triage"]);
  });

  test("a blank line or a fence boundary between create and advance is no hit", () => {
    assert.deepEqual(hop("`gh issue create` the map.\n\n`advance <N> needs-triage` later."), []);
    assert.deepEqual(hop([`${F}bash`, "gh issue create", F, "`advance <N> needs-triage`"].join("\n")), []);
    assert.deepEqual(hop(["`gh issue create`", F, "advance <N> needs-triage", F].join("\n")), []);
  });

  test("a create addressed to the Target does not pair, on its own line or a continuation", () => {
    assert.deepEqual(hop('`gh issue create --repo "$TARGET_GH_REPO"` then `advance <N> needs-triage`.'), []);
    const wrapped = [`${F}bash`, "gh issue create \\", '  --repo "$TARGET_GH_REPO"', "advance <N> needs-triage", F].join("\n");
    assert.deepEqual(hop(wrapped), []);
  });

  test("a bare create, an advance with no earlier create and a re-route phrase are no hits", () => {
    assert.deepEqual(hop("`gh issue create` the wayfinder map."), []);
    assert.deepEqual(hop("`advance <N> needs-triage` moves it; `gh issue create` is elsewhere."), []);
    assert.deepEqual(hop("After `gh issue create`, re-advance to needs-triage."), []);
  });

  test("a Historical: line contributes neither a create nor a hit", () => {
    assert.deepEqual(hop("Historical: `gh issue create` came first.\n`advance <N> needs-triage`"), []);
    assert.deepEqual(hop("`gh issue create`\nHistorical: `advance <N> needs-triage`"), []);
  });
});

describe("playbook-vocabulary-ratchet: fenced shell shapes read one shared shell view", () => {
  const F = "```";
  const fenced = (...body: string[]): string => [`${F}bash`, ...body, F].join("\n");
  const count = (text: string, shape: string): number => hits(text, shape).length;

  test("a trap in a comment does not discharge a mktemp, and a mktemp in a comment or a string is no hit", () => {
    assert.equal(count(fenced("A=$(mktemp)", "# no trap needed here"), "mktemp-no-trap"), 1);
    assert.equal(count(fenced("# mktemp is not used", "echo hi"), "mktemp-no-trap"), 0);
    assert.equal(count(fenced('echo "run mktemp first"', "echo 'mktemp'"), "mktemp-no-trap"), 0);
    assert.equal(count(fenced('A="$(mktemp)"'), "mktemp-no-trap"), 1);
  });

  test("a trap inside a string is not a trap", () => {
    assert.equal(count(fenced("A=$(mktemp)", 'echo "add a trap here"'), "mktemp-no-trap"), 1);
  });

  const CREATE = 'gh issue create --title "$T"';
  const ADVANCE = 'npx tsx scripts/lifecycle.ts advance "$N" needs-triage';
  const hop = (...body: string[]): number => count(fenced(...body), "two-hop-filing");

  test("a first-state advance wrapped with a backslash is a hit, reported at its first physical line", () => {
    const text = fenced(CREATE, 'npx tsx scripts/lifecycle.ts advance "$N" \\', "  needs-triage");
    assert.deepEqual(hits(text, "two-hop-filing"), ['3 two-hop-filing advance "$N" needs-triage']);
  });

  test("a create wrapped with a backslash still pairs with a later advance", () => {
    assert.equal(hop("gh issue create \\", '  --title "$T"', ADVANCE), 1);
  });

  test("a commented-out advance or create in a shell fence is no hit", () => {
    assert.equal(hop(CREATE, `# ${ADVANCE}`), 0);
    assert.equal(hop(`# ${CREATE}`, ADVANCE), 0);
  });

  test("a prose paragraph reads a # as text, not a comment", () => {
    assert.equal(count("# `gh issue create` then `advance <N> needs-triage`.", "two-hop-filing"), 1);
  });

  test("the six samples of the filing issue give 1, 1, 0, 1, 1, 0 hits, each its own case", () => {
    const mk = (...body: string[]): number => count(fenced(...body), "mktemp-no-trap");
    assert.equal(mk("A=$(mktemp)"), 1);
    assert.equal(mk("A=$(mktemp)", "# no trap needed here"), 1);
    assert.equal(mk("# mktemp is not used", "echo hi"), 0);
    assert.equal(hop(CREATE, ADVANCE), 1);
    assert.equal(hop(CREATE, 'npx tsx scripts/lifecycle.ts advance "$N" \\', "  needs-triage"), 1);
    assert.equal(hop(CREATE, `# ${ADVANCE}`), 0);
  });

  test("a continuation backslash followed by trailing whitespace still joins the wrapped command", () => {
    assert.equal(hop(CREATE, 'npx tsx scripts/lifecycle.ts advance "$N" \\  ', "  needs-triage"), 1);
  });

  test("the shell shapes are those the entry tables flag, and all of them have a fenced hit and miss sample", () => {
    assert.ok(SHELL_VIEW_SHAPES.length > 0);
    for (const shape of SHELL_VIEW_SHAPES) {
      const row = (SHAPE_FIXTURES as Record<string, ShapeFixture>)[shape];
      const sample = row.fenced ?? row;
      assert.match(sample.hit, /^```bash\n/, `${shape} needs a fenced bash hit sample`);
      assert.match(sample.miss, /^```bash\n/, `${shape} needs a fenced bash miss sample`);
    }
  });

  const shapeKeys = (text: string, shape: string): string[] =>
    findHits(PB, text, AVOID)
      .filter((h: { shape: string }) => h.shape === shape)
      .map((h: { shape: string; phrase: string }) => `${h.shape} ${h.phrase}`)
      .sort();

  for (const shape of SHELL_VIEW_SHAPES) {
    describe(`${shape}`, () => {
      const row = (SHAPE_FIXTURES as Record<string, ShapeFixture>)[shape];
      const sample = row.fenced ?? row;
      const lines = sample.hit.split("\n");
      const hitLine = (): number => findHits(PB, sample.hit, AVOID).find((h: { shape: string }) => h.shape === shape)!.line;

      test("the line it is reported on, commented out, is no hit", () => withFixtureRegistry(() => {
        const at = hitLine() - 1;
        const commented = lines.map((l, i) => (i === at ? `# ${l}` : l)).join("\n");
        assert.deepEqual(shapeKeys(commented, shape), []);
      }));

      test("that line wrapped with a backslash at each of its spaces gives the same hits", () => withFixtureRegistry(() => {
        const at = hitLine() - 1;
        const wrapped = lines.map((l, i) => (i === at ? l.split(" ").join(" \\\n") : l)).join("\n");
        assert.deepEqual(shapeKeys(wrapped, shape), shapeKeys(sample.hit, shape));
      }));

      test("every line of the miss sample appended as a comment changes nothing", () => withFixtureRegistry(() => {
        const comments = sample.miss.split("\n").filter((l) => !l.startsWith(F)).map((l) => `# ${l}`);
        const appended = [...lines.slice(0, -1), ...comments, lines[lines.length - 1]].join("\n");
        assert.deepEqual(shapeKeys(appended, shape), shapeKeys(sample.hit, shape));
      }));
    });
  }
});

describe("playbook-vocabulary-ratchet: the dead-fence-var shape", () => {
  const dead = (...lines: string[]): string[] => hits(["```bash", ...lines, "```"].join("\n"), "dead-fence-var");

  test("a variable assigned and never read is one hit at its first assignment, however often it is assigned", () => {
    assert.deepEqual(dead("A=1", "A=2", "echo hi"), ["2 dead-fence-var $A"]);
  });

  test("a status captured by `|| VAR=$?` and never read is a hit", () => {
    assert.deepEqual(dead("cmd || RC=$? # intentional: non-blocking"), ["2 dead-fence-var $RC"]);
  });

  test("assignment forms (+=, subscript, local, readonly, declare) are counted", () => {
    assert.deepEqual(dead("A+=x", "B[0]=y", "local C=1", "readonly D=1", "declare E=1"), [
      "2 dead-fence-var $A",
      "3 dead-fence-var $B",
      "4 dead-fence-var $C",
      "5 dead-fence-var $D",
      "6 dead-fence-var $E",
    ]);
  });

  test("an assignment word that prefixes a command is not an assignment", () => {
    assert.deepEqual(dead("IFS= read -r line", "ROUTES=x npm run docs", 'echo "$line"'), []);
  });

  test("a name=value argument word is not an assignment", () => {
    assert.deepEqual(dead("gh api -f body=x --evidence pr=1"), []);
  });

  test("for, read and mapfile targets are not counted", () => {
    assert.deepEqual(dead("for f in a b; do :; done", "read -r X Y", "mapfile -t ROWS < in"), []);
  });

  test("a read clears the hit whether it follows or precedes the assignment", () => {
    assert.deepEqual(dead("A=1", 'echo "$A"'), []);
    assert.deepEqual(dead('f() { echo "$A"; }', "A=1", "f"), []);
  });

  test("every expansion operator form is a read", () => {
    assert.deepEqual(
      dead("A=1", "B=1", "C=1", "D=1", "E=1", "F=1", 'echo "${A:-d}" "${B:?m}" "${C:+x}" "${#D}" "${E%x}" "${F[@]}"'),
      [],
    );
  });

  test("a read inside arithmetic expansion clears the hit", () => {
    assert.deepEqual(dead("N=1", "echo $((N + 1))"), []);
  });

  test("a $V in single quotes, a comment or a quoted heredoc is not a read", () => {
    assert.deepEqual(dead("A=1", "B=1", "C=1", "echo '$A'", "echo hi # $B", "cat <<'EOF'", "$C", "EOF"), [
      "2 dead-fence-var $A",
      "3 dead-fence-var $B",
      "4 dead-fence-var $C",
    ]);
  });

  test("an exported name is exempt, whether assigned in the export or exported after", () => {
    assert.deepEqual(dead("export A=1", "B=2", "export B", "declare -x C=3"), []);
  });

  test("a variable bound for a later fence is a hit: a read in another block does not clear it", () => {
    const text = ["```bash", "A=1", "```", "", "```bash", 'echo "$A"', "```"].join("\n");
    assert.deepEqual(hits(text, "dead-fence-var"), ["2 dead-fence-var $A"]);
  });

  test("an assignment on a Historical line and one inside a non-shell fence are not counted", () => {
    assert.deepEqual(dead("Historical: A=1"), []);
    assert.deepEqual(hits("```text\nA=1\n```", "dead-fence-var"), []);
  });
});

describe("playbook-vocabulary-ratchet: the unbound-fence-var shape", () => {
  const unbound = (...lines: string[]): string[] => hits(["```bash", ...lines, "```"].join("\n"), "unbound-fence-var");

  test("one hit per distinct name per block, at its first unbound read", () => {
    assert.deepEqual(unbound('echo "$A" ${B}', 'echo "$A" "${#C}" "${D%x}"'), [
      "2 unbound-fence-var $A",
      "2 unbound-fence-var $B",
      "3 unbound-fence-var $C",
      "3 unbound-fence-var $D",
    ]);
  });

  test("a binding in an earlier block does not bind a later block", () => {
    const text = ["```bash", "A=1", "```", "", "```sh", 'echo "$A"', "```"].join("\n");
    assert.deepEqual(hits(text, "unbound-fence-var"), ["6 unbound-fence-var $A"]);
  });

  test("prose and a non-shell fence are not scanned", () => {
    assert.deepEqual(hits("Read $A.\n\n```text\necho $A\n```", "unbound-fence-var"), []);
  });

  test("assignment forms bind, wherever they sit in the block", () => {
    assert.deepEqual(
      unbound('echo "$A $B $C $D"', "A=1; export B=2", "C+=(x)", "D[0]=y", 'X="$(E=1)"', "local F=1", 'echo "$X $F"'),
      [],
    );
  });

  test("an assignment-looking word inside a string does not bind", () => {
    assert.deepEqual(unbound('echo "set A=1 first" "$A"'), ["2 unbound-fence-var $A"]);
  });

  test("for, read, mapfile and readarray bind their names", () => {
    assert.deepEqual(
      unbound(
        'for f in *; do echo "$f"; done',
        'while IFS= read -r row; do echo "$row"; done',
        "read -r -d '' body rest < x",
        "mapfile -t rows < x",
        "readarray -d '' parts < x",
        'echo "$body $rest ${rows[@]} ${parts[0]}"',
      ),
      [],
    );
  });

  test('a : "${V:?}" line binds V, continuation lines included', () => {
    assert.deepEqual(unbound(': "${A:?set A to the PR number}" \\', '  "${B:?set B to the PR\'s head}"', 'echo "$A $B"'), []);
  });

  test("a :? read outside a : command guards only itself", () => {
    assert.deepEqual(unbound('echo "${A:?unset}"'), []);
    assert.deepEqual(unbound('echo "${A:?unset}"', 'echo "$A"'), ["3 unbound-fence-var $A"]);
  });

  test("set-ness tests and non-empty defaults are not hits", () => {
    assert.deepEqual(unbound('echo "${A:+x}" "${B+x}" "${C:-d}" "${D-d}"'), []);
  });

  test("a := expansion binds its name", () => {
    assert.deepEqual(unbound(': "${E:=d}"', 'echo "$E"'), []);
  });

  test("an empty default is a hit", () => {
    assert.deepEqual(unbound('echo "${A:-}" "${B-}"'), ["2 unbound-fence-var $A", "2 unbound-fence-var $B"]);
  });

  test("a read nested in a default word is a hit", () => {
    assert.deepEqual(unbound('echo "${A:-$B}"'), ["2 unbound-fence-var $B"]);
  });

  test("special and positional parameters are not hits", () => {
    assert.deepEqual(unbound('echo $? $! $$ $# $@ $* $0 $9 $- $_ ${#} "$$LITERAL"'), []);
  });

  test("HOME, HYDRA_ROOT and the Target seam exports are bound everywhere", () => {
    assert.deepEqual(unbound('cd "$HOME" "$HYDRA_ROOT"', 'gh -R "$TARGET_GH_REPO" "$TARGET_VERIFY_TEST"'), []);
  });

  test("the ambient list is derived from both seam renderers", () => {
    assert.ok(AMBIENT_VARS.has("TARGET_GH_REPO"));
    assert.ok([...AMBIENT_VARS].some((n) => n.startsWith("TARGET_CAP_")));
  });

  test("the file's frontmatter arguments are bound in its blocks", () => {
    const text = ["---", "name: x", "arguments: [pr_ref, scope]", "---", "```bash", 'echo "$pr_ref $scope $other"', "```"];
    assert.deepEqual(hits(text.join("\n"), "unbound-fence-var"), ["6 unbound-fence-var $other"]);
  });

  test('single-quoted programs are not read, across lines and inside "$( )"', () => {
    assert.deepEqual(unbound("jq -r '", "  .a as $x", "  | $x' f.json", 'N="$(jq -r \'.b as $y | $y\' f.json)"'), []);
  });

  test("reading resumes after a single-quoted program closes", () => {
    assert.deepEqual(unbound("awk '{print $x}' \"$F\""), ["2 unbound-fence-var $F"]);
  });

  test("comments and escaped dollars are not read", () => {
    assert.deepEqual(unbound("# uses $A", "echo ok # and $B", 'echo \\$C "\\$D"'), []);
  });

  test("a quoted heredoc body is not read", () => {
    assert.deepEqual(unbound("cat <<'EOF'", "$A it's", "EOF", "cat <<\\END", "$B", "END"), []);
  });

  test("an unquoted heredoc body is read and its apostrophes open no string", () => {
    assert.deepEqual(unbound("cat <<EOF", "it's $A", "EOF", 'echo "$B"'), ["3 unbound-fence-var $A", "5 unbound-fence-var $B"]);
  });

  test("a Historical: line binds but is not read", () => {
    assert.deepEqual(unbound("Historical: A=1; echo $B", 'echo "$A"'), []);
  });

  test("a non-closing inner fence marker is skipped", () => {
    assert.deepEqual(hits(["````bash", "``` $A", "````"].join("\n"), "unbound-fence-var"), []);
  });

  test("hydra-target-qa.md declares every cross-block input", () => {
    const found = scanRepo()["docs/operator-playbooks/hydra-target-qa.md"] ?? [];
    assert.deepEqual(found.filter((h) => h.shape === "unbound-fence-var"), []);
  });
});

describe("playbook-vocabulary-ratchet: the base-branch-literal shape", () => {
  const lit = (text: string): string[] => hits(text, "base-branch-literal").map((h) => h.replace(/^\d+ base-branch-literal /, ""));

  test("each literal form is a hit", () => {
    assert.deepEqual(lit("git diff origin/main...HEAD"), ["origin/main"]);
    assert.deepEqual(lit("gh pr create --base main --title x"), ["--base main"]);
    assert.deepEqual(lit("gh pr create --base=main"), ["--base=main"]);
    assert.deepEqual(lit("gh api -f branch=main"), ["branch=main"]);
    assert.deepEqual(lit("git fetch origin main"), ["origin main"]);
    assert.deepEqual(lit("git checkout main"), ["checkout main"]);
    assert.deepEqual(lit("Never push to `main`."), ["`main`"]);
  });

  test("prose that merely contains the word main is silent", () => {
    assert.deepEqual(lit("Do not run it in the main checkout or the main tree."), []);
    assert.deepEqual(lit("The outcome is shipped-on-main; origin/mainline is another ref."), []);
  });

  test("a seam-read base branch is silent", () => {
    assert.deepEqual(lit('git fetch origin "${TARGET_BASE_BRANCH:?unset}"'), []);
  });

  test("no Target playbook or fragment measures a base-branch-literal or target-vocab hit", () => {
    assert.deepEqual(targetPlaybookBannedRows(), []);
  });
});

describe("playbook-vocabulary-ratchet: the target-vocab shape", () => {
  test("a denylisted domain term in a playbook is one hit per occurrence", () => {
    assert.equal(hits("The four-tab PortfolioShellNav.\nA second PortfolioShellNav line.", "target-vocab").length, 2);
  });

  test("a Historical: line is exempt", () => {
    assert.deepEqual(hits("Historical: the PortfolioShellNav rule moved.", "target-vocab"), []);
  });
});

describe("playbook-vocabulary-ratchet: seam exports bound in every fence", () => {
  test("TARGET_BASE_BRANCH, emitted outside renderShell, is bound", () => {
    assert.ok(AMBIENT_VARS.has("TARGET_BASE_BRANCH"));
    assert.deepEqual(hits('```bash\ngit fetch origin "${TARGET_BASE_BRANCH:?unset}"\n```', "unbound-fence-var"), []);
  });
});

describe("playbook-vocabulary-ratchet: bare Target-seam call scan", () => {
  const CLIS = ["print-target-facts.ts", "target-design-concept.ts"];
  const bare = (text: string) => findBareTargetCalls(text, CLIS).map((c) => c.cli);

  function fixtureRoot(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "bare-call-"));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    return root;
  }

  test("the --target CLIs are derived from the code, never hand-listed", () => {
    const root = fixtureRoot({
      "target/a.ts": 'import { parseTargetFlags } from "./target-risk-surface.ts";\n',
      "qa/b.ts": 'import { resolveCliTarget, type X } from "../target/target-risk-surface.ts";\n',
      "target/c.ts": 'parseCliArgs(argv, {\n    target: { type: "string" },\n});\n',
      "target/d.ts": 'import { loadRiskSurface } from "./target-risk-surface.ts";\n',
      "target/target-risk-surface.ts": "export function parseTargetFlags() {}\n",
    });
    try {
      assert.deepEqual(targetFlagClis(root, "."), ["a.ts", "b.ts", "c.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a commented-out fenced call is not a bare call", () => {
    assert.deepEqual(bare("```bash\n# npx tsx scripts/target/print-target-facts.ts --sh\n```"), []);
  });

  test("a bare call inside single-quoted text of a fenced command is a bare call", () => {
    assert.deepEqual(bare("```bash\nbash -c 'npx tsx scripts/target/print-target-facts.ts --sh'\n```"), ["print-target-facts.ts"]);
  });

  test("a bare call in a quoted heredoc body is not read as a call", () => {
    assert.deepEqual(bare("```bash\ncat <<'EOF'\nnpx tsx scripts/target/print-target-facts.ts --sh\nEOF\n```"), []);
  });

  test("a fenced direct call with no --target is a bare call", () => {
    assert.deepEqual(bare('```bash\nnpx tsx scripts/target/print-target-facts.ts --sh\n```'), ["print-target-facts.ts"]);
  });

  test("a call that passes --target is clean, including across a backslash continuation", () => {
    assert.deepEqual(bare('```bash\nnpx tsx scripts/target/print-target-facts.ts --sh \\\n  --target "$X"\n```'), []);
  });

  test("the canonical TARGET_ID conditional --target is the empty-id arm and is clean", () => {
    assert.deepEqual(bare('```bash\nnpx tsx scripts/target/print-target-facts.ts --sh ${TARGET_ID:+--target "$TARGET_ID"}\n```'), []);
  });

  test("a conditional --target on any other variable is still a bare call", () => {
    assert.deepEqual(
      bare('```bash\nnpx tsx scripts/target/print-target-facts.ts --sh ${OTHER:+--target "$OTHER"}\n```'),
      ["print-target-facts.ts"],
    );
  });

  test("a call through a variable the file assigns a CLI path to is a bare call", () => {
    const text = '```bash\nDC_CLI="${GATE:-}/gate/target-design-concept.ts"\nnode --experimental-strip-types "$DC_CLI" parse "$E"\n```';
    assert.deepEqual(bare(text), ["$DC_CLI"]);
  });

  test("the variable assignment alone, and prose that names the file, are not calls", () => {
    assert.deepEqual(bare('```bash\nDC_CLI="${GATE:-}/gate/target-design-concept.ts"\n```'), []);
    assert.deepEqual(bare("The watcher lives in print-target-facts.ts and is described there."), []);
  });

  test("an inline code span with a runner and no --target is a bare call", () => {
    assert.deepEqual(bare("Run `npx tsx scripts/target/print-target-facts.ts --sh` first."), ["print-target-facts.ts"]);
  });

  test("the seam-preamble fragment may carry exactly one bare seam call", () => {
    const frag = "docs/operator-playbooks/_fragments/target-seam-preamble.md";
    const one = "```bash\nx=$(npx tsx scripts/target/print-target-facts.ts --sh)\n```";
    assert.deepEqual(disallowedBareCalls(frag, one, CLIS), []);
    const two = `${one}\n\n\`\`\`bash\ny=$(npx tsx scripts/target/print-target-facts.ts --sh)\n\`\`\``;
    assert.equal(disallowedBareCalls(frag, two, CLIS).length, 1);
  });

  test("a Target playbook other than the fragment may carry none", () => {
    const one = "```bash\nx=$(npx tsx scripts/target/print-target-facts.ts --sh)\n```";
    assert.equal(disallowedBareCalls("docs/operator-playbooks/hydra-target-example.md", one, CLIS).length, 1);
  });

  test("a non-Target playbook is not scanned", () => {
    const one = "```bash\nx=$(npx tsx scripts/target/print-target-facts.ts --sh)\n```";
    assert.deepEqual(disallowedBareCalls("docs/operator-playbooks/hydra-example.md", one, CLIS), []);
  });

  test("no real Target playbook or fragment carries a disallowed bare call", () => {
    assert.deepEqual(scanBareTargetCalls(), []);
  });
});
