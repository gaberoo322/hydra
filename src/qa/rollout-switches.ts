/**
 * QA rollout switches (ADR-0046 Decision 6 + the pre-PR review trial amendment).
 *
 * Reads `config/orchestrator/qa-rollout.json` (`reviewer-commits: off|A|A+B`,
 * `pre-pr-review: off|trial`).
 * A missing file / key, an unparsable file, or a malformed value means `off`.
 * Stage flips are operator-merged PRs; there is no automatic trip.
 *
 * Never throws: callers get result objects. Tier/door blind by design.
 */
import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import { PRE_PR_REVIEW_VALUES, type PrePrReviewValue } from "./pre-pr-trial.ts";

export const QA_ROLLOUT_CONFIG_PATH = "config/orchestrator/qa-rollout.json";

export const REVIEWER_COMMITS_VALUES = ["off", "A", "A+B"] as const;

export type ReviewerCommitsValue = (typeof REVIEWER_COMMITS_VALUES)[number];

export interface RolloutSwitches {
  "reviewer-commits": ReviewerCommitsValue;
  "pre-pr-review": PrePrReviewValue;
  /** Machine-readable reasons a value fell back to off. */
  reasons: string[];
}

const KNOWN_KEYS: readonly string[] = ["reviewer-commits", "pre-pr-review"];

function narrow<T extends string>(
  obj: Record<string, unknown> | null,
  key: string,
  allowed: readonly T[],
  reasons: string[],
): T {
  if (obj === null || !(key in obj)) {
    if (obj !== null) reasons.push(`key-missing:${key}`);
    return "off" as T;
  }
  const v = obj[key];
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  reasons.push(`value-malformed:${key}`);
  return "off" as T;
}

/** Pure and total over unknown input. */
export function resolveRolloutSwitches(raw: unknown): RolloutSwitches {
  const reasons: string[] = [];
  let obj: Record<string, unknown> | null = null;
  if (raw === undefined) {
    reasons.push("config-missing");
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (!KNOWN_KEYS.includes(k)) reasons.push(`key-unknown:${k}`);
    }
  } else {
    reasons.push("config-malformed");
  }
  return {
    "reviewer-commits": narrow(obj, "reviewer-commits", REVIEWER_COMMITS_VALUES, reasons),
    "pre-pr-review": narrow(obj, "pre-pr-review", PRE_PR_REVIEW_VALUES, reasons),
    reasons,
  };
}

/**
 * The single fixed-point `reviewer-commits` stage reader: given the config text as read at a fixed ref
 * (undefined when unreadable), resolve the stage. Shared by scripts/ci/qa-fix-proof.ts and
 * scripts/qa/route.ts so the two gates that decide whether a reviewer commit may stand cannot drift.
 */
export function resolveReviewerCommitsStageFromTexts(cfgText: string | undefined): ReviewerCommitsValue {
  let raw: unknown = undefined;
  if (cfgText !== undefined) {
    try {
      raw = JSON.parse(cfgText);
    } catch {
      /* intentional: unparsable config resolves to config-malformed => off */
      raw = "malformed";
    }
  }
  return resolveRolloutSwitches(raw)["reviewer-commits"];
}

/** The `pre-pr-review` stage from the config text (undefined when unreadable); the arm script's reader. */
export function resolvePrePrReviewFromText(cfgText: string | undefined): PrePrReviewValue {
  let raw: unknown = undefined;
  if (cfgText !== undefined) {
    try {
      raw = JSON.parse(cfgText);
    } catch {
      /* intentional: unparsable config resolves to config-malformed => off */
      raw = "malformed";
    }
  }
  return resolveRolloutSwitches(raw)["pre-pr-review"];
}

export interface RolloutDeps {
  readFile?: (path: string) => Promise<string>;
}

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

export async function loadRolloutSwitches(
  repoRoot: string,
  deps: RolloutDeps = {},
): Promise<RolloutSwitches> {
  const read = deps.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
  let readFailed = false;

  let raw: unknown = undefined;
  const cfgPath = join(repoRoot, QA_ROLLOUT_CONFIG_PATH);
  try {
    const text = await read(cfgPath);
    try {
      raw = JSON.parse(text);
    } catch {
      /* intentional: unparsable config resolves to config-malformed => off */
      raw = "malformed";
    }
  } catch (err) {
    if (!isEnoent(err)) {
      console.error(`[rollout-switches] failed to read ${cfgPath}:`, err);
      readFailed = true;
    }
  }

  const res = resolveRolloutSwitches(raw);
  if (readFailed) {
    res.reasons = res.reasons.filter((r) => r !== "config-missing").concat("config-read-failed");
  }
  return res;
}
