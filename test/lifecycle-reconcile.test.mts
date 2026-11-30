/**
 * Lifecycle reconcile pass (ADR-0047 D1/D2/D4/D5, issue #5316).
 *
 * Offline: every gh / Redis / clock effect is the shared in-memory board. Pins the
 * design-concept invariants INV-1..INV-13 for src/lifecycle/reconcile.ts,
 * src/lifecycle/timeline.ts and the shared qa-passed exit predicate.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { advance } from "../src/lifecycle/index.ts";
import {
  MAX_QA_EXIT_EVALS,
  MAX_TIMELINE_FETCHES,
  isZeroStateExempt,
  resolveQaPr,
  RECONCILE_ACTOR,
  closingPrs,
  PR_COVERED_QA_BOUNCE_SKIP_MS,
  singleClosingPr,
  runReconcile,
  type OpenPrRef,
  type ReconcileDeps,
  type ReconcileReport,
} from "../src/lifecycle/reconcile.ts";
import { externalMoves, lastKnownState, replayStateSnapshots } from "../src/lifecycle/timeline.ts";
import { classifyQaPassedExit, gatePrOpen, type QaLivePr } from "../src/lifecycle/gates.ts";
import { foldQaLiveChecks } from "../src/lifecycle/seam-deps.ts";
import { findTransition } from "../src/lifecycle/transitions.ts";
import type { LifecycleJournalEntry } from "../src/redis/lifecycle-journal.ts";
import { boardReconcileDeps, inMemoryBoard, type Fault, type PrSeed } from "./_helpers/lifecycle-board.mts";

const NOW = Date.parse("2026-11-04T12:00:00.000Z");
const T1 = Date.parse("2026-11-04T08:00:00.000Z");
const T2 = Date.parse("2026-11-04T09:00:00.000Z");
const HEAD = "0123456789abcdef0123456789abcdef01234567";

interface Issue {
  labels: string[];
  body: string;
  state: "OPEN" | "CLOSED";
}
type TlEvent = { event: "labeled" | "unlabeled"; label: string; tsMs: number };

function je(over: Partial<LifecycleJournalEntry> = {}): LifecycleJournalEntry {
  return {
    v: 1, ts: NOW - 1000, kind: "transition", from: null, to: null, source: "cli", actor: "t",
    evidence: {}, reason: null, rationale: null, result: "ok", written: true, ...over,
  };
}

function live(over: Partial<QaLivePr> = {}): QaLivePr {
  return { number: 200, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN", headSha: HEAD, checks: "green", bodies: [], ...over };
}

const PASS_TRAILER = (pr: number, sha = HEAD.slice(0, 12)) =>
  `QA-Verdict: PASS pr=${pr} round=1 sha=${sha} blockers=0 max_severity=none`;

/**
 * The reconcile test's view of the shared in-memory board (SeamDeps) plus the list/persist ports a reconcile
 * pass takes beside it. Board state is read back through `board`; the spies below wrap a single member.
 */
function world() {
  const board = inMemoryBoard({ now: NOW });
  const numbers = new Set<number>();
  const timelines = new Map<number, TlEvent[]>();
  const prSeeds = new Map<number, PrSeed>();
  const seededComments = new Set<number>();
  const fault = (f: Fault) => ({
    get: () => board.faults.has(f),
    set: (on: boolean) => {
      if (on) board.faults.add(f);
      else board.faults.delete(f);
    },
  });
  const w = {
    board,
    closedRows: [] as number[],
    prs: [] as OpenPrRef[],
    appends: [] as Array<{ issue: number; entry: LifecycleJournalEntry }>,
    persisted: [] as number[],
    reports: [] as ReconcileReport[],
    timelineFetches: 0,
    openIssuesFail: false,
    journalThrowFor: new Set<number>(),
    persistFails: false,
    get editFails() {
      return board.faults.has("edit");
    },
    set editFails(on: boolean) {
      fault("edit").set(on);
    },
    get expireFails() {
      return board.faults.has("journalExpire");
    },
    set expireFails(on: boolean) {
      fault("journalExpire").set(on);
    },
    get postFails() {
      return board.faults.has("comment");
    },
    set postFails(on: boolean) {
      fault("comment").set(on);
    },
    get edits() {
      return board.writes.filter((x) => x.kind === "edit").map(({ issue, remove, add }) => ({ issue, remove, add }));
    },
    get closes() {
      return board.writes.filter((x) => x.kind === "close").map((x) => x.issue);
    },
    /** Comments the pass posted that landed on the board (a faulted post lands nothing). */
    get posted() {
      return [...numbers].flatMap((n) => board.comments(n).filter((c) => !seededComments.has(c.id)).map((c) => ({ number: n, body: c.body })));
    },
    /** Issues whose journal retention clock the pass started. */
    get expired() {
      return [...numbers].sort((x, y) => x - y).filter((n) => board.journalExpired(n));
    },
    seedIssue(n: number, labels: string[], over: Partial<Issue> = {}) {
      numbers.add(n);
      board.seedIssue({
        number: n, labels, body: over.body ?? "", state: over.state ?? "OPEN", title: `issue ${n}`, url: `https://github.com/o/r/issues/${n}`,
        timeline: timelines.get(n),
      });
    },
    relabel(n: number, labels: string[]) {
      const cur = board.issue(n);
      w.seedIssue(n, labels, { body: cur.body, state: cur.state as Issue["state"] });
    },
    setTimeline(n: number, events: TlEvent[]) {
      timelines.set(n, events);
      if (numbers.has(n)) w.relabel(n, board.issue(n).labels);
    },
    setComments(n: number, bodies: string[]) {
      numbers.add(n);
      for (const body of bodies) seededComments.add(board.seedComment(n, { body }).id);
    },
    /** The live QA record for a PR (state, merge status, checks, bodies). */
    livePr(pr: number, l: QaLivePr) {
      const cur = prSeeds.get(pr);
      const seed: PrSeed = {
        ...cur, number: pr, state: l.state, isDraft: l.isDraft, mergeStateStatus: l.mergeStateStatus, headSha: l.headSha, checks: l.checks,
        reviews: l.bodies.map((body) => ({ body, tsMs: null })),
      };
      prSeeds.set(pr, seed);
      board.seedPr(seed);
    },
    /** The PR record (state + body) the closing-reference reads see. */
    prRecord(pr: number, rec: { number: number; state: string; body: string }) {
      const seed: PrSeed = { ...prSeeds.get(pr), number: pr, state: rec.state, body: rec.body };
      prSeeds.set(pr, seed);
      board.seedPr(seed);
    },
    deps: undefined as unknown as ReconcileDeps,
  };
  const row = (n: number) => {
    const i = board.issue(n);
    return { number: n, title: `issue ${n}`, url: i.url, createdAt: "", labels: i.labels, body: i.body, state: i.state };
  };
  const journal = (n: number) => ({
    push: (...entries: LifecycleJournalEntry[]) => {
      numbers.add(n);
      board.seedJournal(n, [...board.journal(n), ...entries]);
    },
  });
  // Spies over one member each: what the pass appended, how many timelines it fetched, and a read that throws.
  const append = board.deps.journal.append;
  board.deps.journal.append = async (r, n, e, index) => {
    w.appends.push({ issue: n, entry: e });
    numbers.add(n);
    return append(r, n, e, index);
  };
  const timeline = board.deps.fetch.timeline;
  board.deps.fetch.timeline = async (n) => {
    w.timelineFetches++;
    return timeline(n);
  };
  const read = board.deps.journal.read;
  board.deps.journal.read = async (r, n) => {
    if (w.journalThrowFor.has(n)) throw new Error("boom");
    return read(r, n);
  };
  w.deps = boardReconcileDeps(board, {
    listOpenIssues: async () => (w.openIssuesFail ? { ok: false, code: "gh-failed" } : { ok: true, rows: board.rows("OPEN") }),
    listOpenPrs: async () => ({ ok: true, value: w.prs }),
    listRecentlyClosed: async () => ({
      ok: true,
      rows: w.closedRows.map((n) => (numbers.has(n) ? row(n) : { ...row0(n), labels: [], body: "", state: "CLOSED" })),
    }),
    persistJournal: async (_r, n) =>
      w.persistFails ? { ok: false, error: "x" } : (w.persisted.push(n), { ok: true }),
    writeReport: async (report) => (w.reports.push(report), { ok: true }),
  });
  const row0 = (n: number) => ({ number: n, title: `issue ${n}`, url: `https://github.com/o/r/issues/${n}`, createdAt: "", labels: [] as string[], body: "", state: "CLOSED" });
  const add = w.seedIssue;
  return { w, add, journal };
}

describe("reconcile: external transitions (INV-1, INV-8)", () => {
  test("reconcile never writes a label to undo an out-of-seam change: an operator edit is journaled external and no edit is issued", async () => {
    const { w, add, journal } = world();
    add(10, ["ready-for-agent"]);
    journal(10).push(je({ kind: "transition", from: "ready-for-agent", to: "in-progress" }));
    w.setTimeline(10, [
      { event: "labeled", label: "in-progress", tsMs: T1 },
      { event: "unlabeled", label: "in-progress", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.equal(w.closes.length, 0);
    assert.equal(report.externalEntries, 1);
    const e = w.appends.find((a) => a.issue === 10)!.entry;
    assert.equal(e.kind, "external");
    assert.equal(e.source, "external");
    assert.equal(e.written, true);
    assert.equal(e.from, "in-progress");
    assert.equal(e.to, "ready-for-agent");
    assert.equal(lastKnownState(w.board.journal(10)), "ready-for-agent");
  });

  test("reconcile.ts source never calls deps.edit, editIssueLabels or gh directly", () => {
    const src = readFileSync(new URL("../src/lifecycle/reconcile.ts", import.meta.url), "utf8");
    assert.equal(src.includes("deps.edit"), false);
    assert.equal(src.includes("editIssueLabels"), false);
    assert.equal(src.includes("ghExec"), false);
    assert.equal(src.includes("ghJson"), false);
    assert.equal(src.includes("seam.edit"), false);
  });

  test("external detection is diff-first: a matching journal state fetches no timeline", async () => {
    const { w, add, journal } = world();
    add(11, ["in-progress"]);
    journal(11).push(je({ to: "in-progress" }));
    await runReconcile(w.deps);
    assert.equal(w.timelineFetches, 0);
  });

  test("an empty journal yields no external entries and no timeline fetch", async () => {
    const { w, add } = world();
    add(12, ["in-progress"]);
    w.setTimeline(12, [{ event: "labeled", label: "in-progress", tsMs: T1 }]);
    const report = await runReconcile(w.deps);
    assert.equal(w.timelineFetches, 0);
    assert.equal(report.externalEntries, 0);
    assert.equal(w.appends.length, 0);
  });

  test("timeline fetches are capped per tick and the remainder waits for the next tick", async () => {
    assert.equal(MAX_TIMELINE_FETCHES, 25);
    assert.equal(MAX_QA_EXIT_EVALS, 20);
    const { w, add, journal } = world();
    for (const n of [21, 22, 23]) {
      add(n, ["ready-for-agent"]);
      journal(n).push(je({ to: "in-progress" }));
      w.setTimeline(n, [
        { event: "labeled", label: "in-progress", tsMs: T1 },
        { event: "unlabeled", label: "in-progress", tsMs: T2 },
        { event: "labeled", label: "ready-for-agent", tsMs: T2 },
      ]);
    }
    const first = await runReconcile(w.deps, { maxTimelineFetches: 2 });
    assert.equal(w.timelineFetches, 2);
    assert.equal(first.externalEntries, 2);
    await runReconcile(w.deps, { maxTimelineFetches: 2 });
    assert.equal(w.timelineFetches, 3);
  });
});

describe("timeline replay (pure)", () => {
  test("snapshots collapse same-timestamp events and ignore non-state labels", () => {
    const snaps = replayStateSnapshots([
      { event: "labeled", label: "in-progress", tsMs: T1 },
      { event: "labeled", label: "bug", tsMs: T1 },
      { event: "unlabeled", label: "in-progress", tsMs: T2 },
      { event: "labeled", label: "needs-qa", tsMs: T2 },
    ]);
    assert.deepEqual(snaps, [
      { tsMs: T1, states: ["in-progress"] },
      { tsMs: T2, states: ["needs-qa"] },
    ]);
  });

  test("externalMoves lists every single-state move after the anchor, oldest first", () => {
    const moves = externalMoves(
      [
        { event: "labeled", label: "in-progress", tsMs: T1 },
        { event: "unlabeled", label: "in-progress", tsMs: T1 + 10 },
        { event: "labeled", label: "blocked", tsMs: T1 + 10 },
        { event: "unlabeled", label: "blocked", tsMs: T2 },
        { event: "labeled", label: "parked", tsMs: T2 },
      ],
      "in-progress",
      "parked",
    );
    assert.deepEqual(moves, [
      { tsMs: T1 + 10, from: "in-progress", to: "blocked" },
      { tsMs: T2, from: "blocked", to: "parked" },
    ]);
  });

  test("with no matching anchor one stand-in move records the journal-to-GitHub gap", () => {
    const moves = externalMoves([{ event: "labeled", label: "needs-qa", tsMs: T1 }], "in-progress", "needs-qa");
    assert.deepEqual(moves, [{ tsMs: T1, from: "in-progress", to: "needs-qa" }]);
  });

  test("lastKnownState ignores unwritten and stateless entries", () => {
    assert.equal(lastKnownState([]), null);
    assert.equal(
      lastKnownState([je({ to: "needs-qa" }), je({ kind: "claim-opened", to: null }), je({ kind: "refused", to: "parked", written: false })]),
      "needs-qa",
    );
  });
});

describe("qa-passed exits (INV-3, INV-4, INV-13)", () => {
  test("classifyQaPassedExit decision order is fixed", () => {
    assert.equal(classifyQaPassedExit(live({ state: "MERGED", mergeStateStatus: "DIRTY", checks: "red" })), "closed");
    assert.equal(classifyQaPassedExit(live({ state: "CLOSED" })), "ready-for-agent");
    assert.equal(classifyQaPassedExit(live({ mergeStateStatus: "DIRTY", checks: "green" })), "needs-dev-resume");
    assert.equal(classifyQaPassedExit(live({ checks: "red" })), "needs-dev-resume");
    assert.equal(classifyQaPassedExit(live({ checks: "green" })), "needs-qa");
    assert.equal(classifyQaPassedExit(live({ checks: "green", bodies: [PASS_TRAILER(200)] })), "none");
    assert.equal(classifyQaPassedExit(live({ checks: "green", headSha: "ffff" + HEAD.slice(4), bodies: [PASS_TRAILER(200)] })), "needs-qa");
    assert.equal(classifyQaPassedExit(live({ checks: "green", bodies: ["QA-Verdict: FAIL pr=200 round=1 sha=" + HEAD.slice(0, 12) + " blockers=1 max_severity=high"] })), "needs-qa");
    assert.equal(classifyQaPassedExit(live({ checks: "pending" })), "none");
    assert.equal(classifyQaPassedExit(live({ checks: "unknown" })), "none");
    assert.equal(classifyQaPassedExit(live({ isDraft: true, checks: "red" })), "none");
  });

  test("a red deep-qa-gate folds green for the qa-passed exit; a red CI check still folds red", () => {
    const required = ["test", "deep-qa-gate"];
    const done = "2026-11-04T08:00:00Z";
    // The seam's own fold (the one fetchQaLive calls), fed raw gh rollup entries.
    const foldChecks = (rollup: Array<{ name: string; conclusion: string; completedAt: string }>): QaLivePr["checks"] =>
      foldQaLiveChecks(rollup.map((r) => ({ ...r, status: "COMPLETED" })), required);
    const gateOnly = foldChecks([
      { name: "test", conclusion: "SUCCESS", completedAt: done },
      { name: "deep-qa-gate", conclusion: "FAILURE", completedAt: done },
    ]);
    assert.equal(gateOnly, "green");
    assert.equal(classifyQaPassedExit(live({ checks: gateOnly })), "needs-qa");
    assert.equal(classifyQaPassedExit(live({ checks: gateOnly, bodies: [PASS_TRAILER(200)] })), "none");
    const ciRed = foldChecks([
      { name: "test", conclusion: "FAILURE", completedAt: done },
      { name: "deep-qa-gate", conclusion: "FAILURE", completedAt: done },
    ]);
    assert.equal(ciRed, "red");
    assert.equal(classifyQaPassedExit(live({ checks: ciRed })), "needs-dev-resume");
  });

  test("each qa-passed exit cause routes to its state through the seam with actor reconcile", async () => {
    const { w, add, journal } = world();
    const cases: Array<[number, number, QaLivePr, string]> = [
      [30, 300, live({ number: 300, state: "MERGED" }), "closed"],
      [31, 301, live({ number: 301, state: "CLOSED" }), "ready-for-agent"],
      [32, 302, live({ number: 302, mergeStateStatus: "DIRTY" }), "needs-dev-resume"],
      [33, 303, live({ number: 303, checks: "red" }), "needs-dev-resume"],
      [34, 304, live({ number: 304, checks: "green" }), "needs-qa"],
      [35, 305, live({ number: 305, checks: "pending" }), "none"],
      [36, 306, live({ number: 306, checks: "green", bodies: [PASS_TRAILER(306)] }), "none"],
    ];
    for (const [issue, pr, l] of cases) {
      add(issue, ["qa-passed"]);
      journal(issue).push(je({ to: "qa-passed", evidence: { pr: String(pr) } }));
      w.livePr(pr, l);
      w.prRecord(pr, { number: pr, state: l.state, body: `Closes #${issue}` });
    }
    const report = await runReconcile(w.deps);
    for (const [issue, , , target] of cases) {
      if (target === "none") {
        assert.equal(w.board.issue(issue).labels.join(), "qa-passed", `#${issue}`);
      } else if (target === "closed") {
        assert.equal(w.board.issue(issue).state, "CLOSED");
      } else {
        assert.deepEqual(w.board.issue(issue).labels, [target], `#${issue}`);
      }
    }
    assert.deepEqual(report.qaExits, {
      "needs-dev-resume": 2, "needs-qa": 1, closed: 1, "ready-for-agent": 1, none: 2, unresolved: 0,
    });
    const t = w.appends.find((a) => a.issue === 32 && a.entry.kind === "transition")!.entry;
    assert.equal(t.actor, "reconcile");
    assert.equal(t.to, "needs-dev-resume");
  });

  test("the qa-exit gate verifies the requested target against the live PR", async () => {
    const { w, add } = world();
    add(40, ["qa-passed"]);
    w.livePr(400, live({ number: 400, mergeStateStatus: "DIRTY" }));
    const res = await advance({ issue: 40, to: "needs-qa", evidence: { pr: "400" }, actor: "reconcile" }, w.deps.seam);
    assert.equal(res.ok, false);
    assert.equal("code" in res ? res.code : "", "qa-exit-cause-mismatch");
    assert.equal(w.edits.length, 0);
    const missing = await advance({ issue: 40, to: "needs-dev-resume", actor: "reconcile" }, w.deps.seam);
    assert.equal("code" in missing ? missing.code : "", "evidence-required:pr");
  });

  test("the PR is resolved from pointers: journal evidence, else the single open closing PR, else unresolved with no write", async () => {
    const prs: OpenPrRef[] = [{ number: 7, body: "Closes #50" }, { number: 8, body: "unrelated" }];
    assert.equal(resolveQaPr([je({ to: "qa-passed", evidence: { pr: "99" } })], 50, prs), 99);
    assert.equal(resolveQaPr([], 50, prs), 7);
    assert.equal(resolveQaPr([], 50, [...prs, { number: 9, body: "Fixes #50" }]), null);
    assert.equal(resolveQaPr([], 51, prs), null);
    // #5766: a companion PR that says it does NOT close the issue is no candidate,
    // so the one real closing PR still resolves instead of going ambiguous.
    assert.equal(resolveQaPr([], 50, [...prs, { number: 9, body: "Does not close #50 — #7 does." }]), 7);
    assert.equal(resolveQaPr([], 50, null), null);

    const { w, add } = world();
    add(50, ["qa-passed"]);
    w.prs = [{ number: 7, body: "Closes #50" }, { number: 9, body: "Fixes #50" }];
    const report = await runReconcile(w.deps);
    assert.equal(report.qaExits.unresolved, 1);
    assert.equal(w.edits.length, 0);
  });

  test("resolveQaPr stays draft-agnostic (INV-3) while the PR-covered predicate drops drafts", () => {
    const draft: OpenPrRef[] = [{ number: 7, body: "Closes #50", isDraft: true }];
    assert.equal(resolveQaPr([], 50, draft), 7);
    assert.equal(singleClosingPr(draft, 50), null);
    assert.equal(resolveQaPr([], 50, [...draft, { number: 8, body: "Closes #50", isDraft: false }]), null);
  });

  test("INV-13: only the three qa-passed rows flip to the qa-exit gate; the three caller reconcile rows carry real gates; only needs-dev-resume -> ready-for-agent stays unimplemented", () => {
    for (const to of ["needs-dev-resume", "needs-qa", "ready-for-agent"] as const) {
      assert.equal(findTransition("qa-passed", to)?.gate, "qa-exit", to);
    }
    assert.equal(findTransition("qa-passed", "closed")?.gate, "close");
    assert.equal(findTransition("blocked", "ready-for-agent")?.gate, "unblocked");
    assert.equal(findTransition("in-progress", "needs-dev-resume")?.gate, "claim-released");
    assert.equal(findTransition("in-progress", "ready-for-agent")?.gate, "claim-released");
    assert.equal(findTransition("needs-dev-resume", "ready-for-agent")?.gate, "not-yet-implemented");
  });
});

describe("invalid and zero state (INV-5, INV-6)", () => {
  test("an issue with 2+ state labels is journaled once per label set, listed in the report and never edited", async () => {
    const { w, add } = world();
    add(60, ["needs-qa", "in-progress", "bug"]);
    const first = await runReconcile(w.deps);
    assert.deepEqual(first.invalid, [{ number: 60, labels: ["in-progress", "needs-qa"] }]);
    const e = w.appends.filter((a) => a.issue === 60);
    assert.equal(e.length, 1);
    assert.equal(e[0].entry.kind, "refused");
    assert.equal(e[0].entry.result, "invalid:state-ambiguous");
    assert.equal(e[0].entry.evidence.labels, "in-progress,needs-qa");
    assert.equal(e[0].entry.written, false);
    await runReconcile(w.deps);
    assert.equal(w.appends.filter((a) => a.issue === 60).length, 1);
    w.relabel(60, ["needs-qa", "blocked"]);
    await runReconcile(w.deps);
    assert.equal(w.appends.filter((a) => a.issue === 60).length, 2);
    assert.equal(w.edits.length, 0);
  });

  test("zero state labels relabel to needs-triage through advance; epics, keep-open and wayfinder issues are exempt", async () => {
    const { w, add } = world();
    add(70, ["wontfix"]);
    add(71, [], { body: "## Sub-issues\n- [ ] #72\n" });
    add(72, ["keep-open"]);
    add(73, ["wayfinder:map"]);
    const report = await runReconcile(w.deps);
    assert.deepEqual(report.zeroStateRelabeled, [70]);
    assert.equal(report.zeroStateExempt, 3);
    assert.deepEqual(w.edits, [{ issue: 70, remove: [], add: ["needs-triage"] }]);
    const t = w.appends.find((a) => a.issue === 70 && a.entry.kind === "transition")!.entry;
    assert.equal(t.actor, "reconcile");
    assert.equal(t.reason, "rerouted");
    assert.equal(t.rationale, "zero-state backstop");
    assert.equal(isZeroStateExempt({ labels: ["x"], body: "" }), false);
  });
});

describe("external un-park posts one Hydra-Cap-Reset (INV-7)", () => {
  const setup = () => {
    const ctx = world();
    ctx.add(80, ["ready-for-agent"]);
    ctx.journal(80).push(je({ kind: "transition", to: "parked", reason: "cap:total-claims" }));
    ctx.w.setTimeline(80, [
      { event: "labeled", label: "parked", tsMs: T1 },
      { event: "unlabeled", label: "parked", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    return ctx;
  };

  test("an external parked exit posts the marker exactly once and a second tick posts nothing", async () => {
    const { w } = setup();
    const first = await runReconcile(w.deps);
    assert.equal(first.capResetsPosted, 1);
    const markers = w.posted.filter((p) => p.number === 80 && p.body.startsWith("Hydra-Cap-Reset:"));
    assert.equal(markers.length, 1);
    assert.equal(markers[0].body, `Hydra-Cap-Reset: by=external ts=${new Date(T2).toISOString()}`);
    const second = await runReconcile(w.deps);
    assert.equal(second.capResetsPosted, 0);
    assert.equal(w.posted.filter((p) => p.body.startsWith("Hydra-Cap-Reset:")).length, 1);
  });

  test("an external ready-for-human exit posts the marker once; a hitl-grill exit posts none (#5661 INV-4, INV-5)", async () => {
    const ctx = world();
    ctx.add(81, ["ready-for-agent"]);
    ctx.journal(81).push(je({ kind: "transition", to: "ready-for-human", reason: "deep-qa" }));
    ctx.w.setTimeline(81, [
      { event: "labeled", label: "ready-for-human", tsMs: T1 },
      { event: "unlabeled", label: "ready-for-human", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    const first = await runReconcile(ctx.w.deps);
    assert.equal(first.capResetsPosted, 1);
    assert.equal(ctx.w.posted.filter((p) => p.number === 81 && p.body.startsWith("Hydra-Cap-Reset:")).length, 1);
    assert.equal((await runReconcile(ctx.w.deps)).capResetsPosted, 0);

    const g = world();
    g.add(82, ["ready-for-agent"]);
    g.journal(82).push(je({ kind: "transition", to: "hitl-grill", reason: "x" }));
    g.w.setTimeline(82, [
      { event: "labeled", label: "hitl-grill", tsMs: T1 },
      { event: "unlabeled", label: "hitl-grill", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    assert.equal((await runReconcile(g.w.deps)).capResetsPosted, 0);
  });

  test("the latest human-hold exit wins: parked -> ready-for-human -> ready-for-agent posts one marker at the later ts (#5661 INV-4)", async () => {
    const T3 = T2 + 60 * 60_000;
    const { w, add, journal } = world();
    add(83, ["ready-for-agent"]);
    journal(83).push(je({ kind: "transition", to: "parked", reason: "cap:qa-fail-rounds" }));
    w.setTimeline(83, [
      { event: "labeled", label: "parked", tsMs: T1 },
      { event: "unlabeled", label: "parked", tsMs: T2 },
      { event: "labeled", label: "ready-for-human", tsMs: T2 },
      { event: "unlabeled", label: "ready-for-human", tsMs: T3 },
      { event: "labeled", label: "ready-for-agent", tsMs: T3 },
    ]);
    const report = await runReconcile(w.deps);
    assert.equal(report.capResetsPosted, 1);
    const markers = w.posted.filter((p) => p.number === 83 && p.body.startsWith("Hydra-Cap-Reset:"));
    assert.deepEqual(markers.map((m) => m.body), [`Hydra-Cap-Reset: by=external ts=${new Date(T3).toISOString()}`]);
  });

  test("an external close of a ready-for-human issue journals no marker (#5661 INV-4)", async () => {
    const { w, add, journal } = world();
    add(85, ["ready-for-human"], { state: "CLOSED" });
    journal(85).push(je({ kind: "transition", to: "ready-for-human", reason: "deep-qa" }));
    w.closedRows = [85];
    const report = await runReconcile(w.deps);
    assert.equal(report.capResetsPosted, 0);
    assert.equal(w.posted.filter((p) => p.body.startsWith("Hydra-Cap-Reset:")).length, 0);
    // Sibling shape: the same hold left externally to ready-for-agent still posts one.
    const open = world();
    open.add(86, ["ready-for-agent"]);
    open.journal(86).push(je({ kind: "transition", to: "ready-for-human", reason: "deep-qa" }));
    open.w.setTimeline(86, [
      { event: "labeled", label: "ready-for-human", tsMs: T1 },
      { event: "unlabeled", label: "ready-for-human", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    assert.equal((await runReconcile(open.w.deps)).capResetsPosted, 1);
  });

  test("an existing marker at or after the event suppresses a second one; a later re-park gets its own", async () => {
    const { w } = setup();
    w.setComments(80, [`Hydra-Cap-Reset: by=op ts=${new Date(T2).toISOString()}`]);
    const report = await runReconcile(w.deps);
    assert.equal(report.capResetsPosted, 0);
    assert.equal(w.posted.length, 0);
  });
});

describe("external close and reopen (INV-9)", () => {
  test("a recently closed issue without a terminal closed entry gets one and the retention clock", async () => {
    const { w, add, journal } = world();
    add(90, ["in-progress"], { state: "CLOSED" });
    journal(90).push(je({ to: "in-progress" }));
    add(91, [], { state: "CLOSED" });
    add(92, [], { state: "CLOSED" });
    journal(92).push(je({ to: "closed" }));
    w.closedRows = [90, 91, 92];
    const report = await runReconcile(w.deps);
    assert.equal(report.scanned.recentlyClosed, 3);
    assert.deepEqual(w.expired, [90]);
    const e = w.appends.find((a) => a.issue === 90)!.entry;
    assert.equal(e.kind, "external");
    assert.equal(e.to, "closed");
    assert.equal(w.appends.filter((a) => a.issue === 91 || a.issue === 92).length, 0);
  });

  test("an open issue whose last journal state is closed gets an external reopen entry and PERSIST", async () => {
    const { w, add, journal } = world();
    add(93, ["needs-triage"]);
    journal(93).push(je({ to: "closed" }));
    await runReconcile(w.deps);
    assert.deepEqual(w.persisted, [93]);
    const e = w.appends.find((a) => a.issue === 93)!.entry;
    assert.equal(e.kind, "external");
    assert.equal(e.from, "closed");
    assert.equal(e.to, "needs-triage");
    await runReconcile(w.deps);
    assert.equal(w.persisted.length, 1);
  });
});

describe("report, dry-run and never-throw (INV-10, INV-11)", () => {
  test("the report is persisted with the seam-activity fields and no rollout-mode fields", async () => {
    const { w, add, journal } = world();
    add(100, ["ready-for-agent"]);
    journal(100).push(
      je({ to: "ready-for-agent", ts: NOW - 1000 }),
      je({ kind: "refused", to: "in-progress", result: "refused:design-concept-missing", written: false, ts: NOW - 2000 }),
      je({ to: "in-progress", ts: NOW - 30 * 24 * 3_600_000 }),
    );
    const report = await runReconcile(w.deps);
    assert.equal(w.reports.length, 1);
    assert.equal(report.seamTransitions, 1);
    for (const k of ["mode", "wouldRefuseByReason", "wouldParkByArm"]) assert.ok(!(k in report), k);
    assert.equal(report.scanned.open, 1);
    assert.deepEqual(report.errors, []);
    for (const k of ["invalid", "zeroStateRelabeled", "zeroStateExempt", "externalEntries", "capResetsPosted", "qaExits"] as const) {
      assert.ok(k in report, k);
    }
  });

  test("a failed open-issues read aborts the pass with zero writes", async () => {
    const { w, add } = world();
    add(110, []);
    w.openIssuesFail = true;
    const report = await runReconcile(w.deps);
    assert.deepEqual(report.errors, ["open-issues-read-failed"]);
    assert.equal(w.edits.length, 0);
    assert.equal(w.appends.length, 0);
    assert.equal(w.reports.length, 0);
  });

  test("a per-issue failure is recorded and the loop continues", async () => {
    const { w, add } = world();
    add(120, ["wontfix"]);
    add(121, ["wontfix"]);
    w.journalThrowFor.add(120);
    const report = await runReconcile(w.deps);
    assert.ok(report.errors.includes("issue-failed:#120"));
    assert.deepEqual(report.zeroStateRelabeled, [121]);
    assert.equal(w.reports.length, 1);
  });

  test("dry-run classifies everything and performs no write of any kind", async () => {
    const { w, add, journal } = world();
    add(130, ["wontfix"]);
    add(131, ["qa-passed"]);
    journal(131).push(je({ to: "qa-passed", evidence: { pr: "310" } }));
    w.livePr(310, live({ number: 310, checks: "red" }));
    add(132, ["ready-for-agent"]);
    journal(132).push(je({ to: "parked" }));
    w.setTimeline(132, [
      { event: "labeled", label: "parked", tsMs: T1 },
      { event: "unlabeled", label: "parked", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    const before = w.appends.length;
    const report = await runReconcile(w.deps, { dryRun: true });
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.zeroStateRelabeled, [130]);
    assert.equal(report.qaExits["needs-dev-resume"], 1);
    assert.equal(report.externalEntries, 1);
    assert.equal(report.capResetsPosted, 1);
    assert.equal(w.edits.length, 0);
    assert.equal(w.posted.length, 0);
    assert.equal(w.appends.length, before);
    assert.equal(w.reports.length, 0);
  });
});

describe("report counts only written effects and surfaces failed writes (QA round 1)", () => {
  test("a refused zero-state relabel is an error, not a relabel; a written one still counts", async () => {
    const { w, add } = world();
    add(110, ["wontfix"]);
    w.editFails = true;
    const refused = await runReconcile(w.deps);
    assert.deepEqual(refused.zeroStateRelabeled, []);
    assert.ok(refused.errors.some((e) => e.startsWith("zero-state-refused:#110")), refused.errors.join());
    w.editFails = false;
    const ok = await runReconcile(w.deps);
    assert.deepEqual(ok.zeroStateRelabeled, [110]);
  });

  test("a refused qa-passed exit is an error, not a routed exit; none still counts", async () => {
    const { w, add, journal } = world();
    add(111, ["qa-passed"]);
    journal(111).push(je({ to: "qa-passed", evidence: { pr: "311" } }));
    w.livePr(311, live({ number: 311, checks: "green" }));
    w.prRecord(311, { number: 311, state: "OPEN", body: "Closes #111" });
    w.editFails = true;
    const refused = await runReconcile(w.deps);
    assert.equal(refused.qaExits["needs-qa"], 0);
    assert.ok(refused.errors.some((e) => e.startsWith("qa-exit-refused:#111")), refused.errors.join());
    w.editFails = false;
    const ok = await runReconcile(w.deps);
    assert.equal(ok.qaExits["needs-qa"], 1);
  });

  test("failed PERSIST on reopen and failed expire on close are reported", async () => {
    const { w, add, journal } = world();
    add(112, ["needs-triage"]);
    journal(112).push(je({ to: "closed" }));
    add(113, [], { state: "CLOSED" });
    journal(113).push(je({ to: "in-progress" }));
    w.closedRows = [113];
    w.persistFails = true;
    w.expireFails = true;
    const report = await runReconcile(w.deps);
    assert.ok(report.errors.includes("persist-failed:#112"), report.errors.join());
    assert.ok(report.errors.includes("expire-failed:#113"), report.errors.join());
  });

  test("a failed cap-reset post leaves the diff unchanged so the next tick retries and posts the marker", async () => {
    const { w, add, journal } = world();
    add(114, ["ready-for-agent"]);
    journal(114).push(je({ kind: "transition", to: "parked", reason: "cap:total-claims" }));
    w.setTimeline(114, [
      { event: "labeled", label: "parked", tsMs: T1 },
      { event: "unlabeled", label: "parked", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    w.postFails = true;
    const first = await runReconcile(w.deps);
    assert.ok(first.errors.some((e) => e.startsWith("cap-reset-failed:#114")));
    assert.equal(w.appends.filter((a) => a.issue === 114).length, 0);
    w.postFails = false;
    const second = await runReconcile(w.deps);
    assert.equal(w.posted.filter((p) => p.number === 114 && p.body.startsWith("Hydra-Cap-Reset:")).length, 1);
    assert.equal(second.externalEntries, 1);
  });

  test("INV-10 tally scope is open issues only: a closed issue's journal is not counted", async () => {
    const { w, add, journal } = world();
    add(115, ["ready-for-agent"]);
    journal(115).push(je({ kind: "transition", ts: NOW - 1000, to: "ready-for-agent" }));
    add(116, [], { state: "CLOSED" });
    journal(116).push(je({ kind: "transition", ts: NOW - 1000, to: "closed", written: true }));
    w.closedRows = [116];
    const report = await runReconcile(w.deps);
    assert.equal(report.seamTransitions, 1);
  });
});

describe("PR-covered ready-for-agent promotion (#5489)", () => {
  const closing = (n: number, over: Partial<OpenPrRef> = {}): OpenPrRef => ({ number: 900 + n, body: `Closes #${n}`, ...over });

  test("a ready-for-agent issue with one open non-draft closing PR routes to needs-qa through the seam with actor reconcile and evidence.pr", async () => {
    const { w, add, journal } = world();
    add(500, ["ready-for-agent"]);
    w.prs = [closing(500)];
    w.prRecord(1400, { number: 1400, state: "OPEN", body: "Closes #500" });
    const report = await runReconcile(w.deps);
    assert.deepEqual(w.edits, [{ issue: 500, remove: ["ready-for-agent"], add: ["needs-qa"] }]);
    assert.deepEqual(report.prCovered, { promoted: 1, ambiguous: 0, claimHeld: 0, refused: 0, skippedQaFail: 0 });
    const entry = w.board.journal(500).find((e) => e.to === "needs-qa");
    assert.equal(entry?.actor, RECONCILE_ACTOR);
    assert.equal(entry?.evidence?.pr, "1400");
  });

  test("a draft PR is not a candidate: no write", async () => {
    const { w, add } = world();
    add(501, ["ready-for-agent"]);
    w.prs = [closing(501, { isDraft: true })];
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.deepEqual(report.prCovered, { promoted: 0, ambiguous: 0, claimHeld: 0, refused: 0, skippedQaFail: 0 });
  });

  test("2+ closing PRs are ambiguous: counted, no write", async () => {
    const { w, add } = world();
    add(502, ["ready-for-agent"]);
    w.prs = [closing(502), { number: 7777, body: "Fixes #502" }];
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.equal(report.prCovered.ambiguous, 1);
  });

  test("a held dispatch claim skips the promotion; a failed claim read is an error with no write", async () => {
    const { w, add } = world();
    add(503, ["ready-for-agent"]);
    add(504, ["ready-for-agent"]);
    w.prs = [closing(503), closing(504)];
    w.deps.seam.journal.readClaim = async (_r, n) =>
      n === 503
        ? { ok: true, claim: { dispatchId: "d", class: "dev_orch", run: "r", artifactHash: null, openedAt: NOW } as never }
        : { ok: false, error: "x" };
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.equal(report.prCovered.claimHeld, 1);
    assert.ok(report.errors.includes("claim-read-failed:#504"));
  });

  test("an issue the last QA-FAIL bounced needs-qa -> ready-for-agent is not re-promoted; a stale older bounce does not block", async () => {
    const { w, add, journal } = world();
    add(540, ["ready-for-agent"]);
    add(541, ["ready-for-agent"]);
    w.prs = [closing(540), closing(541)];
    w.prRecord(1440, { number: 1440, state: "OPEN", body: "Closes #540" });
    w.prRecord(1441, { number: 1441, state: "OPEN", body: "Closes #541" });
    journal(540).push(je({ from: "needs-qa", to: "ready-for-agent", ts: NOW - 500 }));
    journal(541).push(je({ from: "needs-qa", to: "ready-for-agent", ts: NOW - 900 }), je({ from: "in-progress", to: "ready-for-agent", ts: NOW - 400 }));
    const report = await runReconcile(w.deps);
    assert.deepEqual(w.edits.map((e) => e.issue), [541]);
    assert.equal(report.prCovered.promoted, 1);
    assert.equal(report.prCovered.skippedQaFail, 1);
  });

  test("a needs-qa exit older than the skip window no longer blocks re-promotion once the PR is still open (#5489 expiry)", async () => {
    const { w, add, journal } = world();
    add(570, ["ready-for-agent"]);
    w.prs = [closing(570)];
    w.prRecord(1470, { number: 1470, state: "OPEN", body: "Closes #570" });
    journal(570).push(je({ from: "needs-qa", to: "ready-for-agent", ts: NOW - PR_COVERED_QA_BOUNCE_SKIP_MS - 1000 }));
    const report = await runReconcile(w.deps);
    assert.deepEqual(w.edits.map((e) => e.issue), [570]);
    assert.equal(report.prCovered.promoted, 1);
    assert.equal(report.prCovered.skippedQaFail, 0);
  });

  test("an external needs-qa -> ready-for-agent move detected in the same pass is not undone by a re-promote", async () => {
    const { w, add, journal } = world();
    add(560, ["ready-for-agent"]);
    w.prs = [closing(560)];
    w.prRecord(1460, { number: 1460, state: "OPEN", body: "Closes #560" });
    journal(560).push(je({ from: "in-progress", to: "needs-qa", ts: NOW - 900 }));
    w.setTimeline(560, [
      { event: "labeled", label: "needs-qa", tsMs: T1 },
      { event: "unlabeled", label: "needs-qa", tsMs: T2 },
      { event: "labeled", label: "ready-for-agent", tsMs: T2 },
    ]);
    const report = await runReconcile(w.deps);
    assert.equal(report.externalEntries, 1);
    assert.equal(w.edits.length, 0);
    assert.equal(report.prCovered.promoted, 0);
    assert.equal(report.prCovered.skippedQaFail, 1);
    assert.equal(lastKnownState(w.board.journal(560)), "ready-for-agent");
  });

  test("a journal still at needs-qa while GitHub reads ready-for-agent is skipped even when the timeline budget is spent", async () => {
    const { w, add, journal } = world();
    add(561, ["ready-for-agent"]);
    w.prs = [closing(561)];
    w.prRecord(1461, { number: 1461, state: "OPEN", body: "Closes #561" });
    journal(561).push(je({ from: "in-progress", to: "needs-qa", ts: NOW - 900 }));
    const report = await runReconcile(w.deps, { maxTimelineFetches: 0 });
    assert.equal(w.timelineFetches, 0);
    assert.equal(w.edits.length, 0);
    assert.equal(report.prCovered.skippedQaFail, 1);
  });

  test("a failed journal read defers the PR-covered promotion: no write, journal-read-failed reported (fail-closed guard)", async () => {
    const { w, add } = world();
    add(570, ["ready-for-agent"]);
    w.prs = [closing(570)];
    w.prRecord(1470, { number: 1470, state: "OPEN", body: "Closes #570" });
    w.deps.seam.journal.read = async () => ({ ok: false, error: "redis down" }) as never;
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.equal(report.prCovered.promoted, 0);
    assert.ok(report.errors.includes("journal-read-failed:#570"));
  });

  test("a seam refusal counts refused with the pr-covered-refused error and no promotion", async () => {
    const { w, add } = world();
    add(550, ["ready-for-agent"]);
    w.prs = [closing(550)];
    // no prRecords entry for the PR: the pr-open gate cannot confirm it
    const report = await runReconcile(w.deps);
    assert.equal(report.prCovered.refused, 1);
    assert.equal(report.prCovered.promoted, 0);
    assert.ok(report.errors.some((e) => e.startsWith("pr-covered-refused:#550:")));
  });

  test("closingPrs is the one candidate predicate: drafts dropped, order kept", () => {
    // #5766: the candidate filter asks the PR refs module — a negated ref (#4) is
    // not a candidate, the colon form (#5) is.
    const prs: OpenPrRef[] = [
      { number: 1, body: "Closes #9" },
      { number: 2, body: "Closes #9", isDraft: true },
      { number: 3, body: "Fixes #9" },
      { number: 4, body: "This does not close #9" },
      { number: 5, body: "Closes: #9" },
    ];
    assert.deepEqual(closingPrs(prs, 9).map((p) => p.number), [1, 3, 5]);
    assert.equal(singleClosingPr(prs.slice(0, 2), 9), 1);
  });

  // #5766 (epic #5762) acceptance: reconcile's candidate filter and the pr-open
  // gate give the SAME answer for every row of the shared truth table, so a PR
  // reconcile promotes on can never be one the gate then refuses (or vice versa).
  test("closingPrs, singleClosingPr and resolveQaPr agree with the pr-open gate on every truth-table row", () => {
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
        const gate = gatePrOpen(
          { issue: n, from: "in-progress", to: "needs-qa", flags: [], evidence: { pr: "55" } },
          { pr: { ok: true, value: { number: 55, state: "OPEN", body: row.body } } },
        );
        assert.ok(gate.code === "ok" || gate.code === "pr-does-not-close-issue", `gate code ${gate.code} — ${row.name}`);
        const prs: OpenPrRef[] = [{ number: 55, body: row.body }];
        const label = `#${n} — ${row.name}`;
        assert.equal(closingPrs(prs, n).length === 1, gate.ok, `closingPrs vs gate ${label}`);
        assert.equal(singleClosingPr(prs, n) === 55, gate.ok, `singleClosingPr vs gate ${label}`);
        assert.equal(resolveQaPr([], n, prs) === 55, gate.ok, `resolveQaPr vs gate ${label}`);
        assert.equal(gate.ok, row.closing.includes(n), `gate vs table ${label}`);
      }
    }
    // Only a body that names no hash-number at all may go unprobed.
    assert.deepEqual(zeroProbeRows, ["empty body"]);
    assert.ok(probes >= rows.length - zeroProbeRows.length, `every other row is probed at least once (${probes} probes)`);
  });

  test("promotions are bounded per pass", async () => {
    const { w, add } = world();
    for (const n of [510, 511, 512]) {
      add(n, ["ready-for-agent"]);
      w.prs.push(closing(n));
      w.prRecord(900 + n, { number: 900 + n, state: "OPEN", body: `Closes #${n}` });
    }
    const report = await runReconcile(w.deps, { maxPrCoveredPromotions: 2 });
    assert.equal(report.prCovered.promoted, 2);
    assert.equal(w.edits.length, 2);
  });

  test("needs-dev-resume and in-progress rows with an open closing PR get no write from this arm", async () => {
    const { w, add } = world();
    add(520, ["needs-dev-resume"]);
    add(521, ["in-progress"]);
    w.prs = [closing(520), closing(521)];
    w.prRecord(1420, { number: 1420, state: "OPEN", body: "Closes #520" });
    w.prRecord(1421, { number: 1421, state: "OPEN", body: "Closes #521" });
    const report = await runReconcile(w.deps);
    assert.equal(w.edits.length, 0);
    assert.deepEqual(report.prCovered, { promoted: 0, ambiguous: 0, claimHeld: 0, refused: 0, skippedQaFail: 0 });
    assert.equal(report.errors.length, 0);
  });

  test("a failed open-PR read does nothing; dry-run counts a would-promote and writes nothing", async () => {
    const { w, add } = world();
    add(530, ["ready-for-agent"]);
    w.prs = [closing(530)];
    const dry = await runReconcile(w.deps, { dryRun: true });
    assert.equal(dry.prCovered.promoted, 1);
    assert.equal(w.edits.length, 0);
    w.deps.listOpenPrs = async () => ({ ok: false });
    const failed = await runReconcile(w.deps);
    assert.equal(failed.prCovered.promoted, 0);
    assert.equal(w.edits.length, 0);
  });

  test("singleClosingPr: one closing PR, drafts removed, ambiguity and null read", () => {
    const prs: OpenPrRef[] = [{ number: 1, body: "Closes #9" }, { number: 2, body: "Closes #9", isDraft: true }];
    assert.equal(singleClosingPr(prs, 9), 1);
    assert.equal(singleClosingPr([...prs, { number: 3, body: "Closes #9" }], 9), null);
    assert.equal(singleClosingPr(prs, 10), null);
    assert.equal(singleClosingPr(null, 9), null);
  });
});

describe("one home for the SeamDeps fake (epic #5796)", () => {
  test("no test/*.test.mts builds its own SeamDeps: every member lives in test/_helpers/lifecycle-board.mts", () => {
    // Patterns are assembled so this file does not match itself.
    const forbidden = [new RegExp([":\\s*Seam", "Deps\\s*=(?!>)"].join("")), new RegExp(["satisfies\\s+Seam", "Deps"].join("")), new RegExp(["as unknown as Seam", "Deps"].join("")), new RegExp(["expireOn", "Close:"].join(""))];
    const dir = new URL("./", import.meta.url);
    const offenders: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".test.mts"))) {
      const src = readFileSync(new URL(name, dir), "utf8");
      for (const pattern of forbidden) if (pattern.test(src)) offenders.push(`${name}: ${pattern}`);
    }
    assert.deepEqual(offenders, []);
  });
});
