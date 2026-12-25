/**
 * scripts/target/experiment-escalations.ts — reconcile the Target's reported
 * experiment-loop escalations with the open escalation issues (issue #5829,
 * design concept INV-7).
 *
 *   npx tsx scripts/target/experiment-escalations.ts reconcile [--dry-run]
 *
 * Every key in the Target's `GET /api/experiment-loop/status` `escalations`
 * has exactly ONE open Target issue labelled `ready-for-human` +
 * `experiment-loop` whose body carries `<!-- hydra-experiment-escalation
 * key=<key> -->`; /hydra-review drains it with no change. An open issue whose
 * key the Target no longer reports is closed with a comment. The label and the
 * marker format live in src/autopilot/turn-snapshot/target-experiment.ts, which
 * also computes the `experiment_target_escalation_drift` signal this script
 * clears.
 *
 * This is the ONLY thing the `mode=escalate` dispatch runs: no ledger write, no
 * Target-side look, no branch, no PR. It never approves or rejects an
 * operator-gated packet. Fail closed: an unreadable status or issue list changes nothing.
 *
 * Prints exactly one JSON line. Exit 0 ok / 1 refused-or-failed / 2 usage.
 */

import { ghExecSync, isGhSyncFailure } from "../../src/github/exec.ts";
import { resolveCurrentTarget } from "../../src/target-registry.ts";
import {
  escalationMarker,
  EXPERIMENT_ESCALATION_FLAG_LABEL,
  EXPERIMENT_ESCALATION_STATE_LABEL,
  fetchExperimentStatus,
  openEscalationIssues,
  parseStatusResponse,
  type OpenEscalationIssue,
} from "../../src/autopilot/turn-snapshot/target-experiment.ts";
import { EscalationKeySchema, type ExperimentStatus } from "../../src/schemas/target-experiment-status.ts";
import { isEntrypoint } from "../lib/entrypoint.mjs";

type Escalation = ExperimentStatus["escalations"][number];

export interface ReconcilePlan {
  readonly create: readonly Escalation[];
  /** Open issues to close: keys no longer reported, plus duplicates of a reported key (the lowest number is kept). */
  readonly close: readonly (OpenEscalationIssue & { readonly reason: "no-longer-reported" | "duplicate" })[];
}

/** Pure: what to create and close so each reported key has exactly one open issue. */
export function planReconcile(escalations: readonly Escalation[], open: readonly OpenEscalationIssue[]): ReconcilePlan {
  const reported = new Set(escalations.map((e) => e.key));
  const keptByKey = new Map<string, OpenEscalationIssue>();
  const close: (OpenEscalationIssue & { reason: "no-longer-reported" | "duplicate" })[] = [];
  for (const issue of [...open].sort((a, b) => a.number - b.number)) {
    if (!reported.has(issue.key)) close.push({ ...issue, reason: "no-longer-reported" });
    else if (keptByKey.has(issue.key)) close.push({ ...issue, reason: "duplicate" });
    else keptByKey.set(issue.key, issue);
  }
  const seen = new Set<string>();
  const create = escalations.filter((e) => {
    if (keptByKey.has(e.key) || seen.has(e.key)) return false;
    seen.add(e.key);
    return true;
  });
  return { create, close };
}

/** The body of a new escalation issue. */
export function escalationBody(e: Escalation): string {
  const link = e.url ? `\n\nLink: ${e.url}` : "";
  return `${e.summary}${link}\n\n${escalationMarker(e.key)}\n`;
}

/** The `gh` writes, injectable for tests. Each returns an error string or null. */
export interface EscalationGh {
  listOpen(repo: string): { rows: unknown } | { error: string };
  ensureLabel(repo: string): string | null;
  create(repo: string, title: string, body: string): string | null;
  close(repo: string, issue: number, comment: string): string | null;
}

function gh(args: string[], input?: string): { ok: true; stdout: string } | { ok: false; error: string } {
  const res = ghExecSync(args, { stdin: input });
  if (isGhSyncFailure(res)) return { ok: false, error: res.stderr.trim() || `gh failed (${res.code})` };
  return { ok: true, stdout: res.data };
}

export const ghEscalationAdapter: EscalationGh = {
  listOpen(targetRepo) {
    const r = gh(["api", `repos/${targetRepo}/issues?labels=${EXPERIMENT_ESCALATION_FLAG_LABEL}&state=open&per_page=100`]);
    if (r.ok === false) return { error: r.error };
    try {
      return { rows: JSON.parse(r.stdout) };
    } catch (err) {
      console.error("[experiment-escalations] gh api returned non-JSON:", err);
      return { error: "unparseable issue list" };
    }
  },
  ensureLabel(targetRepo) {
    const r = gh(["label", "create", EXPERIMENT_ESCALATION_FLAG_LABEL, "--repo", targetRepo, "--force", "--description", "Experiment-loop escalation for the operator"]);
    return r.ok === false ? r.error : null;
  },
  create(targetRepo, title, body) {
    const r = gh([
      "issue", "create", "--repo", targetRepo, "--title", title, "--body-file", "-",
      "--label", EXPERIMENT_ESCALATION_STATE_LABEL, "--label", EXPERIMENT_ESCALATION_FLAG_LABEL,
    ], body);
    return r.ok === false ? r.error : null;
  },
  close(targetRepo, issue, comment) {
    const r = gh(["issue", "close", String(issue), "--repo", targetRepo, "--comment", comment]);
    return r.ok === false ? r.error : null;
  },
};

export interface ReconcileResult {
  readonly ok: boolean;
  readonly created: readonly string[];
  readonly closed: readonly number[];
  readonly errors: readonly string[];
}

/** Apply a plan through the adapter. Never throws; every failed write is an entry in `errors`. */
export function applyPlan(plan: ReconcilePlan, repo: string, adapter: EscalationGh): ReconcileResult {
  const errors: string[] = [];
  const created: string[] = [];
  const closed: number[] = [];
  if (plan.create.length > 0) {
    const labelErr = adapter.ensureLabel(repo);
    if (labelErr !== null) errors.push(`ensure-label: ${labelErr}`);
  }
  for (const e of plan.create) {
    if (!EscalationKeySchema.safeParse(e.key).success) {
      errors.push(`create ${JSON.stringify(e.key)}: key outside the marker grammar`);
      continue;
    }
    const err = adapter.create(repo, e.title, escalationBody(e));
    if (err === null) created.push(e.key);
    else errors.push(`create ${e.key}: ${err}`);
  }
  for (const c of plan.close) {
    const why = c.reason === "duplicate" ? "duplicate of an open issue for the same escalation key" : "the Target no longer reports this escalation";
    const err = adapter.close(repo, c.number, `Closing: ${why} (key \`${c.key}\`).`);
    if (err === null) closed.push(c.number);
    else errors.push(`close #${c.number}: ${err}`);
  }
  return { ok: errors.length === 0, created, closed, errors };
}

export async function runReconcile(argv: readonly string[], adapter: EscalationGh = ghEscalationAdapter): Promise<{ result: Record<string, unknown>; exit: number }> {
  const flags = argv.filter((a) => a.startsWith("--"));
  const positional = argv.filter((a) => !a.startsWith("--"));
  if (positional.length !== 1 || positional[0] !== "reconcile" || flags.some((f) => f !== "--dry-run")) {
    return { result: { ok: false, error: "usage: experiment-escalations.ts reconcile [--dry-run]" }, exit: 2 };
  }
  const current = resolveCurrentTarget();
  if (current.ok === false) return { result: { ok: false, error: `Target unresolved (${current.code}): ${current.errors.join("; ")}` }, exit: 1 };
  const { repo, webUrl } = current.target;
  if (webUrl === undefined) return { result: { ok: false, error: `Target '${current.target.id}' declares no webUrl` }, exit: 1 };
  let status;
  try {
    status = parseStatusResponse(await fetchExperimentStatus(webUrl));
  } catch (err) {
    /* intentional: fail closed — the refusal below carries the cause, nothing is mutated */
    return { result: { ok: false, error: `status read failed: ${err instanceof Error ? err.message : String(err)}` }, exit: 1 };
  }
  if (status.ok === false) return { result: { ok: false, error: `status unusable: ${status.reason}` }, exit: 1 };
  const listed = adapter.listOpen(repo);
  if ("error" in listed) return { result: { ok: false, error: `issue list failed: ${listed.error}` }, exit: 1 };
  const plan = planReconcile(status.value.escalations, openEscalationIssues(listed.rows));
  if (flags.includes("--dry-run")) {
    return { result: { ok: true, dryRun: true, create: plan.create.map((e) => e.key), close: plan.close.map((c) => c.number) }, exit: 0 };
  }
  const applied = applyPlan(plan, repo, adapter);
  return { result: { ...applied }, exit: applied.ok ? 0 : 1 };
}

if (isEntrypoint(import.meta.url)) {
  const { result, exit } = await runReconcile(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exit(exit);
}
