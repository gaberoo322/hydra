/**
 * src/target/board-move.ts — the Target board state-move core (#5781).
 *
 * A Target issue's board state is the set of `TARGET_STATES` labels it carries.
 * This module owns the closed state set, the transition table (held as DATA),
 * and the one-request label swap. It never throws: every outcome is a result
 * object. All I/O goes through the injected {@link GhAdapter}; the default
 * `gh api` adapter lives in `scripts/target/target-board-move.ts`.
 *
 * Repo fence: the repo comes ONLY from the Target Registry — the Target named by
 * the request's `targetId`, else the single active Target (several active Targets
 * with no id is a refusal, never a guess: issue numbers repeat across repos). A
 * resolved repo equal to the Orchestrator's own is refused before any request is made.
 */

import { ORCH_BOARD_LABELS } from "../board-labels.ts";
import { extractStrictBlockerRefs } from "../github/blockers.ts";
import { resolveGithubRepo } from "../github/issues.ts";
import { TARGET_BOARD_LABELS } from "../target-board-labels.ts";
import { lookupTarget, resolveCurrentTarget } from "../target-registry.ts";

// needs-dev-resume comes from the Orchestrator manifest: Target issues carry it
// too (QA FAIL bounce) but TARGET_BOARD_LABELS has no entry for it.
const L = {
  needsTriage: TARGET_BOARD_LABELS.needs_triage,
  needsInfo: TARGET_BOARD_LABELS.needs_info,
  needsResearch: TARGET_BOARD_LABELS.needs_research,
  readyForAgent: TARGET_BOARD_LABELS.ready_for_agent,
  blocked: TARGET_BOARD_LABELS.blocked,
  inProgress: TARGET_BOARD_LABELS.in_progress,
  needsDevResume: ORCH_BOARD_LABELS.needs_dev_resume,
  needsQa: TARGET_BOARD_LABELS.needs_qa,
  reframe: TARGET_BOARD_LABELS.reframe,
  readyForHuman: TARGET_BOARD_LABELS.ready_for_human,
} as const;

/** The closed set of Target board states, each spelled by a label manifest. */
export const TARGET_STATES: readonly string[] = [
  L.needsTriage,
  L.needsInfo,
  L.needsResearch,
  L.readyForAgent,
  L.blocked,
  L.inProgress,
  L.needsDevResume,
  L.needsQa,
  L.reframe,
  L.readyForHuman,
];

/** Human-hold labels a `fromAny` reframe leaves in place (the old reframe script never touched them). */
const FROM_ANY_KEEPS: readonly string[] = [L.readyForHuman, L.needsInfo, L.needsResearch];

/** Pseudo-target: clear the state label, add nothing. */
export const NONE_STATE = "none";
/** Terminal pseudo-target: strip state labels, then close the issue. */
export const CLOSED_STATE = "closed";

export interface TransitionRow {
  from: string;
  to: string;
  /** Labels stamped on arrival; defaults to `[to]` for a real state, `[]` for none/closed. */
  add?: readonly string[];
}

const toClosed = [L.needsTriage, L.blocked, L.reframe, L.inProgress, L.readyForAgent, L.readyForHuman].map(
  (from): TransitionRow => ({ from, to: CLOSED_STATE }),
);

/** Exactly the moves the shipped Target playbooks and scripts perform. */
export const TARGET_TRANSITIONS: readonly TransitionRow[] = [
  // First states for an issue with no state label: in-progress (#5954), plus the two below.
  { from: NONE_STATE, to: L.inProgress },
  // /hydra-review fix-forward on a QA-passed issue (needs-qa -> none) whose open PR closes it; its only writer.
  { from: NONE_STATE, to: L.needsDevResume },
  // Entry for a Target issue born without a state label.
  { from: NONE_STATE, to: L.needsTriage },
  { from: L.readyForAgent, to: L.inProgress },
  { from: L.needsDevResume, to: L.needsQa },
  { from: L.inProgress, to: NONE_STATE },
  { from: L.needsQa, to: NONE_STATE },
  // QA FAIL bounce: the reframe pair (reframe + companion ready-for-human).
  { from: L.needsQa, to: L.reframe, add: [L.reframe, L.readyForHuman] },
  { from: L.inProgress, to: L.reframe },
  { from: L.readyForAgent, to: L.reframe },
  { from: L.needsTriage, to: L.readyForAgent },
  { from: L.needsTriage, to: L.readyForHuman },
  { from: L.blocked, to: L.readyForAgent },
  { from: L.reframe, to: L.readyForAgent },
  // /hydra-review operator exit from a bare ready-for-human row (#5909).
  { from: L.readyForHuman, to: L.readyForAgent },
  // /hydra-review operator exit: hold a bare ready-for-human row behind an open blocker (#6124).
  { from: L.readyForHuman, to: L.blocked },
  // /hydra-review fix-forward (#4739): an open PR closes the issue, so dev_target resumes it.
  { from: L.reframe, to: L.needsDevResume },
  { from: L.inProgress, to: L.needsQa },
  { from: L.inProgress, to: L.readyForAgent },
  // A build ending with no PR releases its own claim into a hold state (#5986).
  { from: L.inProgress, to: L.readyForHuman },
  { from: L.inProgress, to: L.blocked },
  // Operator-session move for a held issue already back in the ready lane (#5986).
  { from: L.readyForAgent, to: L.readyForHuman },
  { from: L.readyForAgent, to: L.blocked },
  ...toClosed,
];

export type MoveCode =
  | "fetch-failed"
  | "not-an-issue"
  | "issue-closed"
  | "state-missing"
  | "state-ambiguous"
  | "unknown-target-state"
  | "illegal-transition"
  | "blocker-unconfirmed"
  | "orchestrator-repo-refused"
  | "target-unresolved"
  | "write-failed"
  | "write-unverified";

export interface GhResponse {
  ok: boolean;
  status: number;
  json?: unknown;
  text?: string;
}

export interface GhAdapter {
  api(method: string, path: string, body?: unknown): GhResponse;
}

export interface MoveRequest {
  issue: number;
  /**
   * The Target whose board holds the issue, by registry id. Omitted means the
   * single active Target; an unknown or retired id is `target-unresolved`.
   */
  targetId?: string;
  to: string;
  /** state_reason for a `closed` move; defaults to `completed`. */
  closeReason?: "completed" | "not_planned";
  /**
   * Normalise path, honoured ONLY for `to: "reframe"`: skip state detection and
   * the table, strip every state label and stamp `reframe`. Reframe is a STOP
   * signal from a grounding preflight and must land from any open state (the
   * old script's unconditional clear-and-stamp). Closed issues stay refused.
   */
  fromAny?: true;
}

export type MoveResult =
  | { ok: true; issue: number; from: string; to: string; labels: string[]; noop?: true }
  | { ok: false; issue: number; code: MoveCode; written: boolean };

interface IssueShape {
  state?: string;
  body?: unknown;
  labels?: unknown;
  pull_request?: unknown;
}

function labelNames(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const l of raw) {
    const name = typeof l === "string" ? l : (l as { name?: unknown } | null)?.name;
    if (typeof name !== "string") return null;
    out.push(name);
  }
  return out;
}

/** The current state of an issue's label set, or the refusal code. */
function detectState(labels: readonly string[]): { state: string } | { code: MoveCode } {
  const present = TARGET_STATES.filter((s) => labels.includes(s));
  if (present.length === 0) return { code: "state-missing" };
  if (present.length === 1) return { state: present[0] };
  // The Target's reframe pair reads as `reframe` (ADR-0031 D4/D5); a fromAny reframe
  // may also leave needs-info / needs-research beside it (human-hold companions).
  if (present.includes(L.reframe) && present.every((s) => s === L.reframe || FROM_ANY_KEEPS.includes(s))) {
    return { state: L.reframe };
  }
  return { code: "state-ambiguous" };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/**
 * A move into `blocked` is allowed only when the anchor names an OPEN blocker
 * (`Blocked by #N`) whose own body does not name the anchor as its blocker.
 * Anything unconfirmable returns false; the caller refuses.
 */
function blockerConfirmed(issue: number, anchorBody: unknown, repo: string, adapter: GhAdapter): boolean {
  for (const n of extractStrictBlockerRefs(typeof anchorBody === "string" ? anchorBody : null)) {
    if (n === issue) continue;
    const res = adapter.api("GET", `repos/${repo}/issues/${n}`);
    const other = res.ok && res.json && typeof res.json === "object" ? (res.json as IssueShape) : null;
    if (!other || other.pull_request || other.state !== "open") continue;
    if (extractStrictBlockerRefs(typeof other.body === "string" ? other.body : null).includes(issue)) continue;
    return true;
  }
  return false;
}

/** Move a Target issue between board states in one label write. Never throws. */
export function moveTargetBoardIssue(req: MoveRequest, adapter: GhAdapter): MoveResult {
  const { issue, to } = req;
  const fail = (code: MoveCode, written = false): MoveResult => ({ ok: false, issue, code, written });

  const found = req.targetId === undefined ? resolveCurrentTarget() : lookupTarget(req.targetId);
  if (found.ok === false) return fail("target-unresolved");
  const { repo } = found.target;
  if (repo === resolveGithubRepo()) return fail("orchestrator-repo-refused");
  if (to !== NONE_STATE && to !== CLOSED_STATE && !TARGET_STATES.includes(to)) {
    return fail("unknown-target-state");
  }

  const base = `repos/${repo}/issues/${issue}`;
  const got = adapter.api("GET", base);
  const body = got.ok && got.json && typeof got.json === "object" ? (got.json as IssueShape) : null;
  const current = body ? labelNames(body.labels) : null;
  if (!body || !current) return fail("fetch-failed");
  if (body.pull_request) return fail("not-an-issue");

  if (body.state === "closed") {
    return to === CLOSED_STATE
      ? { ok: true, issue, from: CLOSED_STATE, to, labels: current, noop: true }
      : fail("issue-closed");
  }

  let from: string;
  let adds: readonly string[];
  // Labels the move clears; the fromAny path narrows it so human-hold labels survive.
  let stripped: readonly string[] = TARGET_STATES;
  if (req.fromAny === true && to === L.reframe) {
    stripped = TARGET_STATES.filter((s) => !FROM_ANY_KEEPS.includes(s));
    const present = stripped.filter((s) => current.includes(s));
    from = present.length === 0 ? NONE_STATE : present.join("+");
    adds = [L.reframe];
  } else {
    const detected = detectState(current);
    if ("state" in detected) {
      from = detected.state;
    } else {
      // A stateless issue moves only where a table row leaves NONE_STATE.
      const enters = TARGET_TRANSITIONS.some((r) => r.from === NONE_STATE && r.to === to);
      if (detected.code !== "state-missing" || !enters) return fail(detected.code);
      from = NONE_STATE;
    }
    if (from === to) return { ok: true, issue, from, to, labels: current, noop: true };

    const row = TARGET_TRANSITIONS.find((r) => r.from === from && r.to === to);
    if (!row) return fail("illegal-transition");
    if (to === L.blocked && !blockerConfirmed(issue, body.body, repo, adapter)) return fail("blocker-unconfirmed");
    adds = row.add ?? (to === NONE_STATE || to === CLOSED_STATE ? [] : [to]);
  }
  // Derived from the GET set; only state labels are filtered, flags survive.
  // Known race: GET-then-PUT of the whole set drops a label another writer adds
  // between the two calls; accepted because one lane owns a Target issue at a time.
  const next = [...current.filter((l) => !stripped.includes(l)), ...adds];

  const put = adapter.api("PUT", `${base}/labels`, { labels: next });
  if (!put.ok) return fail("write-failed");
  const echoed = labelNames(put.json);
  if (!echoed || !sameSet(echoed, next)) return fail("write-unverified", true);

  if (to === CLOSED_STATE) {
    const patch = adapter.api("PATCH", base, {
      state: "closed",
      state_reason: req.closeReason ?? "completed",
    });
    if (!patch.ok) return fail("write-failed", true);
  }
  return { ok: true, issue, from, to, labels: next };
}
