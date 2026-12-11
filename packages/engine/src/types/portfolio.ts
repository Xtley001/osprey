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

// Phase 1 / N-NEW-01: WalletType removed — was a third, incompatible wallet
// shape. Use canonical WalletState from '../types/account' everywhere.
// Kept as a type alias here for any legacy reference; remove on next cleanup.
export type { WalletState as WalletType } from './account';
