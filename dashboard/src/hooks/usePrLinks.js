import { useCallback } from "react";
import { useTargets } from "./useTargets.js";
import { useTaxonomy } from "./useTaxonomy.js";
import { resolveDispatchPr } from "../lib/github-links.ts";

// One call site for "link this dispatch action's PR" (issue #6076). Joins the
// Target directory (GET /api/targets) with the taxonomy's per-class scope
// (GET /api/taxonomy/classes) so a component never hardcodes a repo and never
// parses a class-name suffix. Either source unknown => `url: null` and the
// component renders the number as plain text.
//
// @returns {(action: object, prNumber: unknown) => import("../lib/github-links.ts").ResolvedPr | null}
export function usePrLinks() {
  const { directory } = useTargets();
  const { taxonomy } = useTaxonomy();
  const scopeByClass = taxonomy?.scopeByClass ?? null;
  return useCallback(
    (action, prNumber) => resolveDispatchPr(action, prNumber, directory, scopeByClass),
    [directory, scopeByClass],
  );
}
