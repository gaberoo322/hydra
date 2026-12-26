/**
 * Target Outcomes loader (issue #241, ADR-0004 work-order step 1).
 *
 * Declares the structured contract between the target vision (prose) and
 * the orchestrator's behavior (code). Reads `.hydra/direction/outcomes.yaml`,
 * validates schema, and exposes a typed value-fetch adapter for the `file`
 * source.
 *
 * Source seam (issue #933): `OutcomeSource` is `file` only — the one adapter
 * that is actually implemented. The earlier `prometheus | api | sql` arms were
 * stubs that logged and returned `null`; per LANGUAGE.md ("one adapter means a
 * hypothetical seam, two means a real one") a four-way union that only one arm
 * honours is a false promise to callers. They re-open as real arms the day a
 * SECOND source is implemented — see the FUTURE SOURCES note above
 * `getOutcomeValue`.
 *
 * Foundational dependency for #243/#244 (Tier-2 outcome holdback). (#242
 * stuckness detector retired in ADR-0010.) Per CLAUDE.md conventions:
 *   - Never throws. All error paths return structured `{ ok: false, errors }`.
 *   - All errors logged with `[outcomes]` prefix.
 *   - Zero new dependencies — uses node:fs + a hand-rolled YAML subset parser
 *     (extracted to `src/outcomes-yaml.ts`, #933) covering only the schema this
 *     file documents (per CLAUDE.md operator-approved-deps rule).
 */

import { readFile, stat } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import { logger } from "./logger.ts";
import { resolveDirectionPath } from "./target/direction.ts";
import { parseOutcomesYaml, type YamlScalar } from "./outcomes-yaml.ts";
import type {
  OutcomeKind,
  OutcomeDirection,
  OutcomeSource,
  OutcomeHoldbackMode,
  Outcome,
  OutcomeReading,
  LoadOutcomesResult,
} from "./outcomes-types.ts";

const HYDRA_ROOT = process.env.HYDRA_ROOT || resolve(process.env.HOME || "", "hydra");

// ---------------------------------------------------------------------------
// Types
//
// The pure domain vocabulary (`Outcome`, `OutcomeKind`, `OutcomeDirection`,
// `OutcomeSource`, `OutcomeReading`, `LoadOutcomesResult`) lives in the zero-I/O
// leaf `src/outcomes-types.ts` (#3086), following the `outcomes-yaml.ts`
// precedent (#933). They are re-exported here so every existing importer of
// `./outcomes.ts` keeps its import specifier unchanged (back-compat); this
// module owns only the I/O coordinators (`loadOutcomes`, `getOutcomeValue`) and
// the outcome-specific schema validation that runs over the YAML parser's
// records. A caller that needs only the type vocabulary imports the leaf
// directly for a zero-I/O import.
// ---------------------------------------------------------------------------

export type {
  OutcomeDirection,
  Outcome,
  OutcomeReading,
  LoadOutcomesResult,
};

// ---------------------------------------------------------------------------
// Schema validation
//
// The raw text → records parse lives in `src/outcomes-yaml.ts` (#933). This
// section owns the outcome-SPECIFIC rules (required fields, enums, ranges) and
// runs over the parser's `value.outcomes` records.
// ---------------------------------------------------------------------------

const VALID_KINDS: OutcomeKind[] = ["leading", "terminal"];
const VALID_DIRECTIONS: OutcomeDirection[] = ["up", "down"];
// Only `file` is a real source today (#933). A non-`file` `source:` is now a
// schema violation rather than a stub that silently reads as no-data.
const VALID_SOURCES: OutcomeSource[] = ["file"];
// Per-outcome holdback opt-out (issue #4413). Optional in YAML; the default
// `include` is applied HERE and nowhere else (the record carries it as a
// required field, like `noise_epsilon`).
const VALID_HOLDBACK_MODES: OutcomeHoldbackMode[] = ["include", "exclude"];

function validateOutcome(
  raw: Record<string, YamlScalar>,
  index: number,
): { ok: true; outcome: Outcome } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const ctx = `outcome[${index}]${raw.name ? ` (${raw.name})` : ""}`;

  function requireString(field: string): string | null {
    const v = raw[field];
    if (typeof v !== "string" || v === "") {
      errors.push(`${ctx}: field '${field}' is required and must be a non-empty string`);
      return null;
    }
    return v;
  }

  function requireEnum<T extends string>(field: string, allowed: readonly T[]): T | null {
    const v = raw[field];
    if (typeof v !== "string" || !allowed.includes(v as T)) {
      errors.push(`${ctx}: field '${field}' must be one of [${allowed.join(", ")}], got '${v}'`);
      return null;
    }
    return v as T;
  }

  function requireNumber(field: string): number | null {
    const v = raw[field];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      errors.push(`${ctx}: field '${field}' is required and must be a finite number`);
      return null;
    }
    return v;
  }

  const name = requireString("name");
  const kind = requireEnum("kind", VALID_KINDS);
  const direction = requireEnum("direction", VALID_DIRECTIONS);
  const source = requireEnum("source", VALID_SOURCES);
  const query = requireString("query");
  const baseline = requireNumber("baseline");
  const target = requireNumber("target");

  // noise_epsilon defaults to 0 if omitted.
  let noiseEpsilon = 0;
  if (raw.noise_epsilon !== undefined) {
    if (typeof raw.noise_epsilon !== "number" || !Number.isFinite(raw.noise_epsilon)) {
      errors.push(`${ctx}: field 'noise_epsilon' must be a finite number when provided`);
    } else {
      noiseEpsilon = raw.noise_epsilon;
    }
  }

  // holdback is optional (issue #4413); defaults to `include` when omitted.
  // Any PRESENT value must be exactly one of the enum strings — the parser
  // hands `true`/`false` through as booleans and a bare `holdback:` as `""`,
  // and both fall through this check to the same "must be one of" error as an
  // unknown string, so a typo can never silently read as "include".
  let holdback: OutcomeHoldbackMode = "include";
  if (raw.holdback !== undefined) {
    const h = requireEnum("holdback", VALID_HOLDBACK_MODES);
    if (h !== null) holdback = h;
  }

  // attribution_window_ms is optional (issue #2632). When present it must be a
  // finite POSITIVE number of milliseconds; omitted ⇒ left undefined so the
  // recorder applies its conservative long default.
  let attributionWindowMs: number | undefined;
  if (raw.attribution_window_ms !== undefined) {
    if (
      typeof raw.attribution_window_ms !== "number" ||
      !Number.isFinite(raw.attribution_window_ms) ||
      raw.attribution_window_ms <= 0
    ) {
      errors.push(
        `${ctx}: field 'attribution_window_ms' must be a finite positive number of milliseconds when provided`,
      );
    } else {
      attributionWindowMs = raw.attribution_window_ms;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  if (
    name === null ||
    kind === null ||
    direction === null ||
    source === null ||
    query === null ||
    baseline === null ||
    target === null
  ) {
    // Defensive — should be unreachable because errors would be non-empty.
    return { ok: false, errors: [`${ctx}: schema violation (unknown reason)`] };
  }

  const outcome: Outcome = {
    name,
    kind,
    direction,
    source,
    query,
    baseline,
    target,
    noise_epsilon: noiseEpsilon,
    holdback,
  };
  if (attributionWindowMs !== undefined) {
    outcome.attribution_window_ms = attributionWindowMs;
  }
  return { ok: true, outcome };
}

// ---------------------------------------------------------------------------
// Public loader
// ---------------------------------------------------------------------------

/**
 * Load and validate the Target Outcomes (`outcomes.yaml`).
 *
 * With no `filePath`, reads `<active Target workspace>/.hydra/direction/outcomes.yaml`
 * fresh on every call, resolved through the Target Registry (ADR-0048 D2); there
 * is no fallback to `config/direction/`. An explicit `filePath` is the
 * fixture/test seam.
 *
 * Never throws. Returns:
 *   - `{ ok: true, outcomes }` on success
 *   - `{ ok: false, errors }` on parse or schema violations, an unresolvable
 *     Target, or (default path only) a missing `outcomes.yaml` in a resolved
 *     Target — Target Outcomes are mandatory for an active Target, so that is
 *     never a silent empty set
 *
 * An explicit `filePath` that does not exist is `{ ok: true, outcomes: [] }`.
 *
 * `targetId` (ignored when `filePath` is given) names the Target whose
 * `outcomes.yaml` is read, instead of the single active Target; the mandatory-file
 * rule applies to it the same way.
 */
export async function loadOutcomes(filePath?: string, targetId?: string): Promise<LoadOutcomesResult> {
  let resolvedPath = filePath;
  if (resolvedPath === undefined) {
    const dir = resolveDirectionPath("outcomes.yaml", targetId);
    if (dir.ok === false) {
      const errors = dir.errors.map((e) => `[outcomes] target unresolvable (${dir.code}): ${e}`);
      logger.error({ code: dir.code, errors: dir.errors }, "[outcomes] target unresolvable");
      return { ok: false, errors };
    }
    resolvedPath = dir.path;
  }
  let raw: string;
  try {
    raw = await readFile(resolvedPath, "utf-8");
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      if (filePath === undefined) {
        const msg = `[outcomes] direction-outcomes-missing: ${resolvedPath} does not exist`;
        logger.error(msg);
        return { ok: false, errors: [msg] };
      }
      return { ok: true, outcomes: [] };
    }
    const msg = `[outcomes] failed to read ${resolvedPath}: ${err?.message || String(err)}`;
    logger.error(msg);
    return { ok: false, errors: [msg] };
  }

  const parsed = parseOutcomesYaml(raw);
  const errors: string[] = [...parsed.errors];

  const items = parsed.value.outcomes || [];
  const outcomes: Outcome[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const v = validateOutcome(items[i], i);
    if (v.ok === false) {
      errors.push(...(v as { ok: false; errors: string[] }).errors);
      continue;
    }
    const outcome = (v as { ok: true; outcome: Outcome }).outcome;
    if (seenNames.has(outcome.name)) {
      errors.push(`outcome[${i}] (${outcome.name}): duplicate 'name' — outcomes must be unique`);
      continue;
    }
    seenNames.add(outcome.name);
    outcomes.push(outcome);
  }

  if (errors.length > 0) {
    for (const e of errors) console.error(`[outcomes] ${e}`);
    return { ok: false, errors };
  }

  return { ok: true, outcomes };
}

// ---------------------------------------------------------------------------
// Source adapters
//
// FUTURE SOURCES (#933): only `file` is implemented. `prometheus`, `api`, and
// `sql` were live-looking stubs that logged + returned null; they were removed
// because a single real adapter is a HYPOTHETICAL seam, not a real one
// (LANGUAGE.md). When a SECOND source genuinely lands:
//   1. widen `OutcomeSource` to the new union member,
//   2. add its `case` arm + a real adapter below,
//   3. add it back to `VALID_SOURCES`,
//   4. update the `source` field doc in `.hydra/direction/outcomes.yaml`.
// That second adapter is the "two adapters means a real seam" trigger that
// re-opens the dispatch switch for a genuine reason.
// ---------------------------------------------------------------------------

/**
 * Resolve an outcome's `query` for the `file` source.
 * Relative paths are resolved against HYDRA_ROOT to keep the schema portable.
 */
function resolveFilePath(query: string): string {
  return isAbsolute(query) ? query : resolve(HYDRA_ROOT, query);
}

async function readFileAdapter(query: string): Promise<OutcomeReading | null> {
  const path = resolveFilePath(query);
  try {
    const raw = await readFile(path, "utf-8");
    const value = Number(raw.trim());
    if (!Number.isFinite(value)) {
      console.error(`[outcomes] file adapter: ${path} did not parse as a finite number (got "${raw.trim().slice(0, 60)}")`);
      return null;
    }
    let ts: string;
    try {
      const s = await stat(path);
      ts = s.mtime.toISOString();
    } catch {
      /* intentional: mtime stat failed but readFile succeeded — fall back
         to wall clock; the value itself is the load-bearing field, ts is
         informational. */
      ts = new Date().toISOString();
    }
    return { value, ts };
  } catch (err: any) {
    if (err && err.code === "ENOENT") {
      /* intentional: a missing metric file is no-data, NOT an error. The file
         is created lazily by its publisher (a producer that has not yet
         produced its first observation — see #2448), so on cold start it is
         legitimately absent every tick. Mirror the ENOENT-is-no-data handling
         in `loadOutcomes` above: return null quietly instead of logging ENOENT
         spam. Downstream treats null as no-data. */
      return null;
    }
    console.error(`[outcomes] file adapter: failed to read ${path}: ${err?.message || String(err)}`);
    return null;
  }
}

/**
 * Read the current value of an outcome from its declared source.
 *
 * Returns `null` when the source is unreachable / not yet adapted — never
 * throws. Downstream consumers treat null as no-data (does NOT count as a
 * regression).
 */
export async function getOutcomeValue(outcome: Outcome): Promise<OutcomeReading | null> {
  try {
    switch (outcome.source) {
      case "file":
        return await readFileAdapter(outcome.query);
      default:
        // Unreachable: schema validation rejects any non-`file` source today
        // (#933). Kept as a fail-loud guard for the day a second source lands.
        console.error(`[outcomes] unknown source '${(outcome as Outcome).source}' for outcome '${outcome.name}'`);
        return null;
    }
  } catch (err: any) {
    /* intentional: adapters already log; this is the safety net so a buggy
       adapter can never crash the cycle. */
    console.error(`[outcomes] adapter for '${outcome.name}' threw: ${err?.message || String(err)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Outcome Holdback regression policy (issue #786, ADR-0004 step 4) was extracted
// from this loader into the sibling `src/outcome-regression.ts` Module.
// `snapshotLeadingOutcomesChecked`, `detectRegressions`, `isOutcomeRegressed`,
// `decideHoldback`, and the `LeadingOutcomeSample` / `OutcomeRegression` types
// now live there, imported by the sole production caller `src/holdback.ts`. They
// read leading outcomes back through THIS loader (`loadOutcomes` +
// `getOutcomeValue`), so the producer still goes through the same seam every
// other consumer uses — it just no longer shares a file with the YAML parser and
// source-adapter machinery.
// ---------------------------------------------------------------------------
