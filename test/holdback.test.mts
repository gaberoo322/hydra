/**
 * Regression tests for the Outcome Holdback producer (issue #786, ADR-0004
 * step 4) — the post-merge regression-check mechanism that finally feeds
 * digest.ts's previously-orphaned holdback.* consumer.
 *
 * Two layers:
 *   1. Pure decision logic (no Redis): regression detection direction/epsilon
 *      semantics, leading-only filtering, no-data handling.
 *   2. The producer (enroll → check) end-to-end against a live Redis (DB 1,
 *      skipped if unreachable) with a fake event bus that captures the
 *      holdback.* events the digest consumer reads.
 *
 * Bug class this guards against:
 *   - The producer emitting event names the digest consumer does NOT read
 *     (leaving the consumer orphaned — the exact no-op #786 fixes).
 *   - Reverting on a FAVORABLE move, or on a move within noise_epsilon.
 *   - Reverting on adapter no-data (null) — must be no-data, never a revert.
 *   - Watching terminal outcomes (only leading outcomes may drive a revert).
 *   - Ignoring the per-day revert cap.
 */

// Point the Redis singleton at DB 1 before any seam import (matches backlog.test).
process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/1";

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Redis from "ioredis";
import { resolveGithubRepo as resolveRepoHandle } from "./_helpers/orchestrator-repo.mts";

import {
  isOutcomeRegressed,
  detectRegressions,
  snapshotLeadingOutcomesChecked,
  decideHoldback,
} from "../src/outcome-regression.ts";
import {
  enrollHoldback,
  checkHoldback,
  reportRevertFailed,
  type HoldbackEventBus,
} from "../src/holdback.ts";
import type { HoldbackBaseline } from "../src/redis/holdback.ts";
import {
  listRevertedMerges,
  removeRevertedMerge,
  attributionRevertedKey,
} from "../src/redis/attribution-reverted.ts";
import {
  isEnrolledTier,
  isHoldbackEligibleOutcome,
  windowCyclesForTier,
  HOLDBACK_WINDOW_CYCLES,
  HOLDBACK_WINDOW_CYCLES_T3,
  HOLDBACK_ENROL_MAX_ATTEMPTS,
  nextEnrolFailureRecord,
} from "../src/holdback-policy.ts";
import {
  loadBaseline,
  getRevertCount,
  _resetRevertCount,
  holdbackBaselineKey,
  utcDateKey,
} from "../src/redis/holdback.ts";
import {
  pendingEnrollAdd,
  pendingEnrollList,
  pendingEnrollRemove,
  _resetPendingEnroll,
  wasEnrolledMarked,
  markEnrolled,
  _resetEnrolledMarker,
  setMergeWatchHealth,
  getMergeWatchHealth,
} from "../src/redis/holdback-merge-watch.ts";
import {
  runHoldbackMergeWatch,
  type MergeStatus,
  type HoldbackMergeWatchDeps,
} from "../src/scheduler/chores/holdback-merge-watch.ts";
// For the #4119 reopen-safety chain test: the reconcile self-arm backstop that
// recovers an evicted pending entry when its PR is later reopened and merged.
import {
  runCycleMergeReconcile,
  type CycleMergeReconcileDeps,
} from "../src/scheduler/chores/cycle-merge-reconcile.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "hydra-holdback-test-"));
});

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

/** Write an outcomes.yaml fixture + the file-source value files it references. */
async function outcomesFixture(yaml: string): Promise<string> {
  const path = join(tmpDir, `outcomes-${Math.random().toString(36).slice(2)}.yaml`);
  await writeFile(path, yaml);
  return path;
}

async function valueFile(name: string, value: number): Promise<string> {
  const path = join(tmpDir, name);
  await writeFile(path, String(value));
  return path;
}

/** Fake event bus capturing every published event. */
function captureBus(): { bus: HoldbackEventBus; events: Array<{ type: string; payload: any }> } {
  const events: Array<{ type: string; payload: any }> = [];
  const bus: HoldbackEventBus = {
    async publish(_stream, event) {
      events.push({ type: event.type, payload: event.payload });
      return "0-0";
    },
  };
  return { bus, events };
}

// ---------------------------------------------------------------------------
// Layer 1 — pure decision logic (no Redis)
// ---------------------------------------------------------------------------

describe("isOutcomeRegressed — direction + epsilon semantics", () => {
  test("up outcome: drop beyond epsilon is a regression", () => {
    assert.equal(isOutcomeRegressed(0.5, 0.3, "up", 0.05), true);
  });
  test("up outcome: drop within epsilon is NOT a regression", () => {
    assert.equal(isOutcomeRegressed(0.5, 0.47, "up", 0.05), false);
  });
  test("up outcome: rise (favorable) is NOT a regression", () => {
    assert.equal(isOutcomeRegressed(0.5, 0.9, "up", 0.05), false);
  });
  test("down outcome: rise beyond epsilon is a regression", () => {
    assert.equal(isOutcomeRegressed(10, 20, "down", 1), true);
  });
  test("down outcome: drop (favorable) is NOT a regression", () => {
    assert.equal(isOutcomeRegressed(10, 2, "down", 1), false);
  });
  test("exactly epsilon is NOT a regression (must EXCEED)", () => {
    assert.equal(isOutcomeRegressed(0.5, 0.45, "up", 0.05), false);
  });
  test("null on either side is no-data, never a regression", () => {
    assert.equal(isOutcomeRegressed(null, 0.1, "up", 0), false);
    assert.equal(isOutcomeRegressed(0.5, null, "up", 0), false);
  });
});

describe("detectRegressions — matches by name, skips no-data", () => {
  test("returns only the regressed leading outcomes", () => {
    const baseline = [
      { name: "a", direction: "up" as const, noiseEpsilon: 0.01, value: 0.5 },
      { name: "b", direction: "down" as const, noiseEpsilon: 0.01, value: 1.0 },
      { name: "c", direction: "up" as const, noiseEpsilon: 0.01, value: 0.5 },
    ];
    const current = [
      { name: "a", value: 0.2 }, // regressed (up, dropped)
      { name: "b", value: 0.5 }, // favorable (down, dropped)
      { name: "c", value: null }, // no-data
    ];
    const out = detectRegressions(baseline, current);
    assert.deepEqual(out.map((r) => r.name), ["a"]);
    assert.equal(out[0].baseline, 0.5);
    assert.equal(out[0].current, 0.2);
  });
  test("missing-from-current is skipped (no-data)", () => {
    const baseline = [{ name: "a", direction: "up" as const, noiseEpsilon: 0, value: 0.5 }];
    assert.deepEqual(detectRegressions(baseline, []), []);
  });
});

describe("decideHoldback — pure regression decision (no bus, no Redis)", () => {
  // A baseline helper: every field the pure decision reads, no I/O. The
  // window is 1 cycle and cycleDurationMs defaults to 1h, so enrolledAt = now
  // is "still watching" and enrolledAt = now - 2h is "window elapsed".
  function baseline(leading: HoldbackBaseline["leading"], enrolledAtMs: number): HoldbackBaseline {
    return {
      commitSha: "puresha01",
      prNumber: 7,
      tier: 2,
      enrolledAt: enrolledAtMs,
      windowCycles: 1,
      leading,
    };
  }
  const upMetric = [{ name: "m", direction: "up" as const, noiseEpsilon: 0.01, value: 0.5 }];

  test("regression below cap → revert (carries prNumber + regressedOutcomes)", () => {
    const nowMs = 1_000_000_000_000;
    const d = decideHoldback({
      baseline: baseline(upMetric, nowMs),
      current: [{ name: "m", value: 0.2 }], // regressed (up, dropped beyond epsilon)
      revertCount: 0,
      nowMs,
    });
    assert.equal(d.decision, "revert");
    assert.equal((d as any).commitSha, "puresha01");
    assert.equal((d as any).prNumber, 7);
    assert.deepEqual((d as any).regressedOutcomes, ["m"]);
  });

  test("regression at-or-past the per-day cap → cap-reached (no prNumber)", () => {
    const nowMs = 1_000_000_000_000;
    const d = decideHoldback({
      baseline: baseline(upMetric, nowMs),
      current: [{ name: "m", value: 0.2 }],
      revertCount: 3, // HOLDBACK_MAX_REVERTS_PER_DAY default
      nowMs,
    });
    assert.equal(d.decision, "cap-reached");
    assert.deepEqual((d as any).regressedOutcomes, ["m"]);
    assert.equal((d as any).prNumber, undefined, "cap-reached omits prNumber");
  });

  test("no regression, window still open → watching", () => {
    const nowMs = 1_000_000_000_000;
    const d = decideHoldback({
      baseline: baseline(upMetric, nowMs), // enrolled at now → 0 elapsed < 1h window
      current: [{ name: "m", value: 0.5 }], // unchanged
      revertCount: 0,
      nowMs,
    });
    assert.equal(d.decision, "watching");
    assert.equal((d as any).commitSha, "puresha01");
  });

  test("no regression, window elapsed → passed", () => {
    const nowMs = 1_000_000_000_000;
    const d = decideHoldback({
      baseline: baseline(upMetric, nowMs - 2 * 60 * 60 * 1000), // enrolled 2h ago > 1h window
      current: [{ name: "m", value: 0.5 }],
      revertCount: 0,
      nowMs,
    });
    assert.equal(d.decision, "passed");
    assert.equal((d as any).commitSha, "puresha01");
  });

  test("favorable move is not a regression → watching (window open)", () => {
    const nowMs = 1_000_000_000_000;
    const d = decideHoldback({
      baseline: baseline(upMetric, nowMs),
      current: [{ name: "m", value: 0.9 }], // up metric rose → favorable
      revertCount: 0,
      nowMs,
    });
    assert.equal(d.decision, "watching");
  });

  test("nowMs defaults to Date.now when omitted (regression still decides revert)", () => {
    const d = decideHoldback({
      baseline: baseline(upMetric, Date.now()),
      current: [{ name: "m", value: 0.2 }],
      revertCount: 0,
    });
    assert.equal(d.decision, "revert");
  });
});

/** The samples of a snapshot the case expects to load. */
async function loadedSamples(...args: Parameters<typeof snapshotLeadingOutcomesChecked>) {
  const snap = await snapshotLeadingOutcomesChecked(...args);
  assert.ok(snap.ok, "the fixture outcomes file must load");
  return snap.samples;
}

describe("snapshotLeadingOutcomesChecked — leading only, null on no-data", () => {
  test("excludes terminal outcomes and reads leading file values", async () => {
    await valueFile("lead.txt", 0.42);
    const yaml = `outcomes:
  - name: lead-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "lead.txt")}
    baseline: 0
    target: 1
    noise_epsilon: 0.01
  - name: term-metric
    kind: terminal
    direction: up
    source: file
    query: ${join(tmpDir, "lead.txt")}
    baseline: 0
    target: 1
`;
    const path = await outcomesFixture(yaml);
    const snap = await loadedSamples(path);
    assert.equal(snap.length, 1, "terminal outcome must be excluded");
    assert.equal(snap[0].name, "lead-metric");
    assert.equal(snap[0].value, 0.42);
  });
  test("unreachable adapter surfaces as null, not a thrown error", async () => {
    const yaml = `outcomes:
  - name: missing-file
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "does-not-exist.txt")}
    baseline: 0
    target: 1
`;
    const path = await outcomesFixture(yaml);
    const snap = await loadedSamples(path);
    assert.equal(snap.length, 1);
    assert.equal(snap[0].value, null);
  });
  test("opts.select narrows the leading set before sampling; omitted keeps every leading outcome (#4413)", async () => {
    // The leaf stays policy-free: with no `select` it returns every leading
    // outcome (what the outcome-attribution ledger reads, excluded ones
    // included as display numbers); the holdback coordinator narrows it by
    // passing `isHoldbackEligibleOutcome`.
    await valueFile("sel.txt", 0.42);
    const yaml = `outcomes:
  - name: sel-watched
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "sel.txt")}
    baseline: 0
    target: 1
  - name: sel-display-only
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "sel.txt")}
    baseline: 0
    target: 1
    holdback: exclude
  - name: sel-terminal
    kind: terminal
    direction: up
    source: file
    query: ${join(tmpDir, "sel.txt")}
    baseline: 0
    target: 1
`;
    const path = await outcomesFixture(yaml);
    const all = await loadedSamples(path);
    assert.deepEqual(all.map((x) => x.name).sort(), ["sel-display-only", "sel-watched"]);
    const narrowed = await loadedSamples(path, { select: isHoldbackEligibleOutcome });
    assert.deepEqual(narrowed.map((x) => x.name), ["sel-watched"]);
    assert.equal(narrowed[0].value, 0.42);
  });
});

// ---------------------------------------------------------------------------
// Layer 1b — carry-up enrollment predicate + tier-aware window (#741, no Redis)
// ---------------------------------------------------------------------------

describe("snapshotLeadingOutcomesChecked — an unreadable Outcomes set is not an empty one", () => {
  const INVALID = "outcomes:\n  - name: broken\n    kind: leading\n";
  test("invalid outcomes file surfaces ok:false with the load errors", async () => {
    const path = await outcomesFixture(INVALID);
    const snap = await snapshotLeadingOutcomesChecked(path);
    assert.equal(snap.ok, false);
    assert.ok(snap.ok === false && snap.errors.length > 0);
  });
  test("a valid file with no leading outcomes is ok:true with empty samples", async () => {
    const path = await outcomesFixture("outcomes:\n");
    const snap = await snapshotLeadingOutcomesChecked(path);
    assert.deepEqual(snap, { ok: true, samples: [] });
  });
  test("enrollHoldback reports ok:false, never 'no leading outcomes declared', for an unreadable file", async () => {
    const path = await outcomesFixture(INVALID);
    const r = await enrollHoldback({ commitSha: "unreadsha1", tier: 2, outcomesFile: path });
    assert.equal(r.ok, false);
  });
});

describe("isEnrolledTier — carry-up applies to T2/T3/T4 only (#741)", () => {
  test("T1 (prompt-shaped) is exempt", () => {
    assert.equal(isEnrolledTier(1), false);
  });
  test("T2, T3, T4 all enroll", () => {
    assert.equal(isEnrolledTier(2), true);
    assert.equal(isEnrolledTier(3), true);
    assert.equal(isEnrolledTier(4), true);
  });
  test("null / undefined / unknown tier does not enroll (no signal)", () => {
    assert.equal(isEnrolledTier(null), false);
    assert.equal(isEnrolledTier(undefined), false);
    assert.equal(isEnrolledTier(0), false);
    assert.equal(isEnrolledTier(5), false);
  });
});

describe("windowCyclesForTier — tier-aware + monotonic (#741)", () => {
  test("T2 is the floor (HOLDBACK_WINDOW_CYCLES)", () => {
    assert.equal(windowCyclesForTier(2), HOLDBACK_WINDOW_CYCLES);
  });
  test("T3 watches at least as long as T2", () => {
    const w3 = windowCyclesForTier(3);
    assert.equal(w3, Math.max(HOLDBACK_WINDOW_CYCLES_T3, HOLDBACK_WINDOW_CYCLES));
    assert.ok(w3 >= windowCyclesForTier(2), "window(T3) >= window(T2)");
  });
  test("T4 watches at least as long as T3", () => {
    const w4 = windowCyclesForTier(4);
    assert.ok(w4 >= windowCyclesForTier(3), "window(T4) >= window(T3)");
  });
  test("monotonic across the whole ladder", () => {
    const w2 = windowCyclesForTier(2);
    const w3 = windowCyclesForTier(3);
    const w4 = windowCyclesForTier(4);
    assert.ok(w2 <= w3 && w3 <= w4, "window(T2) <= window(T3) <= window(T4)");
  });
  test("T1 / null / unknown fall back to the T2 floor", () => {
    assert.equal(windowCyclesForTier(1), HOLDBACK_WINDOW_CYCLES);
    assert.equal(windowCyclesForTier(null), HOLDBACK_WINDOW_CYCLES);
    assert.equal(windowCyclesForTier(undefined), HOLDBACK_WINDOW_CYCLES);
  });
  test("default windows are sane and ascending (5/7/10)", (t) => {
    // Only meaningful when no operator env override is in play — skip cleanly
    // if the test environment has tuned the windows.
    const overridden =
      process.env.HYDRA_HOLDBACK_WINDOW_CYCLES != null ||
      process.env.HYDRA_HOLDBACK_WINDOW_CYCLES_T3 != null ||
      process.env.HYDRA_HOLDBACK_WINDOW_CYCLES_T4 != null;
    if (overridden) {
      t.skip("holdback window env override set — default-value assertion N/A");
      return;
    }
    assert.equal(windowCyclesForTier(2), 5);
    assert.equal(windowCyclesForTier(3), 7);
    assert.equal(windowCyclesForTier(4), 10);
  });
});

// ---------------------------------------------------------------------------
// Layer 2 — producer end-to-end (live Redis DB 1, skip if unreachable)
// ---------------------------------------------------------------------------

describe("Outcome Holdback producer (enroll → check)", () => {
  let redis: any;
  let redisUp = false;

  before(async () => {
    try {
      // Use the single-string-arg ioredis overload (`new Redis(url)`) — the
      // pattern the rest of the suite uses. The `(url-string, options)` form
      // makes TS drop the `(path, options)` overload and fall through to
      // `(port: number, options)`, raising TS2345 (issue #750 ratchet). ioredis
      // connects on construction; `ping()` (guarded by the catch) surfaces an
      // unreachable Redis so the live-DB tests skip cleanly.
      redis = new Redis(process.env.REDIS_URL!);
      await redis.ping();
      redisUp = true;
    } catch {
      redisUp = false;
    }
  });

  after(async () => {
    if (redis) {
      // Hard-clean the attribution reverted-merge registry so a mid-test
      // failure can't leak an entry into sibling live-Redis suites.
      try { await redis.del(attributionRevertedKey()); } catch { /* intentional: best-effort cleanup */ }
      try { await redis.quit(); } catch { /* intentional: best-effort close */ }
    }
  });

  function guard(t: any): boolean {
    if (!redisUp) {
      t.skip("Redis unavailable at localhost:6379/1");
      return false;
    }
    return true;
  }

  async function leadingYaml(file: string, value: number, eps = 0.01): Promise<string> {
    await valueFile(file, value);
    return outcomesFixture(`outcomes:
  - name: lead-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, file)}
    baseline: 0
    target: 1
    noise_epsilon: ${eps}
`);
  }

  test("enroll snapshots baseline; skips when no leading data", async (t) => {
    if (!guard(t)) return;
    // No leading outcomes at all → not enrolled.
    const emptyPath = await outcomesFixture("outcomes:\n");
    const r1 = await enrollHoldback({ commitSha: "deadbee1", outcomesFile: emptyPath });
    assert.equal(r1.ok, true);
    assert.equal((r1 as any).enrolled, false);

    // Leading outcome with data + an enrolled tier → enrolled + baseline persisted.
    const path = await leadingYaml("e1.txt", 0.5);
    const r2 = await enrollHoldback({ commitSha: "deadbee2", prNumber: 7, tier: 2, outcomesFile: path });
    assert.equal(r2.ok, true);
    assert.equal((r2 as any).enrolled, true);
    const loaded = await loadBaseline("deadbee2");
    assert.equal(loaded.ok, true);
    assert.equal((loaded as any).baseline.leading[0].value, 0.5);
    await redis.del(holdbackBaselineKey("deadbee2"));
  });

  test("T1 merge is NOT enrolled even with leading data (carry-up exemption #741)", async (t) => {
    if (!guard(t)) return;
    const path = await leadingYaml("t1.txt", 0.5);
    const r = await enrollHoldback({ commitSha: "t1sha001", tier: 1, outcomesFile: path });
    assert.equal(r.ok, true);
    assert.equal((r as any).enrolled, false, "T1 must never enroll");
    assert.match((r as any).reason, /exempt/i);
    // No baseline persisted.
    const loaded = await loadBaseline("t1sha001");
    assert.equal((loaded as any).baseline, null);
  });

  test("unknown tier (null) is NOT enrolled (no signal #741)", async (t) => {
    if (!guard(t)) return;
    const path = await leadingYaml("tnull.txt", 0.5);
    const r = await enrollHoldback({ commitSha: "tnullsha", tier: null, outcomesFile: path });
    assert.equal(r.ok, true);
    assert.equal((r as any).enrolled, false, "unknown tier must not enroll");
    const loaded = await loadBaseline("tnullsha");
    assert.equal((loaded as any).baseline, null);
  });

  test("T3 / T4 enroll with the tier-aware window persisted (#741)", async (t) => {
    if (!guard(t)) return;
    const path3 = await leadingYaml("t3.txt", 0.5);
    const r3 = await enrollHoldback({ commitSha: "t3sha001", tier: 3, outcomesFile: path3 });
    assert.equal((r3 as any).enrolled, true, "T3 must enroll");
    const b3 = await loadBaseline("t3sha001");
    assert.equal((b3 as any).baseline.tier, 3);
    assert.equal((b3 as any).baseline.windowCycles, windowCyclesForTier(3));
    await redis.del(holdbackBaselineKey("t3sha001"));

    const path4 = await leadingYaml("t4.txt", 0.5);
    const r4 = await enrollHoldback({ commitSha: "t4sha001", tier: 4, outcomesFile: path4 });
    assert.equal((r4 as any).enrolled, true, "T4 must enroll");
    const b4 = await loadBaseline("t4sha001");
    assert.equal((b4 as any).baseline.windowCycles, windowCyclesForTier(4));
    // Deeper tier watches at least as long.
    assert.ok(
      (b4 as any).baseline.windowCycles >= (b3 as any).baseline.windowCycles,
      "T4 window >= T3 window",
    );
    await redis.del(holdbackBaselineKey("t4sha001"));
  });

  test("explicit windowCycles override beats the tier-aware default", async (t) => {
    if (!guard(t)) return;
    const path = await leadingYaml("ovr.txt", 0.5);
    const r = await enrollHoldback({ commitSha: "ovrsha01", tier: 2, windowCycles: 42, outcomesFile: path });
    assert.equal((r as any).enrolled, true);
    const loaded = await loadBaseline("ovrsha01");
    assert.equal((loaded as any).baseline.windowCycles, 42, "explicit override wins");
    await redis.del(holdbackBaselineKey("ovrsha01"));
  });

  test("checkHoldback reports ok:false, never a hold verdict, when the re-sampled Outcomes file is unreadable", async (t) => {
    if (!guard(t)) return;
    const enrollPath = await leadingYaml("unread.txt", 0.5);
    const sha = "unreadchk01";
    await enrollHoldback({ commitSha: sha, tier: 2, outcomesFile: enrollPath });
    await writeFile(enrollPath, "outcomes:\n  - name: broken\n    kind: leading\n");
    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: sha, outcomesFile: enrollPath });
    assert.equal(res.ok, false);
    assert.equal(events.length, 0, "no holdback event on an unreadable file");
    await redis.del(holdbackBaselineKey(sha));
  });

  test("regression past epsilon emits holdback.reverted with required payload", async (t) => {
    if (!guard(t)) return;
    const enrollPath = await leadingYaml("rev.txt", 0.5);
    const sha = "revsha01";
    await enrollHoldback({ commitSha: sha, prNumber: 42, tier: 2, outcomesFile: enrollPath });

    // Drop the value below baseline by more than epsilon, then check.
    await writeFile(join(tmpDir, "rev.txt"), "0.2");
    const day = utcDateKey();
    await _resetRevertCount(day);
    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: sha, outcomesFile: enrollPath });
    assert.equal(res.ok, true);
    assert.equal((res as any).result.decision, "revert");

    const reverted = events.find((e) => e.type === "holdback.reverted");
    assert.ok(reverted, "must emit holdback.reverted (the name digest.ts reads)");
    assert.equal(reverted!.payload.commitSha, sha);
    assert.deepEqual(reverted!.payload.regressedOutcomes, ["lead-metric"]);

    // Baseline cleared on revert; revert counter incremented.
    const loaded = await loadBaseline(sha);
    assert.equal((loaded as any).baseline, null);
    assert.equal(await getRevertCount(day), 1);

    // AC3 end-to-end: the Holdback revert path (the sole revert authority)
    // registers the reverted merge on the attribution reverted-merge registry
    // so the recorder chore (#2632) later voids this PR's ledger rows. Before
    // this remediation markMergeReverted was never called, so a Holdback revert
    // left phantom credit in the ledger (the #2642 QA-FAIL blocker).
    const reg = await listRevertedMerges();
    assert.equal(reg.ok, true);
    const entry = (reg as any).reverts.find(
      (rv: any) => rv.commitSha === sha || rv.prNumber === 42,
    );
    assert.ok(entry, "Holdback revert must register the merge for attribution void (AC3)");
    assert.equal(entry.commitSha, sha);
    assert.equal(entry.prNumber, 42);
    assert.equal(typeof entry.revertedAt, "number");

    // Cleanup the registry entry so sibling live-Redis suites start clean.
    await removeRevertedMerge({ commitSha: sha, prNumber: 42 });
    await _resetRevertCount(day);
  });

  test("favorable move within window does not revert (watching)", async (t) => {
    if (!guard(t)) return;
    const enrollPath = await leadingYaml("fav.txt", 0.5);
    const sha = "favsha01";
    await enrollHoldback({ commitSha: sha, tier: 2, outcomesFile: enrollPath });
    await writeFile(join(tmpDir, "fav.txt"), "0.9"); // favorable rise
    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: sha, outcomesFile: enrollPath });
    assert.equal((res as any).result.decision, "watching");
    assert.equal(events.length, 0, "no event on a clean check");
    await redis.del(holdbackBaselineKey(sha));
  });

  test("per-day cap suppresses revert and emits holdback.cap-reached", async (t) => {
    if (!guard(t)) return;
    const day = utcDateKey();
    await _resetRevertCount(day);
    // Pre-load the cap counter to the limit (default 3).
    await redis.set(`hydra:holdback:reverts:${day}`, "3");

    const enrollPath = await leadingYaml("cap.txt", 0.5);
    const sha = "capsha01";
    await enrollHoldback({ commitSha: sha, tier: 2, outcomesFile: enrollPath });
    await writeFile(join(tmpDir, "cap.txt"), "0.1"); // regress

    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: sha, outcomesFile: enrollPath });
    assert.equal((res as any).result.decision, "cap-reached");
    assert.ok(events.find((e) => e.type === "holdback.cap-reached"), "must emit cap-reached");
    assert.ok(!events.find((e) => e.type === "holdback.reverted"), "must NOT revert past cap");
    await redis.del(holdbackBaselineKey(sha));
    await _resetRevertCount(day);
  });

  test("check with no enrollment is a no-op", async (t) => {
    if (!guard(t)) return;
    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: "neverenrolled99" });
    assert.equal((res as any).result.decision, "no-enrollment");
    assert.equal(events.length, 0);
  });

  test("reportRevertFailed emits holdback.revert_failed", async (t) => {
    if (!guard(t)) return;
    const { bus, events } = captureBus();
    await reportRevertFailed(bus, "failsha01", "git push rejected");
    const ev = events.find((e) => e.type === "holdback.revert_failed");
    assert.ok(ev, "must emit holdback.revert_failed (the name digest.ts reads)");
    assert.equal(ev!.payload.commitSha, "failsha01");
  });

  // -------------------------------------------------------------------------
  // Issue #4413 — declarative per-outcome holdback opt-out (`holdback:
  // exclude` in outcomes.yaml), replacing the #4247 hardcoded name set that
  // #4410 emptied. These cases live INSIDE this describe because it owns the
  // Redis before/after lifecycle (CLAUDE.md nested-teardown pitfall).
  // -------------------------------------------------------------------------

  /** Two leading rows — one watched, one `holdback: exclude` — reading the same value files. */
  async function mixedHoldbackYaml(incFile: string, excFile: string): Promise<string> {
    return outcomesFixture(`outcomes:
  - name: watched-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, incFile)}
    baseline: 0
    target: 1
    noise_epsilon: 0.01
  - name: display-only-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, excFile)}
    baseline: 0
    target: 1
    noise_epsilon: 0.01
    holdback: exclude
`);
  }

  test("holdback: exclude outcome is skipped at enroll; the included sibling is watched (#4413)", async (t) => {
    if (!guard(t)) return;
    await valueFile("hx-inc.txt", 0.5);
    await valueFile("hx-exc.txt", 0.5);
    const path = await mixedHoldbackYaml("hx-inc.txt", "hx-exc.txt");
    const sha = "hxsha001";
    const r = await enrollHoldback({ commitSha: sha, tier: 2, outcomesFile: path });
    assert.equal(r.ok, true);
    assert.equal((r as any).enrolled, true, "the included sibling must still enroll");
    // Excluded BEFORE the baseline is built — the name is never persisted.
    const loaded = await loadBaseline(sha);
    assert.equal(loaded.ok, true);
    assert.deepEqual(
      (loaded as any).baseline.leading.map((l: any) => l.name),
      ["watched-metric"],
      "an excluded outcome must never enter a persisted baseline",
    );
    await redis.del(holdbackBaselineKey(sha));
  });

  test("a yaml whose only leading outcome is holdback: exclude does not enroll (#4413)", async (t) => {
    if (!guard(t)) return;
    await valueFile("hx-only.txt", 0.5);
    const path = await outcomesFixture(`outcomes:
  - name: display-only-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "hx-only.txt")}
    baseline: 0
    target: 1
    holdback: exclude
`);
    const sha = "hxsha002";
    const r = await enrollHoldback({ commitSha: sha, tier: 2, outcomesFile: path });
    assert.equal(r.ok, true);
    assert.equal((r as any).enrolled, false);
    // An all-excluded set is indistinguishable from an empty set at the call
    // site, by design — the existing reason string is reused.
    assert.equal((r as any).reason, "no leading outcomes declared");
    const loaded = await loadBaseline(sha);
    assert.equal((loaded as any).baseline, null, "no baseline may be persisted");
  });

  test("baseline enrolled BEFORE an outcome was marked exclude never reverts on it after the flip (#4413)", async (t) => {
    if (!guard(t)) return;
    // Enroll against a yaml where the outcome is included (holdback omitted)…
    await valueFile("flip.txt", 0.5);
    const includedPath = await outcomesFixture(`outcomes:
  - name: flip-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "flip.txt")}
    baseline: 0
    target: 1
    noise_epsilon: 0.01
`);
    // …then check against a yaml where the SAME outcome is `holdback: exclude`.
    const excludedPath = await outcomesFixture(`outcomes:
  - name: flip-metric
    kind: leading
    direction: up
    source: file
    query: ${join(tmpDir, "flip.txt")}
    baseline: 0
    target: 1
    noise_epsilon: 0.01
    holdback: exclude
`);
    const sha = "flipsha01";
    const enrolled = await enrollHoldback({ commitSha: sha, prNumber: 99, tier: 2, outcomesFile: includedPath });
    assert.equal((enrolled as any).enrolled, true);
    const loaded = await loadBaseline(sha);
    assert.deepEqual((loaded as any).baseline.leading.map((l: any) => l.name), ["flip-metric"]);

    // Regress well past epsilon, then check under the flipped declaration.
    await writeFile(join(tmpDir, "flip.txt"), "0.1");
    const day = utcDateKey();
    await _resetRevertCount(day);
    const { bus, events } = captureBus();
    const res = await checkHoldback(bus, { commitSha: sha, outcomesFile: excludedPath });
    assert.equal(res.ok, true);
    // The stale baseline name matches nothing in the filtered re-sample, so it
    // reads as no-data — never a revert.
    assert.equal((res as any).result.decision, "watching");
    assert.equal(
      events.find((e) => e.type === "holdback.reverted"),
      undefined,
      "an outcome flipped to holdback: exclude must never drive a revert",
    );
    assert.equal(await getRevertCount(day), 0);
    await redis.del(holdbackBaselineKey(sha));
    await _resetRevertCount(day);
  });
});

// ---------------------------------------------------------------------------
// Pending-enroll registry (issue #2622)
//
// NEW top-level describe with its OWN before/after lifecycle — do NOT nest
// inside "Outcome Holdback producer": a describe's after() disconnects its
// Redis before sibling top-level suites run, so nesting here would flake this
// suite against a torn-down connection (CLAUDE.md nested-teardown pitfall).
// Per-case isolation via beforeEach (fresh key each case), not before.
// ---------------------------------------------------------------------------

describe("Outcome Holdback pending-enroll registry (#2622)", () => {
  let redis: any;
  let redisUp = false;

  before(async () => {
    try {
      redis = new Redis(process.env.REDIS_URL!);
      await redis.ping();
      redisUp = true;
    } catch {
      redisUp = false;
    }
  });

  after(async () => {
    if (redis) {
      try { await redis.quit(); } catch { /* intentional: best-effort close */ }
    }
  });

  // Fresh registry per case so sibling cases can't leak entries into each other.
  beforeEach(async () => {
    if (redisUp) await _resetPendingEnroll();
  });

  function guard(t: any): boolean {
    if (!redisUp) {
      t.skip("Redis unavailable at localhost:6379/1");
      return false;
    }
    return true;
  }

  test("add + list roundtrips the entry with tier and cycleId", async (t) => {
    if (!guard(t)) return;
    const add = await pendingEnrollAdd({ prNumber: 101, tier: 3, cycleId: "cyc-a", registeredAt: 111 });
    assert.equal(add.ok, true);

    const listed = await pendingEnrollList();
    assert.equal(listed.ok, true);
    const entries = (listed as any).entries;
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], { prNumber: 101, tier: 3, cycleId: "cyc-a", registeredAt: 111 });
  });

  test("duplicate add for same prNumber is idempotent (updated in place)", async (t) => {
    if (!guard(t)) return;
    await pendingEnrollAdd({ prNumber: 202, tier: 2, cycleId: "first", registeredAt: 1 });
    await pendingEnrollAdd({ prNumber: 202, tier: 4, cycleId: "second", registeredAt: 2 });

    const listed = await pendingEnrollList();
    const entries = (listed as any).entries;
    assert.equal(entries.length, 1, "same prNumber must not append a duplicate");
    assert.equal(entries[0].tier, 4, "fields must be overwritten in place");
    assert.equal(entries[0].cycleId, "second");
    assert.equal(entries[0].registeredAt, 2);
  });

  test("list returns all entries sorted by prNumber; tier may be null", async (t) => {
    if (!guard(t)) return;
    await pendingEnrollAdd({ prNumber: 303, tier: null, cycleId: "c3", registeredAt: 30 });
    await pendingEnrollAdd({ prNumber: 111, tier: 2, cycleId: "c1", registeredAt: 10 });

    const listed = await pendingEnrollList();
    const entries = (listed as any).entries;
    assert.deepEqual(entries.map((e: any) => e.prNumber), [111, 303]);
    assert.equal(entries[1].tier, null);
  });

  test("remove drops the entry", async (t) => {
    if (!guard(t)) return;
    await pendingEnrollAdd({ prNumber: 404, tier: 3, cycleId: "c4", registeredAt: 40 });
    await pendingEnrollRemove(404);

    const listed = await pendingEnrollList();
    assert.deepEqual((listed as any).entries, []);
  });

  test("list on an empty registry returns []", async (t) => {
    if (!guard(t)) return;
    const listed = await pendingEnrollList();
    assert.equal(listed.ok, true);
    assert.deepEqual((listed as any).entries, []);
  });

  test("add rejects a non-positive prNumber without touching the store", async (t) => {
    if (!guard(t)) return;
    const bad = await pendingEnrollAdd({ prNumber: 0, tier: 2, cycleId: "c0", registeredAt: 1 });
    assert.equal(bad.ok, false);
    const listed = await pendingEnrollList();
    assert.deepEqual((listed as any).entries, []);
  });
});

// ---------------------------------------------------------------------------
// Merge-completion watcher chore (#2623) — pure decision logic.
//
// All external touchpoints are injected as in-memory fakes, so this suite runs
// WITHOUT gh or a live Redis. It exercises the acceptance criteria directly:
// landed→enroll+enrich (AC1), still-open→left (AC2), idempotent across ticks
// (AC3), T1/unknown dropped without enrolling (AC4), never-throws on failure
// (AC5). The observability read/write (AC6) is covered by the live-Redis suite
// below. No Redis connection ⇒ no teardown ⇒ no shared-connection flake.
// ---------------------------------------------------------------------------

/** Build a fake dep harness around an in-memory pending registry + marker set. */
function makeWatchHarness(
  pending: Array<{ prNumber: number; tier: number | null; cycleId: string; registeredAt: number; anchorType?: string }>,
  merge: Record<number, MergeStatus | null>,
  opts: { prLinkOk?: boolean } = {},
) {
  const registry = new Map(pending.map((e) => [e.prNumber, e]));
  const marked = new Set<number>();
  const enrollCalls: Array<{ commitSha: string; prNumber?: number | null; tier?: number | null }> = [];
  const cycleCalls: Array<{ cycleId: string; prNumber: number; filesChanged?: number; anchorType?: string; worktreeBranch?: string; status?: string; tasksMerged?: number; tasksAttempted?: number }> = [];
  // Issue #4299: the capacity-ledger stamp + share-metric republish the
  // watcher fires on a landed PR. Faked here so the no-Redis decision-logic
  // suite never touches the real capacity-floor writer, and so the new
  // capacity assertions have a call log to read.
  const capacityCalls: Array<{ cycleId: string; opts: any }> = [];
  const sharePublishCalls: any[] = [];
  // Issue #4405: the dispatch->PR link stamp the watcher fires on a landed PR.
  // Faked for the same reason (the real writer goes to Redis), with a call log
  // for the link assertions. `opts.prLinkOk === false` makes the fake return
  // the hard-failure arm so a test can prove the write is non-blocking.
  const prLinkCalls: Array<{ prNumber: number; openedAt?: string; dispatchId?: string }> = [];
  const prLinkRepos: string[] = [];
  const removeCalls: number[] = [];
  const healthWrites: any[] = [];
  // Issue #4632 INV-7: the enrol-state outcome/attempt-failure writers the
  // watcher now fires for every tier-known landed entry. Faked here (never
  // touching the real Redis-backed `src/holdback.ts` writers) so the no-Redis
  // decision-logic suite stays no-Redis, with call logs for the new assertions.
  const enrolOutcomeCalls: any[] = [];
  const enrolAttemptFailureCalls: any[] = [];

  const deps: HoldbackMergeWatchDeps = {
    listPending: async () => ({ ok: true as const, entries: [...registry.values()].sort((a, b) => a.prNumber - b.prNumber) }),
    removePending: async (prNumber: number) => { removeCalls.push(prNumber); registry.delete(prNumber); },
    wasEnrolled: async (prNumber: number) => marked.has(prNumber),
    mark: async (prNumber: number) => { marked.add(prNumber); return { ok: true as const }; },
    fetchMergeStatus: async (prNumber: number) => merge[prNumber] ?? null,
    enroll: async (input: any) => {
      enrollCalls.push(input);
      // Mirror the real server-side carry-up: T2/T3/T4 enroll, T1/null do not.
      if (input.tier == null || !(input.tier >= 2 && input.tier <= 4)) {
        return { ok: true as const, enrolled: false as const, reason: "exempt" };
      }
      return { ok: true as const, enrolled: true as const, leadingCount: 1, baseline: {} as any };
    },
    recordCycleRecord: async (body: any) => {
      cycleCalls.push(body);
      return { ok: true as const, cycleId: body.cycleId, status: "completed", bucketed: null, deduped: true, enriched: true };
    },
    recordCapacitySide: async (cycleId: string, opts: any = {}) => {
      capacityCalls.push({ cycleId, opts });
    },
    publishShareMetric: async () => {
      sharePublishCalls.push({ ok: true, value: 0.5, windowCount: 4, path: "/tmp/x" });
      return sharePublishCalls[sharePublishCalls.length - 1];
    },
    recordPrLink: async (repo: string, body: any) => {
      prLinkRepos.push(repo);
      prLinkCalls.push(body);
      if (opts.prLinkOk === false) {
        return { ok: false as const, code: "redis" as const, detail: "boom" };
      }
      return { ok: true as const, prNumber: body.prNumber, openedAtMs: 0 };
    },
    setHealth: async (rec: any) => { healthWrites.push(rec); },
    recordEnrolState: {
      outcome: async (input: any) => { enrolOutcomeCalls.push(input); },
      attemptFailure: async (input: any) => {
        enrolAttemptFailureCalls.push(input);
        return "retrying" as const;
      },
    },
  };

  return {
    deps,
    registry,
    marked,
    enrollCalls,
    cycleCalls,
    capacityCalls,
    sharePublishCalls,
    prLinkCalls,
    prLinkRepos,
    removeCalls,
    healthWrites,
    enrolOutcomeCalls,
    enrolAttemptFailureCalls,
  };
}

describe("Merge-completion watcher chore (#2623) — decision logic (no Redis)", () => {
  test("AC1: a landed T3 PR enrolls with the merge SHA + tier and enriches the cycle record", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 501, tier: 3, cycleId: "cyc-501", registeredAt: 1 }],
      { 501: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 7, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.deepEqual(h.enrollCalls, [{ commitSha: "abc1234def", prNumber: 501, tier: 3 }]);
    // #2854: a merge-watch enrichment always carries the merged status + counters
    // so a first-write (qa_orch relay) case buckets `merged`, not `unaccounted`.
    assert.deepEqual(h.cycleCalls, [
      { cycleId: "cyc-501", prNumber: 501, filesChanged: 7, status: "merged", tasksMerged: 1, tasksAttempted: 1 },
    ]);
    assert.deepEqual(h.removeCalls, [501], "landed entry is dropped from the registry");
    assert.equal(h.registry.has(501), false);
  });

  // Issue #4299: the capacity-ledger stamp. A landed orchestrator-repo PR is
  // orchestrator-side BY DEFINITION (this watcher only observes the
  // orchestrator's own pending-enroll registry), so every landing records a
  // non-idle capacity entry + republishes the orchestrator-share metric file.
  // Pre-#4299 nothing recorded these merges at all — the capacity-writeback
  // subcommand lost its playbook caller in #429 and no cycle:completed event
  // fires for orchestrator work, leaving the share window dark for weeks.
  test("#4299: a landed PR stamps the capacity ledger as orchestrator-side and republishes the share metric", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 541, tier: 3, cycleId: "cyc-541", registeredAt: 1 }],
      { 541: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 7, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    // The cycleId matches the shape `dispatch.sh capacity-writeback` established
    // (`pr-<n>`) so manual and in-process writes join on one key.
    assert.deepEqual(h.capacityCalls, [
      { cycleId: "pr-541", opts: { commitSha: "abc1234def", source: "merge-watch" } },
    ]);
    assert.equal(h.sharePublishCalls.length, 1, "the share metric file is republished after the stamp");
  });

  test("#4299: a landed T1/unknown-tier (exempt) PR ALSO stamps the capacity ledger — capacity accounting is tier-independent", async () => {
    // The holdback carry-up exemption governs OUTCOME enrollment (a T1 PR has
    // no outcome to hold back), not capacity accounting — a merged T1 PR is
    // still a merged orchestrator cycle the 25% floor must count.
    const h = makeWatchHarness(
      [{ prNumber: 542, tier: null, cycleId: "cyc-542", registeredAt: 1 }],
      { 542: { state: "MERGED", mergeCommitSha: "fff000", changedFiles: 1, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedExempt, 1, "no outcome enrollment for an exempt-tier PR");
    assert.deepEqual(h.capacityCalls, [
      { cycleId: "pr-542", opts: { commitSha: "fff000", source: "merge-watch" } },
    ], "but the capacity ledger still records the landing");
  });

  test("#4299: a closed-without-merge eviction fires NO capacity stamp", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 543, tier: 3, cycleId: "cyc-543", registeredAt: 1 }],
      { 543: { state: "CLOSED", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedClosed, 1);
    assert.deepEqual(h.capacityCalls, [], "no landing happened — nothing to record");
    assert.equal(h.sharePublishCalls.length, 0);
  });

  test("#4299: a still-open PR fires NO capacity stamp", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 544, tier: 3, cycleId: "cyc-544", registeredAt: 1 }],
      { 544: { state: "OPEN", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.stillOpen, 1);
    assert.deepEqual(h.capacityCalls, []);
    assert.equal(h.sharePublishCalls.length, 0);
  });

  // Issue #4405: the dispatch->PR link stamp. The Builder-Health Scorecard
  // derives Autonomy Rate + time-to-merge from these links; pre-#4405 the
  // writer (`recordDispatchPr`) had no in-process caller — only the manual
  // POST /api/builder-health/dispatch-pr route, which nothing invoked — so the
  // link store stayed empty and `autonomyRate` read 0/0 for weeks. The watcher
  // is now that writer: it fires the stamp on the landed path, with the PR's
  // GitHub `createdAt` (never the tick time) as `openedAt`.
  test("#4405: a landed PR stamps the dispatch->PR link once, with the PR's GitHub createdAt as openedAt and dispatchId = cycleId", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 601, tier: 3, cycleId: "cyc-601", registeredAt: 1 }],
      {
        601: {
          state: "MERGED",
          mergeCommitSha: "abc1234def",
          changedFiles: 7,
          headRefName: null,
          createdAt: "2026-09-10T08:00:00Z",
        },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    // openedAt is the PR's true GitHub open time — time-to-merge is
    // mergedAt - openedAtMs, so a tick-time stamp would read ~0 for every PR.
    assert.deepEqual(h.prLinkCalls, [
      { prNumber: 601, dispatchId: "cyc-601", openedAt: "2026-09-10T08:00:00Z" },
    ]);
    // The merge-watch only sees orchestrator-repo PRs, so it stamps under that repo.
    assert.deepEqual(h.prLinkRepos, [resolveRepoHandle()]);
  });

  test("#4405: a landed T1/unknown-tier (droppedExempt) PR ALSO stamps the dispatch->PR link — autonomy accounting is tier-independent", async () => {
    // The live snapshot at diagnosis was landed:0 / droppedExempt:6 — gating
    // the link on the enrolled tier would leave the autonomy metric near-empty
    // exactly when it is finally being wired. A droppedExempt landing is still
    // a dispatched PR that landed.
    const h = makeWatchHarness(
      [{ prNumber: 602, tier: null, cycleId: "cyc-602", registeredAt: 1 }],
      {
        602: {
          state: "MERGED",
          mergeCommitSha: "fff000",
          changedFiles: 1,
          headRefName: null,
          createdAt: "2026-09-10T09:30:00Z",
        },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedExempt, 1);
    assert.equal(h.prLinkCalls.length, 1, "the link fires for an exempt-tier landing too");
    assert.deepEqual(h.prLinkCalls[0], { prNumber: 602, dispatchId: "cyc-602", openedAt: "2026-09-10T09:30:00Z" });
  });

  test("#4405: a null createdAt still writes the link, with openedAt absent (recordDispatchPr then defaults it)", async () => {
    // The view didn't report an open time: the link must still be written (the
    // autonomy RATE is unaffected — it needs only prNumber), and `openedAt`
    // must be ABSENT from the body (not present-and-undefined) so the writer
    // defaults it rather than Date.parse(undefined) → NaN.
    const h = makeWatchHarness(
      [{ prNumber: 603, tier: 3, cycleId: "cyc-603", registeredAt: 1 }],
      { 603: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 2, headRefName: null, createdAt: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.deepEqual(h.prLinkCalls, [{ prNumber: 603, dispatchId: "cyc-603" }]);
    assert.equal("openedAt" in h.prLinkCalls[0], false, "openedAt key is absent when createdAt is null");
  });

  test("#4405: a recordPrLink failure does NOT block the mark/remove — enrollment stays the correctness-bearing write", async () => {
    // The link stamp is best-effort observability: a Redis failure on it logs
    // and the landed block still completes (marker set, pending entry removed),
    // exactly like the cycle-record enrichment and capacity stamp before it.
    const h = makeWatchHarness(
      [{ prNumber: 604, tier: 3, cycleId: "cyc-604", registeredAt: 1 }],
      {
        604: {
          state: "MERGED",
          mergeCommitSha: "abc1234def",
          changedFiles: 3,
          headRefName: null,
          createdAt: "2026-09-10T10:00:00Z",
        },
      },
      { prLinkOk: false },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1, "the landing still counts");
    assert.equal(h.prLinkCalls.length, 1, "the link write was ATTEMPTED");
    assert.equal(h.marked.has(604), true, "the enrolled marker is still set");
    assert.deepEqual(h.removeCalls, [604], "the pending entry is still removed");
    assert.equal(h.registry.has(604), false);
  });

  test("#4405: the link fires at most once per PR across repeated ticks (marker short-circuit)", async () => {
    // INV-5 of the #4405 design concept: the per-PR enrolled marker
    // short-circuits a re-observed entry before the landed block, and the
    // underlying putAutopilotPrLink is itself idempotent on prNumber — a
    // retried tick can neither double-count a PR nor move its open time.
    const h = makeWatchHarness(
      [{ prNumber: 605, tier: 3, cycleId: "cyc-605", registeredAt: 1 }],
      {
        605: {
          state: "MERGED",
          mergeCommitSha: "deadbeef99",
          changedFiles: 2,
          headRefName: null,
          createdAt: "2026-09-10T11:00:00Z",
        },
      },
    );

    await runHoldbackMergeWatch(h.deps);
    // Re-add the SAME entry (a prior tick's pendingEnrollRemove failed) and
    // run again — the marker short-circuits before any follow-up re-fires.
    h.registry.set(605, { prNumber: 605, tier: 3, cycleId: "cyc-605", registeredAt: 1 });
    await runHoldbackMergeWatch(h.deps);

    assert.equal(h.prLinkCalls.length, 1, "the link stamps exactly once across ticks");
    assert.equal(h.registry.has(605), false, "the re-observed stale entry is still dropped");
  });

  test("#4405: a still-open or closed-unmerged PR fires NO dispatch->PR link (no landing, no link)", async () => {
    // The link means "this dispatched PR landed" — it must not fire for
    // entries the watcher is still waiting on (OPEN) or evicted as terminal
    // (CLOSED without merging).
    const h = makeWatchHarness(
      [
        { prNumber: 606, tier: 3, cycleId: "cyc-606", registeredAt: 1 },
        { prNumber: 607, tier: 3, cycleId: "cyc-607", registeredAt: 2 },
      ],
      {
        606: { state: "OPEN", mergeCommitSha: null, changedFiles: null, headRefName: null },
        607: { state: "CLOSED", mergeCommitSha: null, changedFiles: null, headRefName: null },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.stillOpen, 1);
    assert.equal(res.droppedClosed, 1);
    assert.deepEqual(h.prLinkCalls, [], "no link without a landing");
  });

  test("#2800: an explicit anchorType on the pending entry is forwarded onto the cycle-record enrichment body", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 521, tier: 3, cycleId: "cyc-521", registeredAt: 1, anchorType: "work-queue" }],
      { 521: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 4, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    // The anchorType the arming caller recorded rides along on the enrichment
    // body, so a first-write enrichment classifies explicitly instead of
    // bucketing to the `unclassified` sentinel.
    assert.deepEqual(h.cycleCalls, [
      { cycleId: "cyc-521", prNumber: 521, filesChanged: 4, anchorType: "work-queue", status: "merged", tasksMerged: 1, tasksAttempted: 1 },
    ]);
  });

  test("#2800: a pending entry WITHOUT an anchorType omits the field (degrades to prior inference behaviour)", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 522, tier: 3, cycleId: "cyc-522", registeredAt: 1 }],
      { 522: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 4, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    // No anchorType on the entry ⇒ no anchorType key on the enrichment body
    // (the field must be ABSENT, not present-and-undefined, so classifyAnchorType
    // falls back to slot-suffix inference exactly as before #2800).
    assert.deepEqual(h.cycleCalls, [
      { cycleId: "cyc-522", prNumber: 522, filesChanged: 4, status: "merged", tasksMerged: 1, tasksAttempted: 1 },
    ]);
    assert.equal("anchorType" in h.cycleCalls[0], false, "anchorType key is absent");
  });

  test("#3579: the merged PR head-branch ref is forwarded as worktreeBranch when the entry has NO explicit anchorType", async () => {
    // The live #3579 first-write case: reap never wrote a record for this cycleId
    // (a bare UUID). The merge-watch enrichment is the FIRST write, and the entry
    // carries no explicit anchorType. Forward the merged PR's head branch as
    // `worktreeBranch` so classifyAnchorType can decode the class from a fenced
    // branch (`worktree-agent-<tok>-t{N}-<slot>`) that the bare cycleId lacks.
    const h = makeWatchHarness(
      [{ prNumber: 531, tier: 3, cycleId: "afa22ef1-7e11-41e6", registeredAt: 1 }],
      {
        531: {
          state: "MERGED",
          mergeCommitSha: "abc1234def",
          changedFiles: 5,
          headRefName: "worktree-agent-afa22ef1-t2-dev_orch-3564",
        },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.deepEqual(h.cycleCalls, [
      {
        cycleId: "afa22ef1-7e11-41e6",
        prNumber: 531,
        filesChanged: 5,
        worktreeBranch: "worktree-agent-afa22ef1-t2-dev_orch-3564",
        status: "merged",
        tasksMerged: 1,
        tasksAttempted: 1,
      },
    ]);
  });

  test("#3579: an explicit anchorType SUPPRESSES the worktreeBranch fallback (no redundant field / no clobber)", async () => {
    // When the arm DID forward an explicit anchorType, that is authoritative —
    // classifyAnchorType returns it before ever consulting the branch, so the
    // watcher does not bother forwarding the head branch as a decode source.
    const h = makeWatchHarness(
      [{ prNumber: 532, tier: 3, cycleId: "cyc-532", registeredAt: 1, anchorType: "grill" }],
      {
        532: {
          state: "MERGED",
          mergeCommitSha: "abc1234def",
          changedFiles: 2,
          headRefName: "worktree-agent-x-t2-dev_orch",
        },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.deepEqual(h.cycleCalls, [
      { cycleId: "cyc-532", prNumber: 532, filesChanged: 2, anchorType: "grill", status: "merged", tasksMerged: 1, tasksAttempted: 1 },
    ]);
    assert.equal("worktreeBranch" in h.cycleCalls[0], false, "worktreeBranch is omitted when an explicit anchorType exists");
  });

  test("#3579: a null/absent head-branch ref omits worktreeBranch (truthful unknown)", async () => {
    // The merge-status fetch didn't report a head branch — the field must be
    // ABSENT on the enrichment body, not present-and-empty.
    const h = makeWatchHarness(
      [{ prNumber: 533, tier: 3, cycleId: "cyc-533", registeredAt: 1 }],
      { 533: { state: "MERGED", mergeCommitSha: "abc1234def", changedFiles: 1, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.equal("worktreeBranch" in h.cycleCalls[0], false, "worktreeBranch is absent when the head branch is unknown");
  });

  test("AC2: a still-open PR (no merge commit) is left in the registry and NOT enrolled", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 502, tier: 3, cycleId: "cyc-502", registeredAt: 1 }],
      { 502: { state: "OPEN", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.stillOpen, 1);
    assert.equal(res.landed, 0);
    assert.deepEqual(h.enrollCalls, []);
    assert.deepEqual(h.removeCalls, []);
    assert.equal(h.registry.has(502), true, "still-open entry survives for a later tick");
  });

  // Issue #4119: a PR closed WITHOUT merging is TERMINAL — it can never land, so
  // the entry is evicted rather than re-observed (and re-billed one gh call) on
  // every housekeeping tick forever. Before the fix such an entry fell into the
  // stillOpen branch and was a permanent registry resident (observed: PR #3875,
  // closed-unmerged 4 days, still armed).
  test("closed-without-merge: a closed-unmerged PR is evicted from the registry and counted as droppedClosed, not stillOpen", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 512, tier: 3, cycleId: "cyc-512", registeredAt: 1 }],
      { 512: { state: "CLOSED", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedClosed, 1, "a dead PR gets its own counter");
    assert.equal(res.stillOpen, 0, "a dead PR is NOT conflated with 'still waiting on'");
    assert.equal(res.landed, 0);
    assert.equal(res.droppedExempt, 0);
    assert.deepEqual(h.removeCalls, [512], "the dead entry is dropped from the registry");
    assert.equal(h.registry.has(512), false);
  });

  test("closed-without-merge: eviction fires neither enrollHoldback nor recordCycle", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 519, tier: 3, cycleId: "cyc-519", registeredAt: 1 }],
      { 519: { state: "CLOSED", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedClosed, 1);
    // Eviction fires NEITHER merge-coupled follow-up — no landing ever happened.
    assert.deepEqual(h.enrollCalls, [], "no enrollHoldback on a closed-unmerged eviction");
    assert.deepEqual(h.cycleCalls, [], "no cycle-record enrichment on a closed-unmerged eviction");
    // No enrolled marker either: the marker means "landing processed", and worse,
    // a marker here would make the cycle-merge-reconcile self-arm backstop skip
    // re-arming this PR if it were later reopened and merged (#4119 reopen safety).
    assert.equal(h.marked.has(519), false, "eviction sets NO enrolled marker");
  });

  test("closed-without-merge: the CLOSED comparison is case-insensitive", async () => {
    // `gh pr view` reports uppercase states today; compare defensively so a
    // casing change in gh/GitHub can't resurrect the leak.
    const h = makeWatchHarness(
      [{ prNumber: 513, tier: 2, cycleId: "cyc-513", registeredAt: 1 }],
      { 513: { state: "closed", mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedClosed, 1);
    assert.equal(h.registry.has(513), false);
  });

  test("#4119: a PR reporting a merge commit still LANDS even with a non-open state (the closed guard is ordered after the merge check)", async () => {
    // A merged PR also reports a non-open state, so the CLOSED guard must never
    // intercept it: the merge commit SHA is the landing proof, the state is not.
    const h = makeWatchHarness(
      [{ prNumber: 514, tier: 3, cycleId: "cyc-514", registeredAt: 1 }],
      { 514: { state: "CLOSED", mergeCommitSha: "landedsha1", changedFiles: 2, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1, "a reported merge commit lands regardless of the state spelling");
    assert.equal(res.droppedClosed, 0);
    assert.equal(h.enrollCalls.length, 1);
  });

  test("closed-without-merge: a null/absent state on a not-yet-landed PR is retained as stillOpen, never evicted", async () => {
    // Fail-open on an unreadable state: eviction is destructive, so it requires
    // the POSITIVE closed-unmerged signal, not the absence of an open one.
    const h = makeWatchHarness(
      [{ prNumber: 515, tier: 3, cycleId: "cyc-515", registeredAt: 1 }],
      { 515: { state: null, mergeCommitSha: null, changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.stillOpen, 1);
    assert.equal(res.droppedClosed, 0);
    assert.equal(h.registry.has(515), true, "unknown-state entry survives for a later tick");
  });

  test("closed-without-merge: a health snapshot records droppedClosed alongside the other counters", async () => {
    const h = makeWatchHarness(
      [
        { prNumber: 516, tier: 3, cycleId: "cyc-516", registeredAt: 1 }, // open → retained
        { prNumber: 517, tier: 3, cycleId: "cyc-517", registeredAt: 2 }, // closed-unmerged → evicted
      ],
      {
        516: { state: "OPEN", mergeCommitSha: null, changedFiles: null, headRefName: null },
        517: { state: "CLOSED", mergeCommitSha: null, changedFiles: null, headRefName: null },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedClosed, 1);
    assert.equal(res.stillOpen, 1);
    assert.equal(h.registry.has(516), true, "the genuinely-open sibling is untouched");
    assert.equal(h.registry.has(517), false);
    assert.deepEqual(h.removeCalls, [517]);
    // The health snapshot is a complete accounting of the pass: the new
    // droppedClosed counter sits alongside every pre-existing counter.
    assert.equal(h.healthWrites.length, 1);
    assert.equal(h.healthWrites[0].pendingDepth, 2);
    assert.equal(h.healthWrites[0].landed, 0);
    assert.equal(h.healthWrites[0].droppedExempt, 0);
    assert.equal(h.healthWrites[0].stillOpen, 1);
    assert.equal(h.healthWrites[0].droppedClosed, 1, "the health snapshot distinguishes droppedClosed from stillOpen");
  });

  test("#4119: reopen safety — an evicted PR later reopened and merged is recovered via the reconcile self-arm backstop", async () => {
    // The full three-phase chain that makes dropping on CLOSED safe rather than
    // lossy (the issue's Proposed-fix contract):
    //   1. armed PR is closed without merging → merge-watch evicts it;
    //   2. the PR is REOPENED and merges → cycle-merge-reconcile confirms the
    //      merge on the still-`completed` cycle record and SELF-ARMS the PR back
    //      into the pending registry (#2860/#3078);
    //   3. the next merge-watch tick processes the recovered entry — the
    //      merge-coupled follow-ups fire exactly once.
    // Both chores run over ONE shared in-memory pending registry + marker set.
    const prNumber = 518;
    const cycleId = "cyc-518";
    // The shared pending registry — same entry shape makeWatchHarness takes, so
    // both the merge-watch deps and the reconcile self-arm's pendingEnrollAdd
    // (whose entries carry `tier: null`) can write to it.
    const registry = new Map<number, { prNumber: number; tier: number | null; cycleId: string; registeredAt: number; anchorType?: string }>([
      [prNumber, { prNumber, tier: 3, cycleId, registeredAt: 1 }],
    ]);
    const marked = new Set<number>();
    const metrics = new Map([
      [cycleId, { status: "completed", prNumber: String(prNumber), tasksMerged: "0" }],
    ]);
    // The live PR view, advanced by the scenario: closed-unmerged → reopened+merged.
    let prView: { state: string; mergeCommitSha: string | null; headRefName: string | null } = {
      state: "CLOSED",
      mergeCommitSha: null,
      headRefName: null,
    };
    const enrollCalls: any[] = [];
    const cycleCalls: any[] = [];

    const watchDeps: HoldbackMergeWatchDeps = {
      listPending: async () => ({ ok: true as const, entries: [...registry.values()] }),
      removePending: async (n: number) => { registry.delete(n); },
      wasEnrolled: async (n: number) => marked.has(n),
      mark: async (n: number) => { marked.add(n); return { ok: true as const }; },
      fetchMergeStatus: async () => ({
        state: prView.state,
        mergeCommitSha: prView.mergeCommitSha,
        changedFiles: 3,
        headRefName: prView.headRefName,
      }),
      enroll: async (input: any) => {
        enrollCalls.push(input);
        // Mirror the server-side carry-up: only T2/T3/T4 enroll (the self-arm
        // entry carries tier:null, so the recovered PR lands exempt — the real
        // tier resolution is enrollHoldback's job, not this chore's).
        if (input.tier == null || !(input.tier >= 2 && input.tier <= 4)) {
          return { ok: true as const, enrolled: false as const, reason: "exempt" };
        }
        return { ok: true as const, enrolled: true as const, leadingCount: 1, baseline: {} as any };
      },
      recordCycleRecord: async (body: any) => {
        cycleCalls.push(body);
        return { ok: true as const, cycleId: body.cycleId, status: "completed", bucketed: null, deduped: true, enriched: true };
      },
      setHealth: async () => {},
    };
    const reconcileDeps: CycleMergeReconcileDeps = {
      listRecent: async () => [cycleId],
      // #4762: status lives in the CYCLE hash, not the metrics hash — strip it
      // from getMetrics and serve it through readCycleHash.
      getMetrics: async (id: string) => {
        const { status: _s, ...rest } = metrics.get(id) ?? {};
        return { ...rest };
      },
      readCycleHash: async (id: string) => ({ status: metrics.get(id)?.status ?? "" }),
      fetchPrState: async () => ({ state: prView.state, headRefName: prView.headRefName }),
      recordCycleRecord: async (body: any) => {
        // Simulate the completed→merged upgrade on the shared metrics store.
        const m = metrics.get(body.cycleId);
        if (m) { m.status = "merged"; m.tasksMerged = String(body.tasksMerged); }
        return { ok: true as const, cycleId: body.cycleId, status: "merged", bucketed: null, deduped: true, enriched: true } as any;
      },
      listPending: async () => new Set(registry.keys()),
      wasEnrolled: async (n: number) => marked.has(n),
      armPending: async (entry) => { registry.set(entry.prNumber, entry); return { ok: true as const }; },
      setHealth: async () => {},
    };

    // Phase 1 — closed without merging: evicted, no follow-ups, no marker.
    const r1 = await runHoldbackMergeWatch(watchDeps);
    assert.equal(r1.droppedClosed, 1);
    assert.equal(enrollCalls.length, 0, "no enroll fired on the eviction tick");
    assert.equal(cycleCalls.length, 0, "no enrichment fired on the eviction tick");
    assert.equal(marked.has(prNumber), false);

    // Phase 2 — reopened and later merged: the backstop self-arms it back.
    prView = { state: "MERGED", mergeCommitSha: "reopenedsha1", headRefName: null };
    const rec = await runCycleMergeReconcile(reconcileDeps);
    assert.equal(rec.selfArmed, 1, "the evicted-then-merged PR is armed back into the registry");
    assert.equal(rec.upgraded, 1, "the cycle record is upgraded completed→merged alongside");
    assert.ok(registry.has(prNumber), "the registry holds the PR again for the next merge-watch tick");

    // Phase 3 — the next merge-watch tick processes the recovered entry exactly once.
    const r3 = await runHoldbackMergeWatch(watchDeps);
    assert.equal(r3.droppedClosed, 0);
    assert.equal(enrollCalls.length, 1, "the merge-coupled enroll fires on the recovered landing");
    assert.deepEqual(enrollCalls[0], { commitSha: "reopenedsha1", prNumber, tier: null });
    assert.equal(cycleCalls.length, 1, "the cycle-record enrichment fires on the recovered landing");
    assert.equal(cycleCalls[0].cycleId, cycleId);
    assert.equal(registry.has(prNumber), false, "the recovered entry is dropped after processing");
    assert.equal(marked.has(prNumber), true, "the landing is marked processed");
  });

  test("AC3: enroll + enrichment fire at most once per PR across repeated ticks", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 503, tier: 2, cycleId: "cyc-503", registeredAt: 1 }],
      { 503: { state: "MERGED", mergeCommitSha: "deadbeef99", changedFiles: 2, headRefName: null } },
    );

    await runHoldbackMergeWatch(h.deps);
    // Re-add the SAME entry (simulate a prior tick's pendingEnrollRemove having
    // failed, so the entry is re-observed on the next tick) and run again.
    h.registry.set(503, { prNumber: 503, tier: 2, cycleId: "cyc-503", registeredAt: 1 });
    await runHoldbackMergeWatch(h.deps);

    assert.equal(h.enrollCalls.length, 1, "enroll fires exactly once (marker short-circuits the re-fire)");
    assert.equal(h.cycleCalls.length, 1, "cycle-record enrichment fires exactly once");
    assert.equal(h.registry.has(503), false, "the re-observed stale entry is still dropped");
  });

  test("AC4: a landed T1 PR is dropped from the registry WITHOUT a baseline being enrolled", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 504, tier: 1, cycleId: "cyc-504", registeredAt: 1 }],
      { 504: { state: "MERGED", mergeCommitSha: "f00dcafe11", changedFiles: 1, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedExempt, 1, "T1 landing is a drop, not a landed enrollment");
    assert.equal(res.landed, 0);
    // enroll IS called (the server-side exemption lives inside enrollHoldback),
    // but it returns enrolled:false — no baseline persisted for a T1 merge.
    assert.equal(h.enrollCalls.length, 1);
    assert.deepEqual(h.removeCalls, [504]);
    assert.equal(h.registry.has(504), false);
  });

  test("AC4: an unknown-tier (null) landed PR is likewise dropped without enrolling", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 505, tier: null, cycleId: "cyc-505", registeredAt: 1 }],
      { 505: { state: "MERGED", mergeCommitSha: "aaaabbbbcc", changedFiles: 0, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedExempt, 1);
    assert.equal(res.landed, 0);
    assert.deepEqual(h.removeCalls, [505]);
  });

  test("AC5: a gh/API fetch failure leaves the entry in the registry to retry next tick (never throws)", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 506, tier: 3, cycleId: "cyc-506", registeredAt: 1 }],
      { 506: null }, // fetchMergeStatus returns null → treated as transient failure
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.retried, 1);
    assert.equal(res.landed, 0);
    assert.deepEqual(h.enrollCalls, [], "no enroll on a fetch failure");
    assert.equal(h.registry.has(506), true, "the entry survives for the next tick");
  });

  test("AC5: an entry whose enroll returns a hard error is left to retry, not dropped", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 507, tier: 3, cycleId: "cyc-507", registeredAt: 1 }],
      { 507: { state: "MERGED", mergeCommitSha: "111222333c", changedFiles: 4, headRefName: null } },
    );
    // Override enroll to fail hard.
    h.deps.enroll = async () => ({ ok: false as const, error: "boom" });

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.retried, 1);
    assert.equal(res.landed, 0);
    assert.deepEqual(h.removeCalls, [], "entry is NOT dropped when enroll fails");
    assert.deepEqual(h.cycleCalls, [], "enrichment is not attempted after an enroll failure");
    assert.equal(h.registry.has(507), true);
  });

  test("AC5: a throwing dep for one PR does not abort processing of the others", async () => {
    const h = makeWatchHarness(
      [
        { prNumber: 508, tier: 3, cycleId: "cyc-508", registeredAt: 1 },
        { prNumber: 509, tier: 3, cycleId: "cyc-509", registeredAt: 2 },
      ],
      {
        508: { state: "MERGED", mergeCommitSha: "aaa", changedFiles: 1, headRefName: null },
        509: { state: "MERGED", mergeCommitSha: "bbbbbbb", changedFiles: 3, headRefName: null },
      },
    );
    const realFetch = h.deps.fetchMergeStatus!;
    h.deps.fetchMergeStatus = async (pr: number) => {
      if (pr === 508) throw new Error("kaboom");
      return realFetch(pr);
    };

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.retried, 1, "508 throws → retried");
    assert.equal(res.landed, 1, "509 still lands despite 508 throwing");
    assert.deepEqual(h.removeCalls, [509]);
  });

  test("a landed enrolled-tier PR with no changedFiles still enrolls (filesChanged omitted)", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 510, tier: 4, cycleId: "cyc-510", registeredAt: 1 }],
      { 510: { state: "MERGED", mergeCommitSha: "c0ffee1234", changedFiles: null, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.landed, 1);
    assert.deepEqual(h.cycleCalls, [
      { cycleId: "cyc-510", prNumber: 510, status: "merged", tasksMerged: 1, tasksAttempted: 1 },
    ], "no filesChanged key when the view didn't report one");
  });

  test("summary counts + a health snapshot are produced every run", async () => {
    const h = makeWatchHarness(
      [
        { prNumber: 520, tier: 3, cycleId: "c520", registeredAt: 1 }, // lands
        { prNumber: 521, tier: 3, cycleId: "c521", registeredAt: 2 }, // still open
        { prNumber: 522, tier: 1, cycleId: "c522", registeredAt: 3 }, // dropped exempt
      ],
      {
        520: { state: "MERGED", mergeCommitSha: "s520", changedFiles: 2, headRefName: null },
        521: { state: "OPEN", mergeCommitSha: null, changedFiles: null, headRefName: null },
        522: { state: "MERGED", mergeCommitSha: "s522", changedFiles: 1, headRefName: null },
      },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.pendingDepth, 3);
    assert.equal(res.landed, 1);
    assert.equal(res.stillOpen, 1);
    assert.equal(res.droppedExempt, 1);
    assert.equal(h.healthWrites.length, 1);
    assert.equal(h.healthWrites[0].pendingDepth, 3);
    assert.equal(h.healthWrites[0].landed, 1);
    assert.equal(typeof h.healthWrites[0].ranAt, "string");
  });

  // Issue #4632 INV-7: the watcher now ALSO records an enrol-state outcome row
  // for every landed entry whose tier is KNOWN, and writes NOTHING for a
  // tier-null (#3078 self-arm) entry — the merge-event-enrol chore is the one
  // that eventually classifies + enrols those.
  test("#4632 INV-7: a landed T3 (enrolled) PR records an enrol-state 'enrolled' row, source 'registry'", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 901, tier: 3, cycleId: "cyc-901", registeredAt: 1 }],
      { 901: { state: "MERGED", mergeCommitSha: "sha901", changedFiles: 2, headRefName: null } },
    );

    await runHoldbackMergeWatch(h.deps);

    assert.deepEqual(h.enrolOutcomeCalls, [
      { commitSha: "sha901", prNumber: 901, tier: 3, source: "registry", state: "enrolled", reason: undefined },
    ]);
    assert.equal(h.enrolAttemptFailureCalls.length, 0);
  });

  test("#4632 INV-7: a landed T1 (exempt) PR records an enrol-state 'exempt' row with the exemption reason", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 902, tier: 1, cycleId: "cyc-902", registeredAt: 1 }],
      { 902: { state: "MERGED", mergeCommitSha: "sha902", changedFiles: 1, headRefName: null } },
    );

    await runHoldbackMergeWatch(h.deps);

    assert.equal(h.enrolOutcomeCalls.length, 1);
    assert.equal(h.enrolOutcomeCalls[0].state, "exempt");
    assert.equal(h.enrolOutcomeCalls[0].source, "registry");
    assert.match(h.enrolOutcomeCalls[0].reason, /exempt/i);
  });

  test("#4632 INV-7: a tier-NULL (#3078 self-arm) landed entry writes NO enrol-state record", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 903, tier: null, cycleId: "cyc-903", registeredAt: 1 }],
      { 903: { state: "MERGED", mergeCommitSha: "sha903", changedFiles: 1, headRefName: null } },
    );

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.droppedExempt, 1);
    assert.equal(h.enrolOutcomeCalls.length, 0, "tier-null entries write no enrol-state row (the merge-event-enrol chore picks them up)");
    assert.equal(h.enrolAttemptFailureCalls.length, 0);
  });

  test("#4632 INV-7: an enroll ok:false with attempts left records an attempt-failure row and keeps the entry pending", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 904, tier: 3, cycleId: "cyc-904", registeredAt: 1 }],
      { 904: { state: "MERGED", mergeCommitSha: "sha904", changedFiles: 1, headRefName: null } },
    );
    h.deps.enroll = async () => ({ ok: false as const, error: "boom" });

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.retried, 1, "the entry stays pending for the next tick");
    assert.equal(h.registry.has(904), true);
    assert.deepEqual(h.enrolAttemptFailureCalls, [
      { commitSha: "sha904", prNumber: 904, tier: 3, source: "registry", reason: "boom" },
    ]);
    assert.equal(h.enrolOutcomeCalls.length, 0);
  });

  /** A landed T3 entry whose enroll always fails, on the real attempt ladder. */
  function makePermanentEnrollFailure(prNumber: number) {
    const h = makeWatchHarness(
      [{ prNumber, tier: 3, cycleId: `cyc-${prNumber}`, registeredAt: 1 }],
      { [prNumber]: { state: "MERGED", mergeCommitSha: `sha${prNumber}`, changedFiles: 2, headRefName: null } },
    );
    const ladder = { attempts: 0, enrollCalls: 0 };
    h.deps.enroll = async () => {
      ladder.enrollCalls += 1;
      return { ok: false as const, error: "Target Outcomes unreadable" };
    };
    h.deps.recordEnrolState!.attemptFailure = async () => {
      const next = nextEnrolFailureRecord({ attempts: ladder.attempts, firstSeenAt: "t0" }, "t1");
      ladder.attempts = next.attempts;
      return next.state;
    };
    return { h, ladder };
  }

  test("a permanent enroll ok:false stops retrying once the attempt ladder is exhausted", async () => {
    const { h, ladder } = makePermanentEnrollFailure(906);

    const runs = [];
    for (let tick = 0; tick < HOLDBACK_ENROL_MAX_ATTEMPTS + 2; tick += 1) {
      runs.push(await runHoldbackMergeWatch(h.deps));
    }

    assert.equal(ladder.enrollCalls, HOLDBACK_ENROL_MAX_ATTEMPTS);
    assert.equal(h.registry.has(906), false, "the entry leaves the registry");
    assert.equal(runs.filter((r) => r.retried === 1).length, HOLDBACK_ENROL_MAX_ATTEMPTS - 1);
  });

  test("an exhausted enroll is counted as enrolFailed, never as exempt, and keeps its failed enrol-state row", async () => {
    const { h, ladder } = makePermanentEnrollFailure(907);
    ladder.attempts = HOLDBACK_ENROL_MAX_ATTEMPTS - 1;

    const res = await runHoldbackMergeWatch(h.deps);

    assert.equal(res.enrolFailed, 1);
    assert.equal(res.droppedExempt, 0);
    assert.equal(res.landed, 0);
    assert.equal(h.healthWrites[0].enrolFailed, 1, "the health snapshot carries the failure");
    assert.equal(h.enrolOutcomeCalls.length, 0, "no outcome row overwrites the failed one");
  });

  test("an exhausted enroll still fires the landed PR's cycle-record, capacity and PR-link follow-ups once", async () => {
    const { h, ladder } = makePermanentEnrollFailure(908);
    ladder.attempts = HOLDBACK_ENROL_MAX_ATTEMPTS - 1;

    await runHoldbackMergeWatch(h.deps);

    assert.equal(h.cycleCalls.length, 1);
    assert.equal(h.capacityCalls.length, 1);
    assert.equal(h.prLinkCalls.length, 1);
  });

  test("#4632 INV-7: an enroll ok:false for a tier-NULL entry writes NO attempt-failure row either", async () => {
    const h = makeWatchHarness(
      [{ prNumber: 905, tier: null, cycleId: "cyc-905", registeredAt: 1 }],
      { 905: { state: "MERGED", mergeCommitSha: "sha905", changedFiles: 1, headRefName: null } },
    );
    h.deps.enroll = async () => ({ ok: false as const, error: "boom" });

    await runHoldbackMergeWatch(h.deps);

    assert.equal(h.enrolAttemptFailureCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Merge-completion watcher (#2623) — Redis-backed marker + health accessors.
//
// NEW top-level describe with its OWN before/after lifecycle (CLAUDE.md
// nested-teardown pitfall). Per-case isolation via beforeEach. Covers AC6 (the
// health snapshot is readable from Redis) + the per-PR enrolled marker seam.
// ---------------------------------------------------------------------------

describe("Merge-completion watcher (#2623) — marker + health (Redis)", () => {
  let redis: any;
  let redisUp = false;

  before(async () => {
    try {
      redis = new Redis(process.env.REDIS_URL!);
      await redis.ping();
      redisUp = true;
    } catch {
      redisUp = false;
    }
  });

  after(async () => {
    if (redis) {
      try { await redis.quit(); } catch { /* intentional: best-effort close */ }
    }
  });

  beforeEach(async () => {
    if (redisUp) {
      await _resetEnrolledMarker();
      await _resetPendingEnroll();
    }
  });

  function guard(t: any): boolean {
    if (!redisUp) {
      t.skip("Redis unavailable at localhost:6379/1");
      return false;
    }
    return true;
  }

  test("markEnrolled → wasEnrolledMarked roundtrips per PR", async (t) => {
    if (!guard(t)) return;
    assert.equal(await wasEnrolledMarked(701), false, "unmarked PR reads false");
    const m = await markEnrolled(701, "sha701abc");
    assert.equal(m.ok, true);
    assert.equal(await wasEnrolledMarked(701), true, "marked PR reads true");
    assert.equal(await wasEnrolledMarked(702), false, "a different PR stays false");
  });

  test("setMergeWatchHealth → getMergeWatchHealth roundtrips the snapshot (AC6)", async (t) => {
    if (!guard(t)) return;
    assert.equal(await getMergeWatchHealth(), null, "no record before the first write");
    await setMergeWatchHealth({
      ranAt: "2026-07-01T00:00:00.000Z",
      pendingDepth: 5,
      landed: 2,
      droppedExempt: 1,
      stillOpen: 2,
      droppedClosed: 1,
      enrolFailed: 1,
    });
    const got = await getMergeWatchHealth();
    assert.equal(got?.pendingDepth, 5);
    assert.equal(got?.landed, 2);
    assert.equal(got?.droppedClosed, 1, "the #4119 closed-unmerged counter roundtrips");
    assert.equal(got?.ranAt, "2026-07-01T00:00:00.000Z");
  });

  test("end-to-end against live Redis: the per-PR marker makes the run idempotent", async (t) => {
    if (!guard(t)) return;
    // Seed a landed T3 PR into the REAL pending registry, then run the watcher
    // twice with a fake gh + fake enroll/cycle but the REAL Redis marker/registry
    // accessors. The second run must be a no-op.
    await pendingEnrollAdd({ prNumber: 710, tier: 3, cycleId: "cyc-710", registeredAt: 1 });

    const enrollCalls: any[] = [];
    const cycleCalls: any[] = [];
    const deps: HoldbackMergeWatchDeps = {
      fetchMergeStatus: async () => ({ state: "MERGED", mergeCommitSha: "sha710xyz", changedFiles: 3, headRefName: null }),
      enroll: async (input: any) => { enrollCalls.push(input); return { ok: true as const, enrolled: true as const, leadingCount: 1, baseline: {} as any }; },
      recordCycleRecord: async (body: any) => { cycleCalls.push(body); return { ok: true as const, cycleId: body.cycleId, status: "completed", bucketed: null, deduped: true, enriched: true }; },
      // Real Redis accessors for listPending/removePending/wasEnrolled/mark/setHealth (defaults).
    };

    await runHoldbackMergeWatch(deps);
    // Re-add the same entry (simulate the remove being lost) and re-run.
    await pendingEnrollAdd({ prNumber: 710, tier: 3, cycleId: "cyc-710", registeredAt: 1 });
    await runHoldbackMergeWatch(deps);

    assert.equal(enrollCalls.length, 1, "enroll fired exactly once across two ticks");
    assert.equal(cycleCalls.length, 1, "enrichment fired exactly once across two ticks");
    assert.equal(await wasEnrolledMarked(710), true);
    const listed = await pendingEnrollList();
    assert.deepEqual((listed as any).entries, [], "the re-observed entry is dropped again");
  });
});
