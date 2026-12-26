/**
 * scripts/qa/pre-pr-trial-report.ts — the read-only report for the pre-PR review trial
 * (ADR-0046 amendment, 2026-12-25).
 *
 *   node --experimental-strip-types scripts/qa/pre-pr-trial-report.ts [--repo owner/name] [--limit 300]
 *
 * Folds the merged PRs that carry a `Pre-PR-Review:` record line into the trial / control /
 * trial-not-run buckets (`foldPrePrTrial`) and prints, per bucket, merged PRs, first-review pass
 * rate, mean rounds and tokens per merged PR, then whether both arms reached the end count and
 * whether the keep condition holds. It writes nothing: no GitHub write, no Redis write, no file.
 * Redis being unreachable degrades tokens to unknown and still exits 0; it never flips the switch.
 */
import { resolveGithubRepo } from "../../src/github/repo-handle.ts";
import { closingIssuesInBody } from "../../src/github/pr-refs.ts";
import { foldPrePrTrial, type PrePrTrialReport, type TrialPrInput } from "../../src/qa/pre-pr-trial.ts";
import { intFlag, flagValue, isEntrypoint, runCli, isRecord } from "./_lib.ts";

export interface MergedPrRow {
  number: number;
  body: string;
}

export interface TrialReportDeps {
  /** Merged PRs whose body carries a record line. */
  listMergedPrs(limit: number): Promise<MergedPrRow[]>;
  /** Every comment and review body on the PR. */
  verdictBodies(pr: number): Promise<string[]>;
  /** Total tokens per anchor reference (`issue-N`); an absent key is unknown, null means the read failed. Never throws. */
  tokensByAnchor(): Promise<Map<string, number | null> | null>;
}

export interface TrialReportResult extends PrePrTrialReport {
  /** Merged PRs the search returned (those without a record line fall in no bucket). */
  scanned: number;
  degraded: string[];
}

export async function buildTrialReport(deps: TrialReportDeps, limit: number): Promise<TrialReportResult> {
  const degraded: string[] = [];
  const rows = await deps.listMergedPrs(limit);
  const read = await deps.tokensByAnchor();
  if (read === null) degraded.push("tokens-unavailable");
  const tokens = read ?? new Map<string, number | null>();
  const inputs: TrialPrInput[] = [];
  for (const row of rows) {
    const issue = closingIssuesInBody(row.body)[0] ?? null;
    inputs.push({
      pr: row.number,
      issue,
      body: row.body,
      verdictBodies: await deps.verdictBodies(row.number),
      tokens: issue === null ? null : (tokens.get(`issue-${issue}`) ?? null),
    });
  }
  return { ...foldPrePrTrial(inputs), scanned: rows.length, degraded };
}

if (isEntrypoint(import.meta.url)) {
  await runCli("pre-pr-trial-report", async () => {
    const argv = process.argv.slice(2);
    const repo = flagValue(argv, "--repo") ?? resolveGithubRepo();
    const limit = intFlag(argv, "--limit") ?? 300;
    const { ghJson } = await import("../../src/github/gh.ts");
    const { listDispatchOutcomes } = await import("../../src/redis/dispatch-outcomes.ts");
    const deps: TrialReportDeps = {
      async listMergedPrs(n) {
        const res = await ghJson<unknown>([
          "pr", "list", "--repo", repo, "--state", "merged", "--search", "Pre-PR-Review: in:body",
          "--limit", String(n), "--json", "number,body",
        ]);
        if (res.ok === false || !Array.isArray(res.data)) return [];
        return res.data.flatMap((r) =>
          isRecord(r) && typeof r.number === "number" ? [{ number: r.number, body: typeof r.body === "string" ? r.body : "" }] : [],
        );
      },
      async verdictBodies(pr) {
        const res = await ghJson<unknown>(["pr", "view", String(pr), "--repo", repo, "--json", "comments,reviews"]);
        if (res.ok === false || !isRecord(res.data)) return [];
        const bodies: string[] = [];
        for (const k of ["comments", "reviews"] as const) {
          const list = res.data[k];
          if (Array.isArray(list)) for (const c of list) if (isRecord(c) && typeof c.body === "string") bodies.push(c.body);
        }
        return bodies;
      },
      async tokensByAnchor() {
        const res = await listDispatchOutcomes({ sinceMs: 0 });
        if (res.ok === false) {
          console.error("[pre-pr-trial-report] WARN: token read failed — tokens unknown:", res.error);
          return null;
        }
        // Per anchor: the sum of every class's figures; one null figure makes the anchor unknown, as does no dev_orch record.
        const sums = new Map<string, number | null>();
        const hasDev = new Set<string>();
        for (const rec of res.records) {
          if (rec.anchorReference === null) continue;
          if (rec.className === "dev_orch") hasDev.add(rec.anchorReference);
          const prev = sums.get(rec.anchorReference);
          if (prev === null) continue;
          sums.set(rec.anchorReference, rec.tokens === null ? null : (prev ?? 0) + rec.tokens);
        }
        for (const k of [...sums.keys()]) if (!hasDev.has(k)) sums.set(k, null);
        return sums;
      },
    };
    return buildTrialReport(deps, limit);
  });
}
