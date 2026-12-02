import { emptyEvidence } from "./lenses.ts";
import type {
  Brief,
  BudgetExhausted,
  Lens,
  LensEvidence,
  Prospect,
  ProspectResearcher,
} from "./types.ts";

export interface FixtureResearcherTable {
  /** What `propose()` returns. */
  prospects: Prospect[] | BudgetExhausted;
  /** Canned `investigate()` results keyed by prospect name, then lens. */
  lenses?: Record<string, Partial<Record<Lens, LensEvidence>>>;
  /** After this many calls (propose included) every call returns `budget-exhausted`. */
  callBudget?: number;
}

export interface FixtureResearcher extends ProspectResearcher {
  /** Recorded call log, in call order. */
  readonly calls: string[];
}

const BUDGET: BudgetExhausted = { kind: "budget-exhausted" };

export { emptyEvidence };

export function createFixtureResearcher(table: FixtureResearcherTable): FixtureResearcher {
  const calls: string[] = [];
  const spent = (): boolean => table.callBudget !== undefined && calls.length >= table.callBudget;
  return {
    calls,
    async propose(_brief: Brief) {
      if (spent()) return BUDGET;
      calls.push("propose");
      return table.prospects;
    },
    async investigate(lens: Lens, prospect: Prospect) {
      if (spent()) return BUDGET;
      calls.push(`${lens}:${prospect.name}`);
      return table.lenses?.[prospect.name]?.[lens] ?? emptyEvidence(lens);
    },
  };
}
