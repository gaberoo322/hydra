import type { EvidenceRecord, Measure } from "./types.ts";

export type EvidenceCheck = { ok: true } | { ok: false; reason: string };

/** Cutoff = `now` minus 12 calendar months (UTC). */
function twelveMonthsBefore(now: Date): Date {
  const d = new Date(now.getTime());
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d;
}

/** Form and age only. The core never fetches or matches the quote to a value. */
export function checkEvidence(rec: EvidenceRecord | null | undefined, now: Date): EvidenceCheck {
  if (!rec) return { ok: false, reason: "missing" };
  let url: URL;
  try {
    url = new URL(rec.url);
  } catch {
    // intentional: an unparseable URL is the expected "bad-url" outcome, reported as a gap
    return { ok: false, reason: "bad-url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "bad-url" };
  const t = typeof rec.retrievedAt === "string" ? Date.parse(rec.retrievedAt) : Number.NaN;
  if (Number.isNaN(t)) return { ok: false, reason: "bad-date" };
  if (t > now.getTime()) return { ok: false, reason: "future-date" };
  if (t < twelveMonthsBefore(now).getTime()) return { ok: false, reason: "stale-date" };
  if (typeof rec.quote !== "string" || rec.quote.trim() === "") return { ok: false, reason: "no-quote" };
  return { ok: true };
}

export function checkMeasure(m: Measure | null | undefined, now: Date): EvidenceCheck {
  if (!m) return { ok: false, reason: "missing" };
  if (!Number.isFinite(m.low) || !Number.isFinite(m.high) || m.low > m.high || m.low < 0) {
    return { ok: false, reason: "bad-number" };
  }
  return checkEvidence(m, now);
}

export function hasWellFormedEvidence(records: EvidenceRecord[] | undefined, now: Date): boolean {
  return (records ?? []).some((r) => checkEvidence(r, now).ok);
}
