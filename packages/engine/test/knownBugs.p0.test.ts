/**
 * Known P0 bugs in the HL API client, reproduced against FakeHyperliquid.
 *
 * Each test states the CORRECT behaviour and is marked `it.fails` while the
 * bug exists. When a fix lands, the test starts passing, `it.fails` then
 * fails CI, and the fixer flips it to `it` — so a fix can't land unproven
 * and a regression can't land silently. IDs match PLAN.md section A.1.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  placeMarketOrder, placeSpotOrder, fetchFundingRates, resetHyperliquidClient,
  HyperliquidExchange, fillOrder, classifyHlOrderError, DEFAULT_EXEC_OPTIONS,
} from '../src';
import { standardVenue, type FakeHyperliquid } from '../src/testing';

let venue: FakeHyperliquid;
const signer = Wallet.createRandom();
const address = signer.address;

beforeEach(async () => {
  venue = standardVenue();
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  await fetchFundingRates();          // populates the client's coin-index cache
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('P0-5 spot symbol mapping', () => {
  it('a spot hedge order for ETH buys UETH (pair "@2")', async () => {
    const r = await placeSpotOrder({ coin: 'ETH', isBuy: true, sz: 0.1, px: 3100, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(venue.spotBalance('UETH')).toBeCloseTo(0.1, 8);
  });

  it('control: legacy-named PURR/USDC resolves today', async () => {
    const r = await placeSpotOrder({ coin: 'PURR', isBuy: true, sz: 20, px: 1.1, address, signer, tif: 'Ioc' });
    expect(r.success).toBe(true);
    expect(venue.spotBalance('PURR')).toBe(20);
  });
});

describe('P0-8 nonce collisions', () => {
  it('two orders signed in the same millisecond both reach the book', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_750_000_000_000);
    const [a, b] = await Promise.all([
      placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 2990, address, signer, tif: 'Ioc' }),
      placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 2990, address, signer, tif: 'Ioc' }),
    ]);
    // Asserting on the errors makes the failure name the cause (duplicate nonce).
    expect([a.error, b.error]).toEqual([undefined, undefined]);
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.02, 8);
  });
});

describe('P0-9 size formatting', () => {
  // formatSz strips trailing zeros with /\.?0+$/. With szDecimals = 0 there is
  // no decimal point, so it eats integer zeros: "500" -> "5", "1000" -> "1".
  it('a 500-unit order on a szDecimals=0 coin is sent as 500, not 5', async () => {
    const r = await placeMarketOrder({ coin: 'PURR', isBuy: false, sz: 500, px: 0.99, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(venue.perpSzi('PURR')).toBe(-500);
  });

  it('a 1000-unit spot buy on PURR/USDC buys 1000, not 1', async () => {
    await placeSpotOrder({ coin: 'PURR', isBuy: true, sz: 1000, px: 1.1, address, signer, tif: 'Ioc' });
    expect(venue.spotBalance('PURR')).toBe(1000);
  });
});

describe('P0-9 price formatting', () => {
  it('a valid limit price is never turned into an invalid tick (6 significant figures)', async () => {
    // 3000.55 must be rounded to a valid HL price (≤5 sig figs) before signing.
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: true, sz: 0.01, px: 3000.55, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });
});

describe('P0-6 post-only pricing', () => {
  // Entries used to post-only SELL at mark × 0.9995 — below the bid, so it always
  // crossed and was rejected. The executor now joins the touch from l2Book.
  it("the executor's post-only entry order rests on the book instead of being rejected", async () => {
    const ex = new HyperliquidExchange(address, signer);
    const opts = { ...DEFAULT_EXEC_OPTIONS, makerTimeoutMs: 1, pollMs: 1, takerAttempts: 0, sleep: async () => {} };
    const r = await fillOrder(ex, { coin: 'ETH', market: 'perp', isBuy: false, sz: 0.01, maker: true }, opts);
    expect(r.lastError).toBeUndefined();
    expect(venue.rejects).toEqual([]);
  });

  it("HL's post-only rejection text is recognised by kind (the old fallback matched different text)", async () => {
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 3000 * 0.9995, address, signer, tif: 'Alo' });
    expect(r.success).toBe(false);
    expect(classifyHlOrderError(r.error!)).toBe('wouldCross');
  });
});
