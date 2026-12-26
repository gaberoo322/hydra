import type { TradingProfile } from "./types.ts";

/**
 * The trading profiles of current and past Targets, in one place. Pure data: Distinctness and
 * Synergy compare a Prospect against these, and the propose prompt steers away from them. Not read
 * from the Target Registry (that holds no retired Target and would make the core do I/O).
 */
export interface ListedTargetProfile {
  targetId: string;
  profile: TradingProfile;
}

export const LISTED_TARGET_PROFILES: readonly ListedTargetProfile[] = [
  {
    targetId: "claw-street-bets",
    profile: {
      edgeSource: "price-pattern",
      instrumentClass: "crypto",
      venue: "Coinbase Advanced Trade",
      holdingPeriod: "intraday",
      requiredData: "OHLCV price history",
    },
  },
  {
    targetId: "hydra-betting",
    profile: {
      edgeSource: "outcome-forecast",
      instrumentClass: "prediction-market",
      venue: "Kalshi, Polymarket",
      holdingPeriod: "pre-game to settlement",
      requiredData: "sportsbook odds and sport statistics",
    },
  },
];
