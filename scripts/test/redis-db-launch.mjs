#!/usr/bin/env node
/**
 * scripts/test/redis-db-launch.mjs — per-run Redis DB-index isolation
 * (issue #1676, extends #1231).
 *
 * # Problem
 *
 * Every Redis-touching test file defers to REDIS_URL with a DB-1 fallback, so
 * concurrent `npm test` runs from different checkouts (the local repo, agent
 * worktrees, the 4 self-hosted CI runners) all shared logical DB 1 of the
 * single hydra-redis-1 container. Within one run `--test-concurrency=1` keeps
 * files serial, but ACROSS runs one run's `beforeEach` keyspace-clean wiped
 * another run's fixtures mid-test — the documented backlog-state-machine /
 * api-maintenance-timing flake class ("fails in worktree QA, passes in CI").
 *
 * # Fix (per-RUN, not per-file — see #1231 for why per-file was rejected)
 *
 * This launcher derives a stable per-run DB index from the repo/worktree root
 * path, sets REDIS_URL once, FLUSHDBs that index at run start (clean slate for
 * serial re-runs in the same worktree), then spawns the real `node --test`
 * invocation with the env inherited. Same worktree → same DB; different
 * worktrees → different DBs, so cross-run wipes cannot happen.
 *
 * ## Deterministic runner slots (#3764 root-cause fix)
 *
 * Deriving the index by hashing the root path onto 8 slots is only
 * PROBABILISTIC — 4 runners over 8 slots collide ~59% of the time, and PR
 * #3781's postmortem caught exactly that: runners 2 and 4 both hashed to DB
 * 15, so whichever's start-of-run FLUSHDB ran second wiped the other's
 * mid-test fixtures (the flush is the weapon, which is why the failing test
 * sets were disjoint and tracked no code change). #3781 proposed closing this
 * with explicit per-runner `REDIS_URL` assignment in each runner's `.env` —
 * an operator action outside this repo, not yet done as of #3764 reopening.
 * `KNOWN_RUNNER_SLOTS` / `knownRunnerSlot()` below fix the same collision in
 * code instead: the 4 runner checkout roots
 * (`/home/gabe/actions-runner{,-2,-3,-4}/...`) are a small, known, stable set,
 * so each maps to a DISTINCT index directly rather than through a hash —
 * collision is categorically impossible for the documented topology, no
 * `ci.yml` edit needed (a runner's checkout root isn't workflow config), and
 * no per-runner `.env` file for an operator to create or for a reimaged
 * runner to silently lose. A root that doesn't match a known runner (a
 * laptop, an agent worktree, a future unrecognized runner) still falls
 * through to the SHA-256 hash, unchanged.
 *
 * A key-prefix namespace (isolate within one shared DB instead of assigning
 * distinct DBs) was considered and rejected for this same problem back in the
 * #1231 design-concept (ADR-0014 simplicity) and is rejected again here: the
 * repo has 87 test files (116 call sites) that open their own raw
 * `new Redis(process.env.REDIS_URL)` probe connection rather than going
 * through `src/redis/connection.ts`, and a prefix only isolates traffic that
 * passes through a client configured with it — retrofitting all 87 files is
 * disproportionate blast radius for a CI-infra fix and was not attempted.
 *
 * # Contract (pinned by test/redis-db-helper.test.mts)
 *
 *   - A pre-set REDIS_URL is respected VERBATIM (CI or operator override):
 *     no derivation, no rewriting. It IS still flushed at run start when its
 *     DB index is one this launcher owns (ALLOWED_DB_INDEXES) — see #3764: the
 *     4 self-hosted runners are pinned to distinct owned DBs via their runner
 *     `.env`, and skipping the flush there would cost them the clean slate this
 *     launcher exists to provide. A pre-set url on a NON-owned DB (0, 1, a
 *     remote host) is never flushed — that is the case the verbatim rule
 *     protects, and `flushDbOnce` hard-refuses it independently.
 *   - The derived index is stable for a given root path and always inside
 *     2..15 — NEVER 0 (production) and NEVER 1 (the legacy shared test DB).
 *   - Within 2..15, the legacy per-file hard-pinned indexes {2..7} are also
 *     excluded from derivation: checkouts of branches cut before #1676 still
 *     hard-pin those DBs (pr-lifecycle-bridge / bounded-list → 2,
 *     scheduler-status → 3, api-maintenance → 4, backlog-stale-claim-reaper
 *     → 5, backlog-reaper-open-pr-guard → 6, outcomes-producer → 7), and a
 *     derived run flushing one of them mid-CI would recreate exactly the
 *     cross-run collision this launcher exists to kill. Widen
 *     ALLOWED_DB_INDEXES once no live branch hard-pins them.
 *   - FLUSHDB hard-refuses any index outside ALLOWED_DB_INDEXES — DB 0 above
 *     all. There is no code path that can flush DB 0.
 *
 * # Why node stdlib only (ADR-0005)
 *
 * The one Redis exchange needed (SELECT + FLUSHDB) is two inline commands
 * over a raw TCP socket, so no ioredis import: the launcher adds zero
 * dependency surface and works even before node_modules is installed (it
 * degrades to a warning when Redis itself is down — the test files already
 * skip cleanly in that case).
 *
 * # Issue #4292 — advisory-mode retry skip + kill attribution (#4043 recurred)
 *
 * The suite-count gate's isolated-retry phase re-ran shortfall files as full
 * `node --test` children INSIDE this launcher while `npm test` (the parent)
 * stayed alive waiting on it. On 2026-08-30 that fan-out OOM-killed the
 * required CI `test` job (exit 137) ~3 minutes AFTER the suite had already
 * passed (`# fail 0`) — a gate whose every verdict is advisory had reddened
 * a green PR by its resource footprint alone. Fixes (design-concept
 * e9f4cc3414f13c36):
 *
 *   - INV-1/INV-3: the retry phase runs ONLY under SUITE_COUNT_GATE_BLOCKING=1
 *     (the sole mode where the verdict can redden a run, which is what makes
 *     the retry load-bearing against a false positive). Advisory mode runs
 *     the synchronous comparator, prints the verdict, and exits with the
 *     child's code — no child of this launcher is ever alive after the test
 *     child's TAP footer.
 *   - INV-5: a SIGTERM/SIGINT delivered to THIS launcher is logged as an
 *     INFRA-KILL line naming the phase it arrived in, then re-raised.
 *   - INV-6: the launcher prints its own pid+pgid at startup and the test
 *     child's pid on spawn, so a later kill can be attributed without
 *     PID-adjacency guessing (#4043 closed without ever attributing it).
 *
 * # Usage
 *
 *   node scripts/test/redis-db-launch.mjs <command> [args...]
 *       resolve REDIS_URL (derive + flush only when not pre-set), then spawn
 *       <command> with the env inherited; exits with the child's exit code.
 *
 *   node scripts/test/redis-db-launch.mjs --print-url
 *       print the resolved REDIS_URL and exit. NO flush, NO spawn — this is
 *       the side-effect-free observability hook the contract tests use.
 */

import { isEntrypoint } from "../lib/entrypoint.mjs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, linkSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import process from "node:process";
import { compareCapture, fileCoverageDiff, testFilesFromArgs } from "./suite-count-check.mjs";
import { buildPoolInvocations, parallelConcurrency, resolvePools, runPools } from "./test-pools.mjs";

const REDIS_HOST = "127.0.0.1";
const REDIS_PORT = 6379;

/**
 * Derivable indexes: 2..15 minus the legacy per-file hard pins {2..7}
 * (see header). Order matters only for hash → index stability; never reorder
 * without accepting that every worktree remaps.
 */
export const ALLOWED_DB_INDEXES = [8, 9, 10, 11, 12, 13, 14, 15];

/**
 * Deterministic, collision-free slot assignment for the KNOWN self-hosted
 * runner topology (issue #3764 root-cause fix).
 *
 * Hashing an arbitrary worktree root path onto 8 slots is only PROBABILISTIC:
 * PR #3781's postmortem showed the 4 real runners hash to {8, 15, 9, 15} —
 * runners 2 and 4 collide on DB 15, so whichever's start-of-run FLUSHDB lands
 * second wipes the other's mid-run fixtures. That IS the "disjoint,
 * code-unrelated failure sets" reported in #3764: the flush is the weapon.
 *
 * The 4 runner checkout roots are a small, known, stable set —
 * `/home/gabe/actions-runner{,-2,-3,-4}/_work/...` — so map each one to a
 * distinct index directly instead of hashing it. This makes collision
 * categorically impossible for the documented topology, requires no
 * `ci.yml` edit (a runner's checkout path is not workflow config — it comes
 * from how the runner service itself was registered), and needs no operator
 * per-runner `.env` maintenance (the prescribed-but-still-pending fix note
 * from PR #3781): a reimaged or freshly-registered runner keeps working
 * without anyone hand-editing a file outside this repo.
 *
 * Anything that doesn't match a known runner root (a developer's laptop, an
 * agent worktree, a future unrecognized runner) falls through to the
 * pre-existing SHA-256 hash below. The hash's candidate pool
 * (FALLBACK_DB_INDEXES, defined after this map) additionally excludes the
 * indexes reserved here, so a fallback root can never collide with a live
 * runner's DB either.
 */
const KNOWN_RUNNER_SLOTS = new Map([
  ["actions-runner", ALLOWED_DB_INDEXES[0]],
  ["actions-runner-2", ALLOWED_DB_INDEXES[1]],
  ["actions-runner-3", ALLOWED_DB_INDEXES[2]],
  ["actions-runner-4", ALLOWED_DB_INDEXES[3]],
]);

/**
 * Match a `/actions-runner(-N)?/` path segment and return its deterministic
 * slot, or null when the path isn't one of the known runner roots.
 */
export function knownRunnerSlot(rootPath) {
  const match = /\/(actions-runner(?:-\d+)?)(?:\/|$)/.exec(resolve(rootPath));
  if (!match) return null;
  return KNOWN_RUNNER_SLOTS.get(match[1]) ?? null;
}

/**
 * Fallback hash candidate pool: ALLOWED_DB_INDEXES minus every index
 * KNOWN_RUNNER_SLOTS reserves for the 4 known self-hosted runners (#3764
 * QA follow-up). Without this exclusion, a root that doesn't match a known
 * runner (an agent worktree, a laptop, a future unrecognized runner) could
 * still hash onto a runner-owned DB, and the launcher's start-of-run
 * FLUSHDB would wipe that runner's mid-test fixtures — the identical
 * "flush is the weapon" mechanism as the original bug, just a different
 * actor pairing (fallback-root vs. runner instead of runner vs. runner).
 * This mirrors the shape ALLOWED_DB_INDEXES already uses to exclude the
 * legacy {2..7} hard pins — narrow the derivable set rather than special-case
 * the flush.
 *
 * Derived from KNOWN_RUNNER_SLOTS's values (not hardcoded a second time) so
 * the reserved set can never drift out of sync with the actual runner
 * assignments.
 *
 * Resulting pool for non-runner roots: {12, 13, 14, 15} (4 slots instead of
 * 8). This roughly doubles the worktree-vs-worktree hash-collision
 * probability for non-runner roots — an acceptable trade, since a
 * worktree-vs-worktree collision is a worktree-local flake (this repo's
 * standing guidance is to trust CI over worktree-local Redis flakes),
 * whereas a fallback root landing on a runner's DB reddens the REQUIRED
 * `test` job non-deterministically on the shared CI pool — exactly the
 * failure mode #3764 exists to eliminate. Protecting the authoritative CI
 * signal is worth more than a marginally higher worktree-local flake rate.
 */
const RUNNER_RESERVED_INDEXES = new Set(KNOWN_RUNNER_SLOTS.values());
const FALLBACK_DB_INDEXES = ALLOWED_DB_INDEXES.filter(
  (index) => !RUNNER_RESERVED_INDEXES.has(index),
);

/** Stable per-root DB index — same path always maps to the same DB. */
export function deriveDbIndex(rootPath) {
  const known = knownRunnerSlot(rootPath);
  if (known !== null) return known;
  const digest = createHash("sha256").update(resolve(rootPath)).digest();
  return FALLBACK_DB_INDEXES[digest.readUInt32BE(0) % FALLBACK_DB_INDEXES.length];
}

/**
 * Directory holding one claim file per fallback DB index (`db-<n>.pid`, body =
 * the owning launcher's pid). A FIXED host-wide path, not `os.tmpdir()`: runs
 * with different `$TMPDIR` (sandboxed agents) must still see each other's
 * claims. Every launcher runs as the same Unix user on the same machine, which
 * is exactly the population that shares Redis DBs 12..15. Tests override it via
 * HYDRA_TEST_REDIS_CLAIM_DIR (see `claimDirFromEnv`).
 */
export const DB_CLAIM_DIR = "/tmp/hydra-test-redis-db-claims";

/** The claim dir for this process: the env override, else the host-wide default. */
export function claimDirFromEnv(env = process.env) {
  const override = env.HYDRA_TEST_REDIS_CLAIM_DIR;
  return override && override.length > 0 ? override : DB_CLAIM_DIR;
}

/** True when `pid` names a live process (EPERM means it exists, just not ours). */
export function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process (dead). EPERM = exists under another user (live).
    // Anything else is unexpected: log it and treat the pid as dead.
    if (err?.code === "EPERM") return true;
    if (err?.code !== "ESRCH") {
      console.error(`[redis-db-launch] WARN: kill(${pid}, 0) failed unexpectedly:`, err);
    }
    return false;
  }
}

/** Sentinel for an unreadable / unparsable claim body: never equals a live pid. */
const GARBAGE_HOLDER = -1;

function readClaimPid(file) {
  try {
    const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isInteger(pid) ? pid : GARBAGE_HOLDER;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    console.error(`[redis-db-launch] WARN: unreadable DB claim ${file}:`, err);
    return GARBAGE_HOLDER;
  }
}

/** A takeover lock older than this is a crashed claimer's leftover. */
const TAKEOVER_LOCK_STALE_MS = 10_000;

/** Atomically publish `ownerPid` at `file` (content visible before the name exists). */
function publishClaim(file, ownerPid) {
  const tmp = `${file}.${ownerPid}.${process.pid}.tmp`;
  writeFileSync(tmp, `${ownerPid}\n`);
  try {
    linkSync(tmp, file); // atomic, fails EEXIST if a claim exists
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Try to take the claim on one fallback DB. The claim is published atomically
 * (temp file + hard link), so a claim is never visible with an empty body. On
 * EEXIST the holder is inspected: live => the DB is held. Stale (owner dead or
 * body unparsable) => the takeover runs under a per-DB mkdir lock so two
 * claimers can never both delete-and-recreate; a claimer that loses the lock
 * treats the DB as held and moves on.
 */
function tryClaimDb(db, ownerPid, lockDir, isAlive) {
  const file = join(lockDir, `db-${db}.pid`);
  if (publishClaim(file, ownerPid)) return file;
  const holder = readClaimPid(file);
  if (holder === null) return publishClaim(file, ownerPid) ? file : null;
  if (holder !== GARBAGE_HOLDER && isAlive(holder)) return null;

  const lock = `${file}.lock`;
  try {
    mkdirSync(lock);
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    try {
      if (Date.now() - statSync(lock).mtimeMs > TAKEOVER_LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
    } catch (statErr) {
      // intentional: the lock vanished between EEXIST and stat — its holder finished; skip this DB.
      if (statErr?.code !== "ENOENT") throw statErr;
    }
    return null;
  }
  try {
    const current = readClaimPid(file);
    if (current !== null && current !== GARBAGE_HOLDER && isAlive(current)) return null;
    rmSync(file, { force: true });
    return publishClaim(file, ownerPid) ? file : null;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Claim a fallback DB no other live run holds (issue #6202). Starts at the
 * root's stable preferred index (so a lone worktree keeps its DB) and walks the
 * rest of the pool. Returns `{ db, release }`, or null when every fallback DB is
 * held by a live run. A run that died without releasing leaves a claim whose
 * pid is dead, which the next claimer replaces — no TTL needed.
 */
export function claimFallbackDb(
  rootPath,
  { lockDir = claimDirFromEnv(), ownerPid = process.pid, isAlive = pidIsAlive, pool = FALLBACK_DB_INDEXES } = {},
) {
  mkdirSync(lockDir, { recursive: true });
  const start = Math.max(0, pool.indexOf(deriveDbIndex(rootPath)));
  for (let offset = 0; offset < pool.length; offset++) {
    const db = pool[(start + offset) % pool.length];
    const file = tryClaimDb(db, ownerPid, lockDir, isAlive);
    if (file !== null) {
      return { db, release: () => rmSync(file, { force: true }) };
    }
  }
  return null;
}

/**
 * Resolve the run's REDIS_URL: a pre-set env value wins verbatim; otherwise
 * derive a per-run DB from the root path.
 */
/**
 * Parse the trailing `/<n>` DB index off a redis URL, but ONLY when that index
 * is one this launcher owns (ALLOWED_DB_INDEXES). Returns null otherwise —
 * including for DB 0/1, a remote host, or an unparseable URL.
 *
 * This is what makes flushing a PRE-SET url safe: an index outside the owned
 * set is never returned, so it can never reach flushDbOnce (which independently
 * hard-refuses it anyway — belt and braces).
 */
export function parseOwnedDbIndex(url) {
  // The HOST must be the local Redis this launcher flushes. flushDbOnce always
  // connects to 127.0.0.1, so claiming a DB off a REMOTE url would flush the
  // local DB of that index while the caller is pointed somewhere else entirely
  // — destroying data the operator never named. Only localhost:<REDIS_PORT> is
  // ever claimed.
  const match = new RegExp(
    `^redis://(?:localhost|127\\.0\\.0\\.1):${REDIS_PORT}/(\\d+)$`,
  ).exec(String(url ?? "").trim());
  if (!match) return null;
  const db = Number(match[1]);
  return ALLOWED_DB_INDEXES.includes(db) ? db : null;
}

/**
 * Env overlay for a spawned child: REDIS_URL plus, when the resolved DB is one
 * this launcher owns, HYDRA_REDIS_DB (issue #4183). `scripts/hydra-watchdog.sh`'s
 * rc_write/rc_read bash helpers read this same name and thread it through as
 * `-n <db>` on every redis-cli call, so a test that shells into a bash Redis
 * block (rather than going through src/redis/) automatically lands in this
 * run's isolated DB instead of writing past it onto production db 0. `db ===
 * null` (a pre-set REDIS_URL pointing at production/legacy/remote, per
 * resolveRedisUrl above) deliberately omits the var — bash's own `${HYDRA_REDIS_DB:-0}`
 * default then matches that same "not owned by this launcher" case.
 */
/**
 * Host-state isolation for the test child (beside the Redis isolation above).
 * The 4 CI runners share this host's $HOME with the live services, so a
 * host-level operator switch read from $HOME would leak into the suite. Today
 * that is the GLM lane's off-switch sentinel (src/glm/disabled.ts): it is
 * pointed at a path that never exists unless the caller already set it.
 */
export const TEST_GLM_DISABLED_FILE = "/nonexistent/hydra-test/glm-disabled";

/**
 * The Target Registry is isolated the same way: a checked-in empty (valid)
 * registry, so no test resolves the real Target checkout through
 * config/fleet/targets.yaml. A test that needs a current Target points the reader
 * at its own fixture registry (test/_helpers/target-registry.mts).
 */
export const TEST_TARGET_REGISTRY_PATH = fileURLToPath(
  new URL("../../test/fixtures/target-registry-empty.yaml", import.meta.url),
);

/**
 * reap.py's post-completion worktree GC runs `scripts/branch-prune.sh --apply`
 * against the checkout the suite runs in: on a CI runner that is a real prune
 * of the runner's workspace, and it costs ~12s per worktree-bearing reap. It
 * is off for the suite unless the caller set it (scripts/autopilot/reap.py
 * `_fire_worktree_gc` reads it).
 */
export const TEST_REAP_WORKTREE_GC = "0";

export function hermeticChildEnv(env) {
  const out = { ...env };
  if (!out.HYDRA_GLM_DISABLED_FILE) out.HYDRA_GLM_DISABLED_FILE = TEST_GLM_DISABLED_FILE;
  if (!out.HYDRA_TARGET_REGISTRY_PATH) out.HYDRA_TARGET_REGISTRY_PATH = TEST_TARGET_REGISTRY_PATH;
  if (!out.HYDRA_REAP_WORKTREE_GC) out.HYDRA_REAP_WORKTREE_GC = TEST_REAP_WORKTREE_GC;
  return out;
}

export function redisChildEnv(baseEnv, url, db) {
  const overlay = { ...baseEnv, REDIS_URL: url };
  if (db !== null) overlay.HYDRA_REDIS_DB = String(db);
  return overlay;
}

export function resolveRedisUrl(env, rootPath) {
  if (env.REDIS_URL) {
    // Respected VERBATIM — never rewritten (issue #1676 contract). But a
    // pre-set url pointing at a DB this launcher OWNS still gets the
    // start-of-run flush (issue #3764): the 4 self-hosted CI runners are
    // assigned distinct owned DBs by their runner `.env`, and without this they
    // would silently lose the clean slate that #1676 added — trading a
    // cross-runner flake for a same-runner one, since consecutive jobs reuse
    // one workspace. `db: null` (a real/remote Redis, DB 0/1) still means no
    // flush, which is the case the verbatim rule exists to protect.
    return { url: env.REDIS_URL, derived: false, db: parseOwnedDbIndex(env.REDIS_URL) };
  }
  const db = deriveDbIndex(rootPath);
  return { url: `redis://localhost:${REDIS_PORT}/${db}`, derived: true, db };
}

/**
 * The last line of defence for the "DB 0 is never touched" invariant (#1231):
 * refuse to flush anything outside the derivable set. DB 1 (legacy shared)
 * and the legacy hard-pinned indexes are equally non-flushable — another
 * checkout may be mid-run in them.
 */
/**
 * Suite-count gate blocking toggle (issue #4020 follow-up, #4056).
 *
 * The gate shipped wired into the REQUIRED `test` job and immediately found a
 * genuine residual shortfall in `test/hydra-branch-prune.test.mts` (varying
 * 27/24 vs. expected 33 across isolated runs — the signature of a real drop,
 * not a baseline error) that a required job cannot tolerate even once: one
 * red file reddens every unrelated PR repo-wide and wedges the merge queue.
 *
 * So by DEFAULT (this function returns false) a gate failure is loud in the
 * log — the full `SUITE-COUNT GATE FAILED` / `WARN: suite-count gate itself
 * failed to run` block still prints, listing every file and its
 * expected/observed counts — but does NOT flip the process exit code
 * non-zero. `npm test` (used by the required `test` CI job and by
 * `test:debug`/`test:file` everywhere else) stays advisory-only.
 *
 * Setting `SUITE_COUNT_GATE_BLOCKING=1` restores the original hard-fail
 * behavior. **Nothing sets it today** (issue #4133).
 *
 * It used to be set by a `suite-count-check.yml` workflow that re-ran the
 * ENTIRE suite a second time on every PR and master push purely to obtain a
 * blocking exit code. That cost ~11 minutes per PR — measured across 22
 * merged PRs it burned 484 runner-minutes against `ci.yml`'s own 498 — for a
 * non-required job that blocked nothing. The reporter already runs inside the
 * ordinary `npm test` invocation (see `package.json`'s `test` script), so the
 * detection was never what the second run bought; only the exit code was. The
 * workflow was deleted.
 *
 * Its stated promotion criteria ("runs clean across several consecutive
 * master pushes") are also unreachable, which is why deleting it costs
 * nothing: #4137 established that the shortfall is the PARENT truncating the
 * child's reporter stream under `--test-force-exit`, not tests being skipped.
 * That truncation fires at a rate set by machine timing — measured ~50% of
 * ISOLATED runs for `test/health-diagnostics.test.mts` — so clean runs can
 * never accumulate and blocking on partial counts would wedge the merge queue
 * repo-wide.
 *
 * This toggle is deliberately KEPT rather than removed: issue #4141 re-scopes
 * the gate to block only on a file contributing ZERO entries, which
 * IS immune to partial truncation (truncation loses a tail; it does not make a
 * file that ran vanish) and is therefore promotable. That work will set this.
 */
/**
 * Is this the WHOLE suite, rather than a hand-picked subset?
 *
 * Only the full run may assert "every test file on disk was executed" — a
 * deliberate `npm run test:file -- test/one.test.mts` legitimately omits the
 * other 433 and must not be failed for it. `package.json`'s `test` script is
 * the single place that sets this, so the signal comes from the invocation
 * itself rather than being guessed from the shape of argv.
 */
export function isFullSuiteRun(env = process.env) {
  return env.HYDRA_FULL_SUITE === "1";
}

export function isGateBlocking(env = process.env) {
  return env.SUITE_COUNT_GATE_BLOCKING === "1";
}

function assertFlushableDbIndex(db) {
  if (!Number.isInteger(db) || !ALLOWED_DB_INDEXES.includes(db)) {
    throw new Error(
      `[redis-db-launch] refusing to FLUSHDB index ${db}: only derived ` +
        `per-run indexes (${ALLOWED_DB_INDEXES.join(",")}) may be flushed — ` +
        `DB 0 is production and DB 1..7 may host other runs (#1676).`,
    );
  }
}

/**
 * Best-effort one-shot FLUSHDB of the derived index via two inline RESP
 * commands on a raw socket. Resolves true on success, false on any failure —
 * a flush miss only costs the clean-slate guarantee for THIS worktree's
 * serial re-run; the per-file beforeEach cleans still apply, and when Redis
 * is down the test files skip themselves. Never throws past the guard.
 */
function flushDbOnce(db) {
  assertFlushableDbIndex(db);
  return new Promise((resolveFlush) => {
    const socket = connect({ host: REDIS_HOST, port: REDIS_PORT });
    let buffer = "";
    let settled = false;
    const finish = (ok, why) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (!ok) {
        // Fail loud (but non-fatal): a missed flush is survivable, a silent
        // one would hide a broken isolation assumption.
        console.error(
          `[redis-db-launch] WARN: could not FLUSHDB ${db} (${why}) — ` +
            `continuing; Redis-touching tests skip cleanly when Redis is down.`,
        );
      }
      resolveFlush(ok);
    };
    socket.setTimeout(3000, () => finish(false, "timeout after 3s"));
    socket.on("error", (err) => finish(false, err.message));
    socket.on("connect", () => {
      socket.write(`SELECT ${db}\r\nFLUSHDB\r\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const replies = buffer.split("\r\n").filter((line) => line.length > 0);
      if (replies.length >= 2) {
        const ok = replies[0] === "+OK" && replies[1] === "+OK";
        finish(ok, ok ? "" : `unexpected reply: ${replies.join(" | ")}`);
      }
    });
  });
}

/**
 * Up to 2 isolated per-file retry attempts for files that fell short of their
 * expected count in the full multi-file run (issue #4020). Measured directly during
 * this change's development: random 30-file batches from this suite hit the
 * `--test-force-exit` drop on roughly half of runs — wiring the raw
 * comparison straight into `npm test`'s exit code with zero tolerance would
 * redden the REQUIRED CI job on most invocations, which is not "detect the
 * bug," it is a new poison pill (the exact failure class this repo already
 * routes around elsewhere: `npm audit`'s ambient-red history, seam checks
 * being advisory-only). Re-running JUST the shortfall file(s) alone — no
 * contention from ~428 sibling files sharing one event loop — measurably
 * reduces the race's odds without paying for a full ~9-10 minute re-run of
 * everything.
 *
 * ONE attempt was not enough. Measured against a real 200-file batch of this
 * suite: several files (`class-stats.test.mts`, `autopilot-hooks.test.mts`,
 * others) still fell short on their FIRST isolated retry, immediately after a
 * large run — but running the exact same file standalone moments later, once
 * the machine had settled, came back clean. That is the same
 * "machine-contention" mechanism issue #4020's own research documents for the
 * adjacent SIGTERM case (three concurrent local `npm test` runs on the same
 * host as a CI runner reddened a job that passed clean on an idle machine) —
 * a retry fired back-to-back immediately after a big run is not truly
 * "isolated" from a load perspective. A short pause before each attempt plus
 * a second attempt cuts the odds of BOTH attempts landing during a residual
 * load spike roughly quadratically vs. one attempt. A shortfall that STILL
 * reproduces after BOTH attempts is unlikely to be routine jitter and is
 * reported as a real failure.
 *
 * Issue #4292: this phase is reached ONLY under SUITE_COUNT_GATE_BLOCKING=1
 * (see the guard in main's exit handler). In advisory mode it was pure cost —
 * verdicts that cannot change the exit code, paid for in a post-suite
 * `node --test` fan-out that OOM-killed (exit 137) an already-green required
 * CI `test` job on 2026-08-30, #4043's recurrence, with the kill landing in
 * exactly this phase.
 */
const RETRY_ATTEMPTS = 2;
const RETRY_SETTLE_DELAY_MS = 2_000;

/**
 * Wall-clock ceiling for ONE isolated retry attempt (issue #4137).
 *
 * This was 60s and that was too short for the suite's slowest files, which
 * turned the retry into a fabricated verdict. Measured on an idle machine:
 * `test/sync-skills.test.mts` takes ~151s standalone (65 tests, 48 subprocess
 * spawns of scripts/sync-skills.sh). `spawnSync`'s `timeout` SIGTERMs the
 * child, so every attempt was killed at 60s with an essentially empty capture
 * — and because the spawn result was never inspected, the gate reported
 * `expected 15, observed 0` as a CONFIRMED drop that had "survived 2 isolated
 * retries". Observed directly in CI (run 32051075513, master).
 *
 * A ceiling is still wanted — an actually-hung file must not stall the run
 * forever — so this is a generous bound (10 minutes, ~4x the slowest known
 * file) rather than no bound at all. Crucially, hitting it is now reported as
 * INCONCLUSIVE, never as a confirmed shortfall: see `runRetryAttempt`.
 */
export const RETRY_TIMEOUT_MS = 600_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Classify one isolated retry attempt's spawn result (issue #4137).
 *
 * The distinction that matters: a child that RAN and reported fewer entries
 * is evidence of a drop; a child that never got to finish is evidence of
 * NOTHING. `spawnSync` signals the latter via `error` (ETIMEDOUT) and/or a
 * termination `signal`. A non-zero `status` is deliberately NOT inconclusive —
 * that is the ordinary "a test in this file failed" case, where the file did
 * run and its capture is trustworthy.
 */
export function describeIncompleteRun(spawnResult) {
  if (spawnResult.error) {
    return spawnResult.error.code === "ETIMEDOUT"
      ? `timed out after ${RETRY_TIMEOUT_MS}ms`
      : `spawn error: ${spawnResult.error.message}`;
  }
  if (spawnResult.signal) {
    return `killed by ${spawnResult.signal}`;
  }
  return null;
}

/**
 * Header suffix for the partial-shortfall verdict, split by whether the
 * isolated-retry phase actually RAN (issue #4292, design INV-4). Advisory
 * mode never retries (see the guard in main's exit handler), so its wording
 * must not claim retries that did not happen — and must say how to enable
 * them.
 */
export function shortfallRetrySuffix(retried) {
  return retried
    ? ` after ${RETRY_ATTEMPTS} isolated per-file retry attempts`
    : " (not retried in isolation: isolated retries run only under " +
        "SUITE_COUNT_GATE_BLOCKING=1 — this advisory verdict cannot change the " +
        "run's exit code, #4292)";
}

async function retryShortfallsInIsolation(result, redisUrl) {
  launcherPhase = "isolated-retry";
  const stillShort = [];
  const inconclusive = [];
  // Issue #4141: `missingFiles` (zero observed entries) is deliberately NOT
  // retried, and that is load-bearing rather than an oversight. A retry runs
  // the file by NAME, which bypasses whatever glob or runner config dropped it
  // from the batch — so it would always "pass" and would mask precisely the
  // regression the zero-entry verdict exists to catch. Carried through
  // untouched instead.
  const missingFiles = result.missingFiles ?? [];
  const suiteCountCheckPath = fileURLToPath(new URL("./suite-count-check.mjs", import.meta.url));
  for (const shortfall of result.shortfalls) {
    const retryCapturePath = resolve(
      process.cwd(),
      `.suite-count-retry-${shortfall.file.replace(/[\\/]/g, "_")}.ndjson`,
    );
    let resolved = null;
    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
      // A short settle delay before each attempt gives trailing load from the
      // just-finished (potentially large) main run a moment to drain, rather
      // than firing the retry into the same contention that likely caused
      // the first-pass drop.
      await sleep(RETRY_SETTLE_DELAY_MS);
      try {
        rmSync(retryCapturePath, { force: true });
      } catch {
        /* intentional: best-effort stale-retry-capture cleanup */
      }
      console.error(
        `[redis-db-launch] retrying ${shortfall.file} in isolation, attempt ${attempt}/${RETRY_ATTEMPTS} ` +
          `(expected ${shortfall.expected}, prior observed ${shortfall.observed})...`,
      );
      const spawnResult = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--test",
          "--test-force-exit",
          `--test-reporter=${suiteCountCheckPath}`,
          `--test-reporter-destination=${retryCapturePath}`,
          shortfall.file,
        ],
        {
          cwd: process.cwd(),
          env: hermeticChildEnv(redisChildEnv(process.env, redisUrl, parseOwnedDbIndex(redisUrl))),
          stdio: ["ignore", "ignore", "inherit"],
          timeout: RETRY_TIMEOUT_MS,
        },
      );
      // Issue #4137: a retry that did not COMPLETE proves nothing about the
      // file's entry count. Bail out of the attempt loop and report it as
      // inconclusive rather than reading its truncated capture as a drop.
      const incomplete = describeIncompleteRun(spawnResult);
      if (incomplete) {
        try {
          rmSync(retryCapturePath, { force: true });
        } catch {
          /* intentional: best-effort retry-capture cleanup */
        }
        console.error(
          `[redis-db-launch]   ${shortfall.file}: attempt ${attempt} did NOT COMPLETE (${incomplete}) — ` +
            "inconclusive, not counted as a drop.",
        );
        resolved = { incomplete };
        continue;
      }
      const retryResult = compareCapture({
        capturePath: retryCapturePath,
        testFiles: [shortfall.file],
      });
      try {
        rmSync(retryCapturePath, { force: true });
      } catch {
        /* intentional: best-effort retry-capture cleanup */
      }
      if (retryResult.ok) {
        console.error(
          `[redis-db-launch]   ${shortfall.file}: attempt ${attempt} met its expected count (${shortfall.expected}) — routine jitter, not a real drop.`,
        );
        resolved = true;
        break;
      }
      const retried = retryResult.shortfalls[0] ?? shortfall;
      console.error(
        `[redis-db-launch]   ${shortfall.file}: attempt ${attempt} STILL short (expected ${retried.expected}, observed ${retried.observed}).`,
      );
      resolved = { retried };
    }
    if (resolved === true) continue;
    if (resolved && resolved.incomplete) {
      // Every attempt failed to complete — we still have no evidence either
      // way, so this file is reported separately from confirmed shortfalls.
      inconclusive.push({ ...shortfall, reason: resolved.incomplete });
      continue;
    }
    stillShort.push(resolved && resolved.retried ? resolved.retried : shortfall);
  }
  return {
    ok: stillShort.length === 0 && inconclusive.length === 0 && missingFiles.length === 0,
    shortfalls: stillShort,
    inconclusive,
    missingFiles,
    readError: null,
    checkedFileCount: result.checkedFileCount,
  };
}

// ---------------------------------------------------------------------------
// Issue #4292 — kill-attribution observability. #4043 (and its #4292
// recurrence) closed without ever ATTRIBUTING the killer: the job log showed
// exit 137 with no way to tell which process died, in which phase, or at
// whose hand. Three additions, all on stderr so the TAP footer on stdout
// stays untouched (ci.yml greps it for `# fail N` / `# pass`):
//   - this launcher's pid+pgid at startup, and the test child's pid on spawn
//     (INV-6) — a later `kill <pid>` / `pkill -f` in an agent transcript or a
//     reaper PLAN line can be matched against the recorded pids exactly;
//   - an INFRA-KILL line naming the signal AND the phase this launcher was in
//     when it arrived (INV-5), symmetric with the child-signal line in the
//     exit handler;
//   - SIGTERM/SIGINT trapping so those lines can be emitted before the
//     default disposition terminates the process.
// ---------------------------------------------------------------------------

/**
 * Pool children (issue #5199) run detached in their own process groups so one
 * child's death can take down exactly its sibling's tree. Tracked here so a
 * signal to the LAUNCHER also reaps them — no orphan `node --test` outlives
 * the launcher (INV-7).
 */
const livePoolChildren = new Set();
function killPoolChildren(signal) {
  for (const c of livePoolChildren) {
    try {
      process.kill(-c.pid, signal);
    } catch {
      /* intentional: the child's group already exited (ESRCH) — nothing left to reap */
    }
  }
}

/** Which phase of the launch lifecycle this launcher is currently in. */
let launcherPhase = "startup";

/**
 * The INFRA-KILL annotation for a signal delivered to the LAUNCHER ITSELF
 * (issue #4292, design INV-5). Mirrors the child-signal line's shape so one
 * grep finds both.
 */
export function launcherInfraKillLine(signal, phase) {
  return (
    `[redis-db-launch] INFRA-KILL: launcher received ${signal} during phase ${phase} — ` +
    "this is an infrastructural kill of the launcher, not a test failure " +
    "(issues #4043/#4292); re-raising so the parent observes the same signal."
  );
}

/**
 * Top-level pass/fail counts from the suite-count NDJSON capture (issue #5106,
 * design INV-4). Counts ONLY the capture's `ok` field — the launcher never
 * parses the child's stdout, so these are NOT the TAP footer's totals (the
 * capture is top-level-only and may be truncated under --test-force-exit,
 * #4137). Returns null when there is no readable capture.
 */
export function captureTopLevelCounts(capturePath) {
  if (!existsSync(capturePath)) return null;
  let raw;
  try {
    raw = readFileSync(capturePath, "utf8");
  } catch (err) {
    console.error(`[redis-db-launch] WARN: could not read capture for the VERDICT line: ${err.message}`);
    return null;
  }
  let pass = 0;
  let fail = 0;
  const failures = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.ok === true) pass += 1;
      else if (entry.ok === false && entry.todo !== true) {
        // A failing top-level `todo` test legitimately exits 0 (issue #5335).
        fail += 1;
        failures.push({ file: entry.file ?? null, name: entry.name ?? null });
      }
    } catch {
      /* intentional: a truncated final NDJSON line carries no usable data. */
    }
  }
  return { pass, fail, failures };
}

/**
 * Pure verdict policy (issue #5335). A `describe` that throws while being
 * defined is recorded as a top-level `ok:false` row, yet node:test exits 0 and
 * prints `# fail 0` — a suite that never ran would pass the required gate.
 * Promote a green exit to FAIL when the capture observed a not-ok row. A
 * non-zero child code is never masked (keeps its own status); a null/absent
 * count (no capture) is not a failure.
 *
 * Why this may BLOCK while the COUNT verdicts are advisory (#4062/#4137):
 * `--test-force-exit` truncation can only DROP capture rows, never fabricate
 * an `ok:false` one, so an observed not-ok row has no truncation false
 * positive. It consults no expected counts and ignores isGateBlocking().
 */
export function resolveVerdict({ code, topLevelFail }) {
  if (code === 0 && typeof topLevelFail === "number" && topLevelFail > 0) {
    return { code: 1, outcome: "FAIL" };
  }
  return { code, outcome: code === 0 ? "PASS" : "FAIL" };
}

/**
 * The terminal VERDICT line (issue #5106): the LAST stderr line the launcher
 * writes after the child exits, so `npm test 2>&1 | tail -1` reports the truth
 * even though the pipe swallows the exit code. Fixed greppable prefix; the
 * field set may grow but existing fields and their order never change.
 * `exit` is an integer or `signal:<SIG>`; counts are numbers or null (n/a).
 */
export function launcherVerdictLine({ exit, outcome, topLevelPass, topLevelFail, suitesGate }) {
  const n = (v) => (typeof v === "number" ? String(v) : "n/a");
  return (
    `[redis-db-launch] VERDICT exit=${exit} outcome=${outcome} ` +
    `top-level-pass=${n(topLevelPass)} top-level-fail=${n(topLevelFail)} suites-gate=${suitesGate}`
  );
}

/**
 * Startup identity line (issue #4292, design INV-6): pid + pgid. `pgid` is
 * null on platforms without /proc (best-effort — the CI runners are Linux).
 */
export function launcherIdentityLine(pid, pgid) {
  return pgid === null
    ? `[redis-db-launch] launcher pid ${pid} (pgid unavailable on this platform)`
    : `[redis-db-launch] launcher pid ${pid}, pgid ${pgid}`;
}

/**
 * Best-effort read of this process's own process-group id from
 * /proc/self/stat field 5 (pgrp). The comm field (2) can contain spaces, so
 * parse after its LAST closing paren. Returns null wherever /proc is absent.
 */
export function readOwnPgid() {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
    const pgid = Number(afterComm.trim().split(/\s+/)[2]);
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    /* intentional: best-effort — no /proc (non-Linux) or unexpected shape */
    return null;
  }
}

/**
 * Trap SIGTERM/SIGINT against THIS launcher (issue #4292, design INV-5).
 * A handler fires before the default disposition would terminate, giving the
 * process a moment to log the INFRA-KILL line with the current phase.
 * Removing the listener FIRST is what makes the re-raise terminal — killing
 * this pid again with the handler still installed would re-enter it forever.
 */
function installLauncherSignalHandlers() {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      console.error(launcherInfraKillLine(signal, launcherPhase));
      killPoolChildren(signal);
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}

// ---------------------------------------------------------------------------
// CLI entrypoint. Guarded so this module can be IMPORTED for its exported pure
// helpers (deriveDbIndex / resolveRedisUrl / parseOwnedDbIndex) without running
// the launcher. Before this guard the top-level ran on import, so an importer
// hit the no-args usage branch and `process.exit(1)` — which made the exports
// effectively unreachable and forced every contract test through a subprocess.
// ---------------------------------------------------------------------------

if (isEntrypoint(import.meta.url)) {
  await main();
}

async function main() {
installLauncherSignalHandlers();
let args = process.argv.slice(2);
// Issue #5199 (INV-9): the explicit opt-in. Only `test` / `test:debug` pass
// --pools; `test:file` keeps the single-child behaviour byte-for-byte.
const poolsMode = args[0] === "--pools";
if (poolsMode) args = args.slice(1);
let resolved = resolveRedisUrl(process.env, process.cwd());

// Issue #6202: a derived non-runner root claims a DB no other live run holds,
// so more than four concurrent worktrees can never share (and FLUSHDB) one DB.
// CI runner roots keep their fixed index; `--print-url` stays side-effect-free
// and reports the preferred index without claiming it.
if (
  resolved.derived &&
  args.length > 0 &&
  args[0] !== "--print-url" &&
  knownRunnerSlot(process.cwd()) === null
) {
  const claim = claimFallbackDb(process.cwd());
  if (claim === null) {
    console.error(
      `[redis-db-launch] no free Redis DB: every fallback DB (${FALLBACK_DB_INDEXES.join(",")}) ` +
        `is claimed by a live test run (claims in ${claimDirFromEnv()}). Wait for a run to finish, ` +
        "or set REDIS_URL to a DB you own.",
    );
    process.exit(1);
  }
  process.on("exit", claim.release);
  resolved = { ...resolved, db: claim.db, url: `redis://localhost:${REDIS_PORT}/${claim.db}` };
}

if (args[0] === "--print-url") {
  // Side-effect-free mode for the contract tests: no flush, no spawn.
  process.stdout.write(`${resolved.url}\n`);
  process.exit(0);
}

if (args.length === 0) {
  console.error(
    "[redis-db-launch] usage: node scripts/test/redis-db-launch.mjs <command> [args...] | --print-url",
  );
  process.exit(1);
}

// INV-6 (#4292): record this launcher's identity before anything can die, so
// a post-mortem kill attribution has exact pids to match against.
console.error(launcherIdentityLine(process.pid, readOwnPgid()));

// Flush whenever the resolved DB is one this launcher OWNS — whether it was
// derived from the worktree path or pre-set (issue #3764). A pre-set url on a
// non-owned DB (0/1, remote) resolves db=null and is left untouched.
if (resolved.db !== null) {
  launcherPhase = "redis-flush";
  await flushDbOnce(resolved.db);
  // Info to stderr so the node:test TAP footer on stdout stays untouched —
  // ci.yml still greps it for `# fail N` and reports `# pass`.
  console.error(
    `[redis-db-launch] per-run Redis DB ${resolved.db} ` +
      (resolved.derived
        ? `(derived from ${resolve(process.cwd())})`
        : `(pre-set REDIS_URL)`),
  );
} else {
  // Issue #4083: this branch used to be a silent no-op — indistinguishable
  // from an intentional operator override, in violation of this repo's
  // fail-loud convention. `resolveRedisUrl` only reaches `db === null` when
  // REDIS_URL was PRE-SET (an unset REDIS_URL always derives an owned index
  // via `deriveDbIndex`, never null), and `parseOwnedDbIndex` returned null
  // for it — i.e. the pre-set url points at production DB 0, the legacy
  // shared DB 1, a legacy per-file hard-pin (2..7), or a remote host. The
  // flush is correctly skipped (this launcher must never touch a DB it
  // doesn't own), but a test run against that DB reads/writes the exact same
  // keys any live process on it uses — the shared-production-state hazard
  // class diagnosed in #4072 and hypothesised (not yet confirmed) for #4083.
  // Logging this unconditionally is also the durable diagnostic #4083's
  // acceptance criteria asks for: the next time a flake in this class
  // recurs, this line records the actual resolved REDIS_URL + db + source
  // that was in play, settling the hypothesis empirically instead of by
  // static inspection.
  console.error(
    `[redis-db-launch] WARN: REDIS_URL=${resolved.url} resolves to a DB this ` +
      "launcher does not own (production DB 0, legacy DB 1, a legacy " +
      "per-file hard-pin, or a remote host) — skipping the start-of-run " +
      "FLUSHDB. Tests in this run share that DB's keyspace with whatever " +
      "else is reading/writing it (#4083).",
  );
}

// Per-file top-level suite/test count gate (issue #4020). `--test-force-exit`
// (above, required — see scripts/test/suite-count-check.mjs's header for why)
// can silently tear down not-yet-settled subtests: exit 0, `# fail 0`, whole
// suites just never ran. scripts/test/suite-count-check.mjs's reporter mode
// streams a durable per-entry NDJSON capture DURING the run (survives the
// forced exit for whatever fired); this launcher compares that capture
// against counts scanned from the test source ONLY AFTER the child has fully terminated —
// running the comparison inside the measured process would expose the
// comparison itself to the identical race.
const SUITE_COUNT_CAPTURE_FILE = ".suite-count-capture.ndjson";
const testFiles = testFilesFromArgs(args);
const capturePath = resolve(process.cwd(), SUITE_COUNT_CAPTURE_FILE);
if (testFiles.length > 0) {
  // Fresh capture every run — a stale file from a prior invocation must never
  // leak into this run's comparison.
  try {
    rmSync(capturePath, { force: true });
  } catch (err) {
    console.error(`[redis-db-launch] WARN: could not clear stale capture file: ${err.message}`);
  }
}

launcherPhase = "test-suite";
const spawnEnv = hermeticChildEnv(redisChildEnv(process.env, resolved.url, resolved.db));

/**
 * Run the test command and resolve to `{ code, signal }` once it has fully
 * exited. Default: one inherited-stdio child. `--pools` (issue #5199): a serial
 * child (concurrency 1, live stdout) and a parallel child (private stdout
 * buffered then appended after both exit — INV-6) run concurrently; reporter
 * destinations are per-pool and concatenated back (INV-5); the exit is
 * non-zero if EITHER child is, a signal-death of either takes the INFRA-KILL
 * path and the sibling's process group is terminated first (INV-7).
 */
function runTestCommand() {
  if (!poolsMode) {
    return new Promise((resolveRun) => {
      const child = spawn(args[0], args.slice(1), { stdio: "inherit", env: spawnEnv });
      if (child.pid !== undefined) {
        // INV-6 (#4292): the test child's pid, for post-mortem attribution.
        console.error(`[redis-db-launch] test child pid ${child.pid}`);
      }
      child.on("error", (err) => {
        console.error(`[redis-db-launch] failed to spawn ${args[0]}: ${err.message}`);
        process.exit(1);
      });
      child.on("exit", (code, signal) => resolveRun({ code, signal }));
    });
  }
  const resolved = resolvePools();
  if (!resolved.ok) {
    console.error(`[redis-db-launch] ${resolved.reason}`);
    process.exit(1);
  }
  const invocations = buildPoolInvocations(args, resolved.pools, parallelConcurrency());
  return runPools({ invocations, env: spawnEnv, children: livePoolChildren });
}
// Issue #5106: the single exit seam for every path after the child exited.
function verdictFields() {
  const counts = testFiles.length > 0 ? captureTopLevelCounts(capturePath) : null;
  return {
    topLevelPass: counts?.pass ?? null,
    topLevelFail: counts?.fail ?? null,
    failures: counts?.failures ?? [],
  };
}
function exitWithVerdict(code, suitesGate) {
  const { failures, ...fields } = verdictFields();
  const resolved = resolveVerdict({ code, topLevelFail: fields.topLevelFail });
  if (resolved.code !== code) {
    for (const f of failures) {
      console.error(
        `[redis-db-launch] TOP-LEVEL FAILURE — ${f.file}: ${f.name} reported not-ok while the runner exited 0 (issue #5335)`,
      );
    }
  }
  console.error(
    launcherVerdictLine({
      exit: resolved.code,
      outcome: resolved.outcome,
      ...fields,
      suitesGate,
    }),
  );
  process.exit(resolved.code);
}
const { code, signal } = await runTestCommand();
{
  launcherPhase = "suite-count-verdict";
  let suitesGate = "ok";
  if (signal) {
    // Issue #4043: a signal-death here (observed as SIGKILL/137 mid-run and
    // SIGTERM/143 immediately after a clean TAP footer) is CATEGORICALLY an
    // infrastructural kill, never a genuine test failure — node:test's own
    // failure path always exits via `code` (exit status 1), never via a
    // signal. ci.yml's "Run tests and verify count" step runs under the
    // Actions default `bash -e` PLUS an explicit `set -o pipefail`, so a
    // non-zero/signal exit from this launcher aborts that step immediately,
    // before its own `grep -qE '^# fail [1-9]'` classification line is ever
    // reached — today a signal-death and a genuine failure are
    // indistinguishable from the job's outside (both just "Failed"). Emitting
    // this BEFORE re-raising means it still lands in the live job log and in
    // `tee`'d test-output.txt (both writes happen while the process is still
    // alive), giving a human or the autopilot PR sweep a greppable signal
    // without requiring a ci.yml change (ci.yml is Verifier Core / T4).
    console.error(
      `[redis-db-launch] INFRA-KILL: test child received ${signal} — ` +
        "this is an infrastructural kill, not a genuine test failure (a real " +
        "test failure exits via a status code, never a signal). See issue #4043.",
    );
    // #4292 (INV-5): the launcher is about to die by this same signal — say so
    // with the phase it died in, and strip our own listener for it FIRST. A
    // trapped signal does not terminate: with the listener still installed the
    // re-raise below would queue an event the event loop may never dispatch
    // (observed: the launcher exited 0 instead of dying by the signal). With
    // default disposition restored, the kill terminates synchronously and the
    // parent observes the same termination signal, exactly as pre-#4292.
    console.error(launcherInfraKillLine(signal, launcherPhase));
    console.error(
      launcherVerdictLine({
        exit: `signal:${signal}`,
        outcome: "INFRA-KILL",
        ...verdictFields(),
        suitesGate: "skipped",
      }),
    );
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  // Issue #4141 — file-set coverage. Deliberately BEFORE the capture branch
  // below and independent of it: this is the only drop-detection that
  // `--test-force-exit` cannot reach, because it consults no capture, counts
  // nothing, and has no timing component. It is therefore the only one of
  // these verdicts that may block.
  if (isFullSuiteRun() && testFiles.length > 0) {
    try {
      const coverage = fileCoverageDiff({ testFiles });
      if (!coverage.ok) {
        console.error(
          `[redis-db-launch] SUITE-COUNT GATE FAILED - ${coverage.droppedFromRun.length} ` +
            "TEST FILE(S) ON DISK WERE NOT RUN (issue #4141). The suite no longer includes a " +
            "test/*.test.mts file that exists on disk. This is NOT the #4137 truncation artifact - no " +
            "reporter output was consulted to reach it:",
        );
        for (const f of coverage.droppedFromRun) console.error(`  - ${f}`);
        console.error(
          "[redis-db-launch] Fix the runner glob or config that dropped the file; if the file was " +
            "deliberately removed or renamed, make sure it is gone from disk.",
        );
        // Never mask a red suite: a genuine test failure keeps its own exit
        // code, and this verdict only decides the outcome of an otherwise
        // green run.
        exitWithVerdict(code === 0 ? 1 : (code ?? 1), "blocking");
        return;
      }
    } catch (err) {
      // Tooling failure (unreadable test directory) is not a detected drop.
      // Loud, but it does not get to redden a green suite on its own — the
      // same stance the capture-side gate takes below.
      console.error(`[redis-db-launch] WARN: file-coverage gate itself failed to run: ${err.message}`);
      suitesGate = "error";
    }
  }
  if (testFiles.length === 0 || !existsSync(capturePath)) {
    // Not a suite-count-instrumented test invocation (no --test-reporter
    // pointed at suite-count-check.mjs, or a non-test command) — nothing to
    // gate on.
    exitWithVerdict(code ?? 1, suitesGate === "error" ? "error" : "skipped");
    return;
  }
  try {
    let result = compareCapture({ capturePath, testFiles });
    for (const line of result.readErrors ?? []) {
      console.error(`[redis-db-launch] WARN: suite-count scan skipped an unreadable test file - ${line}`);
    }
    // Issue #4292 (design INV-1/INV-3): the isolated-retry phase runs ONLY in
    // blocking mode. Advisory mode's verdict can never change this run's exit
    // code (see the advisory notice below), so re-running shortfall files was
    // pure diagnostic spend — and that spend OOM-killed (exit 137) an
    // already-green required CI `test` job on 2026-08-30, because the parent
    // `npm test` process sits alive through the whole fan-out. Under
    // SUITE_COUNT_GATE_BLOCKING=1 the verdict DOES decide the outcome, and the
    // retry stays load-bearing exactly as before.
    let retriesRan = false;
    if (!result.ok && isGateBlocking()) {
      result = await retryShortfallsInIsolation(result, resolved.url);
      retriesRan = true;
    }
    if (!result.ok) {
      const shortfalls = result.shortfalls ?? [];
      const inconclusive = result.inconclusive ?? [];
      const missingFiles = result.missingFiles ?? [];
      if (missingFiles.length > 0) {
        console.error(
          `[redis-db-launch] SUITE-COUNT GATE FAILED — FILE NEVER RAN (issue #4141) — ` +
            `${missingFiles.length} file(s) were part of this run but produced ZERO ` +
            `top-level entries. This is NOT the #4137 reporter truncation: truncation drops a ` +
            `TAIL, and even a fully-skipped file still emits one entry per top-level ` +
            `registration. Zero means the file did not execute — a glob change, a runner-config ` +
            `change, a rename, or a file dropped from the suite:`,
        );
        for (const s of missingFiles) {
          console.error(`  ${s.file}: expected ${s.expected}, observed 0`);
        }
        console.error(
          "[redis-db-launch] this verdict is NOT retried in isolation on purpose: a by-name retry " +
            "bypasses the glob that dropped the file and would always pass, masking the very " +
            "regression this catches.",
        );
      }
      if (shortfalls.length > 0) {
        console.error(
          `[redis-db-launch] SUITE-COUNT GATE FAILED (issue #4020) — ${shortfalls.length} ` +
            `file(s) reported FEWER top-level suites/tests than expected${shortfallRetrySuffix(retriesRan)}. ` +
            `This is the silent --test-force-exit drop, not a project-code regression:`,
        );
        for (const s of shortfalls) {
          console.error(`  ${s.file}: expected ${s.expected}, observed ${s.observed}`);
        }
        console.error(
          retriesRan
            ? `[redis-db-launch] a shortfall that survives ${RETRY_ATTEMPTS} isolated single-file retries ` +
              "is unlikely to be routine jitter. Expected counts are scanned from the test source at run time."
            : "[redis-db-launch] this advisory shortfall was NOT re-measured in isolation (#4292): " +
              "isolated retries run only under SUITE_COUNT_GATE_BLOCKING=1. Per #4137 a shortfall is the " +
              "parent truncating the child's reporter stream — your verification held. Expected counts " +
              "are scanned from the test source at run time, so there is no manifest to update.",
        );
      }
      if (inconclusive.length > 0) {
        // Issue #4137: distinct from a shortfall on purpose. The file's count
        // was never measured, so there is nothing to "fix" in the expectation.
        console.error(
          `[redis-db-launch] SUITE-COUNT GATE INCONCLUSIVE (issue #4137) — ${inconclusive.length} ` +
            `file(s) could not be measured: every isolated retry failed to COMPLETE. This is NOT ` +
            `evidence that the file dropped tests:`,
        );
        for (const s of inconclusive) {
          console.error(`  ${s.file}: ${s.reason} (expected ${s.expected})`);
        }
        console.error(
          `[redis-db-launch] if the file simply needs longer than ${RETRY_TIMEOUT_MS}ms standalone, ` +
            "raise RETRY_TIMEOUT_MS; if it hangs, that hang is the bug to fix.",
        );
      }
      // Issue #4141 shipped this verdict as BLOCKING on the argument that
      // truncation drops a tail and therefore cannot zero a file that ran.
      // That argument was WRONG, and production falsified it within hours:
      //
      //   SUITE-COUNT GATE FAILED — FILE NEVER RAN
      //     test/design-concept-reconcile-check.test.mts: expected 2, observed 0
      //
      // on a PR whose entire diff was a workflow comment and one test file.
      // That file exists, is in the glob, and runs. The premise confused a
      // per-FILE tail with the RUN's event-stream tail: the parent exits with
      // events still buffered, and for a small file whose entries all sit in
      // that window the loss is total, not partial. Two entries is a very
      // small window to survive.
      //
      // The gate could not have caught its motivating case anyway. `npm test`
      // passes a SHELL-EXPANDED `test/*.test.mts`, so a glob or runner-config
      // change that drops files drops them from `testFiles` too — and
      // compareCapture only checks files present in `testFiles`. The dropped
      // file is never examined, so "a file vanished from the suite" was
      // outside this gate's reach from the start.
      //
      // So it is advisory like the partial verdict: unable to catch what it
      // was for, but able to redden the REQUIRED `test` job repo-wide with no
      // code change — the ambient poison-pill class. The separate REPORTING is
      // kept, because "observed 0" really is worth reading differently from a
      // partial shortfall; only the exit is withdrawn.
      if (isGateBlocking()) {
        exitWithVerdict(1, "blocking");
        return;
      }
      if (suitesGate === "ok") suitesGate = "advisory";
      console.error(
        "[redis-db-launch] SUITE-COUNT GATE is advisory-only — not failing this run. Per #4137 a " +
          "shortfall is the parent truncating the child's reporter stream, NOT tests being skipped: " +
          "your verification held. That applies to the ZERO-entry verdict too — #4141 briefly made " +
          "it blocking on the theory that truncation cannot zero a file, and a false positive on " +
          "test/design-concept-reconcile-check.test.mts (expected 2, observed 0, file present and " +
          "running) disproved it. Nothing sets SUITE_COUNT_GATE_BLOCKING today (#4133).",
      );
    }
  } catch (err) {
    // A TOOLING failure in the gate itself (unreadable test source, unreadable
    // capture) is distinct from a detected drop — fail loud either way (never
    // silently claim success), but the message must not be confused with an
    // actual suite-count shortfall.
    console.error(`[redis-db-launch] WARN: suite-count gate itself failed to run: ${err.message}`);
    suitesGate = "error";
    if (isGateBlocking()) {
      exitWithVerdict(1, "error");
      return;
    }
  }
  exitWithVerdict(code ?? 1, suitesGate);
}
}
