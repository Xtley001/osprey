/**
 * Regime detection: HOT / NEUTRAL / COLD from the top-20 pairs by open interest.
 */

import type { FundingRate } from '../types/funding';
import type { RegimeLabel, RegimeState } from '../types/account';
import { RATE_TIERS } from '../utils/constants';

/**
 * Trend band, in absolute hourly rate. A ratio band (avg > prev × 1.05)
 * inverts when the previous average is negative and is all noise near zero.
 */
export const REGIME_TREND_BAND = 0.000005;   // 0.0005%/hr

const HOUR_MS = 3_600_000;

/**
 * @param prevAvg    market average from the previous call (nextPrevAvg)
 * @param prevRegime label and start time from the previous call; omit on the first call
 * @returns `since`: when the returned label started. Pass it back next time.
 */
export function detectRegime(
  allRates: FundingRate[],
  prevAvg = 0,
  prevRegime?: { label: RegimeLabel; since: number },
  now = Date.now(),
): { regime: RegimeState; nextPrevAvg: number; since: number } {
  // Main-dex perps only: builder-dex (HIP-3) stocks and commodities have their own funding regimes.
  const top20 = allRates.filter(r => !r.dex)
    .sort((a, b) => b.openInterest - a.openInterest)
    .slice(0, 20);

  if (top20.length === 0) {
    return {
      regime: { label: 'NEUTRAL', marketAvgRate: 0, breadth: 0, trend: 'stable', hoursInRegime: 0, confidence: 0 },
      nextPrevAvg: 0,
      since: now,
    };
  }

  const marketAvgRate = top20.reduce((s, p) => s + p.currentRate, 0) / top20.length;

  // Breadth: % of top-20 with rate above CORE threshold
  const breadth = top20.filter(p => p.currentRate > RATE_TIERS.core).length / top20.length;

  const delta = marketAvgRate - prevAvg;
  const trend = delta > REGIME_TREND_BAND ? 'rising'
              : delta < -REGIME_TREND_BAND ? 'falling'
              : 'stable';

  const label = marketAvgRate > RATE_TIERS.hot  ? 'HOT'
              : marketAvgRate > RATE_TIERS.core  ? 'NEUTRAL'
              : 'COLD';

  const since = prevRegime && prevRegime.label === label && prevRegime.since <= now ? prevRegime.since : now;

  const stdDev = Math.sqrt(
    top20.reduce((s, p) => s + (p.currentRate - marketAvgRate) ** 2, 0) / top20.length
  );
  const confidence = Math.min(100, Math.round(100 - (stdDev / (marketAvgRate + 0.0001)) * 50));

  return {
    regime: { label, marketAvgRate, breadth, trend, hoursInRegime: (now - since) / HOUR_MS, confidence },
    nextPrevAvg: marketAvgRate,
    since,
  };
}

/**
 * shouldRotate — determines if rotating from current pair to bestPair is worth the cost.
 *
 * @param roundTripFees — sum of all 4 leg fees: perpTaker + spotTaker + perpMaker + spotMaker.
 *   NOT a single-leg taker fee.
 */
export function shouldRotate(
  currentRate:       number,
  bestRate:          number,
  notional:          number,
  roundTripFees:     number,   // full round-trip fee fraction (all 4 legs summed)
  minAdvantage:      number,   // minimum rate gain required
  maxBreakEvenHours: number,   // default caller value: 2.0h
): { rotate: boolean; breakEvenHours: number; gain: number } {
  const rateDiff       = bestRate - currentRate;
  // × 1: roundTripFees already covers all 4 legs
  const rotationCost   = notional * roundTripFees;
  const breakEvenHours = rateDiff > 0 ? rotationCost / (rateDiff * notional) : Infinity;
  const rotate         = rateDiff > minAdvantage && breakEvenHours < maxBreakEvenHours;
  const gain           = rotate ? (rateDiff * notional * 24) - rotationCost : 0;
  return { rotate, breakEvenHours, gain };
}
