/**
 * Standard venue fixtures and price paths for scenario tests.
 */
import { FakeHyperliquid, type FakeVenueConfig } from './fakeHyperliquid';

/**
 * A small universe that mirrors real HL structure:
 *   BTC → hedged by spot UBTC  (pair "@1")
 *   ETH → hedged by spot UETH  (pair "@2")
 *   PURR → hedged by spot PURR (legacy pair "PURR/USDC")
 *   NVDA → no HL spot hedge (TradFi-style perp)
 */
export function standardVenueConfig(overrides: Partial<FakeVenueConfig> = {}): FakeVenueConfig {
  return {
    perps: [
      { name: 'BTC',  szDecimals: 5, maxLeverage: 40, mark: 100_000, funding: 0.0002, openInterest: 20_000,     hedgeToken: 'UBTC' },
      { name: 'ETH',  szDecimals: 4, maxLeverage: 25, mark: 3_000,   funding: 0.0002, openInterest: 500_000,    hedgeToken: 'UETH' },
      { name: 'PURR', szDecimals: 0, maxLeverage: 5,  mark: 1,       funding: 0.0002, openInterest: 50_000_000, hedgeToken: 'PURR' },
      { name: 'NVDA', szDecimals: 3, maxLeverage: 10, mark: 180,     funding: 0.0002, openInterest: 100_000 },
    ],
    spotTokens: [
      { name: 'PURR', szDecimals: 0 },
      { name: 'UBTC', szDecimals: 5 },
      { name: 'UETH', szDecimals: 4 },
    ],
    spotPairs: [
      { base: 'PURR', mid: 1,       legacyName: 'PURR/USDC' },
      { base: 'UBTC', mid: 100_000 },
      { base: 'UETH', mid: 3_000 },
    ],
    perpUsdc: 5_000,
    spotUsdc: 5_000,
    ...overrides,
  };
}

export function standardVenue(overrides: Partial<FakeVenueConfig> = {}): FakeHyperliquid {
  return new FakeHyperliquid(standardVenueConfig(overrides));
}

/** Linear path from p0 to p1 over n steps (inclusive of p1, exclusive of p0). */
export function linearPath(p0: number, p1: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => p0 + (p1 - p0) * (i + 1) / n);
}

export const PRICE_PATHS = {
  flat:    (p: number, n = 10) => Array.from({ length: n }, () => p),
  pump30:  (p: number, n = 10) => linearPath(p, p * 1.3, n),
  dump30:  (p: number, n = 10) => linearPath(p, p * 0.7, n),
  gapUp:   (p: number)         => [p * 1.25],
  gapDown: (p: number)         => [p * 0.75],
  chop:    (p: number, n = 10) => Array.from({ length: n }, (_, i) => p * (i % 2 === 0 ? 1.03 : 0.97)),
};
