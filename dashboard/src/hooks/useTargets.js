import { useState, useEffect } from "react";
import { API_BASE } from "../lib/autopilot-format.js";
import { parseTargetDirectory } from "../lib/github-links.ts";

// The Target directory (issue #6076, ADR-0048 Decision 6): the registry's
// (id, repo, lifecycle) rows plus the Orchestrator repo and the single active
// Target's id, served by GET /api/targets. Every PR/issue link and the board's
// Target selector resolve through it — no component hardcodes a repo.
//
// Same loading / ready / unknown idiom as useTaxonomy (ADR-0034 §5 trust
// contract): a failed, degraded or malformed answer is `unknown` with
// `directory: null`, and every Target-scope link renders as plain text. Never
// throws.

/**
 * @returns {{
 *   directory: null | import("../lib/github-links.ts").TargetDirectory,
 *   status: "loading" | "ready" | "unknown",
 * }}
 */
export function useTargets() {
  const [state, setState] = useState({ directory: null, status: "loading" });
  useEffect(() => {
    let cancelled = false;
    const unknown = () => {
      if (!cancelled) setState({ directory: null, status: "unknown" });
    };
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/targets`);
        if (!res.ok) {
          console.error(`[useTargets] GET /targets answered ${res.status} — directory UNKNOWN`);
          unknown();
          return;
        }
        const directory = parseTargetDirectory(await res.json());
        if (cancelled) return;
        if (!directory) {
          console.error("[useTargets] GET /targets degraded or malformed — directory UNKNOWN");
          unknown();
          return;
        }
        setState({ directory, status: "ready" });
      } catch (err) {
        console.error("[useTargets] GET /targets failed — directory UNKNOWN", err);
        unknown();
      }
    })();
    return () => { cancelled = true; };
  }, []);
  return state;
}
