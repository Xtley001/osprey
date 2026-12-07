/**
 * Market metadata, rounding and nonces.
 *
 * Expected values below are hand-computed from HL's written rules (≤ 5
 * significant figures, ≤ MAX_DECIMALS − szDecimals decimals, integers always
 * valid; sizes ≤ szDecimals decimals). The property tests use the fake
 * venue's validators (isValidHlPrice / isValidHlSize) as an independent oracle.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  buildPerpMarkets, buildSpotMarkets, buildHedgeMap, formatPx, formatSz, roundPx, roundSz,
  priceDecimals, NonceSource, type RoundMode,
} from '../src/api/marketMetadata';
import { isValidHlPrice, isValidHlSize } from '../src/testing';

describe('formatPx (hand-checked)', () => {
  it.each<[number, number, boolean, RoundMode, string]>([
    [3000.55,      4, false, 'nearest', '3000.6'],    // ETH: 5 sig figs → 1 decimal
    [100123.4,     5, false, 'nearest', '100123'],    // BTC: integer always allowed
    [0.0123456,    0, true,  'nearest', '0.012346'],  // spot, 8 − 0 decimals, 5 sig figs
    [1.23456789,   2, false, 'nearest', '1.2346'],    // 6 − 2 = 4 decimals
    [0.000123456,  2, false, 'nearest', '0.0001'],    // decimals cap (4) beats sig figs
    [2998.55,      4, false, 'down',    '2998.5'],
    [2998.51,      4, false, 'up',      '2998.6'],
    [9.99996,      0, false, 'nearest', '10'],        // rounds into the next magnitude
    [1,            0, true,  'nearest', '1'],
  ])('formatPx(%s, sz%s, spot=%s, %s) = %s', (px, szd, spot, mode, want) => {
    expect(formatPx(px, szd, spot, mode)).toBe(want);
  });
});

describe('formatSz (hand-checked)', () => {
  it.each<[number, number, string]>([
    [500,      0, '500'],     // regression: used to be sent as "5"
    [1000,     0, '1000'],
    [2.5,      0, '2'],       // always rounds down
    [0.3,      1, '0.3'],     // 0.3 × 10 = 2.9999… in floating point
    [1.99999,  4, '1.9999'],
    [0.10,     4, '0.1'],
    [0.00009,  4, '0'],
  ])('formatSz(%s, %s) = %s', (sz, szd, want) => {
    expect(formatSz(sz, szd)).toBe(want);
  });
});

describe('rounding properties', () => {
  const szDec = fc.integer({ min: 0, max: 5 });
  const mode = fc.constantFrom<RoundMode>('nearest', 'down', 'up');
  const price = fc.double({ min: 1e-6, max: 1e7, noNaN: true, noDefaultInfinity: true });

  it('formatted prices are always valid HL ticks', () => {
    fc.assert(fc.property(price, szDec, fc.boolean(), mode, (px, d, spot, m) => {
      const r = roundPx(px, d, spot, m);
      fc.pre(r > 0);                                   // px below the smallest tick
      expect(isValidHlPrice(formatPx(px, d, spot, m), d, spot)).toBe(true);
    }), { numRuns: 5000 });
  });

  it('down never exceeds px, up is never below it, and both stay within one tick', () => {
    fc.assert(fc.property(price, szDec, fc.boolean(), (px, d, spot) => {
      const tick = 10 ** -priceDecimals(px, d, spot);
      const lo = roundPx(px, d, spot, 'down');
      const hi = roundPx(px, d, spot, 'up');
      const eps = px * 1e-9;
      expect(lo).toBeLessThanOrEqual(px + eps);
      expect(hi).toBeGreaterThanOrEqual(px - eps);
      expect(px - lo).toBeLessThanOrEqual(tick + eps);
      expect(hi - px).toBeLessThanOrEqual(tick + eps);
    }), { numRuns: 5000 });
  });

  it('sizes never round up, lose less than one lot, and are valid on the wire', () => {
    const size = fc.double({ min: 1e-9, max: 1e9, noNaN: true, noDefaultInfinity: true });
    fc.assert(fc.property(size, szDec, (sz, d) => {
      const r = roundSz(sz, d);
      const lot = 10 ** -d;
      expect(r).toBeLessThanOrEqual(sz * (1 + 1e-12));
      expect(sz - r).toBeLessThan(lot + sz * 1e-12);
      expect(roundSz(r, d)).toBe(r);                  // idempotent
      const wire = formatSz(sz, d);
      expect(parseFloat(wire)).toBe(r);
      if (r > 0) expect(isValidHlSize(wire, d)).toBe(true);
    }), { numRuns: 5000 });
  });

  it('whole-unit sizes keep their trailing zeros', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 1e9 }), n => {
      expect(formatSz(n, 0)).toBe(String(n));
    }));
  });
});

describe('spot hedge mapping', () => {
  // Real HL shape: token 0 is USDC, token and pair indices are not contiguous.
  const perps = buildPerpMarkets([
    { name: 'BTC', szDecimals: 5 }, { name: 'ETH', szDecimals: 4 },
    { name: 'PURR', szDecimals: 0 }, { name: 'NVDA', szDecimals: 3 }, { name: 'HYPE', szDecimals: 2 },
  ]);
  const spots = buildSpotMarkets({
    tokens: [
      { name: 'USDC', szDecimals: 8, index: 0 },
      { name: 'PURR', szDecimals: 0, index: 1 },
      { name: 'HYPE', szDecimals: 2, index: 150 },
      { name: 'UETH', szDecimals: 4, index: 221 },
      { name: 'USDT0', szDecimals: 2, index: 268 },
    ],
    universe: [
      { name: 'PURR/USDC', tokens: [1, 0],     index: 0 },
      { name: '@107',      tokens: [150, 0],   index: 107 },
      { name: '@151',      tokens: [221, 0],   index: 151 },
      { name: '@166',      tokens: [221, 268], index: 166 },   // UETH/USDT0: not a USDC hedge
    ],
  });
  const hedges = buildHedgeMap(perps, spots);

  it('maps ETH to UETH via the alias table, using the pair index field', () => {
    expect(hedges.get('ETH')).toMatchObject({ pair: '@151', asset: 10_151, base: 'UETH', quote: 'USDC', szDecimals: 4 });
  });

  it('maps same-named tokens directly, including the legacy PURR/USDC name', () => {
    expect(hedges.get('PURR')).toMatchObject({ pair: 'PURR/USDC', asset: 10_000, szDecimals: 0 });
    expect(hedges.get('HYPE')).toMatchObject({ pair: '@107', asset: 10_107, szDecimals: 2 });
  });

  it('has no hedge for perps without a USDC spot market', () => {
    expect(hedges.has('BTC')).toBe(false);    // no UBTC listed in this fixture
    expect(hedges.has('NVDA')).toBe(false);
  });
});

describe('NonceSource', () => {
  it('is strictly increasing per signer within the same millisecond', () => {
    const n = new NonceSource(() => 1_000);
    expect([n.next('0xA'), n.next('0xa'), n.next('0xA')]).toEqual([1_000, 1_001, 1_002]);
  });

  it('keeps signers independent and follows the clock when it moves ahead', () => {
    let t = 1_000;
    const n = new NonceSource(() => t);
    expect(n.next('0xA')).toBe(1_000);
    expect(n.next('0xB')).toBe(1_000);
    t = 5_000;
    expect(n.next('0xA')).toBe(5_000);
  });

  it('never goes backwards when the clock does', () => {
    let t = 5_000;
    const n = new NonceSource(() => t);
    n.next('0xA');
    t = 4_000;
    expect(n.next('0xA')).toBe(5_001);
  });
});
