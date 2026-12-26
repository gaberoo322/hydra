/**
 * Regression tests for the GitHub Issue/PR Read seam (issue #908).
 *
 * Splits into two halves:
 *   - PURE: repo-handle resolution and the canonical row parsers — no
 *     subprocess. (The dispatch-class label classifiers this seam once
 *     carried were deleted by #1672 — provenance classification now lives in
 *     the taxonomy Module and is pinned in `taxonomy-classes.test.mts`.)
 *   - WIRED: the list/view readers driven through a fake `gh` binary
 *     (HYDRA_GH_BIN, the same DI point github-seam.test.mts uses) so the argv
 *     construction, the JSON parse, and the never-throw failure mapping are all
 *     exercised end-to-end without a real `gh`.
 */

import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

import {
  DEFAULT_GITHUB_REPO,
  resolveGithubRepo,
  parseIssueRows,
  parsePrRows,
  listIssuesByLabel,
  listIssuesBySearch,
  listOpenPrs,
  viewPr,
  listIssuesByLabelOrEmpty,
  normalizePrViewFromRest,
  _clearViewPrCache,
  ViewPrCache,
} from "../src/github/issues.ts";
import * as repoHandle from "../src/github/repo-handle.ts";
import { viewIssue } from "../src/github/issue-actions.ts";
import {
  decodePrStateAndHeadRef,
  readIssueCommentBodies,
  readPrDiscussionBodies,
} from "../src/github/view-pr.ts";
import { fetchPrStateViaGh } from "../src/scheduler/chores/cycle-merge-reconcile.ts";
import { fetchMergeStatusViaGh } from "../src/scheduler/chores/holdback-merge-watch.ts";

// ---------------------------------------------------------------------------
// PURE — repo handle
// ---------------------------------------------------------------------------

describe("resolveGithubRepo", () => {
  let saved: string | undefined;
  before(() => {
    saved = process.env.HYDRA_GITHUB_REPO;
  });
  beforeEach(() => {
    delete process.env.HYDRA_GITHUB_REPO;
  });
  after(() => {
    if (saved === undefined) delete process.env.HYDRA_GITHUB_REPO;
    else process.env.HYDRA_GITHUB_REPO = saved;
  });

  test("default when no override and no env", () => {
    assert.equal(resolveGithubRepo(), DEFAULT_GITHUB_REPO);
    assert.equal(DEFAULT_GITHUB_REPO, "gaberoo322/hydra");
  });

  test("env override wins over the default", () => {
    process.env.HYDRA_GITHUB_REPO = "acme/widgets";
    assert.equal(resolveGithubRepo(), "acme/widgets");
  });

  test("explicit override wins over env (legacy deps.githubRepo seam)", () => {
    process.env.HYDRA_GITHUB_REPO = "acme/widgets";
    assert.equal(resolveGithubRepo("other/repo"), "other/repo");
  });

  test("empty-string override is returned verbatim (the historical skip sentinel)", () => {
    assert.equal(resolveGithubRepo(""), "");
  });

  test("blank env is ignored, falls back to default", () => {
    process.env.HYDRA_GITHUB_REPO = "   ";
    assert.equal(resolveGithubRepo(), DEFAULT_GITHUB_REPO);
  });
});

describe("repo-handle precedence (#5898)", () => {
  const saved = { id: process.env.HYDRA_GITHUB_REPO, gh: process.env.HYDRA_AUTOPILOT_REPO };
  beforeEach(() => {
    delete process.env.HYDRA_GITHUB_REPO;
    delete process.env.HYDRA_AUTOPILOT_REPO;
  });
  after(() => {
    if (saved.id === undefined) delete process.env.HYDRA_GITHUB_REPO;
    else process.env.HYDRA_GITHUB_REPO = saved.id;
    if (saved.gh === undefined) delete process.env.HYDRA_AUTOPILOT_REPO;
    else process.env.HYDRA_AUTOPILOT_REPO = saved.gh;
  });

  test("issues.ts re-exports the leaf's resolver and default", () => {
    assert.equal(resolveGithubRepo, repoHandle.resolveGithubRepo);
    assert.equal(DEFAULT_GITHUB_REPO, repoHandle.DEFAULT_GITHUB_REPO);
  });

  test("resolveGithubRepo trims the env and never reads HYDRA_AUTOPILOT_REPO", () => {
    process.env.HYDRA_AUTOPILOT_REPO = "acme/gh";
    assert.equal(resolveGithubRepo(), DEFAULT_GITHUB_REPO);
    process.env.HYDRA_GITHUB_REPO = "  acme/identity ";
    assert.equal(resolveGithubRepo(), "acme/identity");
    assert.equal(resolveGithubRepo(""), "");
  });

  test("resolveAutopilotGhRepo: autopilot alias, else identity env, else default", () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{}, DEFAULT_GITHUB_REPO],
      [{ HYDRA_AUTOPILOT_REPO: "  ", HYDRA_GITHUB_REPO: "" }, DEFAULT_GITHUB_REPO],
      [{ HYDRA_GITHUB_REPO: " acme/identity " }, "acme/identity"],
      [{ HYDRA_AUTOPILOT_REPO: "  ", HYDRA_GITHUB_REPO: "acme/identity" }, "acme/identity"],
      [{ HYDRA_AUTOPILOT_REPO: " acme/gh ", HYDRA_GITHUB_REPO: "acme/identity" }, "acme/gh"],
    ];
    for (const [env, expected] of cases) {
      assert.equal(repoHandle.resolveAutopilotGhRepo(env), expected, JSON.stringify(env));
    }
  });

  test("resolveAutopilotGhRepo reads only the env object it is handed", () => {
    process.env.HYDRA_AUTOPILOT_REPO = "acme/from-process";
    process.env.HYDRA_GITHUB_REPO = "acme/identity-from-process";
    assert.equal(repoHandle.resolveAutopilotGhRepo({}), DEFAULT_GITHUB_REPO);
    assert.equal(repoHandle.resolveAutopilotGhRepo(), "acme/from-process");
  });
});

// ---------------------------------------------------------------------------
// PURE — row parsers
// ---------------------------------------------------------------------------

describe("parseIssueRows", () => {
  test("maps the canonical fields and flattens labels", () => {
    const rows = parseIssueRows(
      [
        {
          number: 42,
          title: "T",
          url: "https://example/42",
          createdAt: "2026-06-01T00:00:00Z",
          labels: [{ name: "dev_orch" }, { name: "blocked" }],
          body: "hi",
          state: "open",
        },
      ],
      "acme/widgets",
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].labels, ["dev_orch", "blocked"]);
    assert.equal(rows[0].state, "OPEN");
    assert.equal(rows[0].body, "hi");
  });

  test("drops rows without a positive integer number; synthesizes url fallback", () => {
    const rows = parseIssueRows(
      [{ number: 0 }, { number: -1 }, { number: 7 }],
      "acme/widgets",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].number, 7);
    assert.equal(rows[0].url, "https://github.com/acme/widgets/issues/7");
    assert.equal(rows[0].title, "Issue #7");
  });

  test("non-array input → []", () => {
    assert.deepEqual(parseIssueRows(null, "x/y"), []);
    assert.deepEqual(parseIssueRows({ number: 1 }, "x/y"), []);
  });
});

describe("parsePrRows", () => {
  test("normalizes the status-check rollup and synthesizes a pull URL", () => {
    const rows = parsePrRows(
      [
        {
          number: 5,
          title: "PR",
          updatedAt: "2026-06-01T00:00:00Z",
          statusCheckRollup: [
            { conclusion: "FAILURE", name: "ci" },
            "garbage",
            { context: "legacy-status" },
          ],
        },
      ],
      "acme/widgets",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, "https://github.com/acme/widgets/pull/5");
    assert.equal(rows[0].statusCheckRollup.length, 2);
    assert.equal(rows[0].statusCheckRollup[0].conclusion, "FAILURE");
    assert.equal(rows[0].statusCheckRollup[1].context, "legacy-status");
  });

  test("extracts state/headRefName/createdAt for the lifecycle-bridge view (issue #2231)", () => {
    const rows = parsePrRows(
      [
        {
          number: 9,
          title: "P",
          state: "merged",
          headRefName: "agent-deadbeef",
          createdAt: "2026-06-20T10:00:00Z",
        },
      ],
      "acme/widgets",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "MERGED");
    assert.equal(rows[0].headRefName, "agent-deadbeef");
    assert.equal(rows[0].createdAt, "2026-06-20T10:00:00Z");
  });

  test("missing lifecycle fields default to '' (not requested → absent, never throws)", () => {
    const rows = parsePrRows(
      [{ number: 9, title: "P", statusCheckRollup: [] }],
      "acme/widgets",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "");
    assert.equal(rows[0].headRefName, "");
    assert.equal(rows[0].createdAt, "");
  });
});

// ---------------------------------------------------------------------------
// PURE — REST -> --json view normalization (issue #968)
// ---------------------------------------------------------------------------

describe("normalizePrViewFromRest", () => {
  test("projects only the requested inline fields, snake_case -> camelCase", () => {
    const out = normalizePrViewFromRest(
      {
        number: 99,
        title: "Fix it",
        html_url: "https://github.com/acme/widgets/pull/99",
        merged_at: "2026-06-01T00:00:00Z",
        body: "ignored — not requested",
      },
      "number,title,url,mergedAt",
    );
    assert.deepEqual(out, {
      number: 99,
      title: "Fix it",
      url: "https://github.com/acme/widgets/pull/99",
      mergedAt: "2026-06-01T00:00:00Z",
    });
  });

  test("flattens REST labels to the [{name}] shape recent-merges expects", () => {
    const out = normalizePrViewFromRest(
      { labels: [{ name: "dev_orch", color: "abc" }, { name: "tier:3" }, "garbage"] },
      "labels",
    );
    assert.deepEqual(out.labels, [{ name: "dev_orch" }, { name: "tier:3" }]);
  });

  test("maps merged_by + a Bot type into the {login,is_bot} actor shape", () => {
    const out = normalizePrViewFromRest(
      { merged_by: { login: "github-actions[bot]", type: "Bot" } },
      "mergedBy",
    );
    assert.deepEqual(out.mergedBy, { login: "github-actions[bot]", is_bot: true });
  });

  test("a human merger has no is_bot flag (classifyAutonomy keys off login suffix)", () => {
    const out = normalizePrViewFromRest(
      { merged_by: { login: "alice", type: "User" } },
      "mergedBy",
    );
    assert.deepEqual(out.mergedBy, { login: "alice" });
  });

  test("reviews/commits come from sub-results, normalized to author actors", () => {
    const out = normalizePrViewFromRest(
      {},
      "reviews,commits",
      {
        reviews: [{ user: { login: "alice", type: "User" } }],
        commits: [{ author: { login: "github-actions[bot]", type: "Bot" } }],
      },
    );
    assert.deepEqual(out.reviews, [{ author: { login: "alice" } }]);
    assert.deepEqual(out.commits, [{ author: { login: "github-actions[bot]", is_bot: true } }]);
  });

  test("missing sub-results degrade to empty arrays, never throw", () => {
    const out = normalizePrViewFromRest({}, "reviews,commits");
    assert.deepEqual(out.reviews, []);
    assert.deepEqual(out.commits, []);
  });

  test("REST closed + merged_at normalises state to MERGED, even when mergedAt is not requested", () => {
    const out = normalizePrViewFromRest(
      { state: "closed", merged_at: "2026-11-17T07:16:28Z" },
      "state",
    );
    assert.deepEqual(out, { state: "MERGED" });
  });

  test("REST closed + null merged_at normalises to CLOSED; open to OPEN", () => {
    assert.equal(normalizePrViewFromRest({ state: "closed", merged_at: null }, "state").state, "CLOSED");
    assert.equal(normalizePrViewFromRest({ state: "open", merged_at: null }, "state").state, "OPEN");
  });

  test("state is omitted when not requested, even if merged_at is set", () => {
    const out = normalizePrViewFromRest({ state: "closed", merged_at: "2026-11-17T07:16:28Z" }, "number");
    assert.equal("state" in out, false);
  });

  test("a malformed merged_at degrades to the upper-cased REST state, never throws", () => {
    const out = normalizePrViewFromRest({ state: "closed", merged_at: 42 }, "state");
    assert.equal(out.state, "CLOSED");
  });

  test("headRefName maps from head.ref; absent/empty head omits the field", () => {
    assert.equal(normalizePrViewFromRest({ head: { ref: "feat/x" } }, "headRefName").headRefName, "feat/x");
    assert.equal("headRefName" in normalizePrViewFromRest({}, "headRefName"), false);
    assert.equal("headRefName" in normalizePrViewFromRest({ head: { ref: "" } }, "headRefName"), false);
    assert.equal("headRefName" in normalizePrViewFromRest({ head: "bad" }, "headRefName"), false);
  });
});

// ---------------------------------------------------------------------------
// PURE — shared state/headRefName decode (issue #4328)
// ---------------------------------------------------------------------------

describe("decodePrStateAndHeadRef", () => {
  test("passes through a well-formed state + headRefName pair", () => {
    const out = decodePrStateAndHeadRef({ state: "MERGED", headRefName: "worktree-agent-abc-t1-dev_orch" });
    assert.deepEqual(out, { state: "MERGED", headRefName: "worktree-agent-abc-t1-dev_orch" });
  });

  test("a missing state degrades to null", () => {
    const out = decodePrStateAndHeadRef({ headRefName: "feat/x" });
    assert.equal(out.state, null);
  });

  test("a non-string state degrades to null", () => {
    // @ts-expect-error — exercising the wire-untyped defensive branch
    const out = decodePrStateAndHeadRef({ state: 42, headRefName: "feat/x" });
    assert.equal(out.state, null);
  });

  test("a missing headRefName degrades to null", () => {
    const out = decodePrStateAndHeadRef({ state: "OPEN" });
    assert.equal(out.headRefName, null);
  });

  test("an empty-string headRefName degrades to null (treated as absent)", () => {
    const out = decodePrStateAndHeadRef({ state: "OPEN", headRefName: "" });
    assert.equal(out.headRefName, null);
  });

  test("a null view (both fields explicitly null) decodes to {state:null, headRefName:null}", () => {
    const out = decodePrStateAndHeadRef({ state: null, headRefName: null });
    assert.deepEqual(out, { state: null, headRefName: null });
  });

  test("REST-normalised merged pull decodes to the same pair as the GraphQL transport", () => {
    const view = normalizePrViewFromRest(
      { state: "closed", merged_at: "2026-11-17T07:16:28Z", head: { ref: "feat/z" } },
      "state,headRefName",
    );
    assert.deepEqual(decodePrStateAndHeadRef(view), { state: "MERGED", headRefName: "feat/z" });
  });

  test("extra unrelated fields on the view are ignored", () => {
    const out = decodePrStateAndHeadRef({
      state: "CLOSED",
      headRefName: "feat/y",
      // @ts-expect-error — a wider viewPr response (e.g. mergeCommit/changedFiles)
      mergeCommit: { oid: "deadbeef" },
      changedFiles: 3,
    });
    assert.deepEqual(out, { state: "CLOSED", headRefName: "feat/y" });
  });
});

// ---------------------------------------------------------------------------
// PURE — no import cycle between view-pr.ts and issues.ts (issue #4328, INV-6)
// ---------------------------------------------------------------------------

describe("view-pr.ts / issues.ts import-cycle guard", () => {
  test("view-pr.ts imports no VALUE from issues.ts — a value import would reintroduce the cycle issues.ts's own viewPr wrapper was written to avoid", async () => {
    const src = await readFile(new URL("../src/github/view-pr.ts", import.meta.url), "utf-8");
    // A bare `import type { ... } from "./issues.ts"` is fine (erased at
    // compile time, no runtime module-graph edge); a VALUE import — anything
    // NOT immediately preceded by the `type` keyword — would be the cycle.
    const valueImportFromIssues = /^import\s+(?!type\b)[^;]*from\s+["']\.\/issues\.ts["']/m;
    assert.doesNotMatch(src, valueImportFromIssues);
  });
});

// ---------------------------------------------------------------------------
// WIRED — readers through a fake gh binary
// ---------------------------------------------------------------------------

describe("GitHub Issue/PR Read seam — wired readers", () => {
  let workDir: string;
  let fakeBinPath: string;
  let invocationsPath: string;
  let originalGhBin: string | undefined;

  async function writeFakeBin(path: string, log: string) {
    const body = `#!/usr/bin/env bash
set -u
SCENARIO=\${FAKE_SCENARIO:-issues}
printf '%s\\n' "$(printf '%s ' "$@")" >> "${log}"
# REST transport: 'gh api repos/<repo>/pulls/<n>[/reviews|/commits]'
if [ "\${1:-}" = "api" ]; then
  # Discussion-body reads: 'gh api --paginate <url>?per_page=100 --jq ...' emits one JSON string per line.
  if [ "\${2:-}" = "--paginate" ]; then
    case "\${3:-}" in
      */comments?*) echo '"first comment"'; echo '"second comment"'; exit 0 ;;
      */reviews?*)
        if [ "\${FAKE_REVIEWS_FAIL:-}" = "1" ]; then echo "boom" >&2; exit 1; fi
        echo '"a review body"'; exit 0 ;;
    esac
  fi
  case "\${2:-}" in
    */reviews) echo '[{"user":{"login":"alice","type":"User"}}]'; exit 0 ;;
    */commits) echo '[{"author":{"login":"github-actions[bot]","type":"Bot"}}]'; exit 0 ;;
    *)
      if [ "\${FAKE_API_FAIL:-}" = "1" ]; then echo "boom" >&2; exit 1; fi
      echo '{"number":33,"title":"R","html_url":"https://x/pull/33","merged_at":"2026-06-01T00:00:00Z","labels":[{"name":"qa"}],"merged_by":{"login":"github-actions[bot]","type":"Bot"}}'
      exit 0 ;;
  esac
fi
case "$SCENARIO" in
  issues) echo '[{"number":11,"title":"A","labels":[{"name":"dev_orch"}],"state":"open"}]'; exit 0 ;;
  prs)    echo '[{"number":22,"title":"P","statusCheckRollup":[{"conclusion":"FAILURE","name":"ci"}]}]'; exit 0 ;;
  one)    echo '{"number":33,"labels":[{"name":"qa"}]}'; exit 0 ;;
  rawlabels) echo "{\\"number\\":33,\\"labels\\":\${FAKE_LABELS}}"; exit 0 ;;
  merged) echo '{"state":"MERGED","headRefName":"worktree-agent-abc-t1-dev_orch","mergeCommit":{"oid":"deadbeef1234"},"changedFiles":3,"createdAt":"2026-06-01T04:05:06Z"}'; exit 0 ;;
  empty)  exit 0 ;;
  fail)   echo "boom" >&2; exit 1 ;;
  *)      echo '[]'; exit 0 ;;
esac
`;
    await writeFile(path, body, "utf-8");
    await chmod(path, 0o755);
  }

  async function readInvocations(): Promise<string[]> {
    if (!existsSync(invocationsPath)) return [];
    const raw = await readFile(invocationsPath, "utf-8");
    return raw.split("\n").filter((l) => l.trim().length > 0);
  }

  before(async () => {
    workDir = await mkdtemp(join(tmpdir(), "hydra-gh-issues-"));
    fakeBinPath = join(workDir, "fake-gh");
    invocationsPath = join(workDir, "invocations.log");
    await writeFakeBin(fakeBinPath, invocationsPath);
    originalGhBin = process.env.HYDRA_GH_BIN;
    process.env.HYDRA_GH_BIN = fakeBinPath;
  });

  beforeEach(async () => {
    await writeFile(invocationsPath, "", "utf-8");
    delete process.env.FAKE_SCENARIO;
    delete process.env.FAKE_API_FAIL;
    delete process.env.FAKE_REVIEWS_FAIL;
    _clearViewPrCache();
  });

  after(async () => {
    if (originalGhBin === undefined) delete process.env.HYDRA_GH_BIN;
    else process.env.HYDRA_GH_BIN = originalGhBin;
    delete process.env.FAKE_SCENARIO;
    await rm(workDir, { recursive: true, force: true });
  });

  test("listIssuesByLabel builds the expected argv and parses rows", async () => {
    process.env.FAKE_SCENARIO = "issues";
    const res = await listIssuesByLabel("blocked", { repo: "acme/widgets" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.rows.length, 1);
      assert.equal(res.rows[0].number, 11);
      assert.deepEqual(res.rows[0].labels, ["dev_orch"]);
    }
    const inv = await readInvocations();
    const line = inv.find((l) => l.startsWith("issue list "));
    assert.ok(line, "expected an `issue list` invocation");
    assert.match(line!, /--repo acme\/widgets/);
    assert.match(line!, /--label blocked/);
    assert.match(line!, /--state open/);
    assert.match(line!, /--json number,title,url,createdAt,labels,body,state/);
  });

  test("viewIssue coerces a non-array labels value to [] instead of throwing a TypeError", async () => {
    process.env.FAKE_SCENARIO = "rawlabels";
    for (const raw of ['"qa"', "7", "true", '{"name":"qa"}', "null"]) {
      process.env.FAKE_LABELS = raw;
      const res = await viewIssue(33, { repo: "acme/widgets" });
      assert.equal(res.ok, true, `labels=${raw}`);
      if (res.ok) assert.deepEqual(res.row.labels, [], `labels=${raw}`);
    }
    process.env.FAKE_LABELS = '[{"name":"qa"},{"name":5}]';
    const ok = await viewIssue(33, { repo: "acme/widgets" });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(ok.row.labels, ["qa"]);
    delete process.env.FAKE_LABELS;
  });

  test("listIssuesBySearch injects --search and optional --label", async () => {
    process.env.FAKE_SCENARIO = "issues";
    await listIssuesBySearch("created:>=2026-06-01", {
      label: "meta-friction",
      state: "all",
    });
    const inv = await readInvocations();
    const line = inv.find((l) => l.startsWith("issue list "));
    assert.match(line!, /--search created:>=2026-06-01/);
    assert.match(line!, /--label meta-friction/);
    assert.match(line!, /--state all/);
  });

  test("listOpenPrs parses the status rollup", async () => {
    process.env.FAKE_SCENARIO = "prs";
    const res = await listOpenPrs();
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.rows[0].number, 22);
      assert.equal(res.rows[0].statusCheckRollup[0].conclusion, "FAILURE");
    }
  });

  test("viewPr defaults to the REST transport (gh api), not GraphQL pr view (issue #968)", async () => {
    const view = await viewPr<{
      number: number;
      title: string;
      url: string;
      mergedAt: string;
      labels: Array<{ name: string }>;
    }>(33, "number,title,url,mergedAt,labels");
    assert.ok(view);
    assert.equal(view!.number, 33);
    assert.equal(view!.url, "https://x/pull/33");
    assert.deepEqual(view!.labels, [{ name: "qa" }]);
    const inv = await readInvocations();
    assert.ok(
      inv.some((l) => l.startsWith("api repos/")),
      "expected a REST `gh api` invocation",
    );
    assert.ok(
      !inv.some((l) => l.startsWith("pr view")),
      "must NOT use the GraphQL `gh pr view` transport by default",
    );
  });

  test("readPrDiscussionBodies returns issue-comment then review bodies from the REST pool", async () => {
    const res = await readPrDiscussionBodies("acme/widgets", 33);
    assert.deepEqual(res, { ok: true, bodies: ["first comment", "second comment", "a review body"] });
    const inv = await readInvocations();
    assert.ok(inv.every((l) => l.startsWith("api ")), "REST pool only, no `gh pr view`");
  });

  test("readPrDiscussionBodies fails closed when one sub-call fails, never an empty list", async () => {
    process.env.FAKE_REVIEWS_FAIL = "1";
    const res = await readPrDiscussionBodies("acme/widgets", 33);
    assert.equal(res.ok, false);
  });

  test("readIssueCommentBodies returns the issue's comment bodies", async () => {
    const res = await readIssueCommentBodies("acme/widgets", 50);
    assert.deepEqual(res, { ok: true, bodies: ["first comment", "second comment"] });
  });

  test("viewPr fans out REST sub-calls only for reviews/commits", async () => {
    const view = await viewPr<{
      mergedBy: { login: string; is_bot?: boolean };
      reviews: Array<{ author: { login: string } }>;
      commits: Array<{ author: { login: string; is_bot?: boolean } }>;
    }>(33, "mergedBy,reviews,commits");
    assert.ok(view);
    assert.deepEqual(view!.mergedBy, { login: "github-actions[bot]", is_bot: true });
    assert.deepEqual(view!.reviews, [{ author: { login: "alice" } }]);
    assert.deepEqual(view!.commits, [
      { author: { login: "github-actions[bot]", is_bot: true } },
    ]);
    const inv = await readInvocations();
    assert.ok(inv.some((l) => l.includes("/reviews")), "expected a reviews sub-call");
    assert.ok(inv.some((l) => l.includes("/commits")), "expected a commits sub-call");
  });

  test("viewPr transport:'graphql' opts back into the legacy gh pr view path", async () => {
    process.env.FAKE_SCENARIO = "one";
    const view = await viewPr<{ number: number }>(33, "number,labels", {
      transport: "graphql",
    });
    assert.ok(view);
    assert.equal(view!.number, 33);
    const inv = await readInvocations();
    assert.ok(inv.some((l) => l.startsWith("pr view 33")), "expected `gh pr view`");
    assert.ok(!inv.some((l) => l.startsWith("api ")), "must not hit REST");
  });

  test("viewPr caches a successful read — a second call does not re-spawn gh", async () => {
    const first = await viewPr<{ number: number }>(33, "number,title");
    assert.ok(first);
    await writeFile(invocationsPath, "", "utf-8"); // reset the spawn log
    const second = await viewPr<{ number: number }>(33, "number,title");
    assert.ok(second);
    assert.equal(second!.number, 33);
    const inv = await readInvocations();
    assert.equal(inv.length, 0, "second call should be served from cache");
  });

  test("viewPr does NOT cache a null (transient failure must not pin)", async () => {
    process.env.FAKE_API_FAIL = "1";
    const miss = await viewPr(33, "number");
    assert.equal(miss, null);
    delete process.env.FAKE_API_FAIL;
    const hit = await viewPr<{ number: number }>(33, "number");
    assert.ok(hit, "a later success must not be shadowed by a cached null");
  });

  test("viewPr accepts an injected ViewPrCache — no global scrub needed (issue #2224)", async () => {
    // Private cache per case: this test never calls _clearViewPrCache(), proving
    // the encapsulation lets callers/tests own cache lifetime locally.
    const cache = new ViewPrCache();
    const first = await viewPr<{ number: number }>(33, "number,title", { cache });
    assert.ok(first);
    await writeFile(invocationsPath, "", "utf-8"); // reset the spawn log
    const second = await viewPr<{ number: number }>(33, "number,title", { cache });
    assert.ok(second);
    const inv = await readInvocations();
    assert.equal(inv.length, 0, "second call should be served from the injected cache");
    // A different (fresh) injected cache is a miss → re-spawns gh.
    await viewPr<{ number: number }>(33, "number,title", { cache: new ViewPrCache() });
    const inv2 = await readInvocations();
    assert.ok(inv2.length > 0, "a fresh injected cache must not see the other's entry");
  });

  test("a gh failure maps to the never-throw failure arm with a code", async () => {
    process.env.FAKE_SCENARIO = "fail";
    const res = await listIssuesByLabel("blocked");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.code, /^gh-/);
  });

  test("viewPr returns null on failure (no throw)", async () => {
    process.env.FAKE_API_FAIL = "1";
    const view = await viewPr(1, "number");
    assert.equal(view, null);
  });

  test("*OrEmpty wrapper degrades a failure to [] (Promise.allSettled contract)", async () => {
    process.env.FAKE_SCENARIO = "fail";
    const rows = await listIssuesByLabelOrEmpty("blocked", "test");
    assert.deepEqual(rows, []);
  });

  test("empty-string repo short-circuits without spawning gh", async () => {
    const res = await listIssuesByLabel("blocked", { repo: "" });
    assert.equal(res.ok, true);
    if (res.ok) assert.deepEqual(res.rows, []);
    const inv = await readInvocations();
    assert.equal(inv.length, 0, "should not have shelled out");
  });

  // -------------------------------------------------------------------------
  // Design-concept INV-3 (issue #4328): holdback-merge-watch.ts's
  // fetchMergeStatusViaGh must make exactly ONE viewPr/gh call per invocation
  // — the shared decodePrStateAndHeadRef helper must not turn one call into
  // two. Driven through the real default fetch functions (not deps-injected
  // fakes) so the invocation COUNT is observable.
  // -------------------------------------------------------------------------

  test("cycle-merge-reconcile's fetchPrStateViaGh makes exactly ONE gh call and decodes state+headRefName (issue #4328)", async () => {
    process.env.FAKE_SCENARIO = "merged";
    const result = await fetchPrStateViaGh(33);
    assert.deepEqual(result, { state: "MERGED", headRefName: "worktree-agent-abc-t1-dev_orch" });
    const inv = await readInvocations();
    assert.equal(inv.length, 1, "expected exactly one gh invocation");
    assert.ok(inv[0].startsWith("pr view 33"), "expected the GraphQL `gh pr view` transport");
  });

  test("holdback-merge-watch's fetchMergeStatusViaGh makes exactly ONE gh call, decoding state/headRefName + its own mergeCommit/changedFiles/createdAt from the SAME view (issues #4328, #4405)", async () => {
    process.env.FAKE_SCENARIO = "merged";
    const result = await fetchMergeStatusViaGh(33);
    assert.deepEqual(result, {
      state: "MERGED",
      headRefName: "worktree-agent-abc-t1-dev_orch",
      mergeCommitSha: "deadbeef1234",
      changedFiles: 3,
      createdAt: "2026-06-01T04:05:06Z",
    });
    const inv = await readInvocations();
    assert.equal(inv.length, 1, "expected exactly one gh invocation — the shared decode must not add a second call");
    assert.ok(inv[0].startsWith("pr view 33"), "expected the GraphQL `gh pr view` transport");
  });
});

// ---------------------------------------------------------------------------
// PURE — the injectable ViewPrCache class (issue #2224)
//
// A fresh instance per case proves the encapsulation benefit: no shared global,
// so no `_clearViewPrCache()` scrub is needed between cases (mirrors
// OvSearchMetricsCounter #1926 / DigestAccumulator #1487).
// ---------------------------------------------------------------------------

describe("ViewPrCache (injectable per-PR view cache)", () => {
  test("key is repo|number|fields — distinct field sets do not collide", () => {
    const a = ViewPrCache.key("acme/widgets", 33, "number,title");
    const b = ViewPrCache.key("acme/widgets", 33, "number,labels");
    assert.equal(a, "acme/widgets|33|number,title");
    assert.notEqual(a, b);
  });

  test("get returns a live value within TTL and a miss after expiry", () => {
    let nowMs = 1_000;
    const cache = new ViewPrCache({ now: () => nowMs });
    const key = ViewPrCache.key("acme/widgets", 33, "number");
    cache.set(key, { number: 33 }, 5_000);
    assert.deepEqual(cache.get(key, 5_000), { number: 33 });
    nowMs = 6_001; // past expiresAt (1_000 + 5_000)
    assert.equal(cache.get(key, 5_000), undefined);
  });

  test("ttl <= 0 disables both read and write (no caching)", () => {
    const cache = new ViewPrCache();
    const key = ViewPrCache.key("acme/widgets", 33, "number");
    cache.set(key, { number: 33 }, 0);
    assert.equal(cache.get(key, 5_000), undefined, "a ttl<=0 set must not store");
    cache.set(key, { number: 33 }, 5_000);
    assert.equal(cache.get(key, 0), undefined, "a ttl<=0 get is always a miss");
  });

  test("set ignores a null value (a transient failure must not pin)", () => {
    const cache = new ViewPrCache();
    const key = ViewPrCache.key("acme/widgets", 33, "number");
    cache.set(key, null, 5_000);
    assert.equal(cache.get(key, 5_000), undefined);
  });

  test("clear drops all entries", () => {
    const cache = new ViewPrCache();
    const key = ViewPrCache.key("acme/widgets", 33, "number");
    cache.set(key, { number: 33 }, 5_000);
    cache.clear();
    assert.equal(cache.get(key, 5_000), undefined);
  });

  test("two instances are isolated — one's entries are invisible to the other", () => {
    const a = new ViewPrCache();
    const b = new ViewPrCache();
    const key = ViewPrCache.key("acme/widgets", 33, "number");
    a.set(key, { number: 33 }, 5_000);
    assert.deepEqual(a.get(key, 5_000), { number: 33 });
    assert.equal(b.get(key, 5_000), undefined, "instances must not share state");
  });
});
