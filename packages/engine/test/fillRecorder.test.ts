import { describe, it, expect, vi, afterEach } from 'vitest';
import { Wallet } from 'ethers';
import { FillRecorder, feeUsd, HyperliquidExchange, enterPosition, exitPosition, resetHyperliquidClient,
  fetchFundingRates, DEFAULT_EXEC_OPTIONS, type ExchangeClient } from '../src';
import { standardVenue } from '../src/testing';

const opts = { ...DEFAULT_EXEC_OPTIONS, makerTimeoutMs: 1, pollMs: 1, sleep: async () => {} };
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const venue = standardVenue();
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  await fetchFundingRates();
  const s = Wallet.createRandom();
  return { venue, rec: new FillRecorder(new HyperliquidExchange(s.address, s)) };
}

describe('FillRecorder', () => {
  it('sums the venue fees of exactly the orders placed since begin()', async () => {
    const { venue, rec } = await setup();
    rec.begin();
    await enterPosition(rec, { coin: 'ETH', sz: 0.3, hedge: true }, opts);
    const entryFees = venue.fills.reduce((s, f) => s + f.fee, 0);
    expect(await rec.takeFees()).toBeCloseTo(entryFees, 12);
    const first = venue.fills.length;
    await exitPosition(rec, { coin: 'ETH', hedge: true }, opts);
    // takeFees() restarted the measurement: only the exit's fills count.
    expect(await rec.takeFees()).toBeCloseTo(venue.fills.slice(first).reduce((s, f) => s + f.fee, 0), 12);
  });

  it('returns 0 with no orders and null when the venue cannot report fills', async () => {
    const { rec } = await setup();
    expect(await rec.takeFees()).toBe(0);
    const inner = rec.inner as unknown as Record<string | symbol, unknown>;
    const bare = new Proxy(inner, { get: (t, k) => k === 'userFills' ? undefined
      : typeof t[k] === 'function' ? (t[k] as (...a: unknown[]) => unknown).bind(t) : t[k] }) as unknown as ExchangeClient;
    const noFills = new FillRecorder(bare);
    noFills.begin();
    await enterPosition(noFills, { coin: 'ETH', sz: 0.1, hedge: false }, opts);
    expect(await noFills.takeFees()).toBeNull();
  });

  it('a failing fills request gives null, not zero', async () => {
    const { venue, rec } = await setup();
    rec.begin();
    await enterPosition(rec, { coin: 'ETH', sz: 0.1, hedge: false }, opts);
    venue.injectFault({ endpoint: 'info', type: 'userFillsByTime' }, { kind: 'http', status: 500 });
    expect(await rec.takeFees()).toBeNull();
  });

  it('converts a fee charged in the received spot token at the fill price', () => {
    expect(feeUsd({ oid: 1, coin: '@2', px: 3000, sz: 1, side: 'B', fee: 0.0007, feeToken: 'UETH', time: 0, crossed: true, closedPnl: 0 }))
      .toBeCloseTo(2.1, 12);
    expect(feeUsd({ oid: 1, coin: 'ETH', px: 3000, sz: 1, side: 'A', fee: 1.35, feeToken: 'USDC', time: 0, crossed: true, closedPnl: 0 }))
      .toBe(1.35);
  });
});
