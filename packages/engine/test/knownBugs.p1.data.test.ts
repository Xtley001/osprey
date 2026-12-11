/**
 * Known P1 data and accounting bugs (PLAN.md A.2), against FakeHyperliquid.
 * Written as `it.fails` before the fix, flipped to `it` with it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { classifyTier, fetchFundingRates, fetchFundingHistory, resetHyperliquidClient, RATE_TIERS } from '../src';
import { standardVenue, type FakeHyperliquid } from '../src/testing';

let venue: FakeHyperliquid;
afterEach(() => { vi.unstubAllGlobals(); });

describe('P1-4 classifyTier', () => {
  it.fails("returns 'sub' below the core tier", () => {
    expect(classifyTier(RATE_TIERS.core * 0.5)).toBe('sub');
  });
  it("control: 'core' at the core tier", () => {
    expect(classifyTier(RATE_TIERS.core)).toBe('core');
  });
});

describe('P1-9 categories from perp dex metadata', () => {
  beforeEach(() => {
    venue = standardVenue({
      dexes: [{ name: 'xyz', perps: [{ name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10, mark: 400, funding: 0.0001 }] }],
    });
    vi.stubGlobal('fetch', venue.fetch);
    resetHyperliquidClient();
  });

  it.fails('a validator-listed perp named like a HIP-1 spot token (PURR) is Crypto, not HIP-3', async () => {
    const rates = await fetchFundingRates();
    expect(rates.find(r => r.symbol === 'PURR')?.category).toBe('Crypto');
  });

  it.fails('builder-deployed perps are fetched with the dex param and labelled HIP-3', async () => {
    const rates = await fetchFundingRates();
    expect(rates.find(r => r.symbol === 'xyz:TSLA')).toMatchObject({ category: 'HIP-3', dex: 'xyz', currentRate: 0.0001 });
  });

  it('control: a failing perpDexs request still returns the main dex', async () => {
    venue.injectFault({ endpoint: 'info', type: 'perpDexs' }, { kind: 'http', status: 500 });
    const rates = await fetchFundingRates();
    expect(rates.some(r => r.symbol === 'ETH')).toBe(true);
  });
});

describe('P1-10 fundingHistory pagination', () => {
  it.fails('returns every hour in the range, past the 500-row page cap', async () => {
    venue = standardVenue();
    vi.stubGlobal('fetch', venue.fetch);
    const start = Date.UTC(2026, 9, 1);
    const hours = 800;
    venue.fundingHistory.set('ETH', Array.from({ length: hours }, (_, i) =>
      ({ time: start + i * 3_600_000, fundingRate: String(0.0001 + i * 1e-9), premium: '0' })));
    const history = await fetchFundingHistory('ETH', start, start + hours * 3_600_000);
    expect(history).toHaveLength(hours);
    expect(new Set(history.map(h => h.timestamp)).size).toBe(hours);
  });
});
