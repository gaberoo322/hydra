export { assess, scout } from "./engine.ts";
export { createClaudeResearcher } from "./claude-researcher.ts";
export type { ClaudeResearcher } from "./claude-researcher.ts";
export { decodeSlateNames, renderAssessment, renderSlate } from "./render.ts";
export { parseTradingProfile } from "./researcher-schema.ts";
export { EDGE_SOURCES, INSTRUMENT_CLASSES } from "./types.ts";
export type {
  Brief,
  Lens,
  LensEvidence,
  Measure,
  Prospect,
  TradingProfile,
  ValidationExperiment,
} from "./types.ts";
