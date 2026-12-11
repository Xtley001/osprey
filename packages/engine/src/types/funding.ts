// funding.ts
export type RateHeat = 'cold' | 'warm' | 'hot' | 'fire';

/**
 * Categories, derived from venue metadata (see classifyPairCategory).
 * - Crypto:     perps on Hyperliquid's main dex
 * - HIP-3:      perps on builder-deployed dexes (perpDexs), incl. stocks and commodities
 * - Pre-launch: main-dex pairs flagged isPrelaunch
 * - All:        filter-only sentinel — never assigned to a pair
 */
export type Category = 'All' | 'Crypto' | 'HIP-3' | 'Pre-launch';
export type SortKey = 'rate' | 'oi' | 'volume' | 'annualYield';

export interface FundingRate {
  symbol: string;
  category: Exclude<Category, 'All'>;
  /** Builder dex name for HIP-3 perps ("xyz"); absent on the main dex. */
  dex?: string;
  price: number;
  change24h: number;
  currentRate: number;      // hourly % as decimal (0.0007 = 0.07%/hr)
  rate8hEquiv: number;      // 8h equivalent %
  annualYield: number;      // annualized % as decimal
  openInterest: number;     // USDC notional
  volume24h: number;        // USDC
  heat: RateHeat;
  trend: 'rising' | 'falling' | 'stable';
  persistenceHours: number; // consecutive hours above entryThreshold (for display/analytics)
  sparkline7d: number[];    // last 168 hourly rates (oldest first) for mini-chart
}

export interface FundingEvent {
  timestamp: number;
  rate: number;
  symbol: string;
}

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
