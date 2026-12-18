/**
 * The retired Quota Weight surface and dispatch-cost join stay gone (ADR-0048
 * Decision 4): no code reads a Quota Weight or burn-weight env var, nothing
 * names the dispatch-join ledger, its two routes, or its token estimates, the
 * usage router registers neither route, and reap's completion path makes no
 * dispatch-cost POST.
 *
 * Own top-level describes with their own lifecycles; no Redis is touched.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const REAP = join(REPO_ROOT, "scripts", "autopilot", "reap.py");

/** Every name the retirement removed; a hit in src/, scripts/ or dashboard/src/ is a regression. */
export const RETIRED_NEEDLES: readonly string[] = [
  "HYDRA_QUOTA_WEIGHT_",
  "HYDRA_USAGE_CACHE_READ_WEIGHT",
  "HYDRA_USAGE_BURN_WEIGHT_",
  "HYDRA_USAGE_BURN_FAMILY_",
  "hydra:cost:dispatch-join",
  "dispatchTokensEstimate",
  "weightedQuotaTokensEstimate",
  "usage/dispatch-cost",
  "usage/by-issue",
];

const SCAN_ROOTS = ["src", "scripts", "dashboard/src"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".worktrees", "__pycache__"]);

function* walk(dir: string): Generator<string> {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(full);
    else if (ent.isFile()) yield full;
  }
}

describe("retired Quota Weight and dispatch-join names", () => {
  test("no file under src/, scripts/ or dashboard/src/ names a retired env var, key, field or route", () => {
    const hits: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of walk(join(REPO_ROOT, root))) {
        const text = readFileSync(file, "utf8");
        for (const needle of RETIRED_NEEDLES) {
          if (text.includes(needle)) hits.push(`${file.slice(REPO_ROOT.length + 1)} :: ${needle}`);
        }
      }
    }
    assert.deepEqual(hits, []);
  });
});

describe("usage routes", () => {
  test("the usage router registers neither retired route", async () => {
    process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";
    const { createUsageRouter } = await import("../src/api/usage.ts");
    const registered = (createUsageRouter() as any).stack
      .filter((layer: any) => layer.route)
      .map((layer: any) => layer.route.path as string);
    assert.ok(registered.includes("/usage/eligibility"), "the router still serves its live routes");
    assert.ok(!registered.includes("/usage/dispatch-cost"));
    assert.ok(!registered.includes("/usage/by-issue"));
  });

  test("the generated route catalogue lists neither retired route", () => {
    const catalogue = readFileSync(join(REPO_ROOT, "docs/generated/routes.json"), "utf8");
    assert.ok(!catalogue.includes("/api/usage/dispatch-cost"));
    assert.ok(!catalogue.includes("/api/usage/by-issue"));
  });
});

describe("reap completion makes no dispatch-cost POST", () => {
  test("a positive-token anchored completion posts to the token route only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reap-no-cost-join-"));
    const requests: string[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const state = join(dir, "state.json");
      writeFileSync(
        state,
        JSON.stringify({
          started_epoch: Math.floor(Date.now() / 1000),
          limits: { token_budget: 2_000_000, subagent_max_tokens: 400_000, subagent_hard_max_tokens: 800_000 },
          cumulative_tokens: 0,
          dispatches: 0,
          idle_turns: 0,
          burned_classes: [],
          reaped_task_ids: [],
          slots: {
            dev_orch: {
              skill: "hydra-dev",
              started_epoch: Math.floor(Date.now() / 1000),
              task_id: "tNoCostJoin",
              anchor: "issue-6071",
            },
          },
          signal_last_fired: {},
          failure_log: [],
        }),
      );
      const code: number = await new Promise((done) => {
        const child = spawn("python3", [REAP, "completion", "dev_orch", "tNoCostJoin", "8000", "hydra-dev"], {
          env: {
            ...process.env,
            HYDRA_API_BASE: base,
            HYDRA_BASE_URL: base,
            HYDRA_AUTOPILOT_STATE: state,
            HYDRA_AUTOPILOT_LOG: join(dir, "nightly.log"),
            HYDRA_REAP_WORKTREE_GC: "0",
            HYDRA_AUTOPILOT_REPO: "hydra-test/nonexistent-fixture",
            GH_TOKEN: "invalid-test-token",
          },
          stdio: "ignore",
        });
        child.on("close", (c) => done(c ?? -1));
      });
      assert.equal(code, 0, "reap completes");
      assert.ok(
        requests.some((r) => r.startsWith("POST /api/metrics/tokens")),
        `the token record still posts; saw ${JSON.stringify(requests)}`,
      );
      assert.deepEqual(
        requests.filter((r) => r.includes("/api/usage/")),
        [],
        "no request reaches any /api/usage route",
      );
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
