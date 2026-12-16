/**
 * test/github-links.test.mts — pins dashboard/src/lib/github-links.ts, the one
 * record -> repo resolver (issue #6076, ADR-0048 Decision 6). The dashboard has
 * no component-test runner, so every resolution decision lives in that pure
 * module and is asserted here.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  parseTargetDirectory,
  resolveRecordRepo,
  githubPrUrl,
  githubIssueUrl,
  prKey,
  activeTargets,
  dispatchScope,
  resolveDispatchPr,
  type TargetDirectory,
} from "../dashboard/src/lib/github-links.ts";
import { DISPATCH_CLASSES } from "../src/taxonomy/classes.ts";

const DIR: TargetDirectory = {
  orchestratorRepo: "acme/orchestrator",
  currentTargetId: "alpha",
  targets: [
    { id: "alpha", repo: "acme/alpha", lifecycle: "active" },
    { id: "beta", repo: "acme/beta", lifecycle: "onboarding" },
    { id: "old", repo: "acme/old", lifecycle: "retired" },
  ],
};

describe("resolveRecordRepo", () => {
  test("scope orch resolves to the Orchestrator repo", () => {
    assert.equal(resolveRecordRepo({ scope: "orch" }, DIR), "acme/orchestrator");
  });

  test("scope target with a targetId resolves that row, retired included", () => {
    assert.equal(resolveRecordRepo({ scope: "target", targetId: "beta" }, DIR), "acme/beta");
    assert.equal(resolveRecordRepo({ scope: "target", targetId: "old" }, DIR), "acme/old");
  });

  test("scope target without a targetId falls back to currentTargetId's row", () => {
    assert.equal(resolveRecordRepo({ scope: "target" }, DIR), "acme/alpha");
  });

  test("scope target with no current Target and no targetId is unresolved", () => {
    assert.equal(resolveRecordRepo({ scope: "target" }, { ...DIR, currentTargetId: null }), null);
  });

  test("an unknown targetId is unresolved, never the current Target", () => {
    assert.equal(resolveRecordRepo({ scope: "target", targetId: "ghost" }, DIR), null);
  });

  test("scope both, an unknown scope and a missing scope are unresolved", () => {
    assert.equal(resolveRecordRepo({ scope: "both" }, DIR), null);
    assert.equal(resolveRecordRepo({ scope: "mystery" }, DIR), null);
    assert.equal(resolveRecordRepo({ scope: undefined }, DIR), null);
  });

  test("a missing directory resolves nothing, even for orch", () => {
    assert.equal(resolveRecordRepo({ scope: "orch" }, null), null);
    assert.equal(resolveRecordRepo({ scope: "target" }, undefined), null);
  });
});

describe("activeTargets", () => {
  test("lists only active Targets, never onboarding or retired", () => {
    assert.deepEqual(activeTargets(DIR).map((t) => t.id), ["alpha"]);
  });
  test("an unknown directory offers no Targets", () => {
    assert.deepEqual(activeTargets(null), []);
  });
});

describe("parseTargetDirectory", () => {
  const body = {
    ok: true,
    orchestratorRepo: "acme/orchestrator",
    currentTargetId: "alpha",
    targets: [{ id: "alpha", repo: "acme/alpha", lifecycle: "active" }],
  };

  test("a well-formed ok body parses", () => {
    assert.deepEqual(parseTargetDirectory(body), {
      orchestratorRepo: "acme/orchestrator",
      currentTargetId: "alpha",
      targets: [{ id: "alpha", repo: "acme/alpha", lifecycle: "active" }],
    });
  });

  test("a degraded or not-ok body is unknown (null), not an empty directory", () => {
    assert.equal(parseTargetDirectory({ ...body, ok: false, degraded: true, targets: [] }), null);
    assert.equal(parseTargetDirectory({ ...body, ok: false }), null);
  });

  test("non-objects and malformed repo handles are unknown", () => {
    assert.equal(parseTargetDirectory(null), null);
    assert.equal(parseTargetDirectory("x"), null);
    assert.equal(parseTargetDirectory({ ...body, orchestratorRepo: "no-slash" }), null);
    assert.equal(parseTargetDirectory({ ...body, targets: "nope" }), null);
  });

  test("rows with a bad repo or lifecycle are dropped, the rest kept", () => {
    const parsed = parseTargetDirectory({
      ...body,
      targets: [
        ...body.targets,
        { id: "x", repo: "bad", lifecycle: "active" },
        { id: "y", repo: "acme/y", lifecycle: "weird" },
      ],
    });
    assert.deepEqual(parsed?.targets.map((t) => t.id), ["alpha"]);
  });
});

describe("url builders", () => {
  test("githubPrUrl and githubIssueUrl build from the resolved repo", () => {
    assert.equal(githubPrUrl("acme/alpha", 7), "https://github.com/acme/alpha/pull/7");
    assert.equal(githubIssueUrl("acme/alpha", 7), "https://github.com/acme/alpha/issues/7");
  });

  test("a null repo or a non-positive number builds nothing", () => {
    assert.equal(githubPrUrl(null, 7), null);
    assert.equal(githubIssueUrl(undefined, 7), null);
    assert.equal(githubPrUrl("acme/alpha", 0), null);
    assert.equal(githubPrUrl("acme/alpha", "abc"), null);
  });

  test("prKey keys on repo AND number so two repos sharing a PR number stay distinct", () => {
    assert.notEqual(
      prKey({ repo: "acme/orchestrator", number: 5 }),
      prKey({ repo: "acme/alpha", number: 5 }),
    );
    assert.equal(prKey({ repo: "acme/alpha", number: 5 }), prKey({ repo: "acme/alpha", number: 5 }));
  });

  test("prKey keeps unresolved PRs of different scopes apart", () => {
    assert.notEqual(
      prKey({ repo: null, number: 5, scope: "orch" }),
      prKey({ repo: null, number: 5, scope: "target" }),
    );
  });
});

describe("dispatch scope from the taxonomy", () => {
  const scopeByClass = Object.fromEntries(DISPATCH_CLASSES.map((c) => [c.name, c.scope]));
  const orchClass = DISPATCH_CLASSES.find((c) => c.scope === "orch")!.name;
  const targetClass = DISPATCH_CLASSES.find((c) => c.scope === "target")!.name;

  test("a class's scope comes from the taxonomy column", () => {
    assert.equal(dispatchScope({ slot: orchClass }, scopeByClass), "orch");
    assert.equal(dispatchScope({ class: targetClass }, scopeByClass), "target");
  });

  test("an unknown class or missing taxonomy has no scope", () => {
    assert.equal(dispatchScope({ slot: "no_such_class" }, scopeByClass), null);
    assert.equal(dispatchScope({ slot: orchClass }, null), null);
    assert.equal(dispatchScope(null, scopeByClass), null);
  });

  test("an orch dispatch PR links the Orchestrator repo, a target one the Target repo", () => {
    assert.equal(
      resolveDispatchPr({ slot: orchClass }, 12, DIR, scopeByClass)?.url,
      "https://github.com/acme/orchestrator/pull/12",
    );
    assert.equal(
      resolveDispatchPr({ slot: targetClass }, 12, DIR, scopeByClass)?.url,
      "https://github.com/acme/alpha/pull/12",
    );
  });

  test("a target dispatch stamped with a targetId links that Target's repo", () => {
    assert.equal(
      resolveDispatchPr({ slot: targetClass, targetId: "beta" }, 3, DIR, scopeByClass)?.url,
      "https://github.com/acme/beta/pull/3",
    );
  });

  test("an unresolvable repo keeps the number but yields no url", () => {
    const pr = resolveDispatchPr({ slot: targetClass }, 9, null, scopeByClass);
    assert.equal(pr?.number, 9);
    assert.equal(pr?.url, null);
    assert.equal(resolveDispatchPr({ slot: orchClass }, "nope", DIR, scopeByClass), null);
  });
});

describe("no hardcoded repo for Target records in the dashboard consumers", () => {
  const FILES = [
    "../dashboard/src/components/PipelineSnapshot.jsx",
    "../dashboard/src/components/RunView.jsx",
    "../dashboard/src/components/TurnTimeline.jsx",
    "../dashboard/src/pages/now-console/RunDetailDrawer.jsx",
    "../dashboard/src/lib/versions-format.ts",
  ];
  for (const rel of FILES) {
    test(`${rel.split("/").pop()} carries neither repo literal`, () => {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      assert.equal(/gaberoo322\/hydra(-betting)?\b/.test(src), false);
    });
  }
});
