/**
 * src/cost/token-math.ts — the pure math leaf of the **Cost** Module.
 *
 * Extracted out of `usage-tracker.ts` (issue #1909) so the model-family table,
 * the JSONL-line parser, the quota-weight / cache-hit formulas, and the
 * weekly-reset / session-limit time math live in a focused leaf named after
 * the concept — not buried in the JSONL-scan + snapshot-assembly code. Same axis the env-reader leaf `config.ts` (#1896) and the eligibility
 * fold `eligibility.ts` (#1377) split along.
 *
 * PURE: no IO (no readFile/stat), no Redis, no `process.env` reads, no
 * `Date.now()` — every time/env input enters as a function argument. The
 * import direction is strictly one-way: this leaf imports NOTHING from
 * `src/cost/` (L1; consumers are in the layer table in `src/cost/CONTEXT.md`). The barrel
 * `src/cost/index.ts` re-exports these symbols at the SAME names, so no
 * external import line changes.
 *
 * Functions moved here are VERBATIM relocations (same body, signature,
 * doc-comment) of the seven pure functions that previously lived in
 * `usage-tracker.ts`: behaviour is byte-for-byte unchanged.
 */

// ---------------------------------------------------------------------------
// Time constant — local to this leaf so `projectResetWindow` stays self-
// contained and the import direction stays one-way (no import back into the
// scan-pipeline module). `usage-tracker.ts` keeps its own scan-window
// constants (`WINDOW_5H_MS`, `WINDOW_24H_MS`, `WINDOW_7D_MS`, …) for the
// rolling-window scan; this is the only one the reset-window math needs.
// ---------------------------------------------------------------------------
const MS_PER_DAY = 86_400_000;
const WINDOW_7D_MS = 7 * MS_PER_DAY;

// ---------------------------------------------------------------------------
// Types — the directly-dependent shapes of the pure math (issue #1909)
// ---------------------------------------------------------------------------

export interface TokenBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
}

/**
 * Per-token-category weights for the {@link weightedTokens} fold (issue #3825).
 * Each of the four billed categories carries its OWN multiplier — relative to
 * one fresh input token on the same model, Anthropic's list prices put cache
 * reads at ~0.1x, cache writes (cacheCreation) at ~1.25x (5-minute TTL) / 2.0x
 * (1-hour TTL), output at ~5.0x, and fresh input at 1.0x. The pre-#3825 fold
 * hardcoded input/output/cacheCreation at 1.0 and exposed only `cacheRead`, so
 * every ranking surface ranked consumers by raw cache-read volume (85% of
 * volume, ~25% of cost) — the inversion this type exists to fix. The list-price
 * DEFAULTS live in the env-reader leaf `./config.ts`
 * (`DEFAULT_BURN_WEIGHT_*`); this pure leaf holds only the SHAPE so the math
 * stays unit-testable without a `process.env` read.
 */
export interface CategoryWeights {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/**
 * Model families recognised by the per-model rollup. `unknown` is the
 * catch-all for any model string that doesn't match a known prefix
 * (synthetic messages, future model names, GPT carry-overs). Its
 * Quota-Weight contribution uses an implicit weight of 1.0 — there is
 * deliberately no `HYDRA_QUOTA_WEIGHT_UNKNOWN` env var because the
 * CONTEXT.md Quota-Weight formula is opus/sonnet/haiku only; an unknown
 * bucket above zero signals the family table needs a new prefix, which the
 * once-per-scan `logger.warn` surfaces.
 */
export type ModelFamily = "opus" | "sonnet" | "haiku" | "unknown";

/**
 * The canonical ordered family list the per-family rollups + Quota-Weight folds
 * iterate. Relocated DOWN into this pure leaf (issue #2279) from
 * `usage-tracker.ts` so both `usage-tracker.ts` (the I/O coordinator) and the
 * extracted `snapshot-assembly.ts` leaf import it one-way from here — the same
 * downward-only import direction this leaf already enforces. `transcript-scan.ts`
 * keeps its own private copy for the scan-side rollup; this is the canonical
 * copy the snapshot-assembly math shares.
 */
export const MODEL_FAMILIES: readonly ModelFamily[] = ["opus", "sonnet", "haiku", "unknown"];

/**
 * Quota-Weight for a family. opus/sonnet/haiku from env-derived weights; unknown
 * is the implicit 1.0 (the CONTEXT.md Quota-Weight formula is three-family —
 * there is deliberately no `HYDRA_QUOTA_WEIGHT_UNKNOWN`). Relocated DOWN into
 * this pure leaf (issue #2279) so the snapshot-assembly fold can import it
 * one-way without a back-import into the coordinator. Pure + total: the weights
 * object is passed in, no env read here.
 */
export function familyWeight(
  family: ModelFamily,
  weights: { opus: number; sonnet: number; haiku: number },
): number {
  switch (family) {
    case "opus":
      return weights.opus;
    case "sonnet":
      return weights.sonnet;
    case "haiku":
      return weights.haiku;
    case "unknown":
      // Implicit 1.0 — no HYDRA_QUOTA_WEIGHT_UNKNOWN env var exists; the
      // formula is three-family. Drift here is surfaced by the
      // once-per-scan logger.warn, not absorbed by a tunable.
      return 1;
  }
}

export interface ResetWindow {
  /**
   * Epoch-ms of the most recent anchor + 7d*k that is <= now — the start of
   * the current fixed weekly window.
   */
  currentMs: number;
  /** Epoch-ms of the next reset boundary (currentMs + 7d). */
  nextMs: number;
}

export interface ParsedUsageLine {
  tsMs: number;
  /**
   * `message.id` when present, else null. Claude Code writes one JSONL line per
   * content block of an assistant message, each repeating the full `usage`
   * block, so folds de-duplicate on this id (issue #5141).
   */
  messageId: string | null;
  tokens: TokenBreakdown;
  /**
   * Raw `message.model` string verbatim (or "" when absent). The scan loop
   * runs it through `modelToFamily()` to bucket `byModel`; surfacing the raw
   * string keeps the parser pure and lets tests pin classification
   * independently. (issue #691)
   */
  model: string;
}

// ---------------------------------------------------------------------------
// Pure math functions (issue #1909) — moved verbatim from usage-tracker.ts
// ---------------------------------------------------------------------------

/**
 * Project a single seeded **Weekly Reset Anchor** forward (and backward) in
 * 7-day multiples to find the fixed window containing `nowMs`.
 *
 * Returns the most recent boundary `anchorMs + 7d*k <= nowMs` (`currentMs`)
 * and the next one (`nextMs = currentMs + 7d`). Works for anchors in the
 * past OR the future (`k` may be negative). Pure + total: no I/O, no env
 * reads, deterministic in its two args — so it's the unit-testable core of
 * the Anchor math.
 */
export function projectResetWindow(anchorMs: number, nowMs: number): ResetWindow {
  const k = Math.floor((nowMs - anchorMs) / WINDOW_7D_MS);
  const currentMs = anchorMs + k * WINDOW_7D_MS;
  return { currentMs, nextMs: currentMs + WINDOW_7D_MS };
}

/**
 * Classify a model string into a Quota-Weight family by prefix.
 *
 * Pure prefix matcher: `claude-opus*`/`claude-fable*` → opus,
 * `claude-sonnet*` → sonnet, `claude-haiku*` → haiku, anything else →
 * unknown. The `opus` family is the frontier-tier bucket: Fable 5 replaced
 * Opus as the dispatched frontier model (2026-06-10) and burns at the same
 * HYDRA_QUOTA_WEIGHT_OPUS weight — without this mapping every frontier token
 * would fall into `unknown` (uncalibrated weight 1.0). This is intentionally
 * a NEW classifier and NOT `modelToTier` from `attribution.ts` — that
 * function returns legacy tier labels (frontier/codex/mini) keyed on GPT
 * model names and would bucket every real `claude-opus-4-7` string into
 * `unknown`. The no-duplication intent is honoured by keeping this the ONE
 * canonical family classifier. (issue #691)
 */
export function modelToFamily(model: string | null | undefined): ModelFamily {
  const l = String(model ?? "").toLowerCase();
  if (l.startsWith("claude-opus")) return "opus";
  if (l.startsWith("claude-fable")) return "opus";
  if (l.startsWith("claude-sonnet")) return "sonnet";
  if (l.startsWith("claude-haiku")) return "haiku";
  return "unknown";
}

/**
 * DEFAULT model-name prefixes served by a NON-Anthropic provider on a SEPARATE
 * quota (issue #3769). Today: `glm-*`, served by z.ai for the GLM dev-drainer
 * worker lane (ADR-0032). The transcript scan (the I/O shell) passes the
 * prefixes DERIVED from the configured worker providers instead
 * (`foreignPrefixesFor`, issue #4841); this default is what a caller that was
 * handed no list sees, and equals the derived set for the committed config.
 *
 * Prefix-matched and lower-cased, mirroring {@link modelToFamily}. Add a prefix
 * here when a new provider lane is introduced — the cost of forgetting is not a
 * cosmetic miscount, it is the quota inversion described on
 * {@link isForeignProviderModel}.
 */
const DEFAULT_FOREIGN_PROVIDER_MODEL_PREFIXES: readonly string[] = Object.freeze(["glm-"]);

/**
 * Is this model billed to a provider OTHER than the Anthropic subscription?
 *
 * Load-bearing, not cosmetic. The usage tracker exists to measure ONE quota —
 * the Anthropic subscription that `percentLast7d` gates on. A GLM run costs
 * z.ai's quota and zero Anthropic quota, so folding its tokens into the same
 * totals produces a **quota inversion**: the GLM drainer lane (ADR-0032) exists
 * to move authoring load OFF Anthropic, yet every run would RAISE
 * `percentLast7d` and make the pace gate throttle Opus harder — the relief
 * mechanism feeding the brake it was built to release. Measured 2026-07-27: two
 * GLM authoring runs moved the `unknown` bucket 73k → 27.4M and `percentLast7d`
 * 94% → 95%, against a 90% hard-stop cap.
 *
 * Note this is deliberately NOT a {@link ModelFamily} value. A family is a
 * Quota-Weight bucket WITHIN the Anthropic meter; a foreign model is not on
 * that meter at all, so representing it as a fourth family would put it back
 * into every fold that sums `MODEL_FAMILIES`. The distinction is provider, one
 * level above family.
 *
 * Pure + total.
 */
export function isForeignProviderModel(
  model: string | null | undefined,
  prefixes: readonly string[] = DEFAULT_FOREIGN_PROVIDER_MODEL_PREFIXES,
): boolean {
  const l = String(model ?? "").toLowerCase();
  return prefixes.some((p) => l.startsWith(p));
}

/**
 * The per-token-category weighted token count for one accumulator (issue #3825,
 * generalising #873): `w_input*input + w_output*output + w_cacheCreation*
 * cacheCreation + w_cacheRead*cacheRead`. This is the quota-burn UNIT. ALL FOUR
 * categories carry their own weight (a {@link CategoryWeights}); the pre-#3825
 * form hardcoded input/output/cacheCreation at 1.0 and exposed only a single
 * cache-read knob, which made the fold an identity under the default
 * configuration and ranked every consumer by raw cache-read volume (the single
 * cheapest category). The list-price defaults (cache read 0.1x, cache write
 * 1.25x, output 5.0x, input 1.0x) live in `./config.ts` so they recalibrate
 * without a deploy; callers pass whichever {@link CategoryWeights} their axis
 * needs (the ranked report uses the full list-price set; the live estimate fold
 * passes cache-read-only weights to preserve its byte-identical behaviour).
 *
 * At the all-1.0 weights this reduces exactly to `b.total` — the identity the
 * legacy single-axis knob expressed — so a caller that wants the pre-#3825
 * behaviour passes `{input:1, output:1, cacheRead:1, cacheCreation:1}`. Pure +
 * total — the unit-testable core of the weighted-burn math.
 */
export function weightedTokens(b: TokenBreakdown, w: CategoryWeights): number {
  return w.input * b.input + w.output * b.output + w.cacheCreation * b.cacheCreation + w.cacheRead * b.cacheRead;
}

/**
 * Parse one JSONL line. Three outcomes:
 *   - `null`     — malformed JSON; caller counts as parseError.
 *   - `"skip"`   — valid JSON but no usage block, no timestamp, or zero
 *                  tokens. The common case: most lines are user messages,
 *                  snapshots, tool results, etc.
 *   - object     — contributes to the rolling windows.
 *
 * Exported so tests can pin the parsing rules without round-tripping
 * through the filesystem.
 */
export function parseUsageLine(line: string): ParsedUsageLine | "skip" | null {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    /* intentional: non-JSON transcript line → null per the documented contract above */
    return null;
  }
  const ts = obj?.timestamp;
  if (typeof ts !== "string") return "skip";
  const tsMs = Date.parse(ts);
  if (!Number.isFinite(tsMs)) return "skip";

  const usage = obj?.message?.usage;
  if (!usage || typeof usage !== "object") return "skip";

  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheCreation = Number(usage.cache_creation_input_tokens) || 0;
  const total = input + output + cacheRead + cacheCreation;
  if (total === 0) return "skip";

  const model = typeof obj?.message?.model === "string" ? obj.message.model : "";

  const rawId = obj?.message?.id;
  const messageId = typeof rawId === "string" && rawId !== "" ? rawId : null;

  return {
    tsMs,
    messageId,
    tokens: { input, output, cacheRead, cacheCreation, total },
    model,
  };
}

/**
 * Extract an observed weekly/rate-limit RESET instant (epoch-ms) from one
 * JSONL line, or `null` when the line carries no reset signal.
 *
 * Claude Code has no documented schema for this, so we probe the field names
 * an Anthropic rate-limit payload realistically surfaces, in priority order:
 *
 *   1. `obj.message.usage.resets_at` / `reset_at` — usage block reset hint.
 *   2. `obj.message.rate_limit.resets_at` / a `rate_limit_*` error block.
 *   3. A top-level `obj.resetsAt` / `obj.reset_at` / `obj.usageLimitResetTime`
 *      that some harness builds attach to a limit-notice line.
 *
 * Each candidate is accepted only if it parses to a finite instant (ISO-8601
 * string OR epoch-seconds/ms number). This is intentionally permissive on
 * shape and strict on parse: an unrecognised line is simply `null`, never a
 * throw, so the scan never breaks on transcript-format drift. Exported so the
 * auto-correct rule is unit-testable without the filesystem. (issue #856)
 */
export function parseObservedResetMs(line: string): number | null {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    /* intentional: non-JSON transcript line → null; the scan must never throw on format drift */
    return null;
  }
  const candidates: unknown[] = [
    obj?.message?.usage?.resets_at,
    obj?.message?.usage?.reset_at,
    obj?.message?.rate_limit?.resets_at,
    obj?.message?.rate_limit?.reset_at,
    obj?.message?.error?.rate_limit?.resets_at,
    obj?.rate_limit?.resets_at,
    obj?.resetsAt,
    obj?.reset_at,
    obj?.usageLimitResetTime,
  ];
  for (const c of candidates) {
    const ms = coerceInstantMs(c);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * Coerce a candidate reset value to epoch-ms. Accepts an ISO-8601 string or a
 * numeric epoch (seconds if < 1e12, else milliseconds). Returns null on
 * anything non-finite or non-positive. Pure helper for {@link parseObservedResetMs}.
 */
function coerceInstantMs(value: unknown): number | null {
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Heuristic: a 2026 epoch in seconds is ~1.7e9; in ms it is ~1.7e12.
    return value < 1e12 ? value * 1000 : value;
  }
  return null;
}

/**
 * The Claude Code CLI's session-limit hard-block notice (issue #1089). When the
 * subscription's rolling session window is exhausted, the CLI prints — to the
 * journal, NOT the JSONL transcript — a line of the literal form:
 *
 *   You've hit your session limit · resets 4:40pm (America/Los_Angeles)
 *
 * This regex is deliberately tolerant of the surrounding journal prefix
 * (`Jun 06 14:41:18 host env[123]: …`) and of `am`/`pm` casing, and captures
 * the wall-clock time + IANA timezone so {@link parseSessionLimitReset} can
 * resolve them to a concrete future instant. The phrase "hit your session
 * limit" plus a `resets <time>` clause is the structural fingerprint — a
 * generic rate-limit notice (which carries a JSON `resets_at`, handled by
 * {@link parseObservedResetMs}) does not match.
 */
const SESSION_LIMIT_RE =
  /hit your session limit\s*[·•]?\s*resets\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i;

/**
 * The calendar date and UTC offset (minutes) of the instant `atMs` in a named
 * IANA zone, via `Intl.DateTimeFormat` (Node stdlib, no deps). The offset is
 * the formatted wall clock diffed against UTC, so it is DST-correct for the
 * sampled instant. `null` on an unknown timezone.
 */
function zoneSample(
  atMs: number,
  timeZone: string,
): { year: number; month: number; day: number; offsetMin: number } | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(new Date(atMs));
  } catch {
    /* intentional: unknown/invalid IANA timezone → Intl throws a RangeError — bail to null */
    return null;
  }
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = get("hour") === 24 ? 0 : get("hour");
  const asUtc = Date.UTC(year, month - 1, day, hour, get("minute"), get("second"));
  if (!Number.isFinite(asUtc)) return null;
  return { year, month, day, offsetMin: Math.round((asUtc - atMs) / 60_000) };
}

/**
 * Resolve a wall-clock `HH:MM am|pm` in a named IANA timezone to the next
 * future epoch-ms relative to `nowMs`. Without `date`, a time that already
 * passed today maps to tomorrow. With `date` (month 1-12), it resolves the
 * next future occurrence of that month/day, inferring the year (Dec→Jan
 * rolls over) and re-sampling the offset at the target so a DST change in
 * between is honoured. Returns `null` on an unknown timezone, an out-of-range
 * time or a day the month does not have. `nowMs` is injected so it stays
 * testable.
 */
function resolveWallClockInZone(
  hour12: number,
  minute: number,
  meridiem: "am" | "pm",
  timeZone: string,
  nowMs: number,
  date?: { month: number; day: number },
): number | null {
  if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) return null;
  // 12am → 0, 12pm → 12, else add 12 for pm.
  let hour24 = hour12 % 12;
  if (meridiem === "pm") hour24 += 12;

  const now = zoneSample(nowMs, timeZone);
  if (now === null) return null;
  // candidate(UTC) = local-wall-clock(UTC-naive) - offset.
  const at = (year: number, month: number, day: number, offsetMin: number) =>
    Date.UTC(year, month - 1, day, hour24, minute, 0) - offsetMin * 60_000;

  if (date === undefined) {
    let candidate = at(now.year, now.month, now.day, now.offsetMin);
    // If the wall-clock time has already passed today, the reset is tomorrow.
    if (candidate <= nowMs) candidate += MS_PER_DAY;
    return Number.isFinite(candidate) ? candidate : null;
  }

  for (const year of [now.year, now.year + 1]) {
    // Day 0 of the following month is the last day of this one.
    if (date.day < 1 || date.day > new Date(Date.UTC(year, date.month, 0)).getUTCDate()) continue;
    const target = zoneSample(at(year, date.month, date.day, now.offsetMin), timeZone);
    if (target === null) return null;
    const candidate = at(year, date.month, date.day, target.offsetMin);
    if (candidate > nowMs) return candidate;
  }
  return null;
}

/**
 * Extract the session-limit reset instant (epoch-ms) from a CLI/journal line,
 * or `null` when the line is not a session-limit notice (issue #1089).
 *
 * Distinct from {@link parseObservedResetMs}: that parses a JSON rate-limit
 * payload from the JSONL transcript; THIS parses the human-readable
 * `You've hit your session limit · resets <time>` line the CLI prints to the
 * journal when the rolling SESSION window is hard-blocked — the exact signal
 * the OAuth 5h meter undershoots (the skew #1089 fixes). `nowMs` is injected so
 * the wall-clock→instant resolution is deterministic and unit-testable.
 *
 * Pure: no IO, no `Date.now()`. Returns `null` (never throws) on a non-matching
 * line or an unresolvable time/timezone, so a journal-format drift degrades to
 * "no block recorded" rather than wedging the reap.
 */
export function parseSessionLimitReset(line: string, nowMs: number): number | null {
  if (typeof line !== "string" || line.length === 0) return null;
  const m = SESSION_LIMIT_RE.exec(line);
  if (!m) return null;
  const hour12 = Number(m[1]);
  const minute = m[2] !== undefined ? Number(m[2]) : 0;
  const meridiem = m[3].toLowerCase() as "am" | "pm";
  const timeZone = m[4].trim();
  if (!Number.isFinite(hour12) || !Number.isFinite(minute) || timeZone === "") return null;
  return resolveWallClockInZone(hour12, minute, meridiem, timeZone, nowMs);
}

/**
 * The Claude Code CLI's out-of-usage-credits exit notice (issue #4583). Unlike
 * the session-limit notice above, this message carries NO reset time:
 *
 *   You're out of usage credits. Switch to another model, or manage usage
 *   credits at claude.ai/settings/usage?from=cc_cli_limit_message, to continue.
 *
 * The CLI exits code=1 on this message too, so `__reap_derive_cause` maps it to
 * `crash` exactly like the session-limit exit — but the pre-#4583 reap only
 * recognised the session-limit phrasing, so this second exhaustion message
 * stormed the pace-gate relaunch loop for ~14h (240 relaunches, run 6a9539de).
 * Deliberately loose (just the phrase, no reset/model capture) since the
 * fixed-duration block below needs nothing else from the line; #4585 (Fable
 * fallback) may reuse this pattern to detect the same exhaustion for model
 * routing.
 */
const OUT_OF_CREDITS_RE = /out of usage credits/i;

/**
 * Fixed backoff duration for an out-of-usage-credits block (issue #4583). The
 * credits notice carries no reset time (unlike the session-limit notice, whose
 * `resets <t>` clause resolves to an exact instant), so the block is a fixed
 * 30-minute TTL rather than a computed one — self-clearing, matching the
 * #1089 session-block convention, and rejected in favor of the durable-state
 * alternatives (operator-clear, exponential backoff) that would wedge or need
 * new persisted state for marginal benefit (see the design-concept artifact
 * for issue-4583).
 */
export const CREDITS_EXHAUSTED_BLOCK_MS = 30 * 60 * 1000;

/**
 * The model names the `hit your <Model> limit` notice may carry (issue #5955).
 * An explicit allowlist, never `\w+`: `weekly` and other words name
 * account-wide limits, where redirecting to another model relaunches into the
 * same wall, so they stay unrecognised (#4583 crash-streak backstop).
 */
const LIMITED_MODEL_NAMES = "fable|opus|sonnet|haiku";

/**
 * The per-model weekly-limit notice (issue #5955). Observed form:
 *
 *   You've hit your Fable limit · resets Dec 9, 9am (America/Los_Angeles).
 */
const MODEL_LIMIT_RE = new RegExp(`hit your (?:${LIMITED_MODEL_NAMES}) limit`, "i");

/** The reset clause right after {@link MODEL_LIMIT_RE}; the `<Mon> <D>` date is optional. */
const MODEL_LIMIT_RESET_RE =
  /^\s*[·•]?\s*resets\s+(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i;

const MONTH_ABBREVIATIONS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** How far ahead a notice's stated model-limit reset is believed: one weekly window. */
export const MODEL_LIMIT_RESET_MAX_MS = WINDOW_7D_MS;

/**
 * The reset a `model-limit` line states, or `null` when it states none, it
 * cannot be resolved, or it lies beyond {@link MODEL_LIMIT_RESET_MAX_MS}.
 */
function parseModelLimitReset(afterPhrase: string, nowMs: number): number | null {
  const m = MODEL_LIMIT_RESET_RE.exec(afterPhrase);
  if (!m) return null;
  const [, month, day, hour, minute, meridiem, timeZone] = m;
  const resetMs = resolveWallClockInZone(
    Number(hour),
    minute !== undefined ? Number(minute) : 0,
    meridiem.toLowerCase() as "am" | "pm",
    timeZone.trim(),
    nowMs,
    month !== undefined
      ? { month: MONTH_ABBREVIATIONS.indexOf(month.toLowerCase()) + 1, day: Number(day) }
      : undefined,
  );
  return resetMs !== null && resetMs - nowMs <= MODEL_LIMIT_RESET_MAX_MS ? resetMs : null;
}

type ExhaustionKind = "session-limit" | "out-of-credits" | "model-limit";

/**
 * Does this kind kill only ONE model (redirect to another) rather than the
 * whole account (stop launching)? The one home of that distinction.
 */
export function isModelScopedExhaustionKind(
  kind: string | null | undefined,
): kind is "out-of-credits" | "model-limit" {
  return kind === "out-of-credits" || kind === "model-limit";
}

/**
 * Classify a candidate reap exit line as one of the known Claude Code
 * exhaustion notices and compute the block instant, or `null` when it matches
 * none (issues #4583, #5955): session-limit (exact reset time), model-limit,
 * out-of-credits (fixed {@link CREDITS_EXHAUSTED_BLOCK_MS}). The single seam
 * `POST /api/usage/session-block` and the autopilot's notice stamper share, so
 * a new phrasing has exactly one place to extend. The reap picks the candidate
 * LINE with this function too (`scripts/autopilot/select-exhaustion-line.ts`,
 * newest classifiable journal line wins); this function ALONE decides the
 * instant.
 *
 * `statedResetMs` is set only on `model-limit`: the reset the notice itself
 * states, `null` when it states no usable one. Pure: no IO, no `Date.now()`.
 */
export function parseExhaustionBlock(
  line: string,
  nowMs: number,
): { blockedUntilMs: number; kind: ExhaustionKind; statedResetMs?: number | null } | null {
  if (typeof line !== "string" || line.length === 0) return null;
  const sessionLimitMs = parseSessionLimitReset(line, nowMs);
  if (sessionLimitMs !== null) {
    return { blockedUntilMs: sessionLimitMs, kind: "session-limit" };
  }
  const modelLimit = MODEL_LIMIT_RE.exec(line);
  if (modelLimit) {
    const statedResetMs = parseModelLimitReset(line.slice(modelLimit.index + modelLimit[0].length), nowMs);
    return {
      blockedUntilMs: statedResetMs ?? nowMs + CREDITS_EXHAUSTED_BLOCK_MS,
      kind: "model-limit",
      statedResetMs,
    };
  }
  if (OUT_OF_CREDITS_RE.test(line)) {
    return { blockedUntilMs: nowMs + CREDITS_EXHAUSTED_BLOCK_MS, kind: "out-of-credits" };
  }
  return null;
}

/** The CLI's own opening words for a model-scoped death (apostrophe-tolerant). */
const MODEL_SCOPED_NOTICE_OPENING_RE = new RegExp(
  `^(?:you['’]?ve hit your (?:${LIMITED_MODEL_NAMES}) limit|you['’]?re out of usage credits)`,
  "i",
);

/**
 * Is a completion's result text the CLI's model-scoped exhaustion notice
 * (issue #5955)? Stricter than {@link parseExhaustionBlock}: the first line
 * must OPEN with the CLI wording, so an agent summary that merely mentions the
 * phrase is not read as a death. Pure.
 */
export function isModelExhaustionNotice(notice: string, nowMs: number): boolean {
  const firstLine = notice.trim().split("\n")[0];
  if (!MODEL_SCOPED_NOTICE_OPENING_RE.test(firstLine)) return false;
  return isModelScopedExhaustionKind(parseExhaustionBlock(firstLine, nowMs)?.kind);
}

/**
 * Cache-hit ratio for one accumulated window.
 *
 * `cacheRead / (cacheRead + cacheCreation + input)` — output tokens are
 * NOT cache-eligible so they never enter the denominator; cacheCreation
 * IS in the denominator so cache-warming cost is counted honestly.
 * Returns 0 when the denominator is 0 (zero-total guard — no NaN, no
 * division by zero). The result is always in the closed interval [0, 1].
 *
 * Exported so tests can pin the formula without round-tripping through
 * the filesystem.
 */
export function cacheHitRatio(b: TokenBreakdown): number {
  const denominator = b.cacheRead + b.cacheCreation + b.input;
  if (denominator === 0) return 0;
  return b.cacheRead / denominator;
}
