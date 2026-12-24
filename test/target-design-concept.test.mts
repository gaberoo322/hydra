/**
 * Regression tests for the lightweight Target design-concept artifact
 * (issue #1056, parent epic #1052).
 *
 * Pins the four contract properties the issue's acceptance criteria name:
 *   - money-critical anchors get an artifact (built, serializable, persistable);
 *   - safe-path anchors skip artifact creation entirely;
 *   - a retry on the same anchor reuses the persisted artifact (round-trip);
 *   - the artifact stays *lightweight* — flat 4-field shape, no Q&A/tier/gate.
 *
 * Pure tests — no Redis, no network, no spawn.
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  shouldCaptureDesignConcept as shouldCaptureRaw,
  buildDesignConcept as buildRaw,
  serializeDesignConcept,
  parseDesignConcept,
  runCli,
  selectOperatorDecision,
  isStaleAgainstDecision,
  type TargetDesignConceptInput,
  type TargetIssueComment,
  type OperatorDecision,
} from "../scripts/target/target-design-concept.ts";
import { createPlaybookSandbox, mirrorGate, soleBashFence } from "./_helpers/playbook-fence.mts";
import { tmpDirTracker } from "./_helpers/tmp-dir.mts";
import {
  BETTING_RISK_SURFACE,
  BETTING_APP_SUBDIR,
} from "./_helpers/betting-risk-surface.mts";
import { useTargetRegistry } from "./_helpers/target-registry.mts";

const makeTmpDir = tmpDirTracker();
const TARGET_BUILD_PLAYBOOK = readFileSync(
  new URL("../docs/operator-playbooks/hydra-target-build.md", import.meta.url),
  "utf8",
);

const NOW = new Date("2026-06-06T12:00:00.000Z");

// Issue #3018: shouldCaptureDesignConcept / buildDesignConcept now take the
// manifest-sourced risk surface as (optional) arguments. The tests pass the
// betting fixture explicitly so they stay hermetic (no `.hydra/manifest.json`
// on disk). These wrappers preserve the existing call shapes below.
const shouldCaptureDesignConcept = (expectedPaths: readonly string[]) =>
  shouldCaptureRaw(expectedPaths, BETTING_RISK_SURFACE, BETTING_APP_SUBDIR);
const buildDesignConcept = (input: TargetDesignConceptInput, now?: Date) =>
  buildRaw(input, now, BETTING_RISK_SURFACE, BETTING_APP_SUBDIR);

function sampleInput(overrides: Partial<TargetDesignConceptInput> = {}): TargetDesignConceptInput {
  return {
    anchorRef: "issue-9001",
    scope: "Add a max-stake guard to the Kelly sizer.",
    modulesTouched: ["src/lib/staking/kelly.ts", "src/lib/execution/place-bet.ts"],
    invariants: ["never stake above the configured bankroll cap"],
    rejectedAlternatives: [{ alt: "clamp at the provider layer", why: "too late — order already built" }],
    ...overrides,
  };
}

describe("shouldCaptureDesignConcept — money-critical gate", () => {
  test("captures for money-critical paths (providers / execution / staking / bet-math)", () => {
    assert.equal(shouldCaptureDesignConcept(["src/lib/providers/betfair.ts"]), true);
    assert.equal(shouldCaptureDesignConcept(["src/lib/execution/place-bet.ts"]), true);
    assert.equal(shouldCaptureDesignConcept(["src/lib/staking/kelly.ts"]), true);
    assert.equal(shouldCaptureDesignConcept(["src/lib/bet-math/edge.ts"]), true);
  });

  test("safe-path anchors skip artifact creation entirely", () => {
    assert.equal(shouldCaptureDesignConcept(["web/src/components/Button.tsx", "README.md"]), false);
    assert.equal(shouldCaptureDesignConcept([]), false);
  });

  test("a mixed change with any money-critical path still captures", () => {
    assert.equal(
      shouldCaptureDesignConcept(["README.md", "src/lib/staking/kelly.ts"]),
      true,
    );
  });
});

describe("buildDesignConcept — lightweight 4-field artifact", () => {
  test("builds the flat artifact with all four planner fields", () => {
    const dc = buildDesignConcept(sampleInput(), NOW);
    assert.equal(dc.kind, "target-design-concept");
    assert.equal(dc.anchorRef, "issue-9001");
    assert.equal(dc.scope, "Add a max-stake guard to the Kelly sizer.");
    assert.deepEqual(dc.modulesTouched, [
      "src/lib/staking/kelly.ts",
      "src/lib/execution/place-bet.ts",
    ]);
    assert.deepEqual(dc.invariants, ["never stake above the configured bankroll cap"]);
    assert.deepEqual(dc.rejectedAlternatives, [
      { alt: "clamp at the provider layer", why: "too late — order already built" },
    ]);
    assert.equal(dc.capturedAt, NOW.toISOString());
  });

  test("derives matchedPaths from modulesTouched via the keystone classifier", () => {
    const dc = buildDesignConcept(sampleInput(), NOW);
    // Both sample paths are money-critical, in input order, de-duplicated.
    assert.deepEqual(dc.matchedPaths, [
      "src/lib/staking/kelly.ts",
      "src/lib/execution/place-bet.ts",
    ]);
  });

  test("stays lightweight — no Q&A trace / tier / lifecycle / prototype fields", () => {
    const dc = buildDesignConcept(sampleInput(), NOW);
    const keys = Object.keys(dc).sort();
    assert.deepEqual(keys, [
      "anchorRef",
      "capturedAt",
      "invariants",
      "kind",
      "matchedPaths",
      "modulesTouched",
      "rejectedAlternatives",
      "scope",
    ]);
    // Explicitly NOT mirroring the Orchestrator artifact's heavy shape.
    const record = dc as unknown as Record<string, unknown>;
    assert.equal(record.qaTrace, undefined);
    assert.equal(record.prototypes, undefined);
    assert.equal(record.status, undefined);
    assert.equal(record.approvedBy, undefined);
    assert.equal(record.depthClassification, undefined);
  });

  test("trims and drops empty / whitespace-only / non-string list entries", () => {
    const dc = buildDesignConcept(
      sampleInput({
        scope: "   trimmed scope   ",
        modulesTouched: ["  src/lib/staking/kelly.ts  ", "", "   "],
        invariants: ["keep it exact", "   ", ""],
        rejectedAlternatives: [
          { alt: "  a  ", why: "  b  " },
          { alt: "", why: "" },
        ],
      }),
      NOW,
    );
    assert.equal(dc.scope, "trimmed scope");
    assert.deepEqual(dc.modulesTouched, ["src/lib/staking/kelly.ts"]);
    assert.deepEqual(dc.invariants, ["keep it exact"]);
    assert.deepEqual(dc.rejectedAlternatives, [{ alt: "a", why: "b" }]);
  });

  test("total — tolerates a malformed planner submission without throwing", () => {
    const dc = buildDesignConcept(
      {
        anchorRef: undefined as unknown as string,
        scope: undefined as unknown as string,
        modulesTouched: undefined as unknown as string[],
        invariants: undefined as unknown as string[],
        rejectedAlternatives: undefined as unknown as never[],
      },
      NOW,
    );
    assert.equal(dc.anchorRef, "");
    assert.equal(dc.scope, "");
    assert.deepEqual(dc.modulesTouched, []);
    assert.deepEqual(dc.invariants, []);
    assert.deepEqual(dc.rejectedAlternatives, []);
    assert.deepEqual(dc.matchedPaths, []);
  });
});

describe("serialize / parse — retry reuse round-trip", () => {
  test("a retry on the same anchor reuses the persisted artifact (round-trip)", () => {
    const original = buildDesignConcept(sampleInput(), NOW);
    const persisted = serializeDesignConcept(original);
    const reused = parseDesignConcept(persisted);
    assert.deepEqual(reused, original);
  });

  test("parse returns null for absent / empty persisted value (recapture)", () => {
    assert.equal(parseDesignConcept(null), null);
    assert.equal(parseDesignConcept(undefined), null);
    assert.equal(parseDesignConcept(""), null);
  });

  test("parse returns null (not throw) on corrupt JSON — degrades to recapture", () => {
    assert.equal(parseDesignConcept("{not json"), null);
    assert.equal(parseDesignConcept("42"), null);
    assert.equal(parseDesignConcept("[]"), null);
  });

  test("parse rejects a wrong-discriminator / mistyped object", () => {
    assert.equal(parseDesignConcept(JSON.stringify({ kind: "orch-design-concept" })), null);
    assert.equal(
      parseDesignConcept(
        JSON.stringify({
          kind: "target-design-concept",
          anchorRef: "issue-1",
          scope: "x",
          modulesTouched: "not-an-array",
          invariants: [],
          rejectedAlternatives: [],
          matchedPaths: [],
          capturedAt: NOW.toISOString(),
        }),
      ),
      null,
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #4693 (CSB #119 / PR #193 QA FAIL): the Target design-concept capture
// read the issue BODY only, ignoring the operator's decision COMMENT that had
// routed the anchor back to ready-for-agent. The fixtures below model the real
// CSB #119 thread shapes: every comment — routing notes, autopilot notes, the
// QA FAIL verdict, the operator's decisions — is authored by the shared
// `gaberoo322` identity, so author login is NOT a discriminator; only the
// "Operator decision" content marker is.
// ---------------------------------------------------------------------------

/** A raw REST comment object (`gh api …/issues/N/comments` shape, subset). */
function rawComment(overrides: Record<string, unknown>) {
  return {
    user: { login: "gaberoo322" },
    body: "",
    created_at: "2026-09-22T00:00:00Z",
    html_url: "https://github.com/gaberoo322/claw-street-bets/issues/119#issuecomment-0",
    ...overrides,
  };
}

const ROUTING_NOTE = rawComment({
  body: "Routing this back to ready-for-agent after review.",
  created_at: "2026-09-23T13:00:00Z",
  html_url: "https://example/119#c1",
});
const QA_FAIL_VERDICT = rawComment({
  body: "Spec FAIL: record-market-data.ts alone scores 56.46% vs the 60% mutation floor.",
  created_at: "2026-09-25T09:30:00Z",
  html_url: "https://example/119#c2",
});
const DECISION_0923 = rawComment({
  body:
    "**Operator decision (2026-09-23):** Out of scope: moving the existing two workers into `src/bin/`. " +
    "Narrower deliverable: SCAFFOLD.md + `src/bin/README.md` scoping the rule to money-acting workers, plus an allowlist test.",
  created_at: "2026-09-23T14:00:00Z",
  html_url: "https://example/119#c3",
});
const DECISION_0927 = rawComment({
  body:
    "> *This was generated by AI during operator review.*\n\n" +
    "**Operator decision (2026-09-27):** The 09-23 decision stands — no `src/bin/` move in this anchor.",
  created_at: "2026-09-27T18:00:00Z",
  html_url: "https://example/119#c4",
});
const HEADER_ONLY_STATUS = rawComment({
  body: "> *This was generated by AI during operator review.*\n\nStatus: fix-forward under way, PR open.",
  created_at: "2026-09-28T09:00:00Z",
  html_url: "https://example/119#c5",
});

describe("selectOperatorDecision — content-marker selection (issue #4693)", () => {
  test("selects the marker comment and carries its body VERBATIM with provenance", () => {
    const sel = selectOperatorDecision([
      ROUTING_NOTE,
      QA_FAIL_VERDICT,
      DECISION_0923,
      HEADER_ONLY_STATUS,
    ]);
    assert.ok(sel, "a marker comment must be selected");
    assert.equal(sel.body, DECISION_0923.body); // full comment body, not a paraphrase
    assert.equal(sel.url, DECISION_0923.html_url);
    assert.equal(sel.createdAt, DECISION_0923.created_at);
  });

  test("author login is NOT a discriminator — non-marker comments by the operator identity are never selected", () => {
    // Every comment on the CSB #119 thread shares the gaberoo322 identity
    // (agents post as the operator login); none of these carries the marker.
    const sel = selectOperatorDecision([ROUTING_NOTE, QA_FAIL_VERDICT, HEADER_ONLY_STATUS]);
    assert.equal(sel, null);
  });

  test("the AI-review header ALONE does not make a comment a decision", () => {
    // CSB #119's 2026-09-28 fix-forward status report carries the header but
    // no decision — it must not be selected.
    const sel = selectOperatorDecision([HEADER_ONLY_STATUS]);
    assert.equal(sel, null);
  });

  test("the most recent marker comment wins by created_at, regardless of array order", () => {
    const ascending = selectOperatorDecision([ROUTING_NOTE, DECISION_0923, DECISION_0927]);
    assert.equal(ascending?.createdAt, DECISION_0927.created_at);
    // Shuffled: the later created_at still wins — ordering is by created_at,
    // not by position (the REST endpoint returns ascending, but the selector
    // must not depend on that).
    const shuffled = selectOperatorDecision([DECISION_0927, ROUTING_NOTE, DECISION_0923]);
    assert.equal(shuffled?.createdAt, DECISION_0927.created_at);
  });

  test("marker match is case-insensitive", () => {
    const sel = selectOperatorDecision([
      rawComment({ body: "operator decision: keep it narrow", html_url: "https://example/119#c6" }),
    ]);
    assert.ok(sel);
  });

  test("a comment that QUOTES or mentions the phrase mid-body never supersedes the real decision", () => {
    const quotingQa = rawComment({
      body:
        "QA FAIL: the build ignored the operator decision above.\n\n" +
        "> **Operator decision (2026-09-23):** Out of scope: moving workers.\n\nPlease redo.",
      created_at: "2026-09-29T09:00:00Z",
      html_url: "https://example/119#c9",
    });
    const midBody = rawComment({
      body: "Per the Operator decision (2026-09-23) I re-scoped.",
      created_at: "2026-09-29T10:00:00Z",
      html_url: "https://example/119#c10",
    });
    const sel = selectOperatorDecision([DECISION_0927, quotingQa, midBody]);
    assert.equal(sel?.url, DECISION_0927.html_url);
    assert.equal(selectOperatorDecision([quotingQa, midBody]), null);
  });

  test("heading openers match; over-broad openers ('Operator decision needed:') do not", () => {
    const at = (body: string, n: number) =>
      rawComment({ body, created_at: `2026-09-2${n}T00:00:00Z`, html_url: `https://example/119#h${n}` });
    assert.ok(selectOperatorDecision([at("## Operator decision\n\nScope: x", 1)]));
    assert.ok(selectOperatorDecision([at("> *AI header*\n\n### Operator decision (2026-09-23)\nx", 2)]));
    assert.ok(selectOperatorDecision([at("**Operator decision (2026-09-23):** x", 3)]));
    assert.ok(selectOperatorDecision([at("**Operator decision (2026-09-23): x**", 4)]));
    assert.equal(selectOperatorDecision([at("Operator decision needed: pick A or B", 5)]), null);
    assert.equal(selectOperatorDecision([at("## Operator decision needed", 6)]), null);
    assert.equal(selectOperatorDecision([at("Operator decisions are logged elsewhere", 7)]), null);
  });

  describe("the Step 3.3 fence, run against a fake gh and the mirrored CLI", () => {
    const fence = soleBashFence(TARGET_BUILD_PLAYBOOK, "select-decision");
    const page1 = [ROUTING_NOTE, DECISION_0923];
    const page2 = [DECISION_0927, QA_FAIL_VERDICT, HEADER_ONLY_STATUS];

    function runFence(opts: { gh: "pages" | "fail"; gate: "mirror" | "empty" }) {
      const sb = createPlaybookSandbox(makeTmpDir);
      const wt = join(sb.dir, "wt");
      mkdirSync(wt);
      const registry = join(sb.dir, "targets.yaml");
      writeFileSync(
        registry,
        `targets:\n  - id: target-under-test\n    repo: example/target\n    workspace: ${wt}\n    baseBranch: main\n    webUrl: http://localhost:3400\n    ciRunner: runner-fixture\n    lifecycle: active\n`,
      );
      const gate = opts.gate === "mirror" ? mirrorGate(sb, wt) : join(sb.dir, "empty-gate");
      if (opts.gate === "empty") mkdirSync(gate);
      writeFileSync(join(sb.dir, "pages.json"), `${JSON.stringify(page1)}\n${JSON.stringify(page2)}\n`);
      sb.fake("gh", opts.gh === "pages" ? `cat "${join(sb.dir, "pages.json")}"` : "exit 1");
      const result = sb.run(`${fence}\nprintf 'RESULT:%s' "$OPERATOR_DECISION_JSON"\n`, {
        ANCHOR_NUM: "119",
        ANCHOR_REF: "issue-119",
        TARGET_GH_REPO: "example/target",
        TARGET_NAME: "target-under-test",
        HYDRA_TARGET_REGISTRY_PATH: registry,
        HYDRA_GATE_DIR: gate,
        DC_CLI: null,
        OPERATOR_DECISION_JSON: null,
      });
      return { result, decision: result.stdout.slice(result.stdout.indexOf("RESULT:") + "RESULT:".length) };
    }

    test("a two-page comment thread yields the decision the in-process selector picks", () => {
      const { result, decision } = runFence({ gh: "pages", gate: "mirror" });
      assert.equal(result.status, 0, result.stderr);
      const expected = selectOperatorDecision([...page1, ...page2]);
      assert.ok(expected, "the fixture thread carries a decision");
      assert.deepEqual(JSON.parse(decision), expected);
    });

    test("a failing gh leaves the decision empty, WARNs on stderr and still exits 0", () => {
      const { result, decision } = runFence({ gh: "fail", gate: "mirror" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(decision, "");
      assert.match(result.stderr, /WARN/);
    });

    test("a gate directory without the CLI leaves the decision empty, WARNs on stderr and still exits 0", () => {
      const { result, decision } = runFence({ gh: "pages", gate: "empty" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(decision, "");
      assert.match(result.stderr, /WARN/);
    });
  });

  test("target-build playbook reads the operator decision (Step 3.3) before it self-declares scope (Step 3.5)", () => {
    const i33 = TARGET_BUILD_PLAYBOOK.indexOf("### 3.3. Operator-decision comment read");
    assert.ok(i33 >= 0 && i33 < TARGET_BUILD_PLAYBOOK.indexOf("### 3.5. Self-declare scope"));
    assert.ok(
      TARGET_BUILD_PLAYBOOK.slice(i33, TARGET_BUILD_PLAYBOOK.indexOf("### 3.5. Self-declare scope")).includes("safe-path builds"),
      "safe-path (no Step 4.5) enforcement must be documented",
    );
  });

  test("non-array / empty input returns null; malformed entries are skipped — never throws", () => {
    assert.equal(selectOperatorDecision(null), null);
    assert.equal(selectOperatorDecision(undefined), null);
    assert.equal(selectOperatorDecision([]), null);
    assert.equal(
      selectOperatorDecision("not-an-array" as unknown as TargetIssueComment[]),
      null,
    );
    // Marker-bearing but malformed entries (missing / mistyped fields) skip:
    assert.equal(selectOperatorDecision([rawComment({ body: "Operator decision: x", created_at: undefined, html_url: undefined })]), null);
    assert.equal(
      selectOperatorDecision([
        rawComment({ body: "Operator decision: x", created_at: 123 as unknown as string }),
      ]),
      null,
    );
    assert.equal(
      selectOperatorDecision([rawComment({ body: "Operator decision: x", html_url: undefined })]),
      null,
    );
    assert.equal(
      selectOperatorDecision([null, 42, "x", {}] as unknown as TargetIssueComment[]),
      null,
    );
    // A well-formed marker comment survives amid malformed entries:
    const sel = selectOperatorDecision([
      {} as TargetIssueComment,
      DECISION_0923,
      rawComment({ body: "Operator decision: partial" }),
    ]);
    assert.equal(sel?.url, DECISION_0923.html_url);
  });
});

describe("operatorDecision field — build + parse (issue #4693)", () => {
  const decision: OperatorDecision = {
    url: DECISION_0923.html_url,
    createdAt: DECISION_0923.created_at,
    body: DECISION_0923.body,
  };

  test("buildDesignConcept carries the decision VERBATIM when provided", () => {
    const dc = buildDesignConcept(sampleInput({ operatorDecision: decision }), NOW);
    assert.deepEqual(dc.operatorDecision, decision);
    assert.equal(dc.operatorDecision?.body, decision.body); // verbatim, not trimmed/paraphrased
  });

  test("the field is ABSENT when no decision — the pre-#4693 lightweight shape is preserved", () => {
    const dc = buildDesignConcept(sampleInput(), NOW);
    assert.equal("operatorDecision" in dc, false);
    assert.equal(dc.operatorDecision, undefined);
  });

  test("build is total — a mistyped operatorDecision is dropped, never thrown on", () => {
    const dc = buildDesignConcept(
      sampleInput({ operatorDecision: "narrow it" as unknown as OperatorDecision }),
      NOW,
    );
    assert.equal("operatorDecision" in dc, false);
    const dc2 = buildDesignConcept(
      sampleInput({
        operatorDecision: { url: 1, createdAt: 2, body: 3 } as unknown as OperatorDecision,
      }),
      NOW,
    );
    assert.equal("operatorDecision" in dc2, false);
    const dc3 = buildDesignConcept(sampleInput({ operatorDecision: null }), NOW);
    assert.equal("operatorDecision" in dc3, false);
  });

  test("round-trips through serialize / parse with the field intact", () => {
    const persisted = serializeDesignConcept(
      buildDesignConcept(sampleInput({ operatorDecision: decision }), NOW),
    );
    const reused = parseDesignConcept(persisted);
    assert.deepEqual(reused?.operatorDecision, decision);
  });

  test("parse accepts a LEGACY artifact with no operatorDecision field (14-day-TTL Redis keys)", () => {
    const legacy = JSON.stringify({
      kind: "target-design-concept",
      anchorRef: "issue-9001",
      scope: "Add a max-stake guard to the Kelly sizer.",
      modulesTouched: ["src/lib/staking/kelly.ts"],
      invariants: ["never stake above the configured bankroll cap"],
      rejectedAlternatives: [],
      matchedPaths: ["src/lib/staking/kelly.ts"],
      capturedAt: NOW.toISOString(),
    });
    const parsed = parseDesignConcept(legacy);
    assert.ok(parsed, "a legacy artifact must still parse and be reusable");
    assert.equal(parsed.operatorDecision, undefined);
  });

  test("parse REJECTS a present-but-mistyped operatorDecision — degrades to recapture", () => {
    const base = {
      kind: "target-design-concept",
      anchorRef: "issue-9001",
      scope: "s",
      modulesTouched: [],
      invariants: [],
      rejectedAlternatives: [],
      matchedPaths: [],
      capturedAt: NOW.toISOString(),
    };
    assert.equal(
      parseDesignConcept(JSON.stringify({ ...base, operatorDecision: "narrow it" })),
      null,
    );
    assert.equal(
      parseDesignConcept(
        JSON.stringify({ ...base, operatorDecision: { url: "u", createdAt: "2026-09-23T14:00:00Z" } }),
      ),
      null,
    );
    assert.equal(parseDesignConcept(JSON.stringify({ ...base, operatorDecision: null })), null);
  });
});

describe("isStaleAgainstDecision — retry-reuse staleness (issue #4693)", () => {
  // Captured 2026-06-06 (NOW) — before/after decisions date around it.
  // Carries an older decision so the timestamp arm (not the missing-field arm)
  // is what these cases exercise.
  const concept = buildDesignConcept(
    { ...sampleInput(), operatorDecision: { url: "https://example/119#c0", createdAt: "2025-12-01T00:00:00Z", body: "**Operator decision (2025-12-01):** first" } },
    NOW,
  );
  const newer: OperatorDecision = {
    url: "https://example/119#c4",
    createdAt: "2026-09-27T18:00:00Z",
    body: "**Operator decision (2026-09-27):** stand",
  };
  const older: OperatorDecision = {
    url: "https://example/119#c3",
    createdAt: "2026-01-01T00:00:00Z",
    body: "**Operator decision (2026-01-01):** older",
  };

  test("a null decision never makes an artifact stale", () => {
    assert.equal(isStaleAgainstDecision(concept, null), false);
    assert.equal(isStaleAgainstDecision(concept, undefined), false);
  });

  test("stale iff the decision is strictly NEWER than the artifact's capturedAt", () => {
    assert.equal(isStaleAgainstDecision(concept, newer), true);
    const fresh = buildDesignConcept({ ...sampleInput(), operatorDecision: older }, NOW);
    assert.equal(isStaleAgainstDecision(fresh, older), false);
    const sameInstant = { ...newer, createdAt: fresh.capturedAt };
    const freshSame = buildDesignConcept({ ...sampleInput(), operatorDecision: sameInstant }, NOW);
    assert.equal(isStaleAgainstDecision(freshSame, sameInstant), false);
  });

  test("an artifact embedding a DIFFERENT decision than the latest is stale, even if captured after it", () => {
    const matching: OperatorDecision = { ...older, url: "https://example/119#c0", createdAt: "2025-12-01T00:00:00Z" };
    assert.equal(isStaleAgainstDecision(concept, matching), false);
    assert.equal(isStaleAgainstDecision(concept, { ...matching, url: "https://example/119#c9" }), true);
    assert.equal(isStaleAgainstDecision(concept, { ...matching, createdAt: "2025-12-02T00:00:00Z" }), true);
  });

  test("an artifact with NO operatorDecision field is stale once a decision exists, even if captured after it", () => {
    const bare = buildDesignConcept(sampleInput(), NOW);
    assert.equal(bare.operatorDecision, undefined);
    assert.equal(isStaleAgainstDecision(bare, older), true); // decision predates capture, field missing
    assert.equal(isStaleAgainstDecision(bare, null), false); // no decision -> never stale
  });

  test("unparseable timestamps fail safe to stale (recapture, never reuse)", () => {
    const badDecision = { ...newer, createdAt: "not-a-date" };
    assert.equal(isStaleAgainstDecision(concept, badDecision), true);
    const badConcept = { ...concept, capturedAt: "not-a-date" };
    assert.equal(isStaleAgainstDecision(badConcept, newer), true);
  });
});

describe("runCli — playbook subcommands (Steps 3.3 / 4.5)", () => {
  let undoRegistry: () => void;
  before(() => {
    const workspace = fileURLToPath(new URL("./fixtures/target-manifest-fixture", import.meta.url));
    undoRegistry = useTargetRegistry([{ id: "alpha", workspace }]);
  });
  after(() => undoRegistry());

  const noStdin = () => "";
  const decision: OperatorDecision = {
    url: "https://example/1#c",
    createdAt: "2026-09-27T18:00:00Z",
    body: "**Operator decision (2026-09-27):** x",
  };

  test("select-decision reads a comments array from stdin and prints the selected decision or empty", () => {
    const hit = runCli(["select-decision"], () => JSON.stringify([ROUTING_NOTE, DECISION_0923]));
    assert.equal(hit.code, 0);
    assert.equal(JSON.parse(hit.out).body, DECISION_0923.body);
    assert.deepEqual(runCli(["select-decision"], () => JSON.stringify([ROUTING_NOTE])), { out: "", code: 0 });
  });

  test("build then parse round-trips and summarize prints scope and invariants", () => {
    const built = runCli(["build", JSON.stringify(sampleInput())], noStdin);
    assert.equal(built.code, 0);
    const parsed = runCli(["parse", built.out], noStdin);
    assert.equal(JSON.parse(parsed.out).anchorRef, sampleInput().anchorRef);
    const summary = runCli(["summarize"], () => parsed.out);
    assert.match(summary.out, /^ {2}scope: /);
    assert.match(summary.out, /\n {2}invariants: /);
    assert.ok(summary.out.endsWith("\n"), "summarize output ends with a newline like the old console.log");
  });

  test("parse of corrupt input prints empty and stale of a decision-less artifact is stale", () => {
    assert.deepEqual(runCli(["parse", "{not json"], noStdin), { out: "", code: 0 });
    const built = runCli(["build", JSON.stringify(sampleInput())], noStdin);
    assert.equal(runCli(["stale", built.out, JSON.stringify(decision)], noStdin).out, "stale");
  });

  test("should-capture answers yes or no; an unknown subcommand exits 2; bad JSON exits 1", () => {
    assert.equal(runCli(["should-capture", "docs/readme.md"], noStdin).out, "no");
    assert.equal(runCli(["bogus"], noStdin).code, 2);
    assert.equal(runCli(["build", "{nope"], noStdin).code, 1);
  });

  test("should-capture yes for a risk-critical path, no for a safe one, multi-argv honoured (fixture manifest)", () => {
    const prev = process.env.TARGET_MANIFEST_ROOT;
    process.env.TARGET_MANIFEST_ROOT = fileURLToPath(new URL("./fixtures/target-manifest-fixture", import.meta.url));
    try {
      assert.equal(runCli(["should-capture", "web/src/lib/execution/runner.ts"], noStdin).out, "yes");
      assert.equal(runCli(["should-capture", "docs/readme.md", "web/src/lib/execution/runner.ts"], noStdin).out, "yes");
      assert.equal(runCli(["should-capture", "docs/readme.md", "web/src/ui/button.tsx"], noStdin).out, "no");
    } finally {
      if (prev === undefined) delete process.env.TARGET_MANIFEST_ROOT;
      else process.env.TARGET_MANIFEST_ROOT = prev;
    }
  });

  describe("should-capture --stdin (zsh does not word-split an unquoted EXPECTED_PATHS)", () => {
    const FIXTURE = fileURLToPath(new URL("./fixtures/target-manifest-fixture", import.meta.url));
    const RISKY = "web/src/lib/execution/runner.ts";
    const SAFE = "docs/readme.md";
    const withManifest = (fn: () => void) => {
      const prev = process.env.TARGET_MANIFEST_ROOT;
      process.env.TARGET_MANIFEST_ROOT = FIXTURE;
      try {
        fn();
      } finally {
        if (prev === undefined) delete process.env.TARGET_MANIFEST_ROOT;
        else process.env.TARGET_MANIFEST_ROOT = prev;
      }
    };

    test("newline-delimited stdin with one risk-critical path answers yes, in either order", () => {
      withManifest(() => {
        assert.deepEqual(runCli(["should-capture", "--stdin"], () => `${SAFE}\n${RISKY}\n`), { out: "yes", code: 0 });
        assert.deepEqual(runCli(["should-capture", "--stdin"], () => `${RISKY}\n${SAFE}\n`), { out: "yes", code: 0 });
      });
    });

    test("space-separated one-line stdin gives the same answer as the newline form", () => {
      withManifest(() => {
        assert.equal(runCli(["should-capture", "--stdin"], () => `${SAFE} ${RISKY}`).out, "yes");
        assert.equal(runCli(["should-capture", "--stdin"], () => `${SAFE}\t${RISKY}`).out, "yes");
      });
    });

    test("two safe paths on stdin answer no", () => {
      withManifest(() => {
        assert.deepEqual(runCli(["should-capture", "--stdin"], () => `${SAFE}\nweb/src/ui/button.tsx\n`), { out: "no", code: 0 });
      });
    });

    test("empty or whitespace-only stdin exits 1 with nothing on stdout, never no", () => {
      withManifest(() => {
        assert.deepEqual(runCli(["should-capture", "--stdin"], () => ""), { out: "", code: 1 });
        assert.deepEqual(runCli(["should-capture", "--stdin"], () => " \n\t\n"), { out: "", code: 1 });
      });
    });

    test("--stdin plus argv paths classifies the union", () => {
      withManifest(() => {
        assert.equal(runCli(["should-capture", "--stdin", RISKY], () => SAFE).out, "yes");
        assert.equal(runCli(["should-capture", "--stdin", SAFE], () => RISKY).out, "yes");
      });
    });

    test("real entrypoint reads piped fd 0 and answers yes for a risk-critical path", () => {
      const script = fileURLToPath(new URL("../scripts/target/target-design-concept.ts", import.meta.url));
      const r = spawnSync(process.execPath, ["--experimental-strip-types", script, "should-capture", "--stdin"], {
        encoding: "utf8",
        input: `${SAFE}\n${RISKY}\n`,
        env: { ...process.env, TARGET_MANIFEST_ROOT: FIXTURE },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "yes");
    });

    describe("the Step 4.5 fence, run against the fixture manifest and a docker fake", () => {
      const fence = soleBashFence(TARGET_BUILD_PLAYBOOK, "should-capture");

      function runFence(expectedPaths: string, gate: "mirror" | "empty" = "mirror") {
        const sb = createPlaybookSandbox(makeTmpDir);
        const wt = join(sb.dir, "wt");
        mkdirSync(wt);
        const ws = join(sb.dir, "ws");
        cpSync(FIXTURE, ws, { recursive: true });
        const gateDir = gate === "mirror" ? mirrorGate(sb, wt) : join(sb.dir, "empty-gate");
        if (gate === "empty") mkdirSync(gateDir);
        sb.fake("docker");
        // The fence passes --target to the CLI, which resolves the id through the registry.
        const registry = join(sb.dir, "targets.yaml");
        writeFileSync(
          registry,
          `targets:\n  - id: fixture\n    repo: owner/fixture\n    workspace: ${ws}\n    baseBranch: main\n    webUrl: http://localhost:3400\n    ciRunner: runner-fixture\n    lifecycle: active\n`,
        );
        const result = sb.run(fence, {
          HYDRA_GATE_DIR: gateDir,
          TARGET_WS: ws,
          TARGET_NAME: "fixture",
          HYDRA_TARGET_REGISTRY_PATH: registry,
          TARGET_MANIFEST_ROOT: ws,
          ANCHOR_REF: "issue-9001",
          EXPECTED_PATHS: expectedPaths,
          DC_INPUT_JSON: JSON.stringify(sampleInput()),
          OPERATOR_DECISION_JSON: null,
        });
        return { result, docker: sb.calls("docker") };
      }

      test("safe-only paths print the safe-path skip line and never invoke docker", () => {
        const { result, docker } = runFence(SAFE);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /safe-path build/);
        assert.deepEqual(docker, []);
      });

      test("a risk-critical path among whitespace- and newline-separated entries persists the artifact", () => {
        const { result, docker } = runFence(`${SAFE}\n${RISKY} web/src/ui/button.tsx`);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(
          docker.some((c) => c.startsWith("exec hydra-redis-1 redis-cli SET hydra:target:design-concept:issue-9001 ")),
          `no SET on the anchor key in: ${docker.join(" | ")}`,
        );
      });

      test("a missing CLI fails closed into the capture branch without persisting anything", () => {
        const { result, docker } = runFence(SAFE, "empty");
        assert.match(result.stderr, /failing closed/);
        assert.ok(docker.some((c) => c.includes("redis-cli GET ")), "the capture branch read the persisted artifact");
        assert.ok(!docker.some((c) => c.includes("redis-cli SET ")), "a missing CLI never persists");
      });
    });
  });

  test("stale of a parseable artifact carrying the current operatorDecision is fresh", () => {
    const built = runCli(["build", JSON.stringify(sampleInput({ operatorDecision: decision }))], noStdin);
    assert.equal(runCli(["stale", built.out, JSON.stringify(decision)], noStdin).out, "fresh");
  });

  test("fresh/stale and select-decision with bad JSON exit 1; stale of a malformed concept is fresh", () => {
    assert.equal(runCli(["stale", "{not json", "{nope"], noStdin).code, 1);
    assert.equal(runCli(["select-decision"], () => "{nope").code, 1);
    const built = runCli(["build", JSON.stringify(sampleInput())], noStdin);
    assert.equal(runCli(["stale", "{not json", JSON.stringify(decision)], noStdin).out, "fresh");
    assert.equal(runCli(["stale", built.out, "{nope"], noStdin).code, 1);
  });

  test("per-subcommand exit contract: parse and stale never fail on a corrupt concept, JSON inputs exit 1, unknown exits 2", () => {
    const built = runCli(["build", JSON.stringify(sampleInput())], noStdin);
    const cases: Array<[string, string[], () => string, { out: string; code: number }]> = [
      ["select-decision, stdin not JSON", ["select-decision"], () => "{nope", { out: "", code: 1 }],
      ["parse, absent input", ["parse"], noStdin, { out: "", code: 0 }],
      ["parse, corrupt input", ["parse", "{not json"], noStdin, { out: "", code: 0 }],
      ["stale, concept not parseable", ["stale", "{not json", JSON.stringify(decision)], noStdin, { out: "fresh", code: 0 }],
      ["stale, decision not JSON", ["stale", built.out, "{nope"], noStdin, { out: "", code: 1 }],
      ["build, input not JSON", ["build", "{nope"], noStdin, { out: "", code: 1 }],
      ["summarize, stdin not JSON", ["summarize"], () => "{nope", { out: "", code: 1 }],
      ["summarize, JSON with no invariants array", ["summarize"], () => "{}", { out: "", code: 1 }],
      ["summarize, empty invariants array", ["summarize"], () => '{"scope":"s","invariants":[]}', { out: "  scope: s\n  invariants: \n", code: 0 }],
      ["unknown subcommand", ["bogus"], noStdin, { out: "", code: 2 }],
    ];
    for (const [label, argv, stdin, expected] of cases) {
      assert.deepEqual(runCli(argv, stdin), expected, label);
    }
    assert.equal(runCli(["should-capture", "docs/readme.md"], noStdin).code, 0);
  });

  test("real entrypoint: spawned script builds then parses a non-empty artifact (not a silent no-op)", () => {
    const script = fileURLToPath(new URL("../scripts/target/target-design-concept.ts", import.meta.url));
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], { encoding: "utf8" });
    const built = run(["build", JSON.stringify(sampleInput())]);
    assert.equal(built.status, 0, built.stderr);
    assert.notEqual(built.stdout.trim(), "", "build must emit a non-empty artifact");
    const parsed = run(["parse", built.stdout]);
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.equal(JSON.parse(parsed.stdout).anchorRef, sampleInput().anchorRef);
    assert.equal(run(["bogus"]).status, 2);
    assert.equal(run(["build", "{nope"]).status, 1);
  });

  test("real entrypoint reached through a symlinked path still runs (not a silent no-op)", () => {
    const script = fileURLToPath(new URL("../scripts/target/target-design-concept.ts", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "dc-symlink-"));
    try {
      const link = join(dir, "dc-link.ts");
      symlinkSync(script, link);
      const r = spawnSync(process.execPath, ["--experimental-strip-types", link, "build", JSON.stringify(sampleInput())], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.notEqual(r.stdout.trim(), "", "symlinked invocation must emit an artifact");
      assert.equal(spawnSync(process.execPath, ["--experimental-strip-types", link, "bogus"], { encoding: "utf8" }).status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
