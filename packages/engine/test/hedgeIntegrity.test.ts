/**
 * Hedge integrity (P0-3), margin buffer, hedge availability (P0-7) and the
 * cumFunding sign adapter (P0-11), against FakeHyperliquid.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  enterPosition, reconcileHedge, reducePosition, marginReductionFraction, fundingEarnedFromCumFunding,
  HyperliquidExchange, resetHyperliquidClient, fetchAccountState, runHarvestCycle,
  DEFAULT_HARVEST_CONFIG, type ExecOptions, type FundingRate,
} from '../src';
import { standardVenue, checkInvariants, formatViolations, type FakeHyperliquid, type FakeVenueConfig } from '../src/testing';

const signer = Wallet.createRandom();
let venue: FakeHyperliquid;
let ex: HyperliquidExchange;
const FAST: ExecOptions = { slippage: 0.02, makerTimeoutMs: 0, pollMs: 1, takerAttempts: 3, sleep: async () => {} };

function setup(overrides: Partial<FakeVenueConfig> = {}) {
  venue = standardVenue(overrides);
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  ex = new HyperliquidExchange(signer.address, signer);
}
const clean = () => { const v = checkInvariants(venue); expect(v, formatViolations(v)).toEqual([]); };

beforeEach(() => setup());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('reconcileHedge (quantity-based, only ever reduces)', () => {
  it('price drift alone needs no orders: equal quantities stay hedged at any price', async () => {
    await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST);
    const fills = venue.fills.length;
    venue.movePrice('ETH', 3600);
    expect(await reconcileHedge(ex, { coin: 'ETH', hedgeQty: 0.5 }, FAST)).toEqual({ perpSz: 0.5, spotSz: 0.5 });
    expect(venue.fills.length).toBe(fills);
  });

  it('excess perp short is bought back down to the hedge', async () => {
    venue.seedPerpPosition('ETH', -0.8, 3000);
    venue.setSpotBalance('UETH', 0.5);
    expect(await reconcileHedge(ex, { coin: 'ETH', hedgeQty: 0.5 }, FAST)).toEqual({ perpSz: 0.5, spotSz: 0.5 });
    clean();
  });

  it('excess spot is sold down to the perp, leaving unrelated holdings alone', async () => {
    venue.seedPerpPosition('ETH', -0.5, 3000);
    venue.setSpotBalance('UETH', 0.8 + 2);                      // 0.8 ours, 2 the user's
    const r = await reconcileHedge(ex, { coin: 'ETH', hedgeQty: 0.8 }, FAST);
    expect(r.perpSz).toBe(0.5);
    expect(r.spotSz).toBeCloseTo(0.5, 8);
    expect(venue.spotBalance('UETH')).toBeCloseTo(2.5, 8);
  });

  it('half-finished exit (perp closed, spot not sold) is completed', async () => {
    venue.setSpotBalance('UETH', 0.5);
    expect(await reconcileHedge(ex, { coin: 'ETH', hedgeQty: 0.5 }, FAST)).toEqual({ perpSz: 0, spotSz: 0 });
    clean();
  });
});

describe('margin buffer', () => {
  it.each([
    // [accountValue, maintenance, expected fraction] — hand-computed: 1 − av / (4 × mm)
    [1000, 100,  0],           // ratio 10 ≥ 3
    [300,  100,  0],           // exactly 3: fine
    [200,  100,  0.5],         // 1 − 200/400
    [100,  100,  0.75],        // 1 − 100/400
    [0,    100,  1],
    [500,  0,    0],           // no positions
  ])('av %s, maintenance %s → reduce by %s', (av, mm, f) => {
    expect(marginReductionFraction({ accountValue: av, maintenanceMargin: mm })).toBeCloseTo(f, 12);
  });

  it('reducePosition cuts both legs by the same quantity', async () => {
    await enterPosition(ex, { coin: 'ETH', sz: 1, hedge: true }, FAST);
    const r = await reducePosition(ex, { coin: 'ETH', fraction: 0.5, hedgeQty: 1 }, FAST);
    expect(r).toEqual({ perpSz: 0.5, spotSz: 0.5 });
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.5, 8);
    expect(venue.spotBalance('UETH')).toBeCloseTo(0.5, 8);
    clean();
  });

  it('a +30% pump that would liquidate a thin account is survived by cutting both legs', async () => {
    setup({ perpUsdc: 400, spotUsdc: 10_000 });
    await enterPosition(ex, { coin: 'ETH', sz: 2, hedge: true }, FAST);   // $6k short on $400 margin
    let hedgeQty = 2;
    for (let px = 3000; px <= 3900; px += 30) {
      venue.movePrice('ETH', px);
      const f = marginReductionFraction(await ex.marginState());
      if (f > 0) hedgeQty = (await reducePosition(ex, { coin: 'ETH', fraction: f, hedgeQty }, FAST)).spotSz;
      expect(venue.liquidations).toHaveLength(0);
      clean();
    }
    expect(hedgeQty).toBeLessThan(2);                         // it did have to cut
  });

  it('control: the same pump without the margin rule liquidates', async () => {
    setup({ perpUsdc: 400, spotUsdc: 10_000 });
    await enterPosition(ex, { coin: 'ETH', sz: 2, hedge: true }, FAST);
    for (let px = 3000; px <= 3900; px += 30) venue.movePrice('ETH', px);
    expect(venue.liquidations.length).toBeGreaterThan(0);
  });
});

describe('P0-7 hedge availability', () => {
  const pair = (symbol: string, rate: number): FundingRate => ({
    symbol, category: 'Crypto', price: 100, change24h: 0, currentRate: rate, rate8hEquiv: rate * 8,
    annualYield: rate * 8760, openInterest: 1e9, volume24h: 1e9, heat: 'hot', trend: 'stable',
    persistenceHours: 24, sparkline7d: [],
  } as FundingRate);
  const regime = { label: 'HOT', avgRate: 0.001 } as any;

  it('never enters a perp without a spot hedge in hl_spot mode', async () => {
    const pairs = [pair('NVDA', 0.002), pair('ETH', 0.0005)];
    const hedgeable = new Set(['ETH']);
    const cfg = { ...DEFAULT_HARVEST_CONFIG, regimeGate: false, maxPositions: 5 };
    const entered = (canEnter?: (s: string) => boolean) =>
      runHarvestCycle(pairs, [], regime, cfg, 0, 0, 100, 0, canEnter).actions.map(a => (a as { symbol: string }).symbol);
    expect(entered()).toContain('NVDA');                        // control: it is the best rate
    expect(entered(s => hedgeable.has(s))).not.toContain('NVDA');
    expect(entered(s => hedgeable.has(s))).toContain('ETH');
  });

  it('the exchange knows which perps have a hedge (from spotMeta)', async () => {
    expect(await ex.hasSpotHedge('ETH')).toBe(true);
    expect(await ex.hasSpotHedge('NVDA')).toBe(false);
  });
});

describe('P0-11 cumFunding sign', () => {
  it.each([['paid'], ['received']] as const)('venue convention "%s": a short receiving positive funding shows a positive fundingEarned', async (conv) => {
    setup({ cumFundingPositiveMeans: conv });
    venue.seedPerpPosition('ETH', -1, 3000);
    venue.setFunding('ETH', 0.0001);
    venue.settleFunding();                                      // short receives 1 × 3000 × 0.0001 = 0.3
    const acct = await fetchAccountState(signer.address);
    const raw = acct!.positions[0].position.cumFunding.sinceOpen;
    expect(fundingEarnedFromCumFunding(raw, conv)).toBeCloseTo(0.3, 9);
  });

  it('bad input is NaN, not 0 (callers keep their previous value)', () => {
    expect(fundingEarnedFromCumFunding('abc')).toBeNaN();
    expect(fundingEarnedFromCumFunding(undefined)).toBeNaN();
  });
});
