/**
 * scripts/usage-parity.ts — the parity check (ADR-0048 Decision 4, issue #6072).
 *
 *   node --experimental-strip-types scripts/usage-parity.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *
 * Read-only. Compares first-party total tokens (input + output + cache read +
 * cache creation) from the transcript fold against the usage-event ledger, per
 * UTC day and per model family, over a window of complete consecutive UTC days
 * (default 2026-12-25 through 2026-12-31). Pass = every day's all-family total
 * within DAY_TOLERANCE AND the window total within WINDOW_TOLERANCE. The
 * thresholds are constants, never flags (operator ruling, 2026-12-23).
 *
 * Exit 0 = pass, 1 = fail (gap table printed), 2 = usage error or
 * `window-incomplete` (the window contains today's UTC date or a later day).
 */
import { readFile } from "node:fs/promises";
import { parseTranscriptFile } from "../src/cost/transcript-fold.ts";
import { listTranscriptFiles, projectsRoot } from "../src/transcript-store.ts";
import { MODEL_FAMILIES, isForeignProviderModel, modelToFamily, type ModelFamily } from "../src/cost/token-math.ts";
import { listOtelUsage } from "../src/redis/otel-usage.ts";
import { loadDrainerConfig } from "../src/glm/drainer-config.ts";
import { foreignPrefixesFor, isProvidersFailure, loadWorkerProvidersFromFile } from "../src/glm/providers.ts";

export const DAY_TOLERANCE = 0.05;
export const WINDOW_TOLERANCE = 0.02;
const DAY_MS = 86_400_000;

type DayFamily = Map<string, Record<ModelFamily, number>>;

function emptyFamilies(): Record<ModelFamily, number> {
  return { opus: 0, sonnet: 0, haiku: 0, unknown: 0 };
}

function add(into: DayFamily, tsMs: number, family: ModelFamily, tokens: number): void {
  const day = new Date(tsMs).toISOString().slice(0, 10);
  const row = into.get(day) ?? emptyFamilies();
  row[family] += tokens;
  into.set(day, row);
}

const sum = (r: Record<ModelFamily, number>): number => MODEL_FAMILIES.reduce((a, f) => a + r[f], 0);

/** Relative gap of `ledger` from `fold`, against the larger side; 0 when both are 0. */
export function relativeGap(fold: number, ledger: number): number {
  const base = Math.max(fold, ledger);
  return base === 0 ? 0 : Math.abs(fold - ledger) / base;
}

export interface ParityVerdict {
  pass: boolean;
  days: { day: string; fold: number; ledger: number; gap: number; ok: boolean }[];
  windowFold: number;
  windowLedger: number;
  windowGap: number;
  windowOk: boolean;
}

/** Pure verdict over per-day first-party totals. */
export function judge(days: readonly string[], fold: DayFamily, ledger: DayFamily): ParityVerdict {
  const rows = days.map((day) => {
    const f = sum(fold.get(day) ?? emptyFamilies());
    const l = sum(ledger.get(day) ?? emptyFamilies());
    const gap = relativeGap(f, l);
    return { day, fold: f, ledger: l, gap, ok: gap <= DAY_TOLERANCE };
  });
  const windowFold = rows.reduce((a, r) => a + r.fold, 0);
  const windowLedger = rows.reduce((a, r) => a + r.ledger, 0);
  const windowGap = relativeGap(windowFold, windowLedger);
  const windowOk = windowGap <= WINDOW_TOLERANCE;
  return { pass: rows.every((r) => r.ok) && windowOk, days: rows, windowFold, windowLedger, windowGap, windowOk };
}

function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<number> {
  const from = arg("--from", "2026-12-25");
  const to = arg("--to", "2026-12-31");
  const valid = /^\d{4}-\d{2}-\d{2}$/;
  if (!valid.test(from) || !valid.test(to) || Date.parse(to) < Date.parse(from)) {
    console.error("usage: usage-parity.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD]");
    return 2;
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (to >= todayUtc) {
    console.error(`window-incomplete: the window ends ${to} but today is ${todayUtc} (UTC); only complete days may be compared`);
    return 2;
  }
  const days = daysBetween(from, to);
  const sinceMs = Date.parse(from);
  const untilMs = Date.parse(to) + DAY_MS;

  const loaded = loadWorkerProvidersFromFile(loadDrainerConfig(process.env).providersFile ?? "");
  const foreignPrefixes = isProvidersFailure(loaded) ? undefined : foreignPrefixesFor(loaded.providers);

  const fold: DayFamily = new Map();
  let files = 0;
  for (const file of await listTranscriptFiles(projectsRoot())) {
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch (err) {
      console.error(`[usage-parity] unreadable transcript ${file}:`, err);
      continue;
    }
    files++;
    const parsed = parseTranscriptFile(content, sinceMs, () => ({ skill: "parity", dispatchKind: "interactive" }), { foreignPrefixes });
    for (const e of parsed.entry.entries) {
      if (e.foreign || e.tsMs < sinceMs || e.tsMs >= untilMs) continue;
      add(fold, e.tsMs, e.family, e.tokens.total);
    }
  }

  const ledger: DayFamily = new Map();
  for (const row of await listOtelUsage(sinceMs, untilMs)) {
    if (isForeignProviderModel(row.model, foreignPrefixes)) continue;
    add(ledger, row.tsMs, modelToFamily(row.model), row.input + row.output + row.cacheRead + row.cacheCreation);
  }

  const v = judge(days, fold, ledger);
  console.log(`usage-parity window ${from}..${to} UTC (${files} transcript files); day tolerance ${DAY_TOLERANCE * 100}%, window tolerance ${WINDOW_TOLERANCE * 100}%`);
  console.log("day        | fold tokens    | ledger tokens  | gap    | ok");
  for (const r of v.days) console.log(`${r.day} | ${String(r.fold).padStart(14)} | ${String(r.ledger).padStart(14)} | ${(r.gap * 100).toFixed(2).padStart(5)}% | ${r.ok}`);
  console.log(`window     | ${String(v.windowFold).padStart(14)} | ${String(v.windowLedger).padStart(14)} | ${(v.windowGap * 100).toFixed(2).padStart(5)}% | ${v.windowOk}`);
  console.log("per day and family (fold / ledger):");
  for (const day of days) {
    const f = fold.get(day) ?? emptyFamilies();
    const l = ledger.get(day) ?? emptyFamilies();
    console.log(`  ${day} ${MODEL_FAMILIES.map((m) => `${m}=${f[m]}/${l[m]}`).join(" ")}`);
  }
  console.log(`PARITY ${v.pass ? "PASS" : "FAIL"}`);
  return v.pass ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error("[usage-parity] crashed:", err);
      process.exit(2);
    },
  );
}
