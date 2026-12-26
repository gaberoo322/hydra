/**
 * Dispatcher-claim seam semantics (ADR-0047 D4/D5/D7, issue #5315).
 *
 * Offline: gh / Redis / clock are the shared in-memory board (real SET NX and
 * compare-and-delete semantics). Pins design-concept invariants INV-1..INV-9, INV-11.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CLAIM_OUTCOMES,
  STALE_CLAIM_AGE_MS,
  MAX_STALE_CLAIM_CLOSES,
  dispatch,
  openClaim,
  releaseClaim,
  releaseClaimByDispatch,
  runReconcile,
  type ReconcileDeps,
  type SeamDeps,
} from "../src/lifecycle/index.ts";
import { runBackfill } from "../scripts/lifecycle-legacy-backfill.ts";
import { main as lifecycleMain } from "../scripts/lifecycle.ts";
import type { DispatchClaim, LifecycleJournalEntry } from "../src/redis/lifecycle-journal.ts";
import { boardReconcileDeps, inMemoryBoard } from "./_helpers/lifecycle-board.mts";

const NOW = Date.parse("2026-11-07T12:00:00.000Z");

/** The dispatch-claim test's view of the shared in-memory board; reads go back through the board. */
function world(dc: { status: string; hash: string | null } | null = null) {
  const board = inMemoryBoard({ now: NOW });
  if (dc !== null) board.seedDesignConcept(10, { exists: true, status: dc.status, artifactHash: dc.hash });
  const touched = new Set<number>([10]);
  const seeded = new Set<number>();
  const listClaims = board.deps.journal.listClaims!;
  const w = {
    board,
    /** Runs between listClaims and the stale arm's close (simulates a racing re-open). */
    afterList: null as null | (() => void),
    /** Seed issue `n` open with these labels. */
    seed(n: number, labels: string[]) {
      touched.add(n);
      seeded.add(n);
      board.seedIssue({ number: n, labels });
    },
    labelsOf: (n: number) => board.issue(n).labels,
    /** Open-issue rows for the issues seeded through `seed`. */
    openRows: () =>
      [...seeded].map((number) => ({ number, title: "t", url: "", createdAt: "", labels: board.issue(number).labels, body: "", state: "OPEN" })),
    seedClaim(n: number, claim: DispatchClaim) {
      touched.add(n);
      board.seedClaim(n, claim);
    },
    claim: (n: number) => board.claim(n),
    claimCount: () => [...touched].filter((n) => board.claim(n) !== null).length,
    get edits() {
      return board.writes.filter((x) => x.kind === "edit");
    },
    /** Every journal row across the issues this case touched. */
    get journal(): Array<{ issue: number; entry: LifecycleJournalEntry }> {
      return [...touched].flatMap((issue) => board.journal(issue).map((entry) => ({ issue, entry })));
    },
  };
  // The one member the board cannot express: a hook that fires after the claim list is read.
  board.deps.journal.listClaims = async (r) => {
    const res = await listClaims(r);
    const hook = w.afterList;
    if (hook) queueMicrotask(hook);
    return res;
  };
  return { w, seam: board.deps };
}

const D = (id: string, cls = "dev_orch") => ({ issue: 10, dispatchId: id, class: cls, run: "r1" });
const closedEntries = (w: ReturnType<typeof world>["w"]) => w.journal.filter((j) => j.entry.kind === "claim-closed");

describe("dispatch: concurrent claims (INV-7)", () => {
  test("a concurrent second dispatch is refused by SET NX: no label write, no journal entry", async () => {
    const { w, seam } = world();
    w.seed(10, ["ready-for-agent"]);
    const first = await dispatch(D("d1"), seam);
    assert.equal(first.ok, true);
    const editsBefore = w.edits.length;
    const journalBefore = w.journal.length;
    const second = await dispatch(D("d2"), seam);
    assert.equal(second.ok, false);
    assert.equal(second.ok === false && second.code, "claim-held");
    assert.equal(w.edits.length, editsBefore);
    assert.equal(w.journal.length, journalBefore);
    assert.equal(w.claim(10)?.dispatchId, "d1");
  });

  test("a held legacy-backfill claim is released by its own dispatchId and the new claim opens in the same call", async () => {
    const { w, seam } = world();
    w.seed(10, ["in-progress"]);
    w.seedClaim(10, { dispatchId: "legacy-backfill-10", class: "legacy-backfill", run: "x", artifactHash: null, openedAt: NOW });
    const res = await openClaim({ issue: 10, dispatchId: "d9", class: "dev_orch", run: "r" }, seam);
    assert.equal(res.ok, true);
    assert.equal(w.claim(10)?.dispatchId, "d9");
    const closed = closedEntries(w);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].entry.evidence.dispatch, "legacy-backfill-10");
    assert.equal(closed[0].entry.evidence.outcome, "released");
  });
});

describe("dispatch: composite verb (INV-6, INV-8)", () => {
  test("enforce refusal of the in-progress advance releases the claim before the refusal is returned", async () => {
    const { w, seam } = world({ status: "draft", hash: "h" });
    w.seed(10, ["ready-for-agent", "needs-design-concept"]);
    const res = await dispatch(D("d1"), seam);
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.code, "advance-refused");
    assert.equal(res.ok === false && "released" in res && res.released, true);
    assert.equal(w.claim(10) !== null, false);
    assert.equal(w.edits.length, 0);
  });

  test("a throw after the claim opened returns redis-failed and releases the claim (no claim-held on retry)", async () => {
    const { w, seam } = world();
    w.seed(10, ["ready-for-agent"]);
    // The claim opens first; the label write inside the advance then throws.
    seam.edit = async () => {
      throw new Error("boom");
    };
    const res = await dispatch(D("d1"), seam);
    assert.equal(res.ok === false && res.code, "redis-failed");
    assert.equal(w.claim(10) !== null, false);
  });

  test("sibling: a throw before any claim opens never releases a claim owned by another dispatch", async () => {
    const { w, seam } = world();
    const other = await openClaim({ issue: 10, dispatchId: "other", class: "dev_orch", run: "r0", artifactHash: null, actor: "cli" }, seam);
    assert.equal(other.ok, true);
    seam.fetch.designConcept = async () => {
      throw new Error("boom");
    };
    const res = await dispatch(D("d1"), seam);
    assert.equal(res.ok === false && res.code, "redis-failed");
    assert.equal(w.claim(10)?.dispatchId, "other");
  });

  test("an approved artifact hash is copied onto the claim; a draft hash is not", async () => {
    const approved = world({ status: "approved", hash: "abc123" });
    approved.w.seed(10, ["ready-for-agent"]);
    await dispatch(D("d1"), approved.seam);
    assert.equal(approved.w.claim(10)?.artifactHash, "abc123");

    const draft = world({ status: "draft", hash: "zzz" });
    draft.w.seed(10, ["ready-for-agent"]);
    await dispatch(D("d1"), draft.seam);
    assert.equal(draft.w.claim(10)?.artifactHash, null);
  });

  test("a forward-fix claim records its PR and purpose; a fresh claim carries neither pr key", async () => {
    const ff = world();
    ff.w.seed(10, ["ready-for-agent"]);
    await openClaim({ issue: 10, dispatchId: "ff1", class: "dev_orch", run: "r", pr: 5635, purpose: "forward-fix" }, ff.seam);
    assert.equal(ff.w.claim(10)?.pr, 5635);
    assert.equal(ff.w.claim(10)?.purpose, "forward-fix");

    const fresh = world();
    fresh.w.seed(10, ["ready-for-agent"]);
    await openClaim({ issue: 10, dispatchId: "f1", class: "dev_orch", run: "r" }, fresh.seam);
    assert.equal(fresh.w.claim(10)?.pr, undefined);
  });

  test("a forward-fix claim's trigger lands in the claim-opened evidence and never on the claim record", async () => {
    const { w, seam } = world();
    w.seed(10, ["needs-dev-resume"]);
    await openClaim(
      { issue: 10, dispatchId: "t1", class: "dev_orch", run: "r", pr: 5635, purpose: "forward-fix", trigger: "needs-dev-resume" },
      seam,
    );
    const opened = w.journal.find((j) => j.entry.kind === "claim-opened");
    assert.equal(opened?.entry.evidence.trigger, "needs-dev-resume");
    assert.equal("trigger" in (w.claim(10) as object), false);
  });

  test("the #6184 sequence: two needs-dev-resume forward-fix claims on a PR with green CI never park the issue at the third", async () => {
    const { w, seam } = world();
    w.seed(10, ["needs-dev-resume"]);
    w.board.seedPr({ number: 6213, state: "OPEN", reviews: [] });
    for (const id of ["a", "b", "c"]) {
      const res = await openClaim(
        { issue: 10, dispatchId: id, class: "dev_orch", run: "r", pr: 6213, purpose: "forward-fix", trigger: "needs-dev-resume" },
        seam,
      );
      assert.equal(res.ok, true, `claim ${id}: ${JSON.stringify(res)}`);
      await releaseClaim(10, id, seam, "cli", "pr-opened");
    }
  });

  test("two red-ci forward-fix claims on a PR park the issue at the third", async () => {
    const { w, seam } = world();
    w.seed(10, ["in-progress"]);
    w.board.seedPr({ number: 6213, state: "OPEN", reviews: [] });
    let last: unknown;
    for (const id of ["a", "b", "c"]) {
      last = await openClaim(
        { issue: 10, dispatchId: id, class: "dev_orch", run: "r", pr: 6213, purpose: "forward-fix", trigger: "red-ci" },
        seam,
      );
      if ((last as { ok: boolean }).ok) await releaseClaim(10, id, seam, "cli", "pr-opened");
    }
    assert.deepEqual(last, { ok: false, code: "parked:red-ci-forward-fix", written: true });
  });

  test("the CLI rejects an unknown --trigger and a --trigger without the forward-fix purpose with exit 2", async () => {
    const base = ["dispatch", "10", "--dispatch", "d1", "--class", "dev_orch", "--run", "r"];
    assert.equal(await lifecycleMain([...base, "--purpose", "forward-fix", "--trigger", "bogus"]), 2);
    assert.equal(await lifecycleMain([...base, "--purpose", "fresh", "--trigger", "red-ci"]), 2);
    assert.equal(await lifecycleMain([...base, "--trigger", "red-ci"]), 2);
  });

  test("a qa role opens a label-free claim", async () => {
    const { w, seam } = world();
    w.seed(10, ["needs-qa"]);
    const res = await dispatch(D("q1", "qa_orch"), seam);
    assert.equal(res.ok, true);
    assert.equal(res.ok && res.advanced, null);
    assert.equal(w.edits.length, 0);
    assert.equal(w.claim(10)?.class, "qa_orch");
  });

  test("a dev dispatch on a ready-for-agent issue advances it to in-progress", async () => {
    const { w, seam } = world();
    w.seed(10, ["ready-for-agent"]);
    const res = await dispatch(D("d1"), seam);
    assert.equal(res.ok, true);
    assert.deepEqual(w.labelsOf(10), ["in-progress"]);
  });
});

describe("release by dispatch id (INV-2, INV-4)", () => {
  test("closes the matching claim without an issue number and journals the outcome", async () => {
    const { w, seam } = world();
    await openClaim({ issue: 10, dispatchId: "d1", class: "dev_orch", run: "r" }, seam);
    const res = await releaseClaimByDispatch("d1", seam, "cli", "no-pr");
    assert.deepEqual(res.ok && res.issue, 10);
    assert.equal(w.claimCount(), 0);
    assert.equal(closedEntries(w)[0].entry.evidence.outcome, "no-pr");
  });

  test("zero matches is idempotent: ok, null prior, no journal entry", async () => {
    const { w, seam } = world();
    const res = await releaseClaimByDispatch("nope", seam);
    assert.deepEqual(res, { ok: true, prior: null, issue: null });
    assert.equal(w.journal.length, 0);
  });

  test("a claim owned by another dispatch is never deleted by releaseClaim", async () => {
    const { w, seam } = world();
    await openClaim({ issue: 10, dispatchId: "d1", class: "dev_orch", run: "r" }, seam);
    const res = await releaseClaim(10, "other", seam);
    assert.equal(res.ok === false && res.code, "claim-owner-mismatch");
    assert.equal(w.claim(10) !== null, true);
  });

  test("the CLI rejects an unknown --outcome with exit 2", async () => {
    assert.equal(await lifecycleMain(["release", "--dispatch", "d1", "--outcome", "bogus"]), 2);
    assert.equal(CLAIM_OUTCOMES.includes("stale"), true);
  });
});

describe("reconcile stale-claim arm (INV-3)", () => {
  test("closes a claim at exactly STALE_CLAIM_AGE_MS with outcome stale and spares one at age-1ms", async () => {
    const { w, seam } = world();
    w.seedClaim(1, { dispatchId: "old", class: "dev_orch", run: "r", artifactHash: null, openedAt: NOW - STALE_CLAIM_AGE_MS });
    w.seedClaim(2, { dispatchId: "young", class: "dev_orch", run: "r", artifactHash: null, openedAt: NOW - STALE_CLAIM_AGE_MS + 1 });
    const report = await runReconcile(boardReconcileDeps(w.board));
    assert.equal(w.claim(1) !== null, false);
    assert.equal(w.claim(2) !== null, true);
    assert.equal(report.staleClaims.closed, 1);
    const closed = closedEntries(w);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].entry.evidence.outcome, "stale");
    assert.equal(closed[0].entry.actor, "reconcile");
  });

  test("does NOT delete a claim re-opened under a different dispatchId between list and close", async () => {
    const { w, seam } = world();
    w.seedClaim(1, { dispatchId: "old", class: "dev_orch", run: "r", artifactHash: null, openedAt: NOW - STALE_CLAIM_AGE_MS - 5 });
    w.afterList = () => {
      w.seedClaim(1, { dispatchId: "fresh", class: "dev_orch", run: "r2", artifactHash: null, openedAt: NOW });
    };
    const report = await runReconcile(boardReconcileDeps(w.board));
    assert.equal(w.claim(1)?.dispatchId, "fresh");
    assert.equal(report.staleClaims.spared, 1);
    assert.equal(report.staleClaims.closed, 0);
    assert.deepEqual(report.errors, []);
    assert.equal(closedEntries(w).length, 0);
  });

  test("dry-run classifies and writes nothing; closes are bounded per pass", async () => {
    const { w, seam } = world();
    for (let i = 1; i <= MAX_STALE_CLAIM_CLOSES + 3; i++) {
      w.seedClaim(i, { dispatchId: `d${i}`, class: "dev_orch", run: "r", artifactHash: null, openedAt: 0 });
    }
    const dry = await runReconcile(boardReconcileDeps(w.board), { dryRun: true });
    assert.equal(w.claimCount(), MAX_STALE_CLAIM_CLOSES + 3);
    assert.equal(dry.staleClaims.closed, MAX_STALE_CLAIM_CLOSES);
    assert.equal(dry.staleClaims.deferred, 3);
    const live = await runReconcile(boardReconcileDeps(w.board));
    assert.equal(live.staleClaims.closed, MAX_STALE_CLAIM_CLOSES);
    assert.equal(w.claimCount(), 3);
  });
});

describe("legacy backfill (INV-9)", () => {
  function backfillDeps(w: ReturnType<typeof world>["w"], seam: SeamDeps) {
    return {
      seam,
      listOpenIssues: async () => ({
        ok: true as const,
        rows: w.openRows(),
      }),
    };
  }

  test("dry-run writes nothing; --apply writes one claim per in-progress issue and a second run is a no-op", async () => {
    const { w, seam } = world();
    w.seed(1, ["in-progress"]);
    w.seed(2, ["in-progress"]);
    w.seed(3, ["ready-for-agent"]);
    const deps = backfillDeps(w, seam);

    const dry = await runBackfill(deps);
    assert.deepEqual(dry.summary, { scanned: 2, claimed: 2, held: 0, failed: 0 });
    assert.equal(w.claimCount(), 0);

    const first = await runBackfill(deps, { apply: true });
    assert.deepEqual(first.summary, { scanned: 2, claimed: 2, held: 0, failed: 0 });
    assert.equal(w.claim(1)?.class, "legacy-backfill");
    assert.equal(w.claim(1)?.dispatchId, "legacy-backfill-1");
    const editsAfterFirst = w.edits.length;
    const journalAfterFirst = w.journal.length;

    const second = await runBackfill(deps, { apply: true });
    assert.deepEqual(second.summary, { scanned: 2, claimed: 0, held: 2, failed: 0 });
    assert.equal(w.edits.length, editsAfterFirst);
    assert.equal(w.journal.length, journalAfterFirst);
    assert.equal(editsAfterFirst, 0, "backfill never writes a label");
  });
});

describe("legacy backfill never cap-parks (INV-9)", () => {
  /** Seeds issue 1 in-progress under a total-claims cap of 1 already used once. */
  const overCap = (w: ReturnType<typeof world>["w"]): SeamDeps => {
    w.seed(1, ["in-progress"]);
    w.board.env = { HYDRA_LIFECYCLE_CAP_TOTAL_CLAIMS: "1" };
    w.board.seedJournal(1, [
      {
        v: 1, ts: NOW - 1000, kind: "claim-opened", from: null, to: null, source: "cli", actor: "t",
        evidence: { class: "dev_orch", state: "in-progress" }, reason: null, rationale: null, result: "ok", written: true,
      },
    ]);
    return w.board.deps;
  };

  test("an over-cap in-progress issue is claimed by backfill in enforce mode with no label write", async () => {
    const { w } = world();
    const deps = overCap(w);
    const res = await openClaim({ issue: 1, dispatchId: "legacy-backfill-1", class: "legacy-backfill", run: "x", skipCaps: true }, deps);
    assert.equal(res.ok, true);
    assert.equal(w.edits.length, 0);
    assert.equal(w.claim(1)?.class, "legacy-backfill");
  });

  test("a caller-supplied class string alone does not bypass the cap gate", async () => {
    const { w } = world();
    const res = await openClaim({ issue: 1, dispatchId: "legacy-backfill-1", class: "legacy-backfill", run: "x" }, overCap(w));
    assert.equal(res.ok, false);
    assert.match(res.ok === false ? res.code : "", /^parked:/);
  });

  test("sibling: a real dispatch class over the same cap still parks in enforce mode", async () => {
    const { w } = world();
    const res = await openClaim({ issue: 1, dispatchId: "d1", class: "dev_orch", run: "r1" }, overCap(w));
    assert.equal(res.ok, false);
    assert.match(res.ok === false ? res.code : "", /^parked:/);
  });
});

describe("no TTL, no force path (INV-1, INV-2)", () => {
  test("no hydra:lifecycle:claim:* write carries an expiry", () => {
    const src = readFileSync(new URL("../src/redis/lifecycle-journal.ts", import.meta.url), "utf8");
    assert.match(src, /r\.set\(key, JSON\.stringify\(claim\), "NX"\)/);
    assert.equal(/claim[^\n]*"(EX|PX|EXAT|PXAT)"/.test(src), false);
    assert.equal(/expire\([^)]*[Cc]laim/.test(src), false);
  });

  test("there is no force-release path: no release --held, no releaseHeldClaim", () => {
    const files = [
      "../scripts/lifecycle.ts",
      "../src/lifecycle/seam.ts",
      "../src/lifecycle/claim.ts",
      "../src/lifecycle/operator.ts",
      "../src/lifecycle/reconcile.ts",
    ];
    for (const f of files) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      assert.equal(/releaseHeldClaim|"held"|--held/.test(src), false, f);
    }
  });
});
