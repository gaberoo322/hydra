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
  parseEscalationMarker,
  parseStatusResponse,
  EXPERIMENT_PAUSE_PATH,
  type StatusResponse,
  type TargetExperimentDeps,
} from "../src/autopilot/turn-snapshot/target-experiment.ts";
import { applyPlan, planReconcile, type EscalationGh } from "../scripts/target/experiment-escalations.ts";
import { runTargetCollectors } from "../src/autopilot/turn-snapshot/target-cli.ts";
import { productionTargetDeps } from "../scripts/autopilot/turn-snapshot.ts";
import { ExperimentStatusSchema } from "../src/schemas/target-experiment-status.ts";
import { ALL_DEGRADED_SIGNALS } from "../src/schemas/turn-snapshot.ts";
import { DEGRADE } from "../src/autopilot/turn-snapshot/collector.ts";
import { fixtureTarget } from "./_helpers/target-registry.mts";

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

const unpaused = async () => ({ kind: "ok" as const, body: '{"paused":false}' });
/** The all-closed value with no confirmed pause. */
const closedValue = { due: false, escalationDrift: false, operatorPause: { paused: false } };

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
    readPause: unpaused,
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
      assert.deepEqual(out.value, closedValue);
      assert.equal(out.degraded.length, 1);
      assert.equal(out.degraded[0]?.field, "status");
    });
  }

  test("an unwired status read is degraded host-unavailable", async () => {
    const out = await collectTargetExperiment({ ...deps({}), fetchStatus: undefined });
    assert.deepEqual(out.value, closedValue);
    assert.equal(out.degraded[0]?.reason, DEGRADE.HOST_UNAVAILABLE);
  });

  test("an unreadable PR list, required-context list or escalation list fails closed", async () => {
    for (const o of [{ prRead: { kind: "empty" as const } }, { required: null }]) {
      const out = await run(o);
      assert.deepEqual(out.value, closedValue, JSON.stringify(o));
      assert.equal(out.degraded.length, 1);
    }
  });

  test("parseStatusResponse names the version skew", () => {
    const r = parseStatusResponse(status({ version: 2 }));
    assert.equal(r.ok, false);
  });
});

describe("collectTargetExperiment - operator pause (#5936)", () => {
  const record = { paused: true, reason: "waiting on a data repair", since: 1_796_000_000_000 };

  /** A collector run whose every Target and GitHub read is recorded. */
  const observed = async (readPause: TargetExperimentDeps["readPause"]) => {
    const reads: string[] = [];
    const base = deps({});
    const note = <T,>(name: string, read: () => Promise<T>) => async () => {
      reads.push(name);
      return read();
    };
    const out = await collectTargetExperiment({
      ghListLimit: 100,
      readPause,
      fetchStatus: note("status", async () => status()),
      github: {
        listOpenPrs: note("prs", async () => ok([])),
        requiredStatusContexts: note("required", async () => ok(["test"])),
        listOpenIssuesByLabelRest: note("issues", async () => ok([])),
      },
    });
    return { out, reads };
  };

  test("a paused class is closed, publishes the record verbatim and reads neither the Target nor GitHub", async () => {
    const { out, reads } = await observed(async () => ({ kind: "ok", body: JSON.stringify(record) }));
    assert.deepEqual(out.value, { due: false, escalationDrift: false, operatorPause: record });
    assert.deepEqual(out.degraded, []);
    assert.deepEqual(reads, []);
  });

  for (const [name, readPause] of [
    ["a failed read (transport error or non-2xx)", async () => ({ kind: "failed" as const, reason: DEGRADE.HOST_UNAVAILABLE })],
    ["a thrown read", async () => Promise.reject(new Error("boom"))],
    ["an unparseable body", async () => ({ kind: "ok" as const, body: "not json" })],
    ["a body the schema rejects", async () => ({ kind: "ok" as const, body: '{"paused":true}' })],
    ["an unwired reader", undefined],
  ] as const) {
    test(`${name} fails closed on operatorPause without falling through to the Target`, async () => {
      const { out, reads } = await observed(readPause);
      assert.deepEqual(out.value, closedValue);
      assert.deepEqual(out.degraded.map((d) => d.field), ["operatorPause"]);
      assert.deepEqual(reads, []);
    });
  }

  test("the production wiring reads the pause through the hydra client", async () => {
    const paths: string[] = [];
    const target = productionTargetDeps({
      target: fixtureTarget({ id: "alpha" }),
      transport: async () => ({ ok: false, stdout: "", stderr: "unused" }),
      hydra: {
        get: async (path) => {
          paths.push(path);
          return { kind: "ok", body: JSON.stringify(record) };
        },
        orchBoardState: async () => ({ kind: "ok", body: "{}" }),
        targetBoardState: async () => ({ kind: "ok", body: "{}" }),
        designConceptBody: async () => "",
      },
    });
    const out = await runTargetCollectors(["target-experiment"], { ghListLimit: 100 }, () => target, { stderr: () => {} });
    assert.deepEqual(paths, [`${EXPERIMENT_PAUSE_PATH}?target=alpha`]);
    assert.deepEqual(out.values.targetExperiment?.operatorPause, record);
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
    assert.deepEqual(out.value, { due: false, escalationDrift: true, operatorPause: { paused: false } });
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
  test("ALL_DEGRADED_SIGNALS defaults all three false", () => {
    assert.equal(ALL_DEGRADED_SIGNALS.experiment_target_due, false);
    assert.equal(ALL_DEGRADED_SIGNALS.experiment_target_escalation_drift, false);
    assert.equal(ALL_DEGRADED_SIGNALS.experiment_target_operator_paused, false);
  });
});

describe("required contexts come from the Target's own default branch", () => {
  test("a repo with no master protection but a protected main yields main's contexts", async () => {
    const calls: string[] = [];
    const redOnRequired = [{ ...red[0], name: "typecheck-and-test" }];
    const target = productionTargetDeps({
      target: fixtureTarget({ id: "alpha" }),
      transport: async (args) => {
        const path = args[1] ?? "";
        calls.push(args.join(" "));
        const reply = (stdout: string) => ({ ok: true, stdout, stderr: "" });
        if (args[0] === "pr") {
          return reply(JSON.stringify([{ number: 5, headRefName: `feature/x${EXPERIMENT_BRANCH_SUFFIX}`, statusCheckRollup: redOnRequired }]));
        }
        if (args.includes(".default_branch")) return reply("main\n");
        if (path.includes("/branches/main/protection/")) return reply('["typecheck-and-test"]\n');
        if (path.includes("/branches/")) return { ok: false, stdout: "", stderr: "HTTP 404: Branch not found" };
        return reply("[]");
      },
    });
    assert.deepEqual(await target.github.requiredStatusContexts(), { kind: "ok", data: ["typecheck-and-test"] });
    const out = await collectTargetExperiment({ github: target.github, readPause: unpaused, fetchStatus: async () => status({ nextSteps: [] }), ghListLimit: 100 });
    assert.deepEqual(out.degraded, []);
    assert.equal(out.value.due, true, "the red required check on main makes the own PR due");
    assert.ok(!calls.some((c) => c.includes("/branches/master/")), "master is never read for the Target");
  });

  test("an unreadable default branch fails closed without guessing a branch", async () => {
    const calls: string[] = [];
    const target = productionTargetDeps({
      target: fixtureTarget({ id: "alpha" }),
      transport: async (args) => {
        calls.push(args.join(" "));
        return { ok: false, stdout: "", stderr: "boom" };
      },
    });
    assert.deepEqual(await target.github.requiredStatusContexts(), { kind: "empty" });
    assert.equal(calls.length, 1);
  });
});

describe("escalation key grammar (INV-7)", () => {
  const doc = (key: string) => ({ version: 1, paused: false, nextSteps: [], escalations: [{ key, title: "t", summary: "s", url: null }], runbook: "r.md" });

  test("every key the schema accepts round-trips through the issue marker", () => {
    for (const key of ["a", "stop-rule:family/a", "packet#12", "a--", "->", "--", "x>y", "a--b", "<!--x", "key=1", "é_ü"]) {
      assert.ok(ExperimentStatusSchema.safeParse(doc(key)).success, key);
      assert.equal(parseEscalationMarker(`text\n${escalationMarker(key)}\n`), key);
    }
  });

  test("a key that could not parse back fails validation and is never written", () => {
    for (const key of ["", "two words", "tab\there", "line\nbreak", "a-->b", "-->", "nbsp\u00a0key"]) {
      assert.equal(ExperimentStatusSchema.safeParse(doc(key)).success, false, JSON.stringify(key));
      assert.equal(parseStatusResponse(status({ escalations: doc(key).escalations })).ok, false, JSON.stringify(key));
      assert.throws(() => escalationMarker(key), { code: "invalid-argument" });
    }
  });

  test("applyPlan reports a bad key without filing an issue for it", () => {
    const created: string[] = [];
    const adapter: EscalationGh = {
      listOpen: () => ({ rows: [] }),
      ensureLabel: () => null,
      create: (_r, title) => {
        created.push(title);
        return null;
      },
      close: () => null,
    };
    const res = applyPlan({ create: [...doc("bad key").escalations, ...doc("good").escalations], close: [] }, "owner/repo", adapter);
    assert.deepEqual(res.created, ["good"]);
    assert.equal(created.length, 1);
    assert.equal(res.ok, false);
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
