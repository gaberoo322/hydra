/**
 * Lifecycle gate predicates (pure) and the writer-seam spine with injected
 * deps — no gh, no Redis (ADR-0047, issue #5310).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as gatesModule from "../src/lifecycle/gates.ts";
import * as lifecycleIndex from "../src/lifecycle/index.ts";
import { lastWrittenTransition } from "../src/lifecycle/reconcile.ts";
import {
  advance,
  journalEntry,
  gateAdr5,
  gateClaimReleased,
  gateUnblocked,
  gateClose,
  isPullRequestUrl,
  prRecordFromView,
  gateDispatch,
  gateJudgment,
  gatePrOpen,
  gateResearchExit,
  parseCommentEvidence,
  parseResearchTrailer,
  recordsNeeded,
  findTransition,
  TRANSITIONS,
  evaluateGate,
  openClaim,
  releaseClaim,
  type ClaimRecord,
  type CommentRecord,
  type GateInput,
  type GateRecords,
} from "../src/lifecycle/index.ts";
import { operatorAdvance, operatorReopen } from "../src/lifecycle/operator.ts";
import { isUnsanctionedHoldExit } from "../src/lifecycle/hold-exit.ts";
import type { LifecycleJournalEntry } from "../src/redis/lifecycle-journal.ts";
import { inMemoryBoard, type Board } from "./_helpers/lifecycle-board.mts";

function gi(over: Partial<GateInput> = {}): GateInput {
  return { issue: 10, from: "in-progress", to: "needs-qa", flags: [], evidence: {}, ...over };
}

describe("gate predicates (INV-7, INV-8)", () => {
  test("judgment requires reason in the target list and a rationale", () => {
    assert.equal(gateJudgment(gi({ to: "needs-info" })).code, "reason-required");
    assert.equal(gateJudgment(gi({ to: "needs-info", reason: "bogus", rationale: "x" })).code, "reason-not-allowed");
    assert.equal(gateJudgment(gi({ to: "needs-info", reason: "missing-repro" })).code, "rationale-required");
    assert.equal(gateJudgment(gi({ to: "needs-info", reason: "missing-repro", rationale: "  " })).code, "rationale-required");
    assert.equal(gateJudgment(gi({ to: "needs-info", reason: "missing-repro", rationale: "no steps" })).ok, true);
  });

  test("judgment into ready-for-agent refuses an issue body with no Files in scope section", () => {
    const base = { from: "needs-triage", to: "ready-for-agent", reason: "scoped", rationale: "scoped it" } as const;
    assert.equal(gateJudgment(gi({ ...base, body: "no scope here" })).code, "scope-section-missing");
    assert.equal(gateJudgment(gi({ ...base })).code, "scope-section-missing");
    assert.equal(gateJudgment(gi({ ...base, body: "## Files in scope\n\n- src/a.ts\n" })).ok, true);
  });

  test("adr5 refuses any reason outside the closed enum", () => {
    assert.equal(gateAdr5(gi({ to: "ready-for-human", reason: "tired", rationale: "x" })).code, "reason-not-allowed");
    assert.equal(gateAdr5(gi({ to: "ready-for-human", reason: "credentials", rationale: "x" })).ok, true);
    assert.equal(gateAdr5(gi({ to: "ready-for-human" })).code, "reason-required");
  });

  test("dispatch passes without the flag and fails closed with it", () => {
    assert.equal(gateDispatch(gi(), {}).ok, true);
    const flagged = gi({ flags: ["needs-design-concept"] });
    assert.equal(gateDispatch(flagged, {}).code, "design-concept-fetch-failed");
    assert.equal(gateDispatch(flagged, { designConcept: { ok: false } }).code, "design-concept-fetch-failed");
    assert.equal(gateDispatch(flagged, { designConcept: { ok: true, value: { exists: false, status: "" } } }).code, "design-concept-missing");
    assert.equal(gateDispatch(flagged, { designConcept: { ok: true, value: { exists: true, status: "draft" } } }).code, "design-concept-draft");
    assert.equal(gateDispatch(flagged, { designConcept: { ok: true, value: { exists: true, status: "stale" } } }).code, "design-concept-expired");
    assert.equal(gateDispatch(flagged, { designConcept: { ok: true, value: { exists: true, status: "approved" } } }).ok, true);
  });

  test("pr-open needs an open PR, bound by number, that closes the issue", () => {
    const ev = { pr: "55" };
    const open = { ok: true as const, value: { number: 55, state: "OPEN", body: "Closes #10" } };
    assert.equal(gatePrOpen(gi(), {}).code, "evidence-required:pr");
    assert.equal(gatePrOpen(gi({ evidence: ev }), {}).code, "fetch-failed");
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: { ok: false } }).code, "fetch-failed");
    assert.equal(gatePrOpen(gi({ evidence: { pr: "56" } }), { pr: open }).code, "record-binding-mismatch");
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: { ok: true, value: { ...open.value, state: "MERGED" } } }).code, "pr-not-open");
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: { ok: true, value: { ...open.value, body: "Refs #10" } } }).code, "pr-does-not-close-issue");
    // #5766: the gate asks the PR refs module — a negated ref is not a close, the colon form is.
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: { ok: true, value: { ...open.value, body: "This does not close #10" } } }).code, "pr-does-not-close-issue");
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: { ok: true, value: { ...open.value, body: "Closes: #10" } } }).ok, true);
    assert.equal(gatePrOpen(gi({ evidence: ev }), { pr: open }).ok, true);
  });

  // #5766 (epic #5762): the pr-open and close gates ask the PR refs module, so
  // every row of the shared truth table is the gate's answer too.
  test("pr-open and close gates answer every row of the shared PR-refs truth table", () => {
    const rows = (
      JSON.parse(readFileSync(new URL("./fixtures/pr-refs-truth-table.json", import.meta.url), "utf-8")) as {
        rows: Array<{ name: string; body: string; closing: number[]; referenced: number[]; doesNotClose?: number[] }>;
      }
    ).rows;
    assert.ok(rows.length > 0, "truth table must not be empty");
    // Probes: the row's three columns UNION every number written after a hash in
    // the body, so a row whose columns are all empty ("Closes:#4", "Closing #5")
    // is still asked about the number it names.
    let probes = 0;
    const zeroProbeRows: string[] = [];
    for (const row of rows) {
      const inBody = [...row.body.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
      const probeSet = new Set([...row.closing, ...row.referenced, ...(row.doesNotClose ?? []), ...inBody]);
      if (probeSet.size === 0) {
        zeroProbeRows.push(row.name);
        assert.equal(/#\d/.test(row.body), false, `a row with a hash-number must be probed — ${row.name}`);
      }
      for (const n of probeSet) {
        probes++;
        const closes = row.closing.includes(n);
        const open = gatePrOpen(gi({ issue: n, evidence: { pr: "55" } }), { pr: { ok: true, value: { number: 55, state: "OPEN", body: row.body } } });
        assert.equal(open.code, closes ? "ok" : "pr-does-not-close-issue", `pr-open #${n} — ${row.name}`);
        const closed = gateClose(
          gi({ issue: n, to: "closed", closeReason: "completed", evidence: { pr: "55" } }),
          { pr: { ok: true, value: { number: 55, state: "MERGED", body: row.body } } },
        );
        assert.equal(closed.code, closes ? "ok" : "pr-does-not-close-issue", `close #${n} — ${row.name}`);
      }
    }
    // Only a body that names no hash-number at all may go unprobed.
    assert.deepEqual(zeroProbeRows, ["empty body"]);
    assert.ok(probes >= rows.length - zeroProbeRows.length, `every other row is probed at least once (${probes} probes)`);
  });

  // #5766: each behaviour that differs from the deleted private regex
  // (`\\b(?:verbs)\\s+#N\\b`, built per issue number), pinned through the gate.
  test("pr-open gate: every answer that changed when the private regex was deleted", () => {
    const answer = (body: string, issue: number): string =>
      gatePrOpen(gi({ issue, evidence: { pr: "55" } }), { pr: { ok: true, value: { number: 55, state: "OPEN", body } } }).code;
    // Now refused (the old regex had no negation guard).
    for (const body of [
      "This does not close #10",
      "Does not close #10 — #63 does.",
      "Doesn't fix #10",
      "Doesn\u2019t fix #10",
      "This cannot close #10",
      "Never closes #10",
      "No longer resolves #10",
      "Does not yet fix #10",
    ]) {
      assert.equal(answer(body, 10), "pr-does-not-close-issue", body);
    }
    assert.equal(answer("Closes #1, does not close #10", 10), "pr-does-not-close-issue");
    assert.equal(answer("Closes #1, does not close #10", 1), "ok");
    // Now accepted (the old regex allowed only whitespace between verb and #N,
    // and interpolated the number so a zero-padded ref never matched).
    assert.equal(answer("Closes: #10", 10), "ok");
    assert.equal(answer("Closes : #10", 10), "ok");
    assert.equal(answer("Closes #0010", 10), "ok");
    // Issue 0 is not an issue: the old regex matched a literal "#0".
    assert.equal(answer("Closes #0", 0), "pr-does-not-close-issue");
    // Unchanged from the old regex, pinned so they stay that way.
    assert.equal(answer("Closes  #10", 10), "ok");
    assert.equal(answer("closed #10", 10), "ok");
    assert.equal(answer("FIXES #10", 10), "ok");
    assert.equal(answer("Closes:#10", 10), "pr-does-not-close-issue");
    assert.equal(answer("encloses #10", 10), "pr-does-not-close-issue");
    assert.equal(answer("Closing #10", 10), "pr-does-not-close-issue");
    assert.equal(answer("Closes owner/repo#10", 10), "pr-does-not-close-issue");
    assert.equal(answer("Closes #100", 10), "pr-does-not-close-issue");
    assert.equal(answer("Closes #10", 1), "pr-does-not-close-issue");
    assert.equal(answer("Closes #10a", 10), "pr-does-not-close-issue");
  });

  test("the lifecycle gates no longer export a closing predicate of their own (#5766)", () => {
    assert.equal("bodyClosesIssue" in gatesModule, false);
    assert.equal("bodyClosesIssue" in lifecycleIndex, false);
  });

  test("close: completed needs a merged PR; not planned needs superseded-by", () => {
    const merged = { ok: true as const, value: { number: 55, state: "MERGED", body: "closes #10" } };
    assert.equal(gateClose(gi({ to: "closed", closeReason: "completed", evidence: { pr: "55" } }), { pr: merged }).ok, true);
    // #5766: same predicate as pr-open — negated ref refused, colon form accepted.
    assert.equal(
      gateClose(gi({ to: "closed", closeReason: "completed", evidence: { pr: "55" } }), { pr: { ok: true, value: { ...merged.value, body: "Does not close #10" } } }).code,
      "pr-does-not-close-issue",
    );
    assert.equal(
      gateClose(gi({ to: "closed", closeReason: "completed", evidence: { pr: "55" } }), { pr: { ok: true, value: { ...merged.value, body: "Closes: #10" } } }).ok,
      true,
    );
    assert.equal(
      gateClose(gi({ to: "closed", closeReason: "completed", evidence: { pr: "55" } }), { pr: { ok: true, value: { ...merged.value, state: "OPEN" } } }).code,
      "pr-not-merged",
    );
    assert.equal(gateClose(gi({ to: "closed", closeReason: "not planned" }), {}).code, "evidence-required:superseded-by");
    assert.equal(gateClose(gi({ to: "closed", closeReason: "not planned", evidence: { "superseded-by": "#99" } }), {}).ok, true);
    assert.equal(gateClose(gi({ to: "closed", closeReason: "weird" }), {}).code, "close-reason-not-allowed");
  });

  test("unimplemented gates refuse gate-unimplemented", () => {
    assert.deepEqual(evaluateGate("not-yet-implemented", gi(), {}), { ok: false, code: "gate-unimplemented" });
    assert.equal(evaluateGate("none", gi(), {}).ok, true);
  });
});

// ---------------------------------------------------------------------------
// Seam spine with injected deps
// ---------------------------------------------------------------------------

/** One board with issue #10 seeded under `labels`; every seam case below reads the board back. */
function boardWith(
  labels: string[],
  opts: { state?: "OPEN" | "CLOSED"; body?: string; url?: string; journalExpired?: boolean } = {},
): Board {
  const b = inMemoryBoard();
  b.seedIssue({ number: 10, labels, ...opts });
  return b;
}

describe("seam spine (INV-3..6)", () => {
  test("legal ungated transition writes ONE edit, verifies and journals kind=transition", async () => {
    const b = boardWith(["ready-for-agent", "enhancement"]);
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.deepEqual(res, {
      ok: true, issue: 10, from: "ready-for-agent", to: "in-progress",
      observed: { state: "OPEN", labels: ["enhancement", "in-progress"] },
    });
    // ADR-0047: exactly one gh write.
    assert.deepEqual(b.writes, [{ kind: "edit", issue: 10, remove: ["ready-for-agent"], add: ["in-progress"] }]);
    assert.equal(b.journal(10).length, 1);
    assert.equal(b.journal(10)[0].kind, "transition");
    assert.equal(b.journal(10)[0].result, "ok");
    assert.equal(b.journal(10)[0].source, "cli");
    assert.deepEqual(b.issue(10).labels.sort(), ["enhancement", "in-progress"]);
  });

  test("an illegal transition is refused with no write", async () => {
    const b = boardWith(["needs-triage"]);
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "illegal-transition", written: false });
    assert.deepEqual(b.issue(10).labels, ["needs-triage"]);
    assert.equal(b.journal(10)[0].result, "refused:illegal-transition");
    assert.equal(b.journal(10)[0].written, false);
  });

  for (const hold of ["ready-for-human", "parked", "hitl-grill", "needs-info"]) {
    test(`human-hold exit from ${hold} is refused with no write (INV-3)`, async () => {
      const b = boardWith([hold]);
      const res = await advance({ issue: 10, to: "ready-for-agent", reason: "scoped", rationale: "x" }, b.deps);
      assert.equal(res.ok, false);
      assert.equal("code" in res ? res.code : null, "human-hold-exit");
      assert.deepEqual(b.issue(10).labels, [hold]);
      assert.equal(b.issue(10).state, "OPEN");
      assert.equal(b.journal(10)[0].kind, "refused");
      assert.equal(b.journal(10)[0].result, "refused:human-hold-exit");
    });
  }

  // #5318 INV-5: the optional --from compare-and-set refuses BEFORE any write.
  test("--from mismatch (live qa-passed, caller premise in-progress) is refused from-mismatch with no write", async () => {
    const b = boardWith(["qa-passed"]);
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "from-mismatch", written: false });
    assert.deepEqual(b.issue(10).labels, ["qa-passed"]);
    assert.equal(b.journal(10)[0].kind, "refused");
    assert.equal(b.journal(10)[0].result, "refused:from-mismatch");
  });

  test("--from refuses a double-state set and a state-less issue", async () => {
    for (const labels of [["in-progress", "needs-qa"], [] as string[]]) {
      const b = boardWith(labels);
      const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
      assert.equal(res.ok, false);
      assert.equal("code" in res ? res.code : null, "from-mismatch");
      assert.deepEqual(b.issue(10).labels, labels);
    }
  });

  test("--from matching the live single state proceeds exactly like the unconditional advance", async () => {
    const b = boardWith(["in-progress"]);
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.equal(res.ok, true);
    assert.deepEqual(b.issue(10).labels, ["ready-for-agent"]);
  });

  test("blocked -> needs-qa is a legal reconcile edge gated on an open PR (#5318 INV-10)", async () => {
    const b = boardWith(["blocked"]);
    const noPr = await advance({ issue: 10, to: "needs-qa", from: "blocked" }, b.deps);
    assert.equal(noPr.ok, false, "without pr evidence the pr-open gate refuses");
    assert.notEqual("code" in noPr ? noPr.code : null, "illegal-transition");
  });

  test("a failed re-read refuses fetch-failed and never writes (INV-4)", async () => {
    const b = boardWith(["ready-for-agent"]);
    b.faults.add("view");
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.equal("code" in res ? res.code : null, "fetch-failed");
    assert.deepEqual(b.issue(10).labels, ["ready-for-agent"]);
  });

  test("a failed gh write yields write-failed:<code>, written=false", async () => {
    const b = boardWith(["ready-for-agent"]);
    b.faults.add("edit");
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "write-failed:gh-failed", written: false });
    assert.equal(b.journal(10)[0].result, "write-failed:gh-failed");
  });

  test("a write GitHub does not reflect yields write-unverified", async () => {
    const b = boardWith(["ready-for-agent"]);
    b.faults.add("edit-unreflected");
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.equal("code" in res ? res.code : null, "write-unverified");
    assert.equal("written" in res ? res.written : null, true);
    assert.equal(b.journal(10)[0].result, "write-unverified");
  });

  test("a gated transition's fetch failure is a refusal with no write", async () => {
    const b = boardWith(["in-progress"]);
    const e = await advance({ issue: 10, to: "needs-qa", evidence: { pr: "55" } }, b.deps);
    assert.equal("code" in e ? e.code : null, "fetch-failed");
    assert.deepEqual(b.issue(10).labels, ["in-progress"]);
  });

  test("pr-open passes with a matching open PR", async () => {
    const b = boardWith(["in-progress"]);
    b.seedPr({ number: 55, state: "OPEN", body: "Closes #10" });
    const res = await advance({ issue: 10, to: "needs-qa", evidence: { pr: "55" } }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.journal(10)[0].kind, "transition");
    assert.deepEqual(b.journal(10)[0].evidence, { pr: "55" });
  });

  test("dispatch with needs-design-concept and no artifact is refused in enforce", async () => {
    const b = boardWith(["ready-for-agent", "needs-design-concept"]);
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.equal("code" in res ? res.code : null, "design-concept-missing");
  });

  test("closing uses ONE close call, verifies CLOSED, and starts journal retention", async () => {
    const b = boardWith(["in-progress"]);
    b.seedPr({ number: 55, state: "MERGED", body: "Closes #10" });
    const res = await advance({ issue: 10, to: "closed", evidence: { pr: "55" } }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.issue(10).state, "CLOSED");
    assert.equal(b.issue(10).closeReason, "completed");
    // ADR-0047: one close write and no label edit.
    assert.deepEqual(b.writes, [{ kind: "close", issue: 10, reason: "completed" }]);
    assert.equal(b.journalExpired(10), true);
  });

  test("a closed issue is refused; an unknown target is a usage refusal", async () => {
    const b = boardWith(["in-progress"], { state: "CLOSED" });
    const res = await advance({ issue: 10, to: "needs-qa" }, b.deps);
    assert.equal("code" in res ? res.code : null, "issue-closed");
    const bad = await advance({ issue: 10, to: "nope" }, b.deps);
    assert.equal("code" in bad ? bad.code : null, "unknown-target-state");
  });

  test("two state labels are invalid: the move is refused state-ambiguous with no write", async () => {
    const b = boardWith(["needs-qa", "in-progress"]);
    const e = await advance({ issue: 10, to: "needs-dev-resume" }, b.deps);
    assert.equal("code" in e ? e.code : null, "state-ambiguous");
    assert.deepEqual(b.issue(10).labels, ["needs-qa", "in-progress"]);
  });

  test("a judgment transition needs reason + rationale in enforce", async () => {
    const b = boardWith(["needs-triage"]);
    const bad = await advance({ issue: 10, to: "needs-research" }, b.deps);
    assert.equal("code" in bad ? bad.code : null, "reason-required");
    const ok = await advance({ issue: 10, to: "needs-research", reason: "unknown-root-cause", rationale: "cause unclear" }, b.deps);
    assert.equal(ok.ok, true);
  });
});

describe("claim / release (INV-11)", () => {
  test("claim journals claim-opened and changes no label; a held claim is reported", async () => {
    const b = boardWith(["in-progress"]);
    const res = await openClaim({ issue: 10, dispatchId: "d1", class: "dev_orch", run: "r1" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.journal(10)[0].kind, "claim-opened");
    assert.deepEqual(b.issue(10).labels, ["in-progress"]);
    assert.equal(b.claim(10)?.dispatchId, "d1");

    const second = await openClaim({ issue: 10, dispatchId: "d2", class: "dev_orch", run: "r1" }, b.deps);
    assert.equal(second.ok, false);
    assert.equal("code" in second ? second.code : null, "claim-held");
    assert.equal("existing" in second ? second.existing?.dispatchId : null, "d1");
    assert.equal(b.claim(10)?.dispatchId, "d1");
    assert.equal(b.journal(10).length, 1);
  });

  test("release journals claim-closed with the prior dispatch", async () => {
    const b = boardWith(["in-progress"]);
    b.seedClaim(10, { dispatchId: "d1", class: "dev_orch", run: "r1", artifactHash: null, openedAt: 1 });
    const res = await releaseClaim(10, "d1", b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.claim(10), null);
    assert.equal(b.journal(10)[0].kind, "claim-closed");
    assert.deepEqual(b.journal(10)[0].evidence, { dispatch: "d1", class: "dev_orch" });
  });
});

describe("QA round-1 fixes (#5310)", () => {
  test("close reason 'not-planned' (artifact spelling) is normalised and gated like 'not planned'", async () => {
    const b = boardWith(["in-progress"]);
    const refused = await advance({ issue: 10, to: "closed", closeReason: "not-planned" }, b.deps);
    assert.equal("code" in refused ? refused.code : null, "evidence-required:superseded-by");
    const ok = await advance({ issue: 10, to: "closed", closeReason: "not-planned", evidence: { "superseded-by": "#99" } }, b.deps);
    assert.equal(ok.ok, true);
    assert.equal(b.issue(10).closeReason, "not planned");
  });

  test("sibling: an unknown close reason is still refused and 'completed' still needs a merged PR", async () => {
    const b = boardWith(["in-progress"]);
    const weird = await advance({ issue: 10, to: "closed", closeReason: "weird" }, b.deps);
    assert.equal("code" in weird ? weird.code : null, "close-reason-not-allowed");
    const noPr = await advance({ issue: 10, to: "closed", closeReason: "Completed" }, b.deps);
    assert.equal("code" in noPr ? noPr.code : null, "evidence-required:pr");
  });

  test("release forwards --dispatch ownership and surfaces an owner mismatch", async () => {
    const b = boardWith(["in-progress"]);
    b.seedClaim(10, { dispatchId: "mine", class: "dev_orch", run: "r1", artifactHash: null, openedAt: 1 });
    assert.deepEqual(await releaseClaim(10, "other", b.deps, "cli"), { ok: false, code: "claim-owner-mismatch" });
    assert.equal(b.claim(10)?.dispatchId, "mine");
    assert.equal(b.journal(10).length, 0);
    assert.equal((await releaseClaim(10, "mine", b.deps, "cli")).ok, true);
    assert.equal(b.claim(10), null);
  });
});

describe("operator ruling round 4 (#5310): label-less issues", () => {
  test("enforce: a label-less issue moving to needs-triage passes the gate and writes", async () => {
    const b = boardWith(["enhancement"]);
    const res = await advance({ issue: 10, to: "needs-triage" }, b.deps);
    assert.deepEqual(res, {
      ok: true, issue: 10, from: null, to: "needs-triage",
      observed: { state: "OPEN", labels: ["enhancement", "needs-triage"] },
    });
    assert.deepEqual(b.writes, [{ kind: "edit", issue: 10, remove: [], add: ["needs-triage"] }]);
    assert.equal(b.journal(10)[0].kind, "transition");
    assert.equal(b.journal(10)[0].result, "ok");
  });

  test("enforce: a label-less issue moving anywhere else is refused state-missing with no write", async () => {
    const b = boardWith(["enhancement"]);
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "state-missing", written: false });
    assert.deepEqual(b.issue(10).labels, ["enhancement"]);
    assert.equal(b.journal(10)[0].result, "refused:state-missing");
  });

  test("enforce: more than one state label is refused state-ambiguous, even toward needs-triage", async () => {
    const b = boardWith(["needs-qa", "in-progress"]);
    const res = await advance({ issue: 10, to: "needs-triage" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "state-ambiguous", written: false });
    assert.deepEqual(b.issue(10).labels, ["needs-qa", "in-progress"]);
  });

});

// ---------------------------------------------------------------------------
// operatorAdvance / operatorReopen (ADR-0047 Decision 3, issue #5313)
// ---------------------------------------------------------------------------

describe("operatorAdvance — the operator-route entry point (#5313 INV-2..4, INV-8)", () => {
  test("exits a human-hold state while advance() still refuses it", async () => {
    const b = boardWith(["parked", "enhancement"]);
    const refused = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal(refused.ok, false);
    assert.equal((refused as any).code, "human-hold-exit");

    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal(res.ok, true);
    assert.deepEqual(b.issue(10).labels.sort(), ["enhancement", "ready-for-agent"]);
    const last = b.journal(10).at(-1)!;
    assert.equal(last.kind, "transition");
    assert.equal(last.source, "operator-route");
    assert.equal(last.actor, "board:promote");
    assert.equal(last.from, "parked");
    // The sanctioned exit is never indexed as an unsanctioned hold exit.
    assert.equal(b.holdExitIndex.length, 0);
  });

  test("agent-owned targets are illegal from the board, journaled as refused operator-route", async () => {
    const b = boardWith(["needs-triage"]);
    for (const to of ["in-progress", "qa-passed", "parked"]) {
      const res = await operatorAdvance({ issue: 10, to, actor: "board:relabel" }, b.deps);
      assert.equal(res.ok, false, to);
      assert.equal((res as any).code, "illegal-transition", to);
    }
    assert.deepEqual(b.issue(10).labels, ["needs-triage"]);
    assert.ok(b.journal(10).every((e) => e.kind === "refused" && e.source === "operator-route"));
  });

  test("repairs state-missing and state-ambiguous in ONE edit; journal from is comma-joined / null", async () => {
    const none = boardWith(["enhancement"]);
    const r0 = await operatorAdvance({ issue: 10, to: "needs-triage", actor: "board:relabel" }, none.deps);
    assert.equal(r0.ok, true);
    assert.deepEqual(none.writes, [{ kind: "edit", issue: 10, remove: [], add: ["needs-triage"] }]);
    assert.equal(none.journal(10)[0].from, null);

    const many = boardWith(["needs-triage", "in-progress", "bug"]);
    const r2 = await operatorAdvance({ issue: 10, to: "blocked", actor: "board:relabel" }, many.deps);
    assert.equal(r2.ok, true);
    assert.equal(many.writes.length, 1);
    assert.deepEqual(many.writes[0], { kind: "edit", issue: 10, remove: ["needs-triage", "in-progress"], add: ["blocked"] });
    assert.equal(many.journal(10)[0].from, "needs-triage,in-progress");
    assert.deepEqual(many.issue(10).labels.sort(), ["blocked", "bug"]);
  });

  test("closing an already-closed issue is idempotent ok: no write, no journal, no expire", async () => {
    const b = boardWith(["hitl-grill"], { state: "CLOSED" });
    const res = await operatorAdvance({ issue: 10, to: "closed", actor: "board:close" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.issue(10).closeReason, null);
    assert.equal(b.journal(10).length, 0);
    assert.equal(b.journalExpired(10), false);
  });

  test("close performs no label write and retains labels; a closed issue is refused", async () => {
    const b = boardWith(["hitl-grill"]);
    const res = await operatorAdvance({ issue: 10, to: "closed", closeReason: "not-planned", actor: "board:close" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.issue(10).closeReason, "not planned");
    assert.deepEqual(b.issue(10).labels, ["hitl-grill"]);
    assert.deepEqual(res.ok && res.observed, { state: "CLOSED", labels: ["hitl-grill"] });
    assert.equal(b.journalExpired(10), true);

    const again = await operatorAdvance({ issue: 10, to: "needs-triage", actor: "board:relabel" }, b.deps);
    assert.equal((again as any).code, "issue-closed");
  });

  describe("un-park posts the cap reset on the issue (#5437)", () => {
    const MARKER = /^Hydra-Cap-Reset: by=board:promote ts=\S+$/;

    test("removing parked posts exactly one issue marker and journals capReset=posted", async () => {
      const b = boardWith(["parked"]);
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.equal(b.comments(10).length, 1);
      assert.match(b.comments(10)[0].body, MARKER);
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, "posted");
    });

    test("leaving ready-for-human posts exactly one marker; leaving to closed posts none (#5661)", async () => {
      const b = boardWith(["ready-for-human"]);
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.equal(b.comments(10).length, 1);
      assert.match(b.comments(10)[0].body, MARKER);
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, "posted");

      const c = boardWith(["ready-for-human"]);
      const closedRes = await operatorAdvance({ issue: 10, to: "closed", actor: "board:close" }, c.deps);
      assert.equal(closedRes.ok, true);
      assert.equal(c.comments(10).length, 0);
    });

    test("leaving hitl-grill posts no marker (#5661 INV-5)", async () => {
      const b = boardWith(["hitl-grill"]);
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.equal(b.comments(10).length, 0);
    });

    test("a failed post leaves the transition ok and journals capReset=failed:<code>", async () => {
      const b = boardWith(["parked"]);
      b.faults.add("comment");
      const res = await operatorAdvance({ issue: 10, to: "needs-triage", actor: "board:relabel" }, b.deps);
      assert.equal(res.ok, true);
      assert.deepEqual(b.issue(10).labels, ["needs-triage"]);
      assert.equal(b.journal(10).at(-1)!.kind, "transition");
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, "failed:comment-failed:gh-failed");
    });

    test("a failed post on a ready-for-human exit leaves the transition ok and journals capReset=failed:<code> (#5661 INV-2)", async () => {
      const b = boardWith(["ready-for-human"]);
      b.faults.add("comment");
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.deepEqual(b.writes.map((w) => w.kind), ["comment", "edit"]);
      assert.deepEqual(b.issue(10).labels, ["ready-for-agent"]);
      assert.equal(b.journal(10).at(-1)!.kind, "transition");
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, "failed:comment-failed:gh-failed");
    });

    test("the marker posts BEFORE the label write, so no claimable window sees the old reset point", async () => {
      const b = boardWith(["parked"]);
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.deepEqual(b.writes.map((w) => w.kind), ["comment", "edit"]);
    });

    test("a refused label write after the marker journals capReset on the refusal (INV-4)", async () => {
      const b = boardWith(["parked"]);
      b.faults.add("edit");
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, false);
      assert.equal(b.comments(10).length, 1);
      const last = b.journal(10).at(-1)!;
      assert.equal(last.kind, "refused");
      assert.equal(last.evidence.capReset, "posted");
    });

    test("a refused write with no park removal journals no capReset (sibling shape)", async () => {
      const b = boardWith(["hitl-grill"]);
      b.faults.add("edit");
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, false);
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, undefined);
    });

    test("a non-park transition keeps its single write and posts no marker (sibling shape)", async () => {
      const b = boardWith(["hitl-grill"]);
      await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.deepEqual(b.writes.map((w) => w.kind), ["edit"]);
    });

    test("no marker when parked was not present or the destination is closed", async () => {
      const b = boardWith(["hitl-grill"]);
      const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
      assert.equal(res.ok, true);
      assert.equal(b.comments(10).length, 0);
      assert.equal(b.journal(10).at(-1)!.evidence.capReset, undefined);

      const c = boardWith(["parked"]);
      const closedRes = await operatorAdvance({ issue: 10, to: "closed", actor: "board:close" }, c.deps);
      assert.equal(closedRes.ok, true);
      assert.equal(c.comments(10).length, 0);
    });
  });

  test("a failed re-read refuses fetch-failed with no write", async () => {
    const b = boardWith(["parked"]);
    b.faults.add("view");
    const res = await operatorAdvance({ issue: 10, to: "needs-triage", actor: "board:relabel" }, b.deps);
    assert.equal((res as any).code, "fetch-failed");
    assert.deepEqual(b.issue(10).labels, ["parked"]);
  });
});

describe("operatorReopen (#5313 INV-8)", () => {
  test("reopens, PERSISTS the journal, then journals from closed with source operator-route", async () => {
    const b = boardWith(["needs-triage"], { state: "CLOSED", journalExpired: true });
    const res = await operatorReopen({ issue: 10, actor: "board:reopen" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.issue(10).state, "OPEN");
    assert.equal(b.journalExpired(10), false);
    assert.equal(b.journal(10)[0].from, "closed");
    assert.equal(b.journal(10)[0].to, "needs-triage");
    assert.equal(b.journal(10)[0].source, "operator-route");
  });

  test("reopening an already-OPEN issue is idempotent ok with the observed state: no write, persist or journal", async () => {
    const b = boardWith(["needs-triage"], { journalExpired: true });
    const res = await operatorReopen({ issue: 10, actor: "board:reopen" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal((res as any).observed.state, "OPEN");
    assert.equal(b.journalExpired(10), true);
    assert.equal(b.journal(10).length, 0);
  });

  test("a reopen the re-read does not confirm is write-unverified", async () => {
    const b = boardWith(["needs-triage"], { state: "CLOSED" });
    // Override: the board's reopen always reflects; a write GitHub acknowledges but does not apply has no fault toggle.
    b.deps.reopen = async () => ({ ok: true });
    const res = await operatorReopen({ issue: 10, actor: "board:reopen" }, b.deps);
    assert.equal((res as any).code, "write-unverified");
  });
});

describe("a refused-but-written CLI human-hold exit (#5313)", () => {
  test("a refused+written (write-unverified) exit from a hold state is indexed via the single append point", async () => {
    const b = boardWith([]);
    const unverifiedExit: LifecycleJournalEntry = {
      v: 1, ts: 5, kind: "refused", from: "parked", to: "ready-for-agent", source: "cli",
      actor: "cli", evidence: {}, reason: null, rationale: null, result: "write-unverified", written: true,
    };
    assert.equal(isUnsanctionedHoldExit(unverifiedExit), true);
    await journalEntry(b.deps, 10, unverifiedExit);
    assert.equal(b.holdExitIndex.length, 1);
    assert.equal(b.holdExitIndex[0].entry, unverifiedExit);
  });

  test("sibling: advance() from a hold state is refused human-hold-exit with written:false, and is NOT indexed", async () => {
    const b = boardWith(["parked", "enhancement"]);
    const res = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal(res.ok, false);
    assert.equal(b.journal(10).at(-1)!.written, false);
    assert.equal(b.holdExitIndex.length, 0);
  });

  test("sibling: a refused entry that wrote nothing, or left a non-hold state, is not an unsanctioned exit", () => {
    const e = { kind: "refused" as const, written: false, source: "cli" as const, from: "parked", to: "ready-for-agent" };
    assert.equal(isUnsanctionedHoldExit(e), false);
    assert.equal(isUnsanctionedHoldExit({ ...e, written: true, from: "needs-triage" }), false);
    assert.equal(isUnsanctionedHoldExit({ ...e, written: true, source: "operator-route" as const }), false);
  });
});

describe("journalEntry — the single append point indexes unsanctioned hold exits (#5313 INV-10)", () => {
  const base: LifecycleJournalEntry = {
    v: 1, ts: 5, kind: "external", from: "ready-for-human", to: "ready-for-agent", source: "external",
    actor: "x", evidence: {}, reason: null, rationale: null, result: "ok", written: true,
  };

  test("an external hold exit is appended AND indexed; operator-route and refused rows are not", async () => {
    const b = boardWith([]);
    await journalEntry(b.deps, 10, base);
    await journalEntry(b.deps, 10, { ...base, source: "operator-route", kind: "transition" });
    await journalEntry(b.deps, 10, { ...base, kind: "refused", written: false });
    await journalEntry(b.deps, 10, { ...base, from: "needs-triage" });
    assert.equal(b.journal(10).length, 4);
    assert.equal(b.holdExitIndex.length, 1);
    assert.equal(b.holdExitIndex[0].issue, 10);
  });
});

describe("journalEntry — cap events need no selector; the hold-exit selector is the only opt-in (#5324)", () => {
  const base: LifecycleJournalEntry = {
    v: 1, ts: 5, kind: "transition", from: "in-progress", to: "parked", source: "cli",
    actor: "x", evidence: { pr: "42" }, reason: "cap:qa-stall", rationale: null, result: "ok", written: true,
  };

  test("claim-opened, a cap park and a cap refusal append with a hold-exit-only selector (indexing is the seam's job)", async () => {
    const b = boardWith([]);
    const selectors: unknown[] = [];
    // Override: the board records only the hold-exit rows, not the selector object the seam passed.
    b.deps.journal.append = async (_r, _i, _e, idx) => { selectors.push(idx); return { ok: true }; };
    await journalEntry(b.deps, 10, { ...base, kind: "claim-opened", to: null, reason: null });
    await journalEntry(b.deps, 10, base);
    await journalEntry(b.deps, 10, { ...base, kind: "refused", written: false, result: "refused:fetch-failed" });
    assert.equal(selectors.length, 3);
    for (const sel of selectors) assert.deepEqual(Object.keys(sel as object), ["holdExit"]);
  });

  test("sibling: the hold-exit selector is still set for an unsanctioned hold exit", async () => {
    const b = boardWith([]);
    await journalEntry(b.deps, 10, { ...base, kind: "external", from: "ready-for-human", to: "ready-for-agent", source: "external", reason: null });
    assert.equal(b.holdExitIndex.length, 1);
  });
});

// Research-exit gate (ADR-0047 D4, issue #5320)
// ---------------------------------------------------------------------------

const TRAILER = (n: number, next: string) => `findings\n\nHydra-Research: issue=${n} next=${next}`;
const SCOPED_BODY = "## Files in scope\n\n- `src/a.ts`\n";

function cmt(over: Partial<CommentRecord> = {}): CommentRecord {
  return { id: 77, repo: "o/r", issue: 10, createdAtMs: 2000, body: TRAILER(10, "needs-triage"), ...over };
}

function ri(over: Partial<GateInput> = {}): GateInput {
  return {
    issue: 10,
    repo: "o/r",
    from: "needs-research",
    to: "needs-triage",
    flags: [],
    evidence: { comment: "https://github.com/o/r/issues/10#issuecomment-77" },
    reason: "needs-retriage",
    rationale: "settled the unknown",
    ...over,
  };
}

function rr(comment: CommentRecord | null = cmt(), entry: number | null = 1000): GateRecords {
  return {
    comment: comment ? { ok: true, value: comment } : { ok: false },
    stateEntry: { ok: true, value: { enteredAtMs: entry } },
  };
}

describe("research-exit gate", () => {
  test("every needs-research exit row uses the research-exit gate and no other row does", () => {
    const research = TRANSITIONS.filter((t) => t.from === "needs-research");
    assert.deepEqual(research.map((t) => t.to).sort(), ["hitl-grill", "needs-info", "needs-tickets", "needs-triage", "ready-for-agent"]);
    assert.ok(research.every((t) => t.gate === "research-exit"));
    assert.ok(TRANSITIONS.filter((t) => t.from !== "needs-research").every((t) => t.gate !== "research-exit"));
    assert.equal(findTransition("needs-research", "needs-triage")?.gate, "research-exit");
  });

  test("trailer parser: ok, missing, malformed, ambiguous, trailing whitespace", () => {
    assert.deepEqual(parseResearchTrailer(TRAILER(10, "needs-triage")), { kind: "ok", issue: 10, next: "needs-triage" });
    assert.deepEqual(parseResearchTrailer("Hydra-Research: issue=10 next=hitl-grill  \r\n"), { kind: "ok", issue: 10, next: "hitl-grill" });
    assert.equal(parseResearchTrailer("no trailer here").kind, "missing");
    assert.equal(parseResearchTrailer("mention Hydra-Research: issue=10 next=needs-triage inline").kind, "missing");
    assert.equal(parseResearchTrailer("Hydra-Research: issue=ten next=x").kind, "malformed");
    assert.equal(parseResearchTrailer("Hydra-Research: issue=10").kind, "malformed");
    assert.equal(parseResearchTrailer("Hydra-Research: issue=10 next=needs-triage extra").kind, "malformed");
    assert.equal(parseResearchTrailer(`${TRAILER(10, "needs-triage")}\nHydra-Research: issue=10 next=needs-triage`).kind, "ambiguous");
  });

  test("comment evidence accepts a comment URL or bare id only", () => {
    assert.equal(parseCommentEvidence({ comment: "https://github.com/o/r/issues/10#issuecomment-77" }), 77);
    assert.equal(parseCommentEvidence({ comment: "77" }), 77);
    assert.equal(parseCommentEvidence({ comment: "https://github.com/o/r/issues/10" }), null);
    assert.equal(parseCommentEvidence({ comment: "0" }), null);
    assert.equal(parseCommentEvidence({}), null);
  });

  test("judgment codes win over trailer codes", () => {
    assert.equal(gateResearchExit(ri({ reason: undefined }), rr()).code, "reason-required");
    assert.equal(gateResearchExit(ri({ reason: "bogus" }), rr()).code, "reason-not-allowed");
    assert.equal(gateResearchExit(ri({ rationale: " " }), rr()).code, "rationale-required");
    assert.equal(gateResearchExit(ri({ rationale: " ", evidence: {} }), {}).code, "rationale-required");
  });

  test("refusal ladder", () => {
    assert.equal(gateResearchExit(ri({ evidence: {} }), rr()).code, "evidence-required:comment");
    assert.equal(gateResearchExit(ri(), {}).code, "fetch-failed");
    assert.equal(gateResearchExit(ri(), rr(null)).code, "fetch-failed");
    assert.equal(gateResearchExit(ri(), { comment: rr().comment, stateEntry: { ok: false } }).code, "fetch-failed");
    assert.equal(gateResearchExit(ri(), rr(cmt({ repo: "x/y" }))).code, "record-binding-mismatch");
    assert.equal(gateResearchExit(ri(), rr(cmt({ issue: 11 }))).code, "record-binding-mismatch");
    assert.equal(gateResearchExit(ri({ repo: undefined }), rr()).code, "record-binding-mismatch");
    assert.equal(gateResearchExit(ri(), rr(cmt({ body: TRAILER(11, "needs-triage") }))).code, "record-binding-mismatch");
    assert.equal(gateResearchExit(ri(), rr(cmt({ body: "findings only" }))).code, "research-trailer-missing");
    assert.equal(gateResearchExit(ri(), rr(cmt({ body: "Hydra-Research: bad" }))).code, "research-trailer-malformed");
    assert.equal(gateResearchExit(ri(), rr(cmt({ body: `${TRAILER(10, "needs-triage")}\n${TRAILER(10, "needs-triage")}` }))).code, "research-trailer-ambiguous");
    assert.equal(gateResearchExit(ri(), rr(cmt({ body: TRAILER(10, "hitl-grill") }))).code, "research-trailer-next-mismatch");
    assert.equal(gateResearchExit(ri(), rr(cmt(), null)).code, "state-entry-unknown");
    assert.equal(gateResearchExit(ri(), rr(cmt({ createdAtMs: 1000 }), 1000)).code, "research-trailer-stale");
    assert.equal(gateResearchExit(ri(), rr(cmt({ createdAtMs: 999 }), 1000)).code, "research-trailer-stale");
    assert.equal(gateResearchExit(ri(), rr()).ok, true);
  });

  test("scope section is required only for -> ready-for-agent", () => {
    const rfa = ri({ to: "ready-for-agent", reason: "research-complete" });
    const rec = rr(cmt({ body: TRAILER(10, "ready-for-agent") }));
    assert.equal(gateResearchExit({ ...rfa, body: "no scope" }, rec).code, "scope-section-missing");
    assert.equal(gateResearchExit(rfa, rec).code, "scope-section-missing");
    assert.equal(gateResearchExit({ ...rfa, body: SCOPED_BODY }, rec).ok, true);
    assert.equal(gateResearchExit({ ...ri(), body: "no scope" }, rr()).ok, true);
  });

  test("recordsNeeded requests the comment + entry records only for research-exit", () => {
    assert.deepEqual(recordsNeeded("research-exit"), { designConcept: false, pr: false, comment: true, stateEntry: true, qaLive: false, claim: false, blockers: false });
    for (const g of ["none", "judgment", "adr5", "dispatch", "pr-open", "close", "not-yet-implemented"] as const) {
      const n = recordsNeeded(g);
      assert.equal(n.comment || n.stateEntry, false, g);
    }
    assert.equal(evaluateGate("research-exit", ri(), rr()).ok, true);
  });

  const EV = { comment: "https://github.com/o/r/issues/10#issuecomment-77" };
  const ADV = { issue: 10, to: "needs-triage", evidence: EV, reason: "needs-retriage", rationale: "r" };

  /** A needs-research issue #10 with the trailer comment and entry clock seeded; omit either to leave it unseeded (fetch fails closed). */
  function researchBoard(o: { comment?: CommentRecord; entry?: number; entryFails?: boolean; body?: string } = {}): Board {
    const b = inMemoryBoard();
    b.seedIssue({
      number: 10,
      labels: ["needs-research"],
      body: o.body,
      timeline: typeof o.entry === "number" ? [{ event: "labeled", label: "needs-research", tsMs: o.entry }] : [],
    });
    if (o.comment) b.seedComment(10, { id: o.comment.id, body: o.comment.body, createdAtMs: o.comment.createdAtMs });
    if (o.entryFails) b.faults.add("timeline");
    return b;
  }

  test("seam enforce: a missing trailer is refused with no write", async () => {
    const b = researchBoard({ comment: cmt({ body: "no trailer" }), entry: 1000 });
    const res = await advance(ADV, b.deps);
    assert.equal("code" in res ? res.code : null, "research-trailer-missing");
    assert.deepEqual(b.issue(10).labels, ["needs-research"]);
    assert.equal(b.journal(10)[0].result, "refused:research-trailer-missing");
    assert.equal(b.journal(10)[0].written, false);
  });

  test("seam: a stale trailer is refused with no write", async () => {
    const b = researchBoard({ comment: cmt({ createdAtMs: 500 }), entry: 1000 });
    const res = await advance(ADV, b.deps);
    assert.equal("code" in res ? res.code : null, "research-trailer-stale");
    assert.deepEqual(b.issue(10).labels, ["needs-research"]);
    assert.equal(b.journal(10)[0].result, "refused:research-trailer-stale");
    assert.equal(b.journal(10)[0].written, false);
  });

  test("seam enforce: happy path journals a transition carrying the comment evidence", async () => {
    const b = researchBoard({ comment: cmt(), entry: 1000 });
    const res = await advance(ADV, b.deps);
    assert.equal(res.ok, true);
    assert.equal(b.journal(10)[0].kind, "transition");
    assert.deepEqual(b.journal(10)[0].evidence, EV);
    assert.deepEqual(b.issue(10).labels, ["needs-triage"]);
  });

  test("seam enforce: fetch failures fail closed", async () => {
    const noComment = researchBoard({ entry: 1000 });
    const r0 = await advance(ADV, noComment.deps);
    assert.equal("code" in r0 ? r0.code : null, "fetch-failed");
    assert.deepEqual(noComment.issue(10).labels, ["needs-research"]);
    const noEntry = researchBoard({ comment: cmt(), entryFails: true });
    const res = await advance(ADV, noEntry.deps);
    assert.equal("code" in res ? res.code : null, "fetch-failed");
    assert.deepEqual(noEntry.issue(10).labels, ["needs-research"]);
  });

  test("seam enforce: -> ready-for-agent reads scope from the re-read body", async () => {
    const adv = { ...ADV, to: "ready-for-agent", reason: "research-complete" };
    const rec = cmt({ body: TRAILER(10, "ready-for-agent") });
    const bare = researchBoard({ comment: rec, entry: 1000, body: "none" });
    const r1 = await advance(adv, bare.deps);
    assert.equal("code" in r1 ? r1.code : null, "scope-section-missing");
    const scoped = researchBoard({ comment: rec, entry: 1000, body: SCOPED_BODY });
    assert.equal((await advance(adv, scoped.deps)).ok, true);
  });
});

// Reconcile-edge gates (issue #5459)
// ---------------------------------------------------------------------------

const BLOCKED_BODY = "Blocked by #100 and #101\n\n## Files in scope\n\n- `src/a.ts`\n";

function ub(over: Partial<GateInput> = {}): GateInput {
  return { issue: 10, from: "blocked", to: "ready-for-agent", flags: [], evidence: {}, body: BLOCKED_BODY, ...over };
}
const blk = (...states: Array<[number, "open" | "closed" | "merged" | "unknown"]>): GateRecords => ({
  blockers: { ok: true, value: states.map(([number, state]) => ({ number, state })) },
});
const clm = (held: string | null): GateRecords => ({ claim: { ok: true, value: { held: held === null ? null : { dispatchId: held } } } });

describe("unblocked gate (#5459 INV-4)", () => {
  const cleared = blk([100, "closed"], [101, "merged"]);
  test("passes when every clearance ref is closed/merged and the body is scoped", () => {
    assert.equal(gateUnblocked(ub(), cleared).ok, true);
  });
  test("refusal codes in predicate order", () => {
    assert.equal(gateUnblocked(ub({ body: undefined }), cleared).code, "fetch-failed");
    assert.equal(gateUnblocked(ub({ body: "Blocked by #5 and o/r#6\n## Files in scope\n- `a`\n" }), cleared).code, "blocker-cross-repo");
    assert.equal(gateUnblocked(ub({ body: "waiting for a calendar date" }), cleared).code, "blocker-refs-missing");
    assert.equal(gateUnblocked(ub(), {}).code, "fetch-failed");
    assert.equal(gateUnblocked(ub(), { blockers: { ok: false } }).code, "fetch-failed");
    assert.equal(gateUnblocked(ub(), blk([100, "closed"])).code, "record-binding-mismatch");
    assert.equal(gateUnblocked(ub(), blk([100, "closed"], [101, "unknown"])).code, "fetch-failed");
    assert.equal(gateUnblocked(ub(), blk([100, "closed"], [101, "open"])).code, "blockers-open");
    assert.equal(gateUnblocked(ub({ body: "Blocked by #100 and #101" }), cleared).code, "scope-section-missing");
  });
});

describe("claim-released gate (#5459 INV-5)", () => {
  const ip = (over: Partial<GateInput> = {}) => gi({ to: "ready-for-agent", ...over });
  test("no held claim passes; a held claim refuses unless the caller owns it", () => {
    assert.equal(gateClaimReleased(ip(), clm(null)).ok, true);
    assert.equal(gateClaimReleased(ip(), clm("d-1")).code, "claim-held");
    assert.equal(gateClaimReleased(ip({ evidence: { dispatch: "d-2" } }), clm("d-1")).code, "claim-held");
    assert.equal(gateClaimReleased(ip({ evidence: { dispatch: "d-1" } }), clm("d-1")).ok, true);
  });
  test("a missing or failed claim record fails closed", () => {
    assert.equal(gateClaimReleased(ip(), {}).code, "fetch-failed");
    assert.equal(gateClaimReleased(ip(), { claim: { ok: false } }).code, "fetch-failed");
  });
});

describe("reconcile caller edges are really gated (#5459 INV-9)", () => {
  const edges: Array<[string, string, GateRecords, Partial<GateInput>]> = [
    ["blocked", "ready-for-agent", blk([100, "closed"], [101, "closed"]), { body: BLOCKED_BODY }],
    ["in-progress", "ready-for-agent", clm(null), {}],
    ["in-progress", "needs-dev-resume", clm(null), {}],
    ["in-progress", "needs-qa", { pr: { ok: true, value: { number: 7, state: "OPEN", body: "Closes #10" } } }, { evidence: { pr: "7" } }],
  ];
  for (const [from, to, good, over] of edges) {
    test(`${from} -> ${to} has a real gate that passes on good records`, () => {
      const t = findTransition(from as never, to as never);
      assert.ok(t, "row exists");
      assert.notEqual(t.gate, "not-yet-implemented");
      const input = gi({ from: from as never, to: to as never, ...over });
      assert.equal(evaluateGate(t.gate, input, good).ok, true);
      assert.notEqual(evaluateGate(t.gate, input, {}).code, "gate-unimplemented");
    });
  }
  test("the fourth reconcile row stays unimplemented", () => {
    assert.equal(findTransition("needs-dev-resume", "ready-for-agent")?.gate, "not-yet-implemented");
  });
  test("recordsNeeded flags claim and blockers only for their gates", () => {
    assert.equal(recordsNeeded("claim-released").claim, true);
    assert.equal(recordsNeeded("claim-released").blockers, false);
    assert.equal(recordsNeeded("unblocked").blockers, true);
    assert.equal(recordsNeeded("unblocked").claim, false);
  });
});

describe("seam wiring for the reconcile-edge gates (#5459 INV-6)", () => {
  test("claim-released reads the claim through journal.readClaim", async () => {
    const b = boardWith(["in-progress"]);
    b.seedClaim(10, { dispatchId: "d-1", class: "dev_orch", run: "r", artifactHash: null, openedAt: 1 });
    const held = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal("code" in held ? held.code : null, "claim-held");
    assert.deepEqual(b.issue(10).labels, ["in-progress"]);
    const owner = await advance({ issue: 10, to: "ready-for-agent", evidence: { dispatch: "d-1" } }, b.deps);
    assert.equal(owner.ok, true);
    assert.deepEqual(b.issue(10).labels, ["ready-for-agent"]);
  });
  test("claim-released: a failed claim read fails closed", async () => {
    const b = boardWith(["in-progress"]);
    b.faults.add("claimRead");
    const res = await advance({ issue: 10, to: "needs-dev-resume" }, b.deps);
    assert.equal("code" in res ? res.code : null, "fetch-failed");
  });
  test("unblocked hands fetch.blockers exactly the body's clearance refs", async () => {
    const cleared = boardWith(["blocked"], { body: BLOCKED_BODY });
    cleared.seedIssue({ number: 100, labels: [], state: "CLOSED" });
    cleared.seedIssue({ number: 101, labels: [], state: "CLOSED" });
    const res = await advance({ issue: 10, to: "ready-for-agent" }, cleared.deps);
    assert.equal(res.ok, true);
    assert.deepEqual(cleared.issue(10).labels, ["ready-for-agent"]);

    // Both of the body's refs are read: leaving #101 open (and nothing else) is what blocks.
    const open = boardWith(["blocked"], { body: BLOCKED_BODY });
    open.seedIssue({ number: 100, labels: [], state: "CLOSED" });
    open.seedIssue({ number: 101, labels: [], state: "OPEN" });
    const refused = await advance({ issue: 10, to: "ready-for-agent" }, open.deps);
    assert.equal("code" in refused ? refused.code : null, "blockers-open");
  });
  test("unblocked without a blockers fetcher fails closed with no write", async () => {
    const b = boardWith(["blocked"], { body: BLOCKED_BODY });
    // Override: the board always implements fetch.blockers; the absent-fetcher shape needs it deleted.
    delete b.deps.fetch.blockers;
    const r1 = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal("code" in r1 ? r1.code : null, "fetch-failed");
    assert.deepEqual(b.issue(10).labels, ["blocked"]);
  });
});

describe("self-move no-op, PR guard and merged-PR fold (#5584)", () => {
  test("a self-move is a no-op success: no edit, one noop journal row", async () => {
    const b = boardWith(["needs-triage", "enhancement"]);
    const res = await advance({ issue: 10, to: "needs-triage" }, b.deps);
    assert.deepEqual(res, {
      ok: true, issue: 10, from: "needs-triage", to: "needs-triage", noop: true,
      observed: { state: "OPEN", labels: ["needs-triage", "enhancement"] },
    });
    assert.deepEqual(b.issue(10).labels, ["needs-triage", "enhancement"]);
    assert.equal(b.issue(10).closeReason, null);
    assert.equal(b.journal(10).length, 1);
    assert.equal(b.journal(10)[0].kind, "transition");
    assert.equal(b.journal(10)[0].result, "noop");
    assert.equal(b.journal(10)[0].written, false);
  });

  test("a human-hold self-move is a no-op and is not journaled as a hold exit", async () => {
    const b = boardWith(["hitl-grill"]);
    const res = await advance({ issue: 10, to: "hitl-grill" }, b.deps);
    assert.equal(res.ok && res.noop, true);
    assert.deepEqual(b.issue(10).labels, ["hitl-grill"]);
    assert.equal(b.journal(10)[0].result, "noop");
    assert.equal(isUnsanctionedHoldExit(b.journal(10)[0]), false);
  });

  test("a closed issue still refuses issue-closed", async () => {
    const b = boardWith(["needs-triage"], { state: "CLOSED" });
    const res = await advance({ issue: 10, to: "needs-triage" }, b.deps);
    assert.equal(res.ok, false);
    assert.equal((res as any).code, "issue-closed");
  });

  test("a mismatched --from beats the no-op", async () => {
    const b = boardWith(["needs-triage"]);
    const res = await advance({ issue: 10, to: "needs-triage", from: "ready-for-agent" }, b.deps);
    assert.equal(res.ok, false);
    assert.equal((res as any).code, "from-mismatch");
    assert.equal(b.journal(10)[0].result, "refused:from-mismatch");
  });

  test("zero and multiple state labels are not no-ops", async () => {
    const none = await advance({ issue: 10, to: "ready-for-agent" }, boardWith(["enhancement"]).deps);
    assert.equal((none as any).code, "state-missing");
    const many = await advance({ issue: 10, to: "needs-triage" }, boardWith(["needs-triage", "in-progress"]).deps);
    assert.equal(many.ok && "noop" in many, false);
  });

  test("a PR number refuses not-an-issue: no edit, no journal row", async () => {
    const b = boardWith(["needs-triage"], { url: "https://github.com/o/r/pull/10" });
    const res = await advance({ issue: 10, to: "needs-triage" }, b.deps);
    assert.deepEqual(res, { ok: false, issue: 10, code: "not-an-issue", written: false });
    assert.deepEqual(b.issue(10).labels, ["needs-triage"]);
    assert.equal(b.journal(10).length, 0);
    const op = boardWith(["needs-triage"], { url: "https://github.com/o/r/pull/10" });
    const opRes = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, op.deps);
    assert.equal((opRes as any).code, "not-an-issue");
    assert.deepEqual(op.issue(10).labels, ["needs-triage"]);
    assert.equal(op.journal(10).length, 0);
  });

  test("isPullRequestUrl distinguishes issue and pull URLs", () => {
    assert.equal(isPullRequestUrl("https://github.com/o/r/issues/10"), false);
    assert.equal(isPullRequestUrl("https://github.com/o/r/pull/10"), true);
    assert.equal(isPullRequestUrl(""), false);
  });

  test("prRecordFromView reads a merged REST PR as MERGED", () => {
    const f = (v: object) => prRecordFromView({ number: 1, body: "b", ...v }).state;
    assert.equal(f({ state: "closed", mergedAt: "2026-11-07T05:28:01Z" }), "MERGED");
    assert.equal(f({ state: "closed", mergedAt: null }), "CLOSED");
    assert.equal(f({ state: "open" }), "OPEN");
    assert.equal(f({ state: "MERGED" }), "MERGED");
  });

  test("a noop journal row never changes lastWrittenTransition's pick (#5584 INV-7)", () => {
    const base = { v: 1, repo: "o/r", issue: 10, actor: "x", source: "cli", evidence: {} } as any;
    const written = { ...base, ts: 1, kind: "transition", from: "needs-qa", to: "ready-for-agent", result: "ok", written: true };
    const noop = { ...base, ts: 2, kind: "transition", from: "needs-qa", to: "needs-qa", result: "noop", written: false };
    assert.equal(lastWrittenTransition([written, noop]), written);
    // sibling shape: a WRITTEN row after it still wins
    const writtenSelf = { ...noop, written: true };
    assert.equal(lastWrittenTransition([written, writtenSelf]), writtenSelf);
  });

  test("gateClose passes on a folded merged REST record and still refuses an unmerged one (#5584 INV-5)", () => {
    const input = gi({ to: "closed", closeReason: "completed", evidence: { pr: "55" }, issue: 10 });
    const merged = prRecordFromView({ number: 55, state: "closed", mergedAt: "2026-11-07T05:28:01Z", body: "Closes #10" });
    assert.equal(gateClose(input, { pr: { ok: true, value: merged } }).ok, true);
    const unmerged = prRecordFromView({ number: 55, state: "closed", mergedAt: null, body: "Closes #10" });
    assert.equal(gateClose(input, { pr: { ok: true, value: unmerged } }).code, "pr-not-merged");
  });
});

describe("workless back-off clear on ready-for-agent (#6232)", () => {
  /** A board whose clear port counts calls; `throws` makes it reject. */
  function withClearPort(b: Board, throws = false): { calls: () => number } {
    let n = 0;
    b.deps.clearWorklessBackoff = async () => {
      n += 1;
      if (throws) throw new Error("redis down");
    };
    return { calls: () => n };
  }

  test("advance: a verified move into ready-for-agent clears the back-off once", async () => {
    const b = boardWith(["in-progress"]);
    const port = withClearPort(b);
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(port.calls(), 1);
  });

  test("advance: a verified move to any other state does not clear", async () => {
    const b = boardWith(["ready-for-agent"]);
    const port = withClearPort(b);
    const res = await advance({ issue: 10, to: "in-progress" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(port.calls(), 0);
  });

  test("advance: a noop self-move into ready-for-agent does not clear", async () => {
    const b = boardWith(["ready-for-agent"]);
    const port = withClearPort(b);
    const res = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal((res as { noop?: boolean }).noop, true);
    assert.equal(port.calls(), 0);
  });

  test("advance: a refused move into ready-for-agent does not clear", async () => {
    const b = boardWith(["parked"]);
    const port = withClearPort(b);
    const res = await advance({ issue: 10, to: "ready-for-agent" }, b.deps);
    assert.equal(res.ok, false);
    assert.equal(port.calls(), 0);
  });

  test("advance: a write the re-read does not reflect does not clear", async () => {
    const b = boardWith(["in-progress"]);
    b.faults.add("edit-unreflected");
    const port = withClearPort(b);
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.equal((res as { code?: string }).code, "write-unverified");
    assert.equal(port.calls(), 0);
  });

  test("advance: a throwing clear port leaves the ok result and the journal unchanged", async () => {
    const plain = boardWith(["in-progress"]);
    const expected = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, plain.deps);
    const b = boardWith(["in-progress"]);
    const port = withClearPort(b, true);
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.equal(port.calls(), 1);
    assert.deepEqual(res, expected);
    assert.equal(b.journal(10).at(-1)!.result, "ok");
  });

  test("advance: an absent clear port is no clear and no error", async () => {
    const b = boardWith(["in-progress"]);
    delete b.deps.clearWorklessBackoff;
    const res = await advance({ issue: 10, to: "ready-for-agent", from: "in-progress" }, b.deps);
    assert.equal(res.ok, true);
  });

  test("operatorAdvance: leaving a human hold into ready-for-agent clears the back-off", async () => {
    const b = boardWith(["parked"]);
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(port.calls(), 1);
  });

  test("operatorAdvance: a self-move that writes nothing does not clear", async () => {
    const b = boardWith(["ready-for-agent"]);
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal(res.ok, true);
    assert.deepEqual(b.writes, []);
    assert.equal(port.calls(), 0);
  });
  test("operatorAdvance: a throwing clear port leaves the ok result unchanged", async () => {
    const plain = boardWith(["parked"]);
    const expected = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, plain.deps);
    const b = boardWith(["parked"]);
    const port = withClearPort(b, true);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal(port.calls(), 1);
    assert.deepEqual(res, expected);
  });

  test("operatorAdvance: a failed label write does not clear", async () => {
    const b = boardWith(["parked"]);
    b.faults.add("edit");
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.match((res as { code?: string }).code ?? "", /^write-failed:/);
    assert.equal(port.calls(), 0);
  });

  test("operatorAdvance: a write the re-read does not reflect does not clear", async () => {
    const b = boardWith(["parked"]);
    b.faults.add("edit-unreflected");
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal((res as { code?: string }).code, "write-unverified");
    assert.equal(port.calls(), 0);
  });

  test("operatorAdvance: a refused fetch of the issue does not clear", async () => {
    const b = boardWith(["parked"]);
    b.faults.add("view");
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "ready-for-agent", actor: "board:promote" }, b.deps);
    assert.equal(res.ok, false);
    assert.equal(port.calls(), 0);
  });

  test("operatorAdvance: a move out of ready-for-agent to a hold does not clear", async () => {
    const b = boardWith(["ready-for-agent"]);
    const port = withClearPort(b);
    const res = await operatorAdvance({ issue: 10, to: "needs-info", actor: "board:hold" }, b.deps);
    assert.equal(res.ok, true);
    assert.equal(port.calls(), 0);
  });
});
