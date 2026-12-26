/**
 * test/target-board-move.test.mts — the Target board move core: repo fence,
 * closed state set, transition table, one-write label swap, result codes.
 * Driven through an in-memory fake adapter (no gh, no network, no Redis).
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ORCH_BOARD_LABELS } from "../src/board-labels.ts";
import { resolveGithubRepo } from "../src/github/issues.ts";
import { TARGET_BOARD_LABELS } from "../src/target-board-labels.ts";
import {
  TARGET_STATES,
  TARGET_TRANSITIONS,
  moveTargetBoardIssue,
  type GhAdapter,
  type GhResponse,
} from "../src/target/board-move.ts";
import { parseMoveArgs, runMove } from "../scripts/target/target-board-move.ts";
import { useTargetRegistry } from "./_helpers/target-registry.mts";

const REPO = "acme/target";

interface FakeOpts {
  labels: string[];
  state?: "open" | "closed";
  pullRequest?: boolean;
  failGet?: boolean;
  /** The anchor's own issue body. */
  body?: string;
  /** Other issues the guard may read, keyed by issue number. */
  others?: Record<number, { state: string; body?: string; pull_request?: object }>;
  /** The anchor's own issue number; any other unlisted issue read is unreadable. */
  anchorNumber?: number;
  failPut?: boolean;
  failPatch?: boolean;
  echoWrong?: boolean;
}

function fake(opts: FakeOpts) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const adapter: GhAdapter = {
    api(method, path, body): GhResponse {
      calls.push({ method, path, body });
      if (method === "GET") {
        if (opts.failGet) return { ok: false, status: 500 };
        const other = /\/issues\/(\d+)$/.exec(path);
        const peer = other ? opts.others?.[Number(other[1])] : undefined;
        if (peer) return { ok: true, status: 200, json: { ...peer, labels: [] } };
        // With `others` set, any issue read other than the anchor (491) and a listed peer is unreadable.
        if (opts.others && other && other[1] !== String(opts.anchorNumber ?? 491)) return { ok: false, status: 404 };
        return {
          ok: true,
          status: 200,
          json: {
            state: opts.state ?? "open",
            labels: opts.labels.map((name) => ({ name })),
            ...(opts.body !== undefined ? { body: opts.body } : {}),
            ...(opts.pullRequest ? { pull_request: {} } : {}),
          },
        };
      }
      if (method === "PUT") {
        if (opts.failPut) return { ok: false, status: 422 };
        const set = (body as { labels: string[] }).labels;
        return { ok: true, status: 200, json: (opts.echoWrong ? [] : set).map((name) => ({ name })) };
      }
      if (opts.failPatch) return { ok: false, status: 500 };
      return { ok: true, status: 200, json: {} };
    },
  };
  return { adapter, calls };
}

describe("moveTargetBoardIssue", () => {
  let undoRegistry: () => void;
  let savedOrch: string | undefined;
  beforeEach(() => {
    savedOrch = process.env.HYDRA_GITHUB_REPO;
    undoRegistry = useTargetRegistry([{ id: "target", repo: REPO }]);
  });
  afterEach(() => {
    undoRegistry();
    if (savedOrch === undefined) delete process.env.HYDRA_GITHUB_REPO;
    else process.env.HYDRA_GITHUB_REPO = savedOrch;
  });

  test("with no single active Target the move is refused before any request", (t) => {
    t.after(useTargetRegistry([{ id: "alpha" }, { id: "beta" }]));
    const { adapter, calls } = fake({ labels: ["ready-for-agent"] });
    const r = moveTargetBoardIssue({ issue: 7, to: "in-progress" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 7, code: "target-unresolved", written: false });
    assert.equal(calls.length, 0);
  });

  test("with two active Targets a move naming a Target id acts on that Target's repo alone", (t) => {
    t.after(useTargetRegistry([{ id: "alpha", repo: "acme/alpha" }, { id: "beta", repo: "acme/beta" }]));
    const { adapter, calls } = fake({ labels: ["ready-for-agent"] });
    const r = moveTargetBoardIssue({ issue: 7, targetId: "beta", to: "in-progress" }, adapter);
    assert.equal(r.ok, true);
    assert.ok(calls.length >= 2);
    for (const c of calls) assert.match(c.path, /^repos\/acme\/beta\/issues\/7(\/labels)?$/);
  });

  test("an unknown or retired Target id is refused target-unresolved before any request", (t) => {
    t.after(useTargetRegistry([{ id: "alpha", repo: "acme/alpha" }, { id: "gone", repo: "acme/gone", lifecycle: "retired" }]));
    for (const targetId of ["ghost", "gone"]) {
      const { adapter, calls } = fake({ labels: ["ready-for-agent"] });
      const r = moveTargetBoardIssue({ issue: 7, targetId, to: "in-progress" }, adapter);
      assert.deepEqual(r, { ok: false, issue: 7, code: "target-unresolved", written: false }, targetId);
      assert.equal(calls.length, 0, targetId);
    }
  });

  test("a named Target whose repo is the Orchestrator's is still refused orchestrator-repo-refused", (t) => {
    t.after(useTargetRegistry([{ id: "alpha" }, { id: "orch", repo: resolveGithubRepo() }]));
    const { adapter, calls } = fake({ labels: ["ready-for-agent"] });
    const r = moveTargetBoardIssue({ issue: 7, targetId: "orch", to: "in-progress" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 7, code: "orchestrator-repo-refused", written: false });
    assert.equal(calls.length, 0);
  });

  test("refuses the Orchestrator repo before issuing any request", (t) => {
    t.after(useTargetRegistry([{ id: "orch", repo: resolveGithubRepo() }]));
    const { adapter, calls } = fake({ labels: ["ready-for-agent"] });
    const r = moveTargetBoardIssue({ issue: 7, to: "in-progress" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 7, code: "orchestrator-repo-refused", written: false });
    assert.equal(calls.length, 0);
  });

  test("every request path stays under the Target repo's issue", () => {
    const { adapter, calls } = fake({ labels: ["in-progress"] });
    moveTargetBoardIssue({ issue: 7, to: "closed" }, adapter);
    assert.ok(calls.length >= 3);
    for (const c of calls) assert.match(c.path, new RegExp(`^repos/${REPO}/issues/7(/labels)?$`));
  });

  test("table spellings are exactly the manifest vocabulary", () => {
    const manifest = new Set<string>([...Object.values(TARGET_BOARD_LABELS), ORCH_BOARD_LABELS.needs_dev_resume]);
    for (const s of TARGET_STATES) assert.ok(manifest.has(s), `${s} not in manifest`);
    assert.equal(new Set(TARGET_STATES).size, 10);
    for (const row of TARGET_TRANSITIONS) {
      assert.ok(TARGET_STATES.includes(row.from) || row.from === "none", `from ${row.from}`);
      assert.ok(TARGET_STATES.includes(row.to) || row.to === "none" || row.to === "closed", `to ${row.to}`);
      for (const a of row.add ?? []) assert.ok(manifest.has(a), `add ${a}`);
    }
  });

  test("the table holds exactly the shipped playbook moves", () => {
    const pairs = TARGET_TRANSITIONS.map((r) => `${r.from}>${r.to}`).sort();
    const expected = [
      "ready-for-agent>in-progress", "needs-dev-resume>needs-qa", "in-progress>none", "needs-qa>none",
      "needs-qa>reframe", "in-progress>reframe", "ready-for-agent>reframe", "needs-triage>ready-for-agent",
      "needs-triage>ready-for-human", "blocked>ready-for-agent", "reframe>ready-for-agent",
      "in-progress>needs-qa", "in-progress>ready-for-agent", "reframe>needs-dev-resume",
      "ready-for-human>ready-for-agent", "ready-for-human>blocked", "none>in-progress", "none>needs-dev-resume", "none>needs-triage",
      "ready-for-agent>ready-for-human", "ready-for-agent>blocked",
      "in-progress>ready-for-human", "in-progress>blocked",
      ...["needs-triage", "blocked", "reframe", "in-progress", "ready-for-agent", "ready-for-human"].map(
        (f) => `${f}>closed`,
      ),
    ].sort();
    assert.deepEqual(pairs, expected);
  });

  test("a legal move is one PUT of the full set; flag labels survive", () => {
    const { adapter, calls } = fake({ labels: ["ready-for-agent", "money-critical", "cleanup-scan"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "in-progress" }, adapter);
    assert.deepEqual(r, { ok: true, issue: 9, from: "ready-for-agent", to: "in-progress", labels: ["money-critical", "cleanup-scan", "in-progress"] });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
    assert.deepEqual(calls[1].body, { labels: ["money-critical", "cleanup-scan", "in-progress"] });
  });

  test("an illegal move is refused and writes nothing", () => {
    const { adapter, calls } = fake({ labels: ["needs-qa"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "ready-for-agent" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 9, code: "illegal-transition", written: false });
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });

  test("an unknown target state is refused before any request", () => {
    const { adapter, calls } = fake({ labels: ["needs-qa"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "qa-passed" }, adapter);
    assert.equal(r.ok === false && r.code, "unknown-target-state");
    assert.equal(calls.length, 0);
  });

  test("the QA FAIL bounce stamps the reframe pair", () => {
    const { adapter } = fake({ labels: ["needs-qa", "money-critical"] });
    const r = moveTargetBoardIssue({ issue: 3, to: "reframe" }, adapter);
    assert.ok(r.ok);
    assert.deepEqual([...r.labels].sort(), ["money-critical", "ready-for-human", "reframe"]);
  });

  test("the reframe pair reads as reframe and a requeue drops both", () => {
    const { adapter } = fake({ labels: ["reframe", "ready-for-human", "wire-or-retire"] });
    const r = moveTargetBoardIssue({ issue: 3, to: "ready-for-agent" }, adapter);
    assert.deepEqual(r, { ok: true, issue: 3, from: "reframe", to: "ready-for-agent", labels: ["wire-or-retire", "ready-for-agent"] });
  });

  test("the reframe pair moves to needs-dev-resume and drops both", () => {
    const { adapter, calls } = fake({ labels: ["reframe", "ready-for-human", "money-critical"] });
    const r = moveTargetBoardIssue({ issue: 357, to: "needs-dev-resume" }, adapter);
    assert.deepEqual(r, { ok: true, issue: 357, from: "reframe", to: "needs-dev-resume", labels: ["money-critical", "needs-dev-resume"] });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
  });

  test("bare ready-for-human and reframe>needs-qa stay refused", () => {
    for (const [labels, to] of [[["ready-for-human"], "needs-dev-resume"], [["reframe", "ready-for-human"], "needs-qa"]] as const) {
      const { adapter, calls } = fake({ labels: [...labels] });
      const r = moveTargetBoardIssue({ issue: 9, to }, adapter);
      assert.deepEqual(r, { ok: false, issue: 9, code: "illegal-transition", written: false });
      assert.deepEqual(calls.map((c) => c.method), ["GET"]);
    }
  });

  test("a bare ready-for-human issue closes with either reason; flag labels survive", () => {
    for (const [closeReason, expected] of [["not_planned", "not_planned"], [undefined, "completed"]] as const) {
      const { adapter, calls } = fake({ labels: ["ready-for-human", "money-critical"] });
      const r = moveTargetBoardIssue({ issue: 401, to: "closed", closeReason }, adapter);
      assert.deepEqual(r, { ok: true, issue: 401, from: "ready-for-human", to: "closed", labels: ["money-critical"] });
      assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT", "PATCH"]);
      assert.deepEqual(calls[1].body, { labels: ["money-critical"] });
      assert.deepEqual(calls[2].body, { state: "closed", state_reason: expected });
    }
  });

  test("a bare ready-for-human issue is promoted to ready-for-agent in one PUT", () => {
    const { adapter, calls } = fake({ labels: ["ready-for-human", "money-critical"] });
    const r = moveTargetBoardIssue({ issue: 401, to: "ready-for-agent" }, adapter);
    assert.deepEqual(r, {
      ok: true,
      issue: 401,
      from: "ready-for-human",
      to: "ready-for-agent",
      labels: ["money-critical", "ready-for-agent"],
    });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
    assert.deepEqual(calls[1].body, { labels: ["money-critical", "ready-for-agent"] });
  });

  for (const [from, to] of [
    ["ready-for-agent", "ready-for-human"],
    ["in-progress", "ready-for-human"],
  ] as const) {
    test(`${from} moves to ${to} in one PUT; flag labels survive`, () => {
      const { adapter, calls } = fake({ labels: [from, "money-critical"] });
      const r = moveTargetBoardIssue({ issue: 491, to }, adapter);
      assert.deepEqual(r, { ok: true, issue: 491, from, to, labels: ["money-critical", to] });
      assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
      assert.deepEqual(calls[1].body, { labels: ["money-critical", to] });
    });
  }

  for (const from of ["ready-for-agent", "in-progress", "ready-for-human"] as const) {
    test(`${from} moves to blocked once an open blocker is confirmed`, () => {
      const { adapter, calls } = fake({
        labels: [from, "money-critical"],
        body: "Slice.\n\nBlocked by #77",
        others: { 77: { state: "open", body: "Upstream work." } },
      });
      const r = moveTargetBoardIssue({ issue: 491, to: "blocked" }, adapter);
      assert.deepEqual(r, { ok: true, issue: 491, from, to: "blocked", labels: ["money-critical", "blocked"] });
      assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "PUT"]);
      assert.deepEqual(calls[2].body, { labels: ["money-critical", "blocked"] });
    });
  }

  test("ready-for-human to blocked without a confirmable blocker is refused with no write", () => {
    const { adapter, calls } = fake({ labels: ["ready-for-human"], body: "Just a body." });
    const r = moveTargetBoardIssue({ issue: 491, to: "blocked" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 491, code: "blocker-unconfirmed", written: false });
    assert.ok(!calls.some((c) => c.method === "PUT"));
  });

  test("a blocker is confirmed past a self-reference, a PR and a closed issue to a later open one", () => {
    const { adapter } = fake({
      labels: ["in-progress"],
      body: "Blocked by #491\nBlocked by #70\nBlocked by #71\nBlocked by #72",
      others: { 70: { state: "open", pull_request: {} }, 71: { state: "closed" }, 72: { state: "open" } },
    });
    assert.ok(moveTargetBoardIssue({ issue: 491, to: "blocked" }, adapter).ok);
  });

  test("a self-reference alone, or a PR-typed blocker alone, never confirms a blocker", () => {
    for (const [body, others] of [
      ["Blocked by #491", {}],
      ["Blocked by #70", { 70: { state: "open", pull_request: {} } }],
    ] as [string, FakeOpts["others"]][]) {
      const { adapter, calls } = fake({ labels: ["in-progress"], body, others });
      const r = moveTargetBoardIssue({ issue: 491, to: "blocked" }, adapter);
      assert.deepEqual(r, { ok: false, issue: 491, code: "blocker-unconfirmed", written: false });
      assert.ok(!calls.some((c) => c.method === "PUT"));
    }
  });

  test("the guard reads a non-anchor-491 issue number from the request, not a hardcoded one", () => {
    const { adapter } = fake({
      labels: ["in-progress"], anchorNumber: 12,
      body: "Blocked by #77", others: { 77: { state: "open" } },
    });
    assert.ok(moveTargetBoardIssue({ issue: 12, to: "blocked" }, adapter).ok);
  });

  for (const [name, body, others] of [
    ["no Blocked by line", "Just a body.", {}],
    ["blocker closed", "Blocked by #77", { 77: { state: "closed" } }],
    ["blocker unreadable", "Blocked by #77", {}],
    ["mutual block", "Blocked by #77", { 77: { state: "open", body: "Blocked by #491" } }],
  ] as [string, string, FakeOpts["others"]][]) {
    test(`a move to blocked is refused with no write: ${name}`, () => {
      const { adapter, calls } = fake({ labels: ["in-progress"], body, others });
      const r = moveTargetBoardIssue({ issue: 491, to: "blocked" }, adapter);
      assert.deepEqual(r, { ok: false, issue: 491, code: "blocker-unconfirmed", written: false });
      assert.ok(!calls.some((c) => c.method === "PUT"));
    });
  }

  test("no other state gains a move into ready-for-human or blocked", () => {
    for (const [from, to, code] of [
      ["blocked", "ready-for-human", "illegal-transition"],
      ["needs-qa", "ready-for-human", "illegal-transition"],
      ["needs-qa", "blocked", "illegal-transition"],
      ["needs-dev-resume", "blocked", "illegal-transition"],
      ["money-critical", "blocked", "state-missing"],
    ] as const) {
      const { adapter, calls } = fake({ labels: [from] });
      const r = moveTargetBoardIssue({ issue: 9, to }, adapter);
      assert.deepEqual(r, { ok: false, issue: 9, code, written: false }, `${from}>${to}`);
      assert.deepEqual(calls.map((c) => c.method), ["GET"], `${from}>${to}`);
    }
  });

  test("none clears the state label and adds nothing", () => {
    const { adapter } = fake({ labels: ["in-progress", "design-qa"] });
    const r = moveTargetBoardIssue({ issue: 3, to: "none" }, adapter);
    assert.ok(r.ok);
    assert.deepEqual(r.labels, ["design-qa"]);
  });

  test("closed strips state labels by PUT, then PATCHes with the reason", () => {
    const { adapter, calls } = fake({ labels: ["blocked", "money-critical"] });
    const r = moveTargetBoardIssue({ issue: 4, to: "closed", closeReason: "not_planned" }, adapter);
    assert.ok(r.ok);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT", "PATCH"]);
    assert.deepEqual(calls[1].body, { labels: ["money-critical"] });
    assert.deepEqual(calls[2].body, { state: "closed", state_reason: "not_planned" });
  });

  test("closed is not attempted when the label write fails", () => {
    const { adapter, calls } = fake({ labels: ["blocked"], failPut: true });
    const r = moveTargetBoardIssue({ issue: 4, to: "closed" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 4, code: "write-failed", written: false });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
  });

  test("a failed close after the label write reports written:true", () => {
    const { adapter } = fake({ labels: ["blocked"], failPatch: true });
    const r = moveTargetBoardIssue({ issue: 4, to: "closed" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 4, code: "write-failed", written: true });
  });

  test("an unechoed label set is write-unverified", () => {
    const { adapter } = fake({ labels: ["ready-for-agent"], echoWrong: true });
    const r = moveTargetBoardIssue({ issue: 4, to: "in-progress" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 4, code: "write-unverified", written: true });
  });

  test("read-side refusals", () => {
    const cases: [FakeOpts, string][] = [
      [{ labels: [], failGet: true }, "fetch-failed"],
      [{ labels: ["in-progress"], pullRequest: true }, "not-an-issue"],
      [{ labels: ["in-progress"], state: "closed" }, "issue-closed"],
      [{ labels: ["money-critical"] }, "state-missing"],
      [{ labels: ["in-progress", "needs-qa"] }, "state-ambiguous"],
    ];
    for (const [opts, code] of cases) {
      const { adapter, calls } = fake(opts);
      const r = moveTargetBoardIssue({ issue: 1, to: "needs-qa" }, adapter);
      assert.equal(r.ok === false && r.code, code);
      assert.ok(calls.every((c) => c.method === "GET"));
    }
  });

  test("a no-state issue enters in-progress in one PUT; flag labels survive", () => {
    const { adapter, calls } = fake({ labels: ["money-critical", "enhancement"] });
    const r = moveTargetBoardIssue({ issue: 464, to: "in-progress" }, adapter);
    const labels = ["money-critical", "enhancement", "in-progress"];
    assert.deepEqual(r, { ok: true, issue: 464, from: "none", to: "in-progress", labels });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
    assert.deepEqual(calls[1].body, { labels });
  });

  for (const to of ["needs-dev-resume", "needs-triage"]) {
    test(`a no-state issue enters ${to} in one PUT; flag labels survive`, () => {
      const { adapter, calls } = fake({ labels: ["money-critical"] });
      const r = moveTargetBoardIssue({ issue: 509, to }, adapter);
      const labels = ["money-critical", to];
      assert.deepEqual(r, { ok: true, issue: 509, from: "none", to, labels });
      assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
      assert.deepEqual(calls[1].body, { labels });
    });
  }

  test("a no-state issue is refused state-missing for every other target", () => {
    const entries = ["in-progress", "needs-dev-resume", "needs-triage"];
    for (const to of [...TARGET_STATES.filter((s) => !entries.includes(s)), "none", "closed"]) {
      const { adapter, calls } = fake({ labels: ["money-critical"] });
      const r = moveTargetBoardIssue({ issue: 464, to }, adapter);
      assert.deepEqual(r, { ok: false, issue: 464, code: "state-missing", written: false }, to);
      assert.deepEqual(calls.map((c) => c.method), ["GET"], to);
    }
  });

  test("already in the target state is a noop with no write", () => {
    const { adapter, calls } = fake({ labels: ["in-progress"] });
    const r = moveTargetBoardIssue({ issue: 1, to: "in-progress" }, adapter);
    assert.ok(r.ok && r.noop);
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
    const closed = fake({ labels: [], state: "closed" });
    const c = moveTargetBoardIssue({ issue: 1, to: "closed" }, closed.adapter);
    assert.ok(c.ok && c.noop);
    assert.equal(closed.calls.length, 1);
  });
});

describe("fromAny reframe (normalise path)", () => {
  let undoRegistry: () => void;
  beforeEach(() => {
    undoRegistry = useTargetRegistry([{ id: "target", repo: REPO }]);
  });
  afterEach(() => undoRegistry());

  for (const labels of [
    ["in-progress", "ready-for-agent", "money-critical"],
    ["needs-triage"],
    ["blocked"],
    ["needs-dev-resume"],
    ["money-critical"],
  ]) {
    test(`reframe lands from [${labels.join(",")}] and keeps flag labels`, () => {
      const { adapter, calls } = fake({ labels });
      const r = moveTargetBoardIssue({ issue: 9, to: "reframe", fromAny: true }, adapter);
      assert.ok(r.ok, JSON.stringify(r));
      assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT"]);
      const put = (calls[1].body as { labels: string[] }).labels;
      assert.ok(put.includes("reframe"));
      assert.ok(!put.some((l) => ["in-progress", "ready-for-agent", "needs-triage", "blocked", "needs-dev-resume"].includes(l)));
      assert.equal(put.includes("money-critical"), labels.includes("money-critical"));
    });
  }

  test("fromAny reframe keeps human-hold labels (ready-for-human, needs-info, needs-research)", () => {
    const { adapter, calls } = fake({ labels: ["in-progress", "ready-for-human", "needs-info", "needs-research"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "reframe", fromAny: true }, adapter);
    assert.ok(r.ok, JSON.stringify(r));
    const put = (calls[1].body as { labels: string[] }).labels;
    assert.deepEqual([...put].sort(), ["needs-info", "needs-research", "ready-for-human", "reframe"]);
  });

  test("reframe beside needs-info or needs-research reads as reframe, so a later move lands", () => {
    for (const hold of [["needs-info"], ["needs-research"], ["needs-info", "needs-research", "ready-for-human"]]) {
      const { adapter, calls } = fake({ labels: ["reframe", ...hold, "money-critical"] });
      const r = moveTargetBoardIssue({ issue: 9, to: "ready-for-agent" }, adapter);
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(r.from, "reframe");
      const put = (calls[1].body as { labels: string[] }).labels;
      assert.deepEqual([...put].sort(), ["money-critical", "ready-for-agent"]);
    }
  });

  test("sibling: reframe beside a claim label is still state-ambiguous", () => {
    const { adapter } = fake({ labels: ["reframe", "needs-info", "in-progress"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "ready-for-agent" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 9, code: "state-ambiguous", written: false });
  });

  test("sibling: without fromAny a both-claim-labels reframe is still refused", () => {
    const { adapter, calls } = fake({ labels: ["in-progress", "ready-for-agent"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "reframe" }, adapter);
    assert.deepEqual(r, { ok: false, issue: 9, code: "state-ambiguous", written: false });
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });

  test("sibling: fromAny is not honoured for other targets, nor on a closed issue", () => {
    const a = fake({ labels: ["needs-qa"] });
    const r = moveTargetBoardIssue({ issue: 9, to: "ready-for-agent", fromAny: true }, a.adapter);
    assert.deepEqual(r, { ok: false, issue: 9, code: "illegal-transition", written: false });
    const b = fake({ labels: ["in-progress"], state: "closed" });
    const c = moveTargetBoardIssue({ issue: 9, to: "reframe", fromAny: true }, b.adapter);
    assert.deepEqual(c, { ok: false, issue: 9, code: "issue-closed", written: false });
  });
});

describe("target-board-move CLI parsing", () => {
  test("a trailing --close-reason without a value is a usage error", () => {
    assert.ok("error" in parseMoveArgs(["12", "closed", "--close-reason"]));
    assert.equal(runMove(["12", "closed", "--close-reason"]).exit, 2);
  });

  test("usage errors exit 2", () => {
    assert.ok("error" in parseMoveArgs(["12"]));
    assert.ok("error" in parseMoveArgs(["x", "needs-qa"]));
    assert.ok("error" in parseMoveArgs(["12", "closed", "--close-reason", "nope"]));
    assert.equal(runMove(["12"]).exit, 2);
  });

  test("--target carries the Target id into the request; a missing value is a usage error", () => {
    assert.deepEqual(parseMoveArgs(["12", "needs-qa", "--target", "beta"]), { issue: 12, to: "needs-qa", targetId: "beta" });
    assert.ok("error" in parseMoveArgs(["12", "needs-qa", "--target"]));
    assert.ok("error" in parseMoveArgs(["12", "needs-qa", "--target", "--close-reason"]));
    assert.equal(runMove(["12", "needs-qa", "--target"]).exit, 2);
  });

  test("a valid request parses issue, target and close reason", () => {
    assert.deepEqual(parseMoveArgs(["12", "closed", "--close-reason", "not_planned"]), {
      issue: 12,
      to: "closed",
      closeReason: "not_planned",
    });
  });
});
