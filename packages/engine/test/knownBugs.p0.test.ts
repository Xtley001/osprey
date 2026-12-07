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
import { placeMarketOrder, placeSpotOrder, fetchFundingRates } from '../src';
import { standardVenue, type FakeHyperliquid } from '../src/testing';

let venue: FakeHyperliquid;
const signer = Wallet.createRandom();
const address = signer.address;

beforeEach(async () => {
  venue = standardVenue();
  vi.stubGlobal('fetch', venue.fetch);
  await fetchFundingRates();          // populates the client's coin-index cache
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('P0-5 spot symbol mapping', () => {
  it.fails('a spot hedge order for ETH buys UETH (pair "@2")', async () => {
    const r = await placeSpotOrder({ coin: 'ETH', isBuy: true, sz: 0.1, px: 3100, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(venue.spotBalance('UETH')).toBeCloseTo(0.1, 8);
  });

  it('control: legacy-named PURR/USDC resolves today', async () => {
    // 25, not 20: whole-unit sizes ending in 0 are truncated (see P0-9 below).
    const r = await placeSpotOrder({ coin: 'PURR', isBuy: true, sz: 25, px: 1.1, address, signer, tif: 'Ioc' });
    expect(r.success).toBe(true);
    expect(venue.spotBalance('PURR')).toBe(25);
  });
});

describe('P0-8 nonce collisions', () => {
  it.fails('two orders signed in the same millisecond both reach the book', async () => {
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
  it.fails('a 500-unit order on a szDecimals=0 coin is sent as 500, not 5', async () => {
    const r = await placeMarketOrder({ coin: 'PURR', isBuy: false, sz: 500, px: 0.99, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(venue.perpSzi('PURR')).toBe(-500);
  });

  it.fails('a 1000-unit spot buy on PURR/USDC buys 1000, not 1', async () => {
    await placeSpotOrder({ coin: 'PURR', isBuy: true, sz: 1000, px: 1.1, address, signer, tif: 'Ioc' });
    expect(venue.spotBalance('PURR')).toBe(1000);
  });
});

describe('P0-9 price formatting', () => {
  it.fails('a valid limit price is never turned into an invalid tick (6 significant figures)', async () => {
    // 3000.55 must be rounded to a valid HL price (≤5 sig figs) before signing.
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: true, sz: 0.01, px: 3000.55, address, signer, tif: 'Ioc' });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });
});

describe('P0-6 post-only pricing', () => {
  it.fails('Osprey entry pricing (Alo SELL at mark × 0.9995) rests on the book instead of being rejected', async () => {
    // Same price Osprey's harvestStore uses for the perp entry leg.
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 3000 * 0.9995, address, signer, tif: 'Alo' });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });

  it('the rejection text does not contain the phrase Osprey checks for its taker fallback', async () => {
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 3000 * 0.9995, address, signer, tif: 'Alo' });
    expect(r.success).toBe(false);
    // harvestStore falls back to Ioc only if error includes 'Would immediately cross'.
    expect(r.error).not.toContain('Would immediately cross');
    expect(r.error).toMatch(/Post only order would have immediately matched/);
  });
});
