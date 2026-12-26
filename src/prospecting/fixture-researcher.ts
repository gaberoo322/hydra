import { emptyEvidence } from "./lenses.ts";
import { parseProposal } from "./researcher-schema.ts";
import type {
  Brief,
  BudgetExhausted,
  LensEvidence,
  Prospect,
  ProspectResearcher,
  ResearchedLens,
} from "./types.ts";

export interface FixtureResearcherTable {
  /** What `propose()` returns. */
  prospects: Prospect[] | BudgetExhausted;
  /**
   * Raw researcher JSON for `propose()`. When set it goes through the production proposal parser
   * in place of `prospects`, so an incomplete item is dropped exactly as the real adapter drops it.
   */
  proposalJson?: unknown;
  /** Canned `investigate()` results keyed by prospect name, then lens. */
  lenses?: Record<string, Partial<Record<ResearchedLens, LensEvidence>>>;
  /** After this many calls (propose included) every call returns `budget-exhausted`. */
  callBudget?: number;
}

export interface FixtureResearcher extends ProspectResearcher {
  /** Recorded call log, in call order. */
  readonly calls: string[];
  /** Names of the `proposalJson` items the proposal parser dropped, in proposal order. */
  readonly dropped: string[];
}

const BUDGET: BudgetExhausted = { kind: "budget-exhausted" };

export function createFixtureResearcher(table: FixtureResearcherTable): FixtureResearcher {
  const calls: string[] = [];
  const dropped: string[] = [];
  const spent = (): boolean => table.callBudget !== undefined && calls.length >= table.callBudget;
  return {
    calls,
    dropped,
    async propose(_brief: Brief) {
      if (spent()) return BUDGET;
      calls.push("propose");
      if (table.proposalJson === undefined) return table.prospects;
      const parsed = parseProposal(table.proposalJson);
      if (parsed.ok === false) return [];
      dropped.push(...parsed.value.dropped.map((d) => d.name));
      return parsed.value.prospects;
    },
    async investigate(lens: ResearchedLens, prospect: Prospect) {
      if (spent()) return BUDGET;
      calls.push(`${lens}:${prospect.name}`);
      return table.lenses?.[prospect.name]?.[lens] ?? emptyEvidence(lens);
    },
  };
}
