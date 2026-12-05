/**
 * turn-snapshot/target-experiment.ts — the `experiment_target` dispatch signals
 * (issue #5829; ADR-0013 target-agnostic; design concept `issue-5829`).
 *
 * ONE Target read, `GET <getTargetWebUrl()>/api/experiment-loop/status`
 * (schema: src/schemas/target-experiment-status.ts, version 1), folded with two
 * Target-repo GitHub reads into the two signals decide.py plans on:
 *
 *   experiment_target_due               a loop step is worth dispatching
 *   experiment_target_escalation_drift  the Target's reported escalations and the
 *                                       open escalation issues disagree (either way)
 *
 * The Orchestrator branches ONLY on what the Target reports: `paused`, whether
 * `nextSteps` is non-empty, and the set of `escalations[].key`. The Target owns
 * every budget rule; no number lives here.
 *
 * An operator pause (issue #5936, `GET /api/autopilot/class-pause/:class`) is
 * read FIRST: while set, both signals are false and no Target or GitHub read is
 * made that turn.
 *
 * Fail CLOSED: a transport error, a timeout, a non-2xx, an unparseable body, a
 * body the schema rejects or a version other than 1 yields due=false and
 * drift=false plus a degraded marker; never a fallback eligibility.
 *
 * Single flight: at most one class-authored Target PR is open at a time. It is
 * found from open Target PRs whose head branch ends with
 * {@link EXPERIMENT_BRANCH_SUFFIX}. While it is open and its required checks are
 * not red, due=false; a red one sets due=true (fix forward before any new step).
 *
 * This module also owns the escalation-issue label and body-marker format the
 * reconcile script (scripts/target/experiment-escalations.ts) imports.
 */

import { TARGET_BOARD_LABELS } from "../../target-board-labels.ts";
import {
  ESCALATION_KEY_PATTERN,
  EscalationKeySchema,
  ExperimentStatusSchema,
  EXPERIMENT_STATUS_VERSION,
  type ExperimentStatus,
} from "../../schemas/target-experiment-status.ts";
import { InvalidArgumentError } from "../../errors.ts";
import { ClassPauseStateSchema, type ClassPauseState, type PausableClass } from "../control-schemas.ts";
import { parseRequiredStatusContexts } from "../../github/prs.ts";
import { DEGRADE, degradeDetail, type Classified, type CollectorOutcome, type DegradedMarker, type DegradeReason } from "./collector.ts";
import type { TurnSnapshotGithub } from "./github-port.ts";
import type { HydraRead } from "./hydra-http.ts";
import { checkVerdictFor } from "./pr-gate-classify.ts";

export const TARGET_EXPERIMENT_COLLECTOR = "target-experiment";

/** The head-branch suffix every class-authored Target PR carries (one constant, INV-3). */
export const EXPERIMENT_BRANCH_SUFFIX = "-experiment_target";

/** The flag label every escalation issue carries, beside `ready-for-human`. */
export const EXPERIMENT_ESCALATION_FLAG_LABEL = TARGET_BOARD_LABELS.experiment_loop;

/** The state label that routes an escalation issue to /hydra-review. */
export const EXPERIMENT_ESCALATION_STATE_LABEL = TARGET_BOARD_LABELS.ready_for_human;

const PAUSE_CLASS: PausableClass = "experiment_target";

/** The data-plane path (under `/api`) the operator pause is read from. */
export const EXPERIMENT_PAUSE_PATH = `/autopilot/class-pause/${PAUSE_CLASS}`;

/** The status read's budget (ms). */
export const EXPERIMENT_STATUS_TIMEOUT_MS = 3_000;

const MARKER_PREFIX = "<!-- hydra-experiment-escalation key=";
const MARKER_RE = new RegExp(String.raw`<!--\s*hydra-experiment-escalation\s+key=(${ESCALATION_KEY_PATTERN})\s*-->`);

/** The body marker that identifies the escalation issue for `key`; a key outside the grammar throws. */
export function escalationMarker(key: string): string {
  if (!EscalationKeySchema.safeParse(key).success) {
    throw new InvalidArgumentError(`escalation key outside the marker grammar: ${JSON.stringify(key)}`);
  }
  return `${MARKER_PREFIX}${key} -->`;
}

/** The escalation key a body carries, or `null`. */
export function parseEscalationMarker(body: unknown): string | null {
  if (typeof body !== "string") return null;
  const m = MARKER_RE.exec(body);
  return m ? (m[1] as string) : null;
}

/** One open escalation issue: its number and the key its body marker carries. */
export interface OpenEscalationIssue {
  readonly number: number;
  readonly key: string;
}

/**
 * The open escalation issues in a REST issue-list payload: an issue (never a
 * PR) labelled BOTH `ready-for-human` and `experiment-loop` whose body carries
 * the marker. Rows without a marker are ignored.
 */
export function openEscalationIssues(rows: unknown): OpenEscalationIssue[] {
  if (!Array.isArray(rows)) return [];
  const out: OpenEscalationIssue[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const r = row as { number?: unknown; body?: unknown; labels?: unknown; pull_request?: unknown };
    if (r.pull_request !== undefined && r.pull_request !== null) continue;
    if (typeof r.number !== "number" || !Array.isArray(r.labels)) continue;
    const names = new Set(r.labels.map((l) => (typeof l === "string" ? l : (l as { name?: unknown } | null)?.name)));
    if (!names.has(EXPERIMENT_ESCALATION_STATE_LABEL) || !names.has(EXPERIMENT_ESCALATION_FLAG_LABEL)) continue;
    const key = parseEscalationMarker(r.body);
    if (key !== null) out.push({ number: r.number, key });
  }
  return out;
}

/** Drift in either direction between the reported keys and the open-issue keys. */
export function escalationDiff(reported: readonly string[], open: readonly string[]): { missing: string[]; stale: string[] } {
  const rep = new Set(reported);
  const opn = new Set(open);
  return { missing: [...rep].filter((k) => !opn.has(k)), stale: [...opn].filter((k) => !rep.has(k)) };
}

/** What one raw status fetch yields. */
export interface StatusResponse {
  readonly status: number;
  readonly body: string;
}

/**
 * The production status read: `GET <baseUrl>/api/experiment-loop/status`, 3s
 * budget, redirects not followed. Rejects on a transport error or timeout.
 */
export async function fetchExperimentStatus(baseUrl: string): Promise<StatusResponse> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/experiment-loop/status`, {
    redirect: "manual",
    signal: AbortSignal.timeout(EXPERIMENT_STATUS_TIMEOUT_MS),
  });
  return { status: res.status, body: await res.text() };
}

export interface TargetExperimentDeps {
  readonly github: Pick<TurnSnapshotGithub, "listOpenPrs" | "requiredStatusContexts" | "listOpenIssuesByLabelRest">;
  /** The operator pause read ({@link EXPERIMENT_PAUSE_PATH}). Absent = the host is not wired. */
  readonly readPause?: () => Promise<HydraRead>;
  /** The status route read; may reject (transport error / timeout). Absent = the host is not wired. */
  readonly fetchStatus?: () => Promise<StatusResponse>;
  readonly ghListLimit: number;
}

export interface TargetExperimentSnapshot {
  readonly due: boolean;
  readonly escalationDrift: boolean;
  /** The operator pause record; `{paused:false}` when unpaused or not confirmed. */
  readonly operatorPause: ClassPauseState;
}

/** The all-closed value: never due, no drift, no confirmed pause. */
export function targetExperimentFallbackSnapshot(): TargetExperimentSnapshot {
  return { due: false, escalationDrift: false, operatorPause: { paused: false } };
}

/** Classify the operator pause read into the record or the reason it cannot be trusted. */
function parsePauseRead(read: HydraRead): Classified<ClassPauseState> {
  if (read.kind === "failed") return { ok: false, reason: read.reason };
  let data: unknown;
  try {
    data = JSON.parse(read.body);
  } catch {
    /* intentional: an unparseable body IS the `unparseable` degradation; the caller marks it */
    return { ok: false, reason: DEGRADE.UNPARSEABLE };
  }
  const parsed = ClassPauseStateSchema.safeParse(data);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: DEGRADE.MALFORMED_PAYLOAD };
}

/** Classify a raw status fetch into the parsed document or the reason it cannot be trusted. */
export function parseStatusResponse(res: StatusResponse): Classified<ExperimentStatus> {
  if (res.status < 200 || res.status >= 300) return { ok: false, reason: degradeDetail(`http-${res.status}`) };
  let data: unknown;
  try {
    data = JSON.parse(res.body);
  } catch {
    /* intentional: an unparseable body IS the `unparseable` degradation; the caller marks it */
    return { ok: false, reason: DEGRADE.UNPARSEABLE };
  }
  const version = data !== null && typeof data === "object" ? (data as { version?: unknown }).version : undefined;
  if (version !== EXPERIMENT_STATUS_VERSION) return { ok: false, reason: degradeDetail(`unsupported-version-${String(version)}`) };
  const parsed = ExperimentStatusSchema.safeParse(data);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: DEGRADE.MALFORMED_PAYLOAD };
}

/** The class-authored open PRs' verdict: `null` when the PR list is not a list. */
interface OwnPrVerdict {
  readonly open: number;
  readonly red: boolean;
}

function ownPrVerdict(prs: unknown, required: ReadonlySet<string>): OwnPrVerdict | null {
  if (!Array.isArray(prs)) return null;
  let open = 0;
  let red = false;
  for (const pr of prs) {
    if (pr === null || typeof pr !== "object") continue;
    const head = (pr as { headRefName?: unknown }).headRefName;
    if (typeof head !== "string" || !head.endsWith(EXPERIMENT_BRANCH_SUFFIX)) continue;
    open += 1;
    if (checkVerdictFor((pr as { statusCheckRollup?: unknown }).statusCheckRollup, required).red) red = true;
  }
  return { open, red };
}

/** Compute both signals and the operator pause. Never throws. */
export async function collectTargetExperiment(deps: TargetExperimentDeps): Promise<CollectorOutcome<TargetExperimentSnapshot>> {
  const degraded: DegradedMarker[] = [];
  const closed = (field: string, reason: DegradeReason): CollectorOutcome<TargetExperimentSnapshot> => {
    degraded.push({ field, reason });
    return { collector: TARGET_EXPERIMENT_COLLECTOR, value: targetExperimentFallbackSnapshot(), degraded, notes: [] };
  };

  // Operator pause first (#5936). A read that cannot be trusted closes the class
  // without ever reaching the Target.
  if (deps.readPause === undefined) return closed("operatorPause", DEGRADE.HOST_UNAVAILABLE);
  let pause: Classified<ClassPauseState>;
  try {
    pause = parsePauseRead(await deps.readPause());
  } catch (err) {
    /* intentional: fail closed — a thrown pause read renders as the degraded marker */
    return closed("operatorPause", degradeDetail(err instanceof Error ? err.message : String(err)));
  }
  if (pause.ok === false) return closed("operatorPause", pause.reason);
  if (pause.value.paused) {
    return { collector: TARGET_EXPERIMENT_COLLECTOR, value: { ...targetExperimentFallbackSnapshot(), operatorPause: pause.value }, degraded, notes: [] };
  }

  if (deps.fetchStatus === undefined) return closed("status", DEGRADE.HOST_UNAVAILABLE);
  let res: StatusResponse;
  try {
    res = await deps.fetchStatus();
  } catch (err) {
    /* intentional: fail closed — a transport error / timeout renders as the degraded marker below */
    return closed("status", degradeDetail(err instanceof Error ? err.message : String(err)));
  }
  const status = parseStatusResponse(res);
  if (status.ok === false) return closed("status", status.reason);

  try {
    // Own-PR single flight (INV-3).
    const prRead = await deps.github.listOpenPrs(deps.ghListLimit);
    if (prRead.kind !== "ok") return closed("openPrs", prRead.kind === "empty" ? DEGRADE.EMPTY_PAYLOAD : DEGRADE.UNPARSEABLE);
    const reqRead = await deps.github.requiredStatusContexts();
    const required = reqRead.kind === "ok" ? parseRequiredStatusContexts({ contexts: reqRead.data }) : null;
    if (required === null) return closed("requiredContexts", DEGRADE.REQUIRED_CONTEXTS_UNREADABLE);
    const own = ownPrVerdict(prRead.data, new Set(required));
    if (own === null) return closed("openPrs", DEGRADE.NOT_A_LIST);

    // Escalation drift (INV-7): both directions.
    const issueRead = await deps.github.listOpenIssuesByLabelRest(EXPERIMENT_ESCALATION_FLAG_LABEL, deps.ghListLimit);
    if (issueRead.kind !== "ok") return closed("escalationIssues", issueRead.kind === "empty" ? DEGRADE.EMPTY_PAYLOAD : DEGRADE.UNPARSEABLE);
    const diff = escalationDiff(
      status.value.escalations.map((e) => e.key),
      openEscalationIssues(issueRead.data).map((i) => i.key),
    );
    const escalationDrift = diff.missing.length > 0 || diff.stale.length > 0;

    // Paused means no loop step (INV-4); a red own PR is fixed forward first; any other open own PR holds the slot.
    let due: boolean;
    if (status.value.paused) due = false;
    else if (own.open > 0) due = own.red;
    else due = status.value.nextSteps.length > 0;

    return { collector: TARGET_EXPERIMENT_COLLECTOR, value: { due, escalationDrift, operatorPause: pause.value }, degraded, notes: [] };
  } catch (err) {
    /* intentional: fail closed — a thrown read renders as the degraded marker, never a fallback eligibility */
    return closed("reads", degradeDetail(err instanceof Error ? err.message : String(err)));
  }
}
