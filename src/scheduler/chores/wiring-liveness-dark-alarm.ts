/**
 * Wiring-liveness DARK-OUTCOME ALARM seam (issue #2805; Outcome-Attribution
 * Spine #2628, follow-up to the #2753 dark-outcome DETECTION).
 *
 * #2753 made a dark leading outcome VISIBLE (a per-tick verdict + a warn log). It
 * did NOT alarm: the vision's then-primary-path metric (the retired target's
 * aggregate Brier score) had been dark for 10+ weeks and no tracked issue ever
 * auto-filed. This module closes that gap — it turns a SUSTAINED dark streak
 * into a filed `needs-triage` issue, with the four safeguards the approved
 * design concept (#2805) pins:
 *
 *   - THRESHOLD (Invariant 2): file ONLY after the outcome has been continuously
 *     dark for >= {@link DEFAULT_DARK_ALARM_MS} (7 days), tracked via a persisted
 *     first-seen-dark timestamp that RESETS the moment the reading goes live again
 *     (stateless recovery, mirroring the output below-floor check). A transient
 *     gap inside the window never files.
 *   - NEVER THROWS (Invariant 3): a gh-CLI Adapter failure (or any Redis/read
 *     error) routes to a logged result object, never an exception, preserving the
 *     housekeeping-run never-abort contract.
 *   - IDEMPOTENT (Invariant 4): a per-outcome Redis dedup marker prevents
 *     re-filing the same issue every hourly tick; the marker clears on recovery.
 *   - PRODUCER IDENTITY (Invariant 6): the filed issue carries the producerHint
 *     and the metric file path (outcome.query), satisfying success-criterion 2.
 *
 * This module owns the ALARM policy + the gh filing side-effect. The pure DARK vs
 * STALE detection stays in `wiring-liveness-outcomes.ts`; the durable streak/marker
 * storage stays in `src/redis/wiring-liveness-dark-outcomes.ts`. `runWiringLiveness`
 * is the thin coordinator that runs detection, then hands the dark verdicts here.
 */

import { ghExec } from "../../github/gh.ts";
import { resolveGithubRepo } from "../../github/repo-handle.ts";
import { advance, defaultSeamDeps } from "../../lifecycle/index.ts";
import type {
  OutcomeVerdict,
  DarkAlarmOutcome,
  DarkAlarmResult,
} from "./wiring-liveness-types.ts";
import {
  getDarkSince,
  markDarkSince,
  clearDarkStreak,
  isDarkOutcomeFiled,
  markDarkOutcomeFiled,
} from "../../redis/wiring-liveness-dark-outcomes.ts";
import { logger } from "../../logger.ts";

// `DarkAlarmOutcome` (per-outcome alarm verdict) and `DarkAlarmResult` (the
// aggregate alarm-pass result — the return type of `runDarkOutcomeAlarm` below) are
// owned by the shared type-vocabulary leaf `wiring-liveness-types.ts` (issue #3241)
// and imported above for local use; this family sibling no longer declares them
// locally. The coordinator imports the aggregate `WiringLivenessResult` (which
// embeds `DarkAlarmResult`) directly from the types leaf, so no re-export from this
// module surface is needed.

/**
 * Sustained-dark threshold (ms) before an alarm files a needs-triage issue.
 * Default 7 days, from the design-concept success criterion ("remains dark for
 * 7+ days"). Injectable via {@link DarkAlarmDeps.darkAlarmMs} so tests pin the
 * boundary deterministically.
 */
export const DEFAULT_DARK_ALARM_MS = 7 * 24 * 60 * 60 * 1000;

/** The dark-arm of {@link OutcomeVerdict} — the only verdict this alarm acts on. */
type DarkVerdict = Extract<OutcomeVerdict, { status: "dark" }>;

// `DarkAlarmOutcome` (the per-outcome alarm-pass verdict union) and
// `DarkAlarmResult` (its aggregate) are owned by the shared type-vocabulary leaf
// `wiring-liveness-types.ts` (issue #3241) and imported above; this family sibling
// no longer declares them locally.

/** The success arm of a gh filer result. */
type FilerOk = { ok: true; data: { stdout: string; stderr: string } };
/** The failure arm of a gh filer result. */
type FilerFail = { ok: false; code: string; stderr: string };

/** Injectable gh filer (defaults to the real `ghExec`) so tests avoid a real gh spawn. */
type IssueFiler = (args: string[]) => Promise<FilerOk | FilerFail>;

/** Injectable lifecycle first-state writer (defaults to the seam's `advance`). */
type AdvanceState = (issue: number, to: string) => Promise<{ ok: true } | { ok: false; code: string }>;

/**
 * Type guard narrowing a gh filer result to its failure arm. The orchestrator's
 * `strict: false` tsconfig cannot discriminate this union on the boolean `ok`
 * field via a plain `if (!result.ok)` (same limitation the host-probe
 * `isProbeFailure` guard works around), so callers narrow through this guard.
 */
function isFilerFailure(r: FilerOk | FilerFail): r is FilerFail {
  return r.ok === false;
}

/** Type guard narrowing a file-issue result to its failure arm (same #strict:false reason). */
function isFileResultFailure(
  r: { ok: true; issueNumber: number } | { ok: false; reason: string },
): r is { ok: false; reason: string } {
  return r.ok === false;
}

/** External touchpoints of the dark-outcome alarm (all injectable for tests). */
export interface DarkAlarmDeps {
  /** Sustained-dark threshold (ms); defaults to {@link DEFAULT_DARK_ALARM_MS}. */
  darkAlarmMs?: number;
  /** Injectable clock (ms); defaults to `Date.now`. */
  now?: () => number;
  /** Injectable gh filer; defaults to the real {@link ghExec}. */
  fileIssue?: IssueFiler;
  /** Injectable first-state writer; defaults to the lifecycle seam's `advance`. */
  advanceState?: AdvanceState;
  /** Injectable first-seen-dark reader; defaults to {@link getDarkSince}. */
  readDarkSince?: (name: string) => Promise<number | null>;
  /** Injectable first-seen-dark writer (SET NX); defaults to {@link markDarkSince}. */
  writeDarkSince?: (name: string, nowMs: number) => Promise<number>;
  /** Injectable filed-marker reader; defaults to {@link isDarkOutcomeFiled}. */
  readFiled?: (name: string) => Promise<boolean>;
  /** Injectable filed-marker writer; defaults to {@link markDarkOutcomeFiled}. */
  writeFiled?: (name: string) => Promise<void>;
  /** Injectable streak/marker clearer (recovery); defaults to {@link clearDarkStreak}. */
  clearStreak?: (name: string) => Promise<void>;
}

/** Build the (stable, dedup-anchoring) title for a dark-outcome needs-triage issue. */
function buildTitle(name: string): string {
  return `dark leading outcome: ${name} has produced no reading for 7+ days`;
}

/** Build the issue body carrying the producer identity + metric file path (Invariant 6). */
function buildBody(verdict: DarkVerdict, darkForMs: number): string {
  const days = Math.floor(darkForMs / (24 * 60 * 60 * 1000));
  return [
    `The \`kind: leading\` outcome **${verdict.name}** has read \`null\` (no data produced) for **${days}+ days** continuously.`,
    "",
    "A dark leading outcome is silent Outcome-Holdback blindness — every holdback baseline carries `value: null` for it, so the system cannot tell whether its learning improves this metric.",
    "",
    `**Metric file (producer must write here):** \`${verdict.query}\``,
    "",
    `**Producer identity:** ${verdict.producerHint}`,
    "",
    "---",
    "*Auto-filed by the wiring-liveness dark-outcome alarm (issue #2805). This issue is filed once per continuous dark streak; the alarm's dedup marker clears the moment the outcome reads live again.*",
  ].join("\n");
}

/**
 * File a single needs-triage issue for a dark outcome. Never throws — a gh
 * failure returns `{ ok:false, reason }` so the caller records `file-failed`
 * (Invariant 3). Returns the new issue number on success (0 if gh's stdout URL
 * could not be parsed — still a success, just an unknown number).
 */
async function fileNeedsTriage(
  fileIssue: IssueFiler,
  advanceState: AdvanceState,
  verdict: DarkVerdict,
  darkForMs: number,
): Promise<{ ok: true; issueNumber: number } | { ok: false; reason: string }> {
  let result: FilerOk | FilerFail;
  try {
    result = await fileIssue([
      "issue",
      "create",
      "--repo",
      resolveGithubRepo(),
      "--title",
      buildTitle(verdict.name),
      "--body",
      buildBody(verdict, darkForMs),
    ]);
  } catch (err) {
    logger.error({ name: verdict.name, err }, "wiring-liveness dark-alarm: gh issue create threw");
    return { ok: false, reason: "file-threw" };
  }
  if (isFilerFailure(result)) {
    logger.error(
      { name: verdict.name, code: result.code },
      "wiring-liveness dark-alarm: gh issue create failed",
    );
    return { ok: false, reason: result.code };
  }
  const m = result.data.stdout.match(/\/issues\/(\d+)/);
  const issueNumber = m ? parseInt(m[1], 10) : 0;
  // First state through the lifecycle seam (ADR-0047 D3/D4): the create carries no state label.
  if (issueNumber === 0) {
    logger.warn(
      { name: verdict.name },
      "wiring-liveness dark-alarm: issue number not parseable, skipping first-state advance",
    );
  } else {
    // `illegal-transition` means the reconcile zero-state backstop already stamped the issue (it has
    // a state): done. Any other refusal or throw is retried once, then logged loud with the issue
    // number so a stateless issue is discoverable (the filed marker stays set: a re-file would
    // duplicate the already-created issue).
    let landed = false;
    let lastFailure = "";
    for (let attempt = 1; attempt <= 2 && !landed; attempt++) {
      try {
        const adv = await advanceState(issueNumber, "needs-triage");
        if (adv.ok === true) landed = true;
        else if (adv.code === "illegal-transition") {
          landed = true;
          logger.warn(
            { issueNumber, code: adv.code },
            "wiring-liveness dark-alarm: first-state advance refused (issue already has a state)",
          );
        } else lastFailure = adv.code;
      } catch (err: any) {
        lastFailure = `threw: ${err?.message || err}`;
        logger.warn({ issueNumber, attempt, err }, "wiring-liveness dark-alarm: first-state advance threw");
      }
    }
    if (!landed) {
      logger.error(
        { issueNumber, failure: lastFailure },
        "wiring-liveness dark-alarm: first-state advance to needs-triage failed after retry; issue is stateless",
      );
    }
  }
  return { ok: true, issueNumber };
}

/** Default first-state writer: the lifecycle seam's `advance` over `defaultSeamDeps`. */
async function defaultAdvanceState(
  issue: number,
  to: string,
): Promise<{ ok: true } | { ok: false; code: string }> {
  const res = await advance(
    { issue, to, actor: "wiring-liveness-dark-alarm" },
    defaultSeamDeps(),
  );
  return res.ok === false ? { ok: false, code: res.code } : { ok: true };
}

/**
 * Evaluate the dark verdicts from a detection pass and, for each outcome that has
 * been continuously dark past the threshold and not yet filed this streak, file a
 * `needs-triage` issue. `darkVerdicts` is the dark-arm subset of
 * `evaluateDarkOutcomes().outcomeVerdicts`; `liveOrRecoveredNames` is every
 * outcome that read LIVE this pass, so its streak/marker is cleared (stateless
 * recovery — Invariant 2).
 *
 * Never throws (Invariant 3): every per-outcome Redis/gh error is folded into a
 * `file-failed` outcome + a fail-loud log, so one bad outcome never aborts the
 * pass and the pass never aborts the housekeeping run.
 */
export async function runDarkOutcomeAlarm(
  darkVerdicts: DarkVerdict[],
  liveOrRecoveredNames: string[],
  deps: DarkAlarmDeps = {},
): Promise<DarkAlarmResult> {
  const darkAlarmMs = deps.darkAlarmMs ?? DEFAULT_DARK_ALARM_MS;
  const nowMs = (deps.now ?? Date.now)();
  const fileIssue = deps.fileIssue ?? ghExec;
  const advanceState = deps.advanceState ?? defaultAdvanceState;
  const readDarkSince = deps.readDarkSince ?? getDarkSince;
  const writeDarkSince = deps.writeDarkSince ?? markDarkSince;
  const readFiled = deps.readFiled ?? isDarkOutcomeFiled;
  const writeFiled = deps.writeFiled ?? markDarkOutcomeFiled;
  const clearStreak = deps.clearStreak ?? clearDarkStreak;

  const filed: string[] = [];
  const outcomes: DarkAlarmOutcome[] = [];

  // Stateless recovery (Invariant 2): every outcome that read LIVE this pass has
  // its streak anchor + filed marker cleared, so a future dark streak starts
  // fresh and files a fresh issue. Never throws — a clear failure is logged.
  for (const name of liveOrRecoveredNames) {
    try {
      await clearStreak(name);
    } catch (err: any) {
      logger.error(
        { name, err },
        "wiring-liveness dark-alarm: failed to clear recovered streak",
      );
    }
  }

  for (const verdict of darkVerdicts) {
    try {
      // Anchor (or read the existing anchor for) this dark streak — SET NX so the
      // first dark tick pins the start and subsequent ticks read it back.
      const darkSince = await writeDarkSince(verdict.name, nowMs);
      const darkForMs = nowMs - darkSince;

      if (darkForMs < darkAlarmMs) {
        outcomes.push({ name: verdict.name, action: "below-threshold", darkForMs });
        continue;
      }

      // Past threshold: dedup against the per-streak filed marker (Invariant 4).
      if (await readFiled(verdict.name)) {
        outcomes.push({ name: verdict.name, action: "already-filed", darkForMs });
        continue;
      }

      const fileResult = await fileNeedsTriage(fileIssue, advanceState, verdict, darkForMs);
      if (isFileResultFailure(fileResult)) {
        // Do NOT set the filed marker on failure — a transient gh outage retries
        // next tick rather than silently never filing.
        outcomes.push({
          name: verdict.name,
          action: "file-failed",
          darkForMs,
          reason: fileResult.reason,
        });
        continue;
      }

      await writeFiled(verdict.name);
      filed.push(verdict.name);
      outcomes.push({
        name: verdict.name,
        action: "filed",
        darkForMs,
        issueNumber: fileResult.issueNumber,
      });
      logger.warn(
        {
          issueNumber: fileResult.issueNumber,
          name: verdict.name,
          darkForDays: Math.floor(darkForMs / (24 * 60 * 60 * 1000)),
        },
        "wiring-liveness dark-alarm: filed needs-triage issue for dark leading outcome",
      );
    } catch (err: any) {
      // Defense in depth: a Redis read/write throw for one outcome must not abort
      // the whole pass. Fail loud, record file-failed, continue.
      logger.error(
        { name: verdict.name, err },
        "wiring-liveness dark-alarm: unexpected error",
      );
      outcomes.push({
        name: verdict.name,
        action: "file-failed",
        darkForMs: 0,
        reason: `unexpected: ${err?.message || err}`,
      });
    }
  }

  return { filed, outcomes };
}
