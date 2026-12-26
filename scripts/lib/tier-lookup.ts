/**
 * scripts/lib/tier-lookup.ts — the one client for the live tier classifier
 * (`POST /api/tier`, issue #6248).
 *
 * The classifier service is the single tier authority: this client never
 * classifies locally, chunks the path list or combines per-chunk answers. The
 * list travels in a JSON body because a big PR's paths overflow Node's request
 * header limit when put in a GET query (HTTP 431).
 *
 * The outcome mapping lives here and nowhere else (QA preflight and the
 * hydra-dev child flow import it):
 *   - `ok`          — HTTP 200 carrying a numeric `tier`
 *   - `rejected`    — an HTTP response that is not a usable 200 (carries the status)
 *   - `unreachable` — no HTTP response at all
 * Never throws.
 */

export interface TierHttpResult {
  status: number;
  body: string;
}

/** A request to the orchestrator API; null when no HTTP response came back. */
export type TierHttp = (
  path: string,
  init?: { method: "POST"; body: string },
) => Promise<TierHttpResult | null>;

export type TierLookup =
  | { kind: "ok"; tier: number; reason: string }
  | { kind: "rejected"; status: number }
  | { kind: "unreachable" };

export const DEFAULT_TIER_API_BASE = "http://localhost:4000";

/** The production {@link TierHttp}: `fetch` against `apiBase` with a 5 s timeout; null on a transport failure. */
export function apiHttp(apiBase: string = DEFAULT_TIER_API_BASE): TierHttp {
  return async (path, init) => {
    try {
      const res = await fetch(`${apiBase}${path}`, {
        method: init?.method ?? "GET",
        ...(init ? { headers: { "content-type": "application/json" }, body: init.body } : {}),
        signal: AbortSignal.timeout(5000),
      });
      return { status: res.status, body: await res.text() };
    } catch (err) {
      console.error(`[api-http] ${init?.method ?? "GET"} ${path} unreachable:`, err);
      return null;
    }
  };
}

function parseTierBody(body: string): { tier: number; reason: string } | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.tier !== "number") return null;
    return { tier: rec.tier, reason: typeof rec.reason === "string" ? rec.reason : "" };
  } catch (err) {
    console.error("[tier-lookup] unparseable tier response body:", err);
    return null;
  }
}

/** Classify `files` through the live service. */
export async function lookupTier(files: readonly string[], http: TierHttp): Promise<TierLookup> {
  const res = await http("/api/tier", { method: "POST", body: JSON.stringify({ files }) });
  if (res === null) return { kind: "unreachable" };
  if (res.status !== 200) return { kind: "rejected", status: res.status };
  const parsed = parseTierBody(res.body);
  return parsed === null ? { kind: "rejected", status: res.status } : { kind: "ok", ...parsed };
}
