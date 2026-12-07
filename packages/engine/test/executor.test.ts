/**
 * Two-leg executor against FakeHyperliquid (HL wire protocol) + invariants.
 * No mocks of order placement: every fill comes from the fake venue's book.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  enterPosition, exitPosition, rotate, fillOrder, HyperliquidExchange, resetHyperliquidClient,
  classifyHlOrderError, type ExecOptions,
} from '../src';
import {
  standardVenue, checkInvariants, formatViolations, PRICE_PATHS,
  type FakeHyperliquid, type FakeFault, type FakeVenueConfig,
} from '../src/testing';

const signer = Wallet.createRandom();
let venue: FakeHyperliquid;
let ex: HyperliquidExchange;

const FAST: ExecOptions = { slippage: 0.02, makerTimeoutMs: 1, pollMs: 1, takerAttempts: 3, sleep: async () => {} };

function setup(overrides: Partial<FakeVenueConfig> = {}) {
  venue = standardVenue(overrides);
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  ex = new HyperliquidExchange(signer.address, signer);
}
function clean() {
  const v = checkInvariants(venue);
  expect(v, formatViolations(v)).toEqual([]);
}

beforeEach(() => setup());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('error kinds (HL documented texts)', () => {
  it.each([
    ['Post only order would have immediately matched, bbo was 1@2. asset=1', 'wouldCross'],
    ['Order could not immediately match against any resting orders. asset=1', 'noMatch'],
    ['Price must be divisible by tick size. asset=1', 'tick'],
    ['Order has invalid size. asset=1', 'lot'],
    ['Order must have minimum value of $10. asset=1', 'minNotional'],
    ['Insufficient margin to place order. asset=1', 'margin'],
    ['Insufficient spot balance asset=10001', 'balance'],
    ['Invalid nonce: duplicate nonce 1', 'nonce'],
    ['HTTP 502: Bad Gateway', 'network'],
    ['This operation was aborted', 'network'],
  ])('%s → %s', (text, kind) => expect(classifyHlOrderError(text)).toBe(kind));
});

describe('fillOrder', () => {
  it('maker order at the touch fills when the market trades through it', async () => {
    const opts = { ...FAST, makerTimeoutMs: 10, sleep: async () => venue.setMark('ETH', 3010) };
    const r = await fillOrder(ex, { coin: 'ETH', market: 'perp', isBuy: false, sz: 0.1, maker: true }, opts);
    expect(r.makerSz).toBeCloseTo(0.1, 8);
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.1, 8);
    expect(venue.fills.every(f => !f.crossed)).toBe(true);         // paid maker fees only
  });

  it('a maker order that never fills is cancelled and the remainder goes taker', async () => {
    const r = await fillOrder(ex, { coin: 'ETH', market: 'perp', isBuy: false, sz: 0.1, maker: true }, FAST);
    expect(r.makerSz).toBe(0);
    expect(r.filledSz).toBeCloseTo(0.1, 8);
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.1, 8);
  });

  it('partial taker fills are counted from the venue and retried', async () => {
    setup({ perps: standardVenue().perps.map(p => p.name === 'ETH' ? { ...p, depth: 0.04 } : p) });
    const r = await fillOrder(ex, { coin: 'ETH', market: 'perp', isBuy: false, sz: 0.1, maker: false }, FAST);
    expect(r.filledSz).toBeCloseTo(0.1, 8);                          // 0.04 + 0.04 + 0.02
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.1, 8);
  });

  it('reports what actually filled when depth runs out', async () => {
    setup({ perps: standardVenue().perps.map(p => p.name === 'ETH' ? { ...p, depth: 0.01 } : p) });
    const r = await fillOrder(ex, { coin: 'ETH', market: 'perp', isBuy: false, sz: 0.1, maker: false }, FAST);
    expect(r.filledSz).toBeCloseTo(0.03, 8);
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.03, 8);
  });
});

describe('enterPosition', () => {
  it('ETH: shorts the perp and buys the same quantity of UETH', async () => {
    const r = await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST);
    expect(r).toMatchObject({ status: 'entered', perpSz: 0.5, spotSz: 0.5 });
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.5, 8);
    expect(venue.spotBalance('UETH')).toBeCloseTo(0.5, 8);
    clean();
  });

  it('sizes the hedge from the perp FILLED quantity on a partial fill', async () => {
    setup({ perps: standardVenue().perps.map(p => p.name === 'ETH' ? { ...p, depth: 0.1 } : p) });
    const r = await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST);
    expect(r).toMatchObject({ status: 'entered', perpSz: 0.3, spotSz: 0.3 });
    clean();
  });

  it('spot leg refused (no USDC) → perp is bought back, nothing left open', async () => {
    setup({ spotUsdc: 0 });
    const r = await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST);
    expect(r.status).toBe('failed');
    expect(venue.perpSzi('ETH')).toBe(0);
    clean();
  });

  it('refuses a hedged entry on a perp with no spot market', async () => {
    const r = await enterPosition(ex, { coin: 'NVDA', sz: 1, hedge: true }, FAST);
    expect(r).toMatchObject({ status: 'failed' });
    expect(venue.fills).toHaveLength(0);
  });
});

describe('exitPosition', () => {
  async function enterEth() {
    expect((await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST)).status).toBe('entered');
  }

  it.each([['pump', 1.05], ['dump', 0.95], ['gap up', 1.25]])('after a %s, closes the short and sells the hedge', async (_n, f) => {
    await enterEth();
    venue.movePrice('ETH', 3000 * f);
    expect(await exitPosition(ex, { coin: 'ETH', hedge: true }, FAST)).toEqual({ status: 'closed' });
    expect(venue.perpSzi('ETH')).toBe(0);
    expect(venue.spotBalance('UETH')).toBe(0);
    clean();
  });

  it('leaves unrelated holdings of the hedge token alone', async () => {
    await enterEth();
    venue.setSpotBalance('UETH', 0.5 + 2);                             // user also holds 2 UETH
    await exitPosition(ex, { coin: 'ETH', hedge: true, hedgeQty: 0.5 }, FAST);
    expect(venue.spotBalance('UETH')).toBeCloseTo(2, 8);
  });

  it('a spot leg that cannot sell is reported unhedged, not closed', async () => {
    await enterEth();
    venue.spotPairs.find(s => s.base === 'UETH')!.depth = 0;
    const r = await exitPosition(ex, { coin: 'ETH', hedge: true }, FAST);
    expect(r).toMatchObject({ status: 'unhedged', perpSz: 0, spotSz: 0.5 });
  });
});

describe('rotate', () => {
  it('PURR → ETH ends hedged in ETH with nothing left in PURR', async () => {
    venue.seedPerpPosition('PURR', -500, 1);
    venue.setSpotBalance('PURR', 500);
    const r = await rotate(ex, { from: 'PURR', to: 'ETH', sz: 0.3, hedge: true }, FAST);
    expect(r.status).toBe('rotated');
    expect(venue.perpSzi('PURR')).toBe(0);
    expect(venue.spotBalance('PURR')).toBe(0);
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.3, 8);
    clean();
  });

  it('does not enter the new position when the old one could not be closed', async () => {
    venue.seedPerpPosition('PURR', -500, 1);
    venue.setSpotBalance('PURR', 500);
    venue.spotPairs.find(s => s.base === 'PURR')!.depth = 0;
    const r = await rotate(ex, { from: 'PURR', to: 'ETH', sz: 0.3, hedge: true }, FAST);
    expect(r.status).toBe('exitFailed');
    expect(venue.perpSzi('ETH')).toBe(0);
  });
});

// ── Price paths × fault modes ────────────────────────────────────────────────
// Each fault fires once, on the first matching request. A fault may make an
// entry fail or come up short; the invariant must hold regardless.

const FAULTS: Array<[string, { endpoint?: 'info' | 'exchange'; type?: string }, FakeFault]> = [
  ['none',              {},                                         { kind: 'http', status: 200 }],
  ['order timeout',     { endpoint: 'exchange', type: 'order' },    { kind: 'timeout' }],
  ['order HTTP 502',    { endpoint: 'exchange', type: 'order' },    { kind: 'http', status: 502 }],
  ['order rejected',    { endpoint: 'exchange', type: 'order' },    { kind: 'orderError', error: 'Order could not immediately match against any resting orders. asset=1' }],
  ['book unavailable',  { endpoint: 'info', type: 'l2Book' },       { kind: 'http', status: 500 }],
  ['status timeout',    { endpoint: 'info', type: 'orderStatus' },  { kind: 'timeout' }],
];

describe.each(Object.entries(PRICE_PATHS))('price path %s', (_name, path) => {
  it.each(FAULTS)('fault: %s — enter, ride the path, exit: invariants hold throughout', async (name, match, fault) => {
    if (name !== 'none') venue.injectFault(match, fault, 1);
    const entered = await enterPosition(ex, { coin: 'ETH', sz: 0.5, hedge: true }, FAST);
    expect(['entered', 'failed']).toContain(entered.status);
    clean();

    for (const px of path(3000)) {
      venue.movePrice('ETH', px);
      venue.settleFunding();
      clean();
    }

    expect(venue.liquidations).toHaveLength(0);
    expect(await exitPosition(ex, { coin: 'ETH', hedge: true }, FAST)).toEqual({ status: 'closed' });
    expect(venue.perpSzi('ETH')).toBe(0);
    expect(venue.spotBalance('UETH')).toBe(0);
    clean();
  });
});
