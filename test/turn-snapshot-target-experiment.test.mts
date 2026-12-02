/**
 * The `experiment_target` signals (issue #5829): the Target loop-status fold in
 * src/autopilot/turn-snapshot/target-experiment.ts, and the escalation reconcile
 * plan in scripts/target/experiment-escalations.ts that clears its drift signal.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  collectTargetExperiment,
  escalationMarker,
  EXPERIMENT_BRANCH_SUFFIX,
  openEscalationIssues,
  parseStatusResponse,
  type StatusResponse,
  type TargetExperimentDeps,
} from "../src/autopilot/turn-snapshot/target-experiment.ts";
import { applyPlan, planReconcile, type EscalationGh } from "../scripts/target/experiment-escalations.ts";
import { ALL_DEGRADED_SIGNALS } from "../src/schemas/turn-snapshot.ts";
import { DEGRADE } from "../src/autopilot/turn-snapshot/collector.ts";

const status = (over: Record<string, unknown> = {}): StatusResponse => ({
  status: 200,
  body: JSON.stringify({
    version: 1,
    paused: false,
    nextSteps: [{ ref: "step-1", summary: "advance the first item" }],
    escalations: [],
    runbook: "docs/runbook.md",
    ...over,
  }),
});

const ok = (data: unknown) => ({ kind: "ok" as const, data });
const green = [{ name: "test", conclusion: "SUCCESS", startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:01:00Z" }];
const red = [{ name: "test", conclusion: "FAILURE", startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:01:00Z" }];
const pending = [{ name: "test", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-12-01T00:00:00Z" }];

function deps(opts: {
  res?: StatusResponse | Error;
  prs?: unknown[];
  issues?: unknown[];
  prRead?: { kind: "empty" } | { kind: "unparseable" };
  required?: string[] | null;
}): TargetExperimentDeps {
  return {
    ghListLimit: 100,
    fetchStatus: async () => {
      const r = opts.res ?? status();
      if (r instanceof Error) throw r;
      return r;
    },
    github: {
      listOpenPrs: async () => opts.prRead ?? ok(opts.prs ?? []),
      requiredStatusContexts: async () => (opts.required === null ? { kind: "empty" as const } : ok(opts.required ?? ["test"])),
      listOpenIssuesByLabelRest: async () => ok(opts.issues ?? []),
    },
  };
}

const escalationIssue = (n: number, key: string, labels = ["ready-for-human", "experiment-loop"]) => ({
  number: n,
  body: `text\n${escalationMarker(key)}\n`,
  labels: labels.map((name) => ({ name })),
});

const run = async (o: Parameters<typeof deps>[0]) => collectTargetExperiment(deps(o));

describe("collectTargetExperiment - fail closed (INV-2)", () => {
  for (const [name, res] of [
    ["a 404 from a Target without the loop", { status: 404, body: "<html>" }],
    ["a 500", { status: 500, body: "{}" }],
    ["an unparseable body", { status: 200, body: "not json" }],
    ["a body the schema rejects", status(({ nextSteps: "none" }))],
    ["a version other than 1", status({ version: 2 })],
    ["a transport error or timeout", new Error("The operation was aborted due to timeout")],
  ] as const) {
    test(`${name} is never due, never drifted, and marks the collector degraded`, async () => {
      const out = await run({ res, issues: [escalationIssue(7, "stale")] });
      assert.deepEqual(out.value, { due: false, escalationDrift: false });
      assert.equal(out.degraded.length, 1);
      assert.equal(out.degraded[0]?.field, "status");
    });
  }

  test("an unwired status read is degraded host-unavailable", async () => {
    const out = await collectTargetExperiment({ ...deps({}), fetchStatus: undefined });
    assert.deepEqual(out.value, { due: false, escalationDrift: false });
    assert.equal(out.degraded[0]?.reason, DEGRADE.HOST_UNAVAILABLE);
  });

  test("an unreadable PR list, required-context list or escalation list fails closed", async () => {
    for (const o of [{ prRead: { kind: "empty" as const } }, { required: null }]) {
      const out = await run(o);
      assert.deepEqual(out.value, { due: false, escalationDrift: false }, JSON.stringify(o));
      assert.equal(out.degraded.length, 1);
    }
  });

  test("parseStatusResponse names the version skew", () => {
    const r = parseStatusResponse(status({ version: 2 }));
    assert.equal(r.ok, false);
  });
});

describe("collectTargetExperiment - due", () => {
  test("a non-empty nextSteps with no own PR is due", async () => {
    assert.equal((await run({})).value.due, true);
  });

  test("an empty nextSteps is never due", async () => {
    assert.equal((await run({ res: status({ nextSteps: [] }) })).value.due, false);
  });

  test("a paused loop is never due, even with steps listed", async () => {
    assert.equal((await run({ res: status({ paused: true }) })).value.due, false);
  });

  test("an own PR that is pending suppresses due", async () => {
    const prs = [{ number: 5, headRefName: `feature/x${EXPERIMENT_BRANCH_SUFFIX}`, statusCheckRollup: pending }];
    assert.equal((await run({ prs })).value.due, false);
  });

  test("an own PR that is green but unmerged still holds the slot", async () => {
    const prs = [{ number: 5, headRefName: `feature/x${EXPERIMENT_BRANCH_SUFFIX}`, statusCheckRollup: green }];
    assert.equal((await run({ prs })).value.due, false);
  });

  test("a red own PR is due (fix forward first), even with no next step", async () => {
    const prs = [{ number: 5, headRefName: `feature/x${EXPERIMENT_BRANCH_SUFFIX}`, statusCheckRollup: red }];
    assert.equal((await run({ prs, res: status({ nextSteps: [] }) })).value.due, true);
  });

  test("a red own PR does not make a paused loop due", async () => {
    const prs = [{ number: 5, headRefName: `feature/x${EXPERIMENT_BRANCH_SUFFIX}`, statusCheckRollup: red }];
    assert.equal((await run({ prs, res: status({ paused: true }) })).value.due, false);
  });

  test("another class's open PR does not hold the slot", async () => {
    const prs = [{ number: 6, headRefName: "feature/other-dev_target", statusCheckRollup: pending }];
    assert.equal((await run({ prs })).value.due, true);
  });
});

describe("collectTargetExperiment - escalation drift (INV-7)", () => {
  const esc = (key: string) => ({ key, title: `t ${key}`, summary: "s", url: null });

  test("matching keys are no drift", async () => {
    const out = await run({ res: status({ escalations: [esc("a")] }), issues: [escalationIssue(1, "a")] });
    assert.equal(out.value.escalationDrift, false);
  });

  test("a reported key with no open issue is drift", async () => {
    const out = await run({ res: status({ escalations: [esc("a")] }), issues: [] });
    assert.equal(out.value.escalationDrift, true);
  });

  test("an open issue whose key is no longer reported is drift", async () => {
    const out = await run({ res: status({ escalations: [] }), issues: [escalationIssue(1, "gone")] });
    assert.equal(out.value.escalationDrift, true);
  });

  test("drift is independent of due and of pause", async () => {
    const out = await run({ res: status({ paused: true, escalations: [esc("a")] }), issues: [] });
    assert.deepEqual(out.value, { due: false, escalationDrift: true });
  });

  test("an issue missing either label, or a PR, is not an escalation issue", () => {
    const rows = [
      escalationIssue(1, "a", ["ready-for-human"]),
      escalationIssue(2, "b", ["experiment-loop"]),
      { ...escalationIssue(3, "c"), pull_request: {} },
      escalationIssue(4, "d"),
      { number: 5, body: "no marker", labels: [{ name: "ready-for-human" }, { name: "experiment-loop" }] },
    ];
    assert.deepEqual(openEscalationIssues(rows), [{ number: 4, key: "d" }]);
  });
});

describe("the snapshot carries both signals", () => {
  test("ALL_DEGRADED_SIGNALS defaults both false", () => {
    assert.equal(ALL_DEGRADED_SIGNALS.experiment_target_due, false);
    assert.equal(ALL_DEGRADED_SIGNALS.experiment_target_escalation_drift, false);
  });
});

describe("escalation reconcile plan", () => {
  const esc = (key: string) => ({ key, title: `Title ${key}`, summary: `summary ${key}`, url: null });

  test("creates the missing, closes the stale, keeps the matched", () => {
    const plan = planReconcile([esc("a"), esc("b")], [{ number: 1, key: "a" }, { number: 2, key: "gone" }]);
    assert.deepEqual(plan.create.map((e) => e.key), ["b"]);
    assert.deepEqual(plan.close.map((c) => [c.number, c.reason]), [[2, "no-longer-reported"]]);
  });

  test("two open issues for one key keep the lowest number and close the duplicate", () => {
    const plan = planReconcile([esc("a")], [{ number: 9, key: "a" }, { number: 3, key: "a" }]);
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.close.map((c) => [c.number, c.reason]), [[9, "duplicate"]]);
  });

  test("a converged state is an empty plan", () => {
    const plan = planReconcile([esc("a")], [{ number: 1, key: "a" }]);
    assert.deepEqual(plan, { create: [], close: [] });
  });

  test("applyPlan writes through the adapter and reports each failure", () => {
    const calls: string[] = [];
    const adapter: EscalationGh = {
      listOpen: () => ({ rows: [] }),
      ensureLabel: () => null,
      create: (_r, title, body) => {
        calls.push(`create ${title}`);
        assert.ok(body.includes(escalationMarker("b")));
        return null;
      },
      close: (_r, n) => {
        calls.push(`close ${n}`);
        return n === 2 ? "boom" : null;
      },
    };
    const res = applyPlan(
      { create: [esc("b")], close: [{ number: 1, key: "x", reason: "no-longer-reported" }, { number: 2, key: "y", reason: "duplicate" }] },
      "owner/repo",
      adapter,
    );
    assert.deepEqual(calls, ["create Title b", "close 1", "close 2"]);
    assert.equal(res.ok, false);
    assert.deepEqual(res.closed, [1]);
    assert.deepEqual(res.errors, ["close #2: boom"]);
  });
});
