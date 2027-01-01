/**
 * Usage parity check (issue #6072, ADR-0048 Decision 4) — READ-ONLY.
 *
 * Compares first-party total tokens (input + output + cache read + cache
 * creation) from the transcript fold against the usage-event ledger, per UTC
 * day and per model family, over a window of complete UTC days. This script
 * exists only to gate the transcript-fold deletion; the deletion commit removes
 * it together with the fold it imports.
 *
 * Pass mark (operator ruling 2026-12-23): every day's all-family total within
 * 5% AND the window total within 2%. The thresholds are constants, never flags.
 *
 * Usage: npx tsx scripts/usage-parity.ts [--from YYYY-MM-DD --to YYYY-MM-DD]
 * Exit 0 = pass, 1 = fail (gap table printed), 2 = bad or incomplete window
 * (`window-incomplete`) or unreadable inputs.
 *
 * Writes nothing to Redis, disk or GitHub.
 */
import { readFile, stat } from "node:fs/promises";
import { parseTranscriptFile } from "../src/cost/transcript-fold.ts";
import { projectsRoot } from "../src/cost/transcript-scan.ts";
import { MODEL_FAMILIES } from "../src/cost/transcript-fold.ts";
import { modelToFamily, type ModelFamily } from "../src/cost/token-math.ts";
import { listTranscriptFiles } from "../src/transcript-store.ts";
import { isFirstPartyModelName } from "../src/glm/providers.ts";
import { listOtelUsage } from "../src/redis/otel-usage.ts";
import { logger } from "../src/logger.ts";

export const DAY_TOLERANCE = 0.05;
export const TOTAL_TOLERANCE = 0.02;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FROM = "2026-12-25";
const DEFAULT_TO = "2026-12-31";

type Tally = Record<string, Record<ModelFamily, number>>;

export interface ParityRow {
  day: string;
  family: ModelFamily | "all";
  transcript: number;
  ledger: number;
  gap: number | null;
}

export interface ParityResult {
  pass: boolean;
  rows: ParityRow[];
  failures: string[];
}

function emptyFamilies(): Record<ModelFamily, number> {
  return { opus: 0, sonnet: 0, haiku: 0, unknown: 0 };
}

function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function gapOf(transcript: number, ledger: number): number | null {
  if (transcript === 0 && ledger === 0) return 0;
  if (transcript === 0) return null;
  return Math.abs(ledger - transcript) / transcript;
}

function sum(f: Record<ModelFamily, number>): number {
  return MODEL_FAMILIES.reduce((a, fam) => a + f[fam], 0);
}

/** Pure comparison of two per-day/per-family tallies over `days`. */
export function compareParity(days: readonly string[], transcript: Tally, ledger: Tally): ParityResult {
  const rows: ParityRow[] = [];
  const failures: string[] = [];
  const totalT = emptyFamilies();
  const totalL = emptyFamilies();
  for (const day of days) {
    const t = transcript[day] ?? emptyFamilies();
    const l = ledger[day] ?? emptyFamilies();
    for (const fam of MODEL_FAMILIES) {
      totalT[fam] += t[fam];
      totalL[fam] += l[fam];
      rows.push({ day, family: fam, transcript: t[fam], ledger: l[fam], gap: gapOf(t[fam], l[fam]) });
    }
    const dayGap = gapOf(sum(t), sum(l));
    rows.push({ day, family: "all", transcript: sum(t), ledger: sum(l), gap: dayGap });
    if (dayGap === null || dayGap > DAY_TOLERANCE) failures.push(`${day}: all-family gap exceeds ${DAY_TOLERANCE * 100}%`);
  }
  for (const fam of MODEL_FAMILIES) {
    rows.push({ day: "total", family: fam, transcript: totalT[fam], ledger: totalL[fam], gap: gapOf(totalT[fam], totalL[fam]) });
  }
  const totalGap = gapOf(sum(totalT), sum(totalL));
  rows.push({ day: "total", family: "all", transcript: sum(totalT), ledger: sum(totalL), gap: totalGap });
  if (totalGap === null || totalGap > TOTAL_TOLERANCE) failures.push(`window total gap exceeds ${TOTAL_TOLERANCE * 100}%`);
  return { pass: failures.length === 0, rows, failures };
}

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const from = argOf("--from") ?? DEFAULT_FROM;
  const to = argOf("--to") ?? DEFAULT_TO;
  const startMs = Date.parse(`${from}T00:00:00Z`);
  const endMs = Date.parse(`${to}T00:00:00Z`) + DAY_MS;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    console.error("bad-window: --from/--to must be YYYY-MM-DD with from <= to");
    return 2;
  }
  if (endMs > Date.parse(`${utcDay(Date.now())}T00:00:00Z`)) {
    console.error(`window-incomplete: ${from}..${to} contains today's UTC date or a later day`);
    return 2;
  }
  const days: string[] = [];
  for (let d = startMs; d < endMs; d += DAY_MS) days.push(utcDay(d));

  const transcript: Tally = {};
  const files = await listTranscriptFiles(projectsRoot());
  for (const file of files) {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch (err) {
      logger.warn({ err, file }, "[usage-parity] stat failed; skipping file");
      continue;
    }
    if (mtimeMs < startMs) continue;
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch (err) {
      logger.warn({ err, file }, "[usage-parity] read failed; skipping file");
      continue;
    }
    const parsed = parseTranscriptFile(content, startMs, () => ({ skill: "parity", dispatchKind: "interactive" }));
    for (const e of parsed.entry.entries) {
      if (e.foreign || e.tsMs >= endMs) continue;
      const row = (transcript[utcDay(e.tsMs)] ??= emptyFamilies());
      row[e.family as ModelFamily] += e.tokens.total;
    }
  }

  const ledger: Tally = {};
  for (const r of await listOtelUsage(startMs, endMs)) {
    if (r.model !== null && !isFirstPartyModelName(r.model)) continue;
    const row = (ledger[utcDay(r.tsMs)] ??= emptyFamilies());
    row[modelToFamily(r.model)] += r.input + r.output + r.cacheRead + r.cacheCreation;
  }

  const result = compareParity(days, transcript, ledger);
  console.log(`usage parity ${from}..${to} (day<=${DAY_TOLERANCE * 100}%, total<=${TOTAL_TOLERANCE * 100}%)`);
  console.log("| day | family | transcript | ledger | gap |");
  console.log("|---|---|---:|---:|---:|");
  for (const r of result.rows) {
    console.log(`| ${r.day} | ${r.family} | ${r.transcript} | ${r.ledger} | ${r.gap === null ? "n/a" : (r.gap * 100).toFixed(2) + "%"} |`);
  }
  console.log(result.pass ? "PARITY PASS" : `PARITY FAIL: ${result.failures.join("; ")}`);
  return result.pass ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      logger.error({ err }, "[usage-parity] crashed");
      process.exit(2);
    });
}
