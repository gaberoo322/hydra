// Health Probe Fan-out Module (issue #2089) — extracted from src/api/health.ts.
//
// This module owns ONE concern: the probe enumeration — "which things to fan
// out against, in what order" — plus the positional-to-named assembly that maps
// the raw `Promise.allSettled([...])` array onto the named `ProbeInputs` record.
//
// Why a dedicated home (the #2089 deepening):
//   The GET /health/deep handler used to interleave two distinct concerns:
//   (1) the probe fan-out (the positional array + the integer-subscript legend +
//   `assembleProbeInputs`) and (2) the HTTP route wiring (parse the request,
//   coordinate the fan-out, project the response). The pure assessment logic
//   (#840), the diagnostic ruleset (#1867), the wire projection (#2039), and the
//   ServiceProbe Adapter Seam (#1980/#2023) were already extracted; the fan-out
//   itself stayed in the route handler. Adding a probe required THREE synchronized
//   edits across two files: push into the positional array, bump the index-legend
//   comment, and add a named `ProbeInputs` field. The integer subscripts were a
//   shared secret between this fan-out and the pure seam.
//
//   After this extraction the enumeration + the integer-to-name mapping live in
//   ONE file. `collectProbeInputs(deps?)` is the single entry point; it returns a
//   named `ProbeInputs` record directly. The route handler shrinks to:
//   `collectProbeInputs` -> `parseProbes` -> `assessHealth` -> respond — it never
//   sees the positional array or an integer subscript again. Adding a new probe
//   is a one-file edit here (push a probe + a named-record field + the legend),
//   with the compiler enforcing the `ProbeInputs` shape at `assembleProbeInputs`.
//
// Testability (the #2089 leverage): `collectProbeInputs` takes injectable deps so
// the full 19-probe pipeline is exercisable without network/subprocess/Redis —
// the surface that previously had no test because it lived inside the route
// handler. The pure positional-to-named `assembleProbeInputs` is also exported
// for direct unit testing.
//
// This module deliberately lives at src/ top-level (NOT src/api/), mirroring the
// pure Health Assessment seam (src/health/diagnostics.ts) and the ServiceProbe
// Adapter Seam (src/health/probe.ts): the fan-out is a domain concern consumed by
// route code, importable by a non-route caller without coupling to src/api/.

import { getMetricsTrend } from "../metrics/trend.ts";
import { getAggregateStats } from "../metrics/aggregate.ts";
import { getStatus as getSchedulerStatus } from "../scheduler/heartbeat.ts";
import { getMemoryPatterns } from "../redis/agent-memory.ts";
import { redisInfo as getRedisInfo } from "../redis/utility.ts";

// Issue #3459: getWorkQueueLen / getBacklogCounts stubs removed. These always
// returned 0/empty after ADR-0031 retired the Redis backlog subsystem; the four
// rules that gated on queueDepth/blCounts could never fire. The fields have been
// removed from HealthSnapshot and ProbeInputs.
import { countReflectionKeys } from "../redis/reflections.ts";
// Issue #3270: the attribution ledger LLEN probe — a best-effort LLEN read that
// surfaces ledger-dark state to the deep-health rule without fetching all rows.
import { getLedgerLen } from "../redis/attribution-ledger.ts";
import { getEmergencyBrake } from "../redis/emergency-brake.ts";
import { targetServiceNameFor } from "../target-config.ts";
import { listActiveTargets } from "../target-registry.ts";
// Issue #2805: the live dark leading-outcome check. This is a direct
// never-throwing read (not a Promise.allSettled probe),
// so it runs in the fan-out I/O owner and is carried onto the snapshot via
// ProbeInputs.darkOutcomes — the deep-health dark-outcome rule then reads it from
// the snapshot, staying pure. `evaluateDarkOutcomes` is contractually never-throw.
import { evaluateDarkOutcomes } from "../scheduler/chores/wiring-liveness-outcomes.ts";
import { parseRedisInfoSnapshot } from "./diagnostics.ts";
// Issue #3230: the ProbeInputs named-record type comes from the zero-logic leaf.
// Issue #3393: the pure settled-record → ProbeInputs mapping (assembleProbeInputs)
// and its structural-vocabulary types (AsyncProbeKey / InlineProbeKey /
// SettledByKey) + the inline honest-none registry (INLINE_FALLBACKS) now live in
// that same leaf, co-located with the ProbeInputs type they populate. This
// fan-out is a pure I/O coordinator that IMPORTS the assembly and calls it after
// the async fan-out — it no longer owns the structural mapping.
import {
  assembleProbeInputs,
  INLINE_FALLBACKS,
  type ProbeInputs,
  type AsyncProbeKey,
  type InlineProbeKey,
  type SettledByKey,
} from "./types.ts";
import { readDisk, readMem, readServiceStatus, isProbeFailure } from "../host-probe/probe.ts";
import { logger } from "../logger.ts";

// ---- Wake-on-LAN recovery lives OUTSIDE the fan-out (issue #3626) ------------
//
// The embed-backend probe-failure WoL wake is recovery POLICY, not probe
// enumeration. It used to fire INSIDE the `serviceProbes` descriptor below, which
// left this enumeration module importing src/health/wol.ts and carrying an
// `embedWakeGate` through `CollectProbeDeps` — so a test of probe ordering had to
// stub the cross-request WakeGate budget, a concern that belongs to wol.ts. Issue
// #3626 makes this module a PURE enumerator: the `serviceProbes` descriptor now
// returns the RAW embed-backend probe result, and the ONE caller (GET /health/deep
// in src/api/health.ts) invokes the recovery step (`applyEmbedBackendRecovery`,
// src/health/wol.ts) EXPLICITLY after assembly — an explicit call, not a
// side-effect buried in the fan-out. The wake mechanism (packet build, WakeGate
// timing, sendMagicPacket) and its cross-request singleton (getWolGates(), #2570)
// already lived in wol.ts; #3626 only relocated the last invocation-site residue.

// ---- The unified probe registry — keyed, position-free (issue #3263/#3372) ----
//
// Issue #1771/#2089 moved the positional-to-named assembly here, but the
// probe-to-index mapping was still an INTEGER-SUBSCRIPT contract shared across
// three sites that had to stay in lock-step: the positional `Promise.allSettled`
// array literal, an inline integer-legend comment, and `assembleProbeInputs`'
// `settled[0]…[19]` reads. Adding a probe meant four synchronised edits; removing
// a retired probe meant renumbering every higher slot; a dead slot (the retired
// index-3 cycle probe) had to be held alive as an idle tombstone purely to avoid
// renumbering.
//
// Issue #3263 replaced the positional array with a NAMED registry: each async
// probe became a `{ key, run }` descriptor whose `key` is the `ProbeInputs` field
// it feeds. The integer subscript vanished — but the in-process reads
// (skillCatalog #2386, darkOutcomes #2805) were
// left OUTSIDE that registry: an `Exclude<...>` type carved them out of the async
// key set, `assembleProbeInputs` hardcoded them to `null` placeholders, and
// `collectProbeInputs` ran three bespoke try/catch blocks after the fan-out to
// merge their live values. So TWO mental models co-existed, and adding one of
// those reads still meant three synchronised edits (the Exclude carve-out, the
// null placeholder, the bespoke post-fan-out block).
//
// Issue #3372 UNIFIES both kinds behind ONE discriminated `ProbeDescriptor` union:
//   - `{ kind: "async", key, run }` — the settle-array probe (unchanged): its
//     `run` is fanned out through ONE `Promise.allSettled`; a rejected settle
//     coalesces the field to `null` (parseProbes then applies its own default).
//   - `{ kind: "inline", key, run, fallback }` — the direct in-process read: its
//     `run` (sync OR async — awaited uniformly via `Promise.resolve`) runs inside
//     a per-descriptor try/catch that yields `fallback` on error. `fallback` is
//     the SEMANTIC honest-none value (empty catalog / [] / retired-empty report),
//     NOT raw `null` — which is exactly why these reads could never be ordinary
//     async probes (a rejected async settle coalesces to `null`, losing the
//     meaningful default). The true common property of these reads is this
//     honest-none fallback, NOT "runs synchronously": only skillCatalog is truly
//     sync; darkOutcomes is awaited.
//
// `collectProbeInputs` builds ONE descriptor list, partitions by `kind`, fans out
// the async subset through `Promise.allSettled`, runs the inline subset with a
// per-descriptor try/catch, and folds both into the named `ProbeInputs` record via
// `assembleProbeInputs`. Adding a probe of EITHER kind is now one descriptor entry
// (+ its `ProbeInputs` field) — no `Exclude` list, no null placeholder, no bespoke
// post-fan-out block to keep in sync. The retired index-3 cycle probe stays absent.

// Issue #3393: `AsyncProbeKey` / `InlineProbeKey` (the structural key partition of
// `ProbeInputs`) now live in the type-vocabulary leaf (src/health/types.ts),
// alongside the `ProbeInputs` type they partition and the `assembleProbeInputs`
// mapping that consumes them — imported at the top of this file. The
// `ProbeDescriptor` union below is the fan-out's OWN I/O concern (it names the two
// execution paths this coordinator runs), so it stays here and references the
// imported key types.

/**
 * One entry in the unified probe registry (issue #3263/#3372) — a discriminated
 * union over the two execution paths. The `kind` discriminant lets
 * `collectProbeInputs` partition ONE descriptor array into the settle-array
 * fan-out (`async`) and the per-descriptor inline reads (`inline`), with the
 * compiler enforcing which path each descriptor takes:
 *
 *  - `async`  — `run` is fanned out through `Promise.allSettled`; a rejected
 *               settle coalesces the field to `null`.
 *  - `inline` — `run` (sync or async, awaited uniformly) runs inside a
 *               per-descriptor try/catch that yields `fallback` (the honest-none
 *               semantic default) on error — never `null`, never propagating, and
 *               never blocking the async fan-out.
 *
 * The inline arm is a mapped-type distribution over {@link InlineProbeKey} so
 * `run`/`fallback` are pinned to the SAME `ProbeInputs[K]` field type at each key —
 * the compiler enforces the field contract exactly as the async arm's assembly
 * does, so a renamed/dropped field is a build error here (the fan-out owner).
 *
 * Module-private (issue #3314): only `collectProbeInputs` below builds the
 * descriptor list — no external consumer references this shape, so it carries no
 * `export`.
 */
type ProbeDescriptor =
  | { kind: "async"; key: AsyncProbeKey; run: () => Promise<unknown> }
  | {
      [K in InlineProbeKey]: {
        kind: "inline";
        key: K;
        run: () => Promise<ProbeInputs[K]> | ProbeInputs[K];
        fallback: ProbeInputs[K];
      };
    }[InlineProbeKey];

// ---- The keyed settled record + inline fallbacks + assembleProbeInputs ------
//
// Issue #3393: the `SettledByKey` record type, the `INLINE_FALLBACKS` honest-none
// registry, and the pure `assembleProbeInputs` mapping all moved to the
// type-vocabulary leaf (src/health/types.ts), co-located with the `ProbeInputs`
// type they populate. They are imported at the top of this file; `collectProbeInputs`
// below zips the async settles into a `SettledByKey`, hands it to
// `assembleProbeInputs`, and overrides the inline seeds with the live reads.

// ---- collectProbeInputs — runs the named-registry fan-out and assembles ProbeInputs --
//
// The single entry point. Builds the named async-probe registry from the resolved
// deps, runs every descriptor's `run()` through one `Promise.allSettled` (so a
// slow/failing probe never blocks the others or the response), zips the results
// back to their keys, and folds that key→settled record to a named `ProbeInputs`
// record via `assembleProbeInputs`. No integer subscript appears anywhere (issue
// #3263) — the probe-to-field contract is keyed by name in the registry below.
//
// Every probe is an injectable dependency (defaulted to its real implementation)
// so the full pipeline is testable without standing up Redis/OpenViking/the host
// — the test surface that did not exist while the fan-out lived in the route
// handler. The `pingRedis` dep folds the eventBus `publisher.ping()` to a boolean
// the basic-health probe carries. (The `killFileExists` dep went with POST /kill
// and the `.kill` file — ADR-0024 §3, issue #4638.)
export interface CollectProbeDeps {
  /** Resolve the basic-health `redis` boolean (default: eventBus.publisher.ping). */
  pingRedis: () => Promise<boolean>;
  schedulerStatus?: typeof getSchedulerStatus;
  // Issue #3459: workQueueLen + backlogCounts removed (stubs always returned 0
  // after ADR-0031 retired the Redis backlog subsystem).
  metricsTrend?: typeof getMetricsTrend;
  aggregateStats?: typeof getAggregateStats;
  disk?: typeof readDisk;
  mem?: typeof readMem;
  serviceStatus?: typeof readServiceStatus;
  memoryPatterns?: typeof getMemoryPatterns;
  reflectionKeys?: typeof countReflectionKeys;
  /** Issue #3270: ledger LLEN probe (default: getLedgerLen). Best-effort — returns 0 on error. */
  attributionLedgerLen?: typeof getLedgerLen;
  emergencyBrake?: typeof getEmergencyBrake;
  redisInfoImpl?: typeof getRedisInfo;
  /**
   * Issue #2805: the live dark leading-outcome check (default: the real
   * evaluateDarkOutcomes). A never-throwing read — NOT a Promise.allSettled probe
   * — so the full fan-out pipeline (and the deep-health dark-outcome rule
   * downstream) is testable with an injected evaluation, no real outcomes.yaml or
   * metric files.
   */
  darkOutcomesEval?: typeof evaluateDarkOutcomes;
  /** Every active Target's web unit in registry order; empty when the registry names none or does not load. */
  targetWebUnits?: () => Array<{ id: string; unit: string }>;
  // Issue #3626: the embed-backend Wake-on-LAN gate (`embedWakeGate`) was removed
  // from this deps bag. The WoL recovery no longer fires inside the fan-out — it
  // is an explicit post-assembly step (applyEmbedBackendRecovery, src/health/wol.ts)
  // owned by the GET /health/deep caller, which owns the gate. The fan-out is a
  // pure enumerator: the 19-probe pipeline is now testable with ZERO WoL mocking.
}

/** The probed Target web units: one per active Target, registry order. Empty (every Target reads unknown) when the registry does not load. */
function activeTargetWebUnits(): Array<{ id: string; unit: string }> {
  const listed = listActiveTargets();
  if (listed.ok === false) {
    logger.warn({ code: listed.code, errors: listed.errors }, "[health] Target registry did not load; Target web services read unknown");
    return [];
  }
  return listed.targets.map((t) => ({ id: t.id, unit: targetServiceNameFor(t.id) }));
}

export async function collectProbeInputs(deps: CollectProbeDeps): Promise<ProbeInputs> {
  const {
    pingRedis,
    schedulerStatus = getSchedulerStatus,
    // Issue #3459: workQueueLen + backlogCounts removed.
    metricsTrend = getMetricsTrend,
    aggregateStats = getAggregateStats,
    disk = readDisk,
    mem = readMem,
    serviceStatus = readServiceStatus,
    memoryPatterns = getMemoryPatterns,
    reflectionKeys = countReflectionKeys,
    attributionLedgerLen = getLedgerLen,
    emergencyBrake = getEmergencyBrake,
    redisInfoImpl = getRedisInfo,
    darkOutcomesEval = evaluateDarkOutcomes,
    targetWebUnits = activeTargetWebUnits,
  } = deps;

  // Issue #3263/#3372: the unified probe registry — the SINGLE source of the
  // probe-to-field contract. Each descriptor's `key` is the ProbeInputs field it
  // feeds; `run` is its never-blocking closure. No integer subscript, no legend
  // comment, no retired-slot tombstone: adding a probe (of EITHER kind) is one
  // entry here (+ the ProbeInputs field), removing one is deleting one entry. The
  // former index-3 cycle probe (a permanently-idle tombstone kept alive only to
  // avoid renumbering) is simply ABSENT — the in-process cycle was removed in PR-3
  // (issue #383) and the handler hardcodes activeCycle=null.
  //
  // The `async` descriptors fan out through Promise.allSettled (a rejected settle
  // coalesces to null); the three `inline` descriptors are direct in-process reads
  // run through a per-descriptor try/catch that yields their honest-none `fallback`
  // on error (issue #3372 — see the ProbeDescriptor union above).
  const descriptors: ProbeDescriptor[] = [
    {
      kind: "async",
      key: "basicHealth",
      run: async () => {
        const redisOk = await pingRedis();
        // In-process cycle removed in PR-3 (issue #383); status is "idle" forever.
        return { status: "ok", redis: redisOk, cycle: "idle", uptime: process.uptime() };
      },
    },
    // The `serviceProbes` descriptor was removed with OpenViking: every service
    // it probed (vikingdb, openviking, embed-backend) was part of the OV stack,
    // so the descriptor had no remaining members. The dashboard service strip
    // keeps its own orchestrator/redis probes (src/health/strip-probes.ts).
    { kind: "async", key: "scheduler", run: () => schedulerStatus() },
    // Issue #3459: queueDepth + backlogCounts descriptors removed.
    { kind: "async", key: "metrics", run: async () => ({ trend: await metricsTrend(20), stats: await aggregateStats(20) }) },
    // Issue #939: host-info probes go through the Host-Probe Adapter, which owns
    // the argv + timeout + df/free parse and returns a typed never-throw result.
    // The fan-out coalesces a probe failure back to the same shape the old
    // `.catch()` sentinels produced (null disk/mem, "unknown" service-status) so
    // parseProbes' downstream contract is unchanged — the difference is the
    // failure mode is now a discriminated `code` we log, not a silent swallow.
    { kind: "async", key: "disk", run: () => disk().then(r => (isProbeFailure(r) ? null : r.data)) },
    { kind: "async", key: "mem", run: () => mem().then(r => (isProbeFailure(r) ? null : r.data)) },
    { kind: "async", key: "sysdOrchestrator", run: () => serviceStatus("hydra-orchestrator.service").then(r => (isProbeFailure(r) ? "unknown" : r.data)) },
    { kind: "async", key: "sysdWatchdog", run: () => serviceStatus("hydra-watchdog.timer").then(r => (isProbeFailure(r) ? "unknown" : r.data)) },
    { kind: "async", key: "sysdTargetWebByTarget", run: async () => {
      // One probe per active Target. A failed or throwing probe reads "unknown" for THAT Target only.
      const entries = await Promise.all(targetWebUnits().map(async ({ id, unit }) => {
        try {
          const r = await serviceStatus(unit);
          return [id, isProbeFailure(r) ? "unknown" : r.data] as const;
        } catch (err) {
          logger.warn({ err, targetId: id, unit }, "[health] Target web service probe threw; reads unknown");
          return [id, "unknown"] as const;
        }
      }));
      return Object.fromEntries(entries);
    } },
    {
      kind: "async",
      key: "patterns",
      run: async () => {
        const [p, e, s] = await Promise.all([memoryPatterns("planner"), memoryPatterns("executor"), memoryPatterns("skeptic")]);
        const cnt = (raw: string) => { try { return JSON.parse(raw).length; } catch { return 0; } };
        return { planner: cnt(p), executor: cnt(e), skeptic: cnt(s) };
      },
    },
    { kind: "async", key: "reflections", run: () => reflectionKeys() },
    // Issue #3270: ledger LLEN — surfaces "ledger remains empty" to the
    // deep-health attribution-ledger-dark rule. Best-effort: getLedgerLen already
    // returns 0 on any Redis error (never throws), so a rejected settle here is
    // an extra defensive layer only.
    { kind: "async", key: "attributionLedgerCount", run: () => attributionLedgerLen() },
    {
      kind: "async",
      // I/O only — the raw INFO regex parse lives in the pure
      // parseRedisInfoSnapshot in diagnostics.ts (issue #1856).
      key: "redisInfo",
      run: async () => {
        try {
          const [info, clients, server] = await Promise.all([redisInfoImpl("memory"), redisInfoImpl("clients"), redisInfoImpl("server")]);
          return parseRedisInfoSnapshot(info, clients, server);
        } catch { return null; }
      },
    },
    { kind: "async", key: "emergencyBrake", run: () => emergencyBrake() /* issue #744 */ },
    // Issue #1440's persisted OV search-quality trend (24h hour-buckets) and
    // per-day knowledge-context availability (7d) descriptors were removed with
    // OpenViking — both read rollups written only by the retired OV search path.
    // Issue #3544: the Tailnet Ollama VLM-host liveness probe (`ollamaVlm`, #2278)
    // + its VLM-host Wake-on-LAN wire-up (#2335) were retired at the VLM cutover —
    // OpenViking's VLM backend moved off the gaming-PC Ollama host onto the in-repo
    // claude-cli shim (#3542), so a direct reachability probe of that host measured
    // nothing OpenViking depends on. The embed-backend probe (in `serviceProbes`
    // above) and its embed WoL wake are unaffected.
    // ---- The inline in-process reads (issue #3372) --------------------------
    //
    // Not async settle-array probes — direct in-process reads whose failure mode
    // is a SEMANTIC honest-none `fallback` (empty catalog / [] / retired-empty),
    // not raw null. Each `run` runs inside a per-descriptor try/catch below that
    // yields `fallback` on error, never propagating and never blocking the async
    // fan-out. Before #3372 these lived OUTSIDE the registry (an Exclude carve-out
    // + null placeholders in assembleProbeInputs + three bespoke post-fan-out
    // try/catch blocks); now they are ordinary registry entries of `kind:"inline"`.
    // Issue #2386's in-process OV skill-catalog descriptor was removed with
    // OpenViking — the catalog it read was the OV resource registration state.
    {
      // Issue #2805: the dark leading-outcome verdicts — a never-throwing chore
      // read (async) that plucks `.outcomeVerdicts` (the dark verdicts with
      // producerHint + query the rule surfaces). `fallback` is [] → the
      // dark-outcome rule no-ops (honest-none), so a check hiccup never breaks
      // /health/deep.
      kind: "inline",
      key: "darkOutcomes",
      run: async () => (await darkOutcomesEval({})).outcomeVerdicts,
      fallback: INLINE_FALLBACKS.darkOutcomes,
    },
  ];

  // Partition the unified registry by `kind` (issue #3372). The `async` subset
  // fans out through ONE Promise.allSettled (so a slow/failing probe never blocks
  // the others); the `inline` subset runs directly through a per-descriptor
  // try/catch that yields the honest-none `fallback` on error. Both merge into the
  // named ProbeInputs record — assembleProbeInputs maps the async keys, the inline
  // results override their honest-none seeds.
  const asyncDescriptors = descriptors.filter(
    (d): d is Extract<ProbeDescriptor, { kind: "async" }> => d.kind === "async",
  );
  const inlineDescriptors = descriptors.filter(
    (d): d is Extract<ProbeDescriptor, { kind: "inline" }> => d.kind === "inline",
  );

  // Run the async subset through ONE Promise.allSettled, then zip the positional
  // results back to their keys. The integer index is a private detail of this zip
  // — it never escapes into the probe-to-field contract, which is keyed by name.
  const results = await Promise.allSettled(asyncDescriptors.map(d => d.run()));
  const settled: SettledByKey = {};
  for (let i = 0; i < asyncDescriptors.length; i++) {
    settled[asyncDescriptors[i].key] = results[i];
  }

  // Run each inline read directly. `Promise.resolve(run())` awaits a sync OR async
  // `run` uniformly; a throw/rejection folds to the descriptor's honest-none
  // `fallback` (never null, never propagating). This replaces the former three
  // bespoke post-fan-out try/catch blocks with one uniform loop.
  const inline: Partial<{ [K in InlineProbeKey]: ProbeInputs[K] }> = {};
  for (const d of inlineDescriptors) {
    try {
      // The union-distributed run/fallback are `ProbeInputs[K]` for this key, but
      // the loop erases K to the InlineProbeKey union — the assignment through the
      // Partial record is sound because the descriptor's own key binds run→fallback.
      (inline as any)[d.key] = await Promise.resolve(d.run());
    } catch (err: any) {
      (inline as any)[d.key] = d.fallback;
      logger.error(
        { probeKey: d.key, err },
        "[health/fan-out] inline probe failed (folding to honest-none fallback)",
      );
    }
  }

  return {
    ...assembleProbeInputs(settled),
    ...inline,
  };
}

// ---- Now-page strip probe enumeration ---------------------------------------
//
// Issue #3482: the strip-probe enumeration (STRIP_PROBE_DESCRIPTORS,
// StripProbeDescriptor, StripProbeDeps, and the serviceProbeToOutcome adapter)
// moved to its own focused leaf, src/health/strip-probes.ts. The fan-out is the
// deep-health probe owner; the strip enumeration is the user-facing external-
// service liveness subset that service-strip.ts renders. Co-locating them here
// coupled service-strip's load path to the fan-out's heavy import closure (Redis
// adapters, WoL gates, reflection/ledger readers) even though the strip needs
// none of it. The enumeration now lives in a pure leaf that imports downward
// only (src/health/probe.ts); the strip imports from there (or via ../health).
// The #2597 invariant — ONE owner of which services appear on the strip, in what
// order — is preserved; the owner is just the named leaf now.
