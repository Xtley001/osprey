/**
 * Portfolio-level types for multi-pair harvest engine.
 */

export interface PortfolioSummary {
  totalCapital:      number;
  capitalDeployed:   number;
  deploymentPct:     number;
  activePositions:   number;
  earningPerHour:    number;
  earningPerDay:     number;
  allTimeNet:        number;
  inceptionDays:     number;
  /** Realised, annualised from the live equity curve (net of actual fees). */
  liveAPY:           number;
  /** Projected GROSS (funding only) simple APY on capital in both legs. */
  simpleAPY:         number;
}

export interface PortfolioMetrics {
  summary:           PortfolioSummary;
  topPairs:          PairSummary[];
  regimeLabel:       'HOT' | 'NEUTRAL' | 'COLD';
  avgRateHr:         number;
  breadthPct:        number;    // % of top-20 pairs with positive funding
}

export interface PairSummary {
  symbol:        string;
  rateHr:        number;
  perpNotional:  number;
  earningPerHr:  number;
  hoursHeld:     number;
  netPnL:        number;
  tier:          'sub' | 'core' | 'elevated' | 'hot';
}

// Legacy alias for the shared wallet state.
export type { WalletState as WalletType } from './account';
