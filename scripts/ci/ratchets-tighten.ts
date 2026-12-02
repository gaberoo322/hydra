/**
 * Tighten every registry baseline at once (issue #5774, parent epic #5772).
 *
 *   npm run ratchets:tighten
 *
 * Walks the Ratchet registry and, for each `ratchet` row with a ceiling polarity, lowers every
 * stale baseline row to the measured tree (`Ratchet.tighten`). It never raises a count and never
 * adds a row: a key over its ceiling (or new) is left at its baseline value, named in the output
 * and turned into exit 1, while every other stale row in the same file is still lowered. External,
 * fixture and floor rows are skipped. A measure or baseline read failure for one ratchet is
 * reported, the walk continues, and the process exits 2.
 *
 * Exit 0 clean, 1 at least one row blocked, 2 a crash or usage error. A second run on an unchanged
 * tree writes nothing.
 *
 * `--json` (issue #5775, the scheduled ratchet-tighten chore): the human lines go to stderr and
 * exactly one JSON line, the `TightenAllResult`, goes to stdout. `files` names every baseline file
 * written, `baselines` every ceiling-polarity baseline walked, `crashedIds` every crashed ratchet.
 */
import { RATCHETS, type RatchetRow } from "./ratchets.ts";
import { isCliEntrypoint, REPO_ROOT } from "./seam-check-lib.ts";

export interface TightenAllResult {
  code: 0 | 1 | 2;
  written: number;
  lowered: number;
  removed: number;
  blocked: number;
  crashed: number;
  skipped: number;
  /** Baseline paths written this run (each a member of `baselines`). */
  files: string[];
  /** Every ceiling-polarity baseline path the walk visited, written or not. */
  baselines: string[];
  /** Policy ids of the ratchets whose measure, read or write crashed. */
  crashedIds: string[];
}

function show(key: string): string {
  const s = key.split("\t").join(" | ");
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}

export async function tightenAll(
  rows: readonly RatchetRow[],
  root: string,
  log: (line: string) => void,
): Promise<TightenAllResult> {
  const out: TightenAllResult = { code: 0, written: 0, lowered: 0, removed: 0, blocked: 0, crashed: 0, skipped: 0, files: [], baselines: [], crashedIds: [] };
  for (const row of rows) {
    if (row.kind !== "ratchet" || row.ratchet.policy.polarity !== "ceiling") {
      out.skipped++;
      continue;
    }
    const { policy } = row.ratchet;
    out.baselines.push(policy.baseline);
    const r = await row.ratchet.tighten(root);
    if (r.crashed) {
      out.crashed++;
      out.crashedIds.push(policy.id);
      log(r.advice);
      continue;
    }
    if (r.written) {
      out.written++;
      out.files.push(policy.baseline);
    }
    for (const l of r.lowered) log(`[${policy.id}] ${policy.baseline}: lowered ${show(l.key)} ${l.from} -> ${l.to}`);
    for (const k of r.removed) log(`[${policy.id}] ${policy.baseline}: removed ${show(k)}`);
    if (r.blocked.length > 0) {
      log(`[${policy.id}] ${policy.baseline}: ${r.blocked.length} row(s) over the ceiling left untouched:`);
      for (const b of r.blocked) log(`  - ${show(b.key)} (baseline ${b.baseline}, measured ${b.measured})`);
    }
    out.lowered += r.lowered.length;
    out.removed += r.removed.length;
    out.blocked += r.blocked.length;
  }
  out.code = out.crashed > 0 ? 2 : out.blocked > 0 ? 1 : 0;
  log(
    `ratchets-tighten: ${out.written} file(s) written, ${out.lowered} lowered, ${out.removed} removed, ` +
      `${out.blocked} blocked, ${out.crashed} crashed, skipped ${out.skipped} external/fixture/floor row(s)`,
  );
  return out;
}

export async function main(
  argv: readonly string[],
  rows: readonly RatchetRow[] = RATCHETS,
  root: string = REPO_ROOT,
): Promise<number> {
  const flag = argv.find((a) => a.startsWith("--") && a !== "--json");
  if (flag) {
    console.error(`ratchets-tighten: unknown flag ${flag}; usage: npm run ratchets:tighten [-- --json]`);
    return 2;
  }
  if (argv.includes("--json")) {
    const res = await tightenAll(rows, root, (l) => console.error(l));
    console.log(JSON.stringify(res));
    return res.code;
  }
  return (await tightenAll(rows, root, (l) => console.log(l))).code;
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error("ratchets-tighten: crash:", err);
      process.exit(2);
    },
  );
}
