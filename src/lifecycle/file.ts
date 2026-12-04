/**
 * `fileWorkItem` — file a new Work Item with its first state (ADR-0047 D3/D4,
 * issue #5899). The ONE composition of `gh issue create` with the first-state
 * write: create (flag labels only), `advance(issue, needs-triage)`, then the
 * requested lane when it differs. Every state write goes through `advance`.
 *
 * Race rule: a step landed iff `advance` answered `ok: true`. The reconcile
 * zero-state backstop winning the race answers `ok: true, noop: true` (#5584),
 * surfaced as `raced`. No retry, no label re-read: a refusal is final (D4).
 *
 * Never throws (STD-VERIFY-NEVER-THROW); every outcome is a result object.
 */
import { ghExec } from "../github/gh.ts";
import { isGhFailure, type GhResult } from "../github/exec.ts";
import { resolveGithubRepo } from "../github/repo-handle.ts";
import { logger } from "../logger.ts";
import { advance, type AdvanceInput, type AdvanceResult } from "./seam.ts";
import { defaultSeamDeps } from "./seam-deps.ts";
import { stateLabelsOf, type LifecycleState } from "./transitions.ts";

export interface FileWorkItemInput {
  title: string;
  body: string;
  /** Non-state labels put on the create. A lifecycle state label is refused. */
  flagLabels?: readonly string[];
  /** The lane the item should end in; needs-triage when absent. */
  lane?: { to: string; reason?: string; rationale?: string };
  actor: string;
}

export interface FileWorkItemDeps {
  repo: string;
  gh: (args: string[]) => Promise<GhResult<{ stdout: string }>>;
  advance: (input: AdvanceInput) => Promise<AdvanceResult>;
}

/**
 * `stage` says whether an issue exists: `create` = nothing was created;
 * `parse` = gh succeeded but the number is unknown; `first-state` / `lane` =
 * the issue exists and `state` is the last state the seam observed.
 */
export type FileWorkItemResult =
  | { ok: true; issue: number; url: string; state: string; raced: boolean }
  | { ok: false; stage: "create"; code: string }
  | { ok: false; stage: "parse"; code: "gh-url-unparseable"; stdout: string }
  | { ok: false; stage: "first-state" | "lane"; code: string; issue: number; url: string; state: LifecycleState | null };

const ISSUE_URL_LINE = /\/issues\/([1-9]\d*)$/;

/** The last stdout line ending in `/issues/<n>`, or null. Never yields 0. */
function issueUrlLine(stdout: string): { issue: number; url: string } | null {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const url = lines[i].trim();
    const m = ISSUE_URL_LINE.exec(url);
    if (m) return { issue: Number(m[1]), url };
  }
  return null;
}

/** The issue number `gh issue create` printed, or null when unknown. */
export function parseIssueNumber(stdout: string): number | null {
  return issueUrlLine(stdout)?.issue ?? null;
}

export function defaultFileWorkItemDeps(): FileWorkItemDeps {
  return {
    repo: resolveGithubRepo(),
    gh: (args) => ghExec(args),
    advance: (input) => advance(input, defaultSeamDeps()),
  };
}

/** One seam write; a throw becomes code `crashed`. */
async function step(deps: FileWorkItemDeps, input: AdvanceInput): Promise<{ ok: true; noop: boolean } | { ok: false; code: string }> {
  try {
    const res = await deps.advance(input);
    return res.ok === false ? { ok: false, code: res.code } : { ok: true, noop: res.noop === true };
  } catch (err) {
    logger.error({ err, issue: input.issue, to: input.to }, "[lifecycle] file-work-item: advance threw");
    return { ok: false, code: "crashed" };
  }
}

export async function fileWorkItem(
  input: FileWorkItemInput,
  deps: FileWorkItemDeps = defaultFileWorkItemDeps(),
): Promise<FileWorkItemResult> {
  const flagLabels = input.flagLabels ?? [];
  if (stateLabelsOf(flagLabels).length > 0) {
    logger.error({ flagLabels, actor: input.actor }, "[lifecycle] file-work-item: state label at create refused");
    return { ok: false, stage: "create", code: "state-label-at-create" };
  }

  let stdout: string;
  try {
    const created = await deps.gh([
      "issue", "create", "--repo", deps.repo, "--title", input.title, "--body", input.body,
      ...flagLabels.flatMap((l) => ["--label", l]),
    ]);
    if (isGhFailure(created)) return { ok: false, stage: "create", code: created.code };
    stdout = created.data.stdout;
  } catch (err) {
    logger.error({ err, actor: input.actor }, "[lifecycle] file-work-item: gh issue create threw");
    return { ok: false, stage: "create", code: "crashed" };
  }

  const found = issueUrlLine(stdout);
  if (found === null) {
    const head = stdout.slice(0, 200);
    logger.error({ stdout: head, actor: input.actor }, "[lifecycle] file-work-item: created issue number unparseable");
    return { ok: false, stage: "parse", code: "gh-url-unparseable", stdout: head };
  }
  const { issue, url } = found;

  const first = await step(deps, { issue, to: "needs-triage", actor: input.actor });
  if (first.ok === false) {
    logger.error({ issue, code: first.code }, "[lifecycle] file-work-item: first-state write refused");
    return { ok: false, stage: "first-state", code: first.code, issue, url, state: null };
  }

  const lane = input.lane;
  if (lane === undefined || lane.to === "needs-triage") {
    return { ok: true, issue, url, state: "needs-triage", raced: first.noop };
  }
  const moved = await step(deps, { issue, to: lane.to, reason: lane.reason, rationale: lane.rationale, actor: input.actor });
  if (moved.ok === false) {
    logger.error({ issue, lane: lane.to, code: moved.code }, "[lifecycle] file-work-item: lane write refused");
    return { ok: false, stage: "lane", code: moved.code, issue, url, state: "needs-triage" };
  }
  return { ok: true, issue, url, state: lane.to, raced: first.noop || moved.noop };
}
