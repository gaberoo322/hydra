/**
 * watchdog/fetch-json.ts — the watchdog's one bounded JSON GET/POST helper
 * (consumers: the liveness adapter and the scheduler-stop port). A leaf: no
 * imports from the rest of src/watchdog.
 */

/** Bound on every watchdog HTTP call (also the tunnel probe's bound). */
export const HTTP_TIMEOUT_MS = 5_000;

/** JSON body of a 2xx fetch, or `null` on a transport failure, non-2xx, or unparseable body. */
export async function fetchJson(url: string, init?: RequestInit): Promise<unknown | null> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) return null;
    return JSON.parse(await res.text());
  } catch {
    /* intentional: a transport/parse failure IS the failed arm of the read; the verdict log names it */
    return null;
  }
}
