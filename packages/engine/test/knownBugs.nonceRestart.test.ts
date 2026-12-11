/**
 * Nonces after a restart. NonceSource issues max(now, last + 1), so a burst
 * runs ahead of the clock. A restarted process has a fresh source that starts
 * at Date.now() again and re-issues nonces its predecessor already used. HL
 * rejects a used nonce ("Invalid nonce: duplicate nonce") without applying
 * the action, and the executor's three attempts each collide again.
 *
 * Found by the model-based soak (soak.model.test.ts) failing intermittently
 * on CI, where signing is fast enough for bursts to run ahead of the clock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import { placeMarketOrder, resetHyperliquidClient, fetchFundingRates } from '../src';
import { standardVenue, type FakeHyperliquid } from '../src/testing';

let venue: FakeHyperliquid;
const signer = new Wallet('0x' + '8'.repeat(64));
const NOW = Date.UTC(2026, 11, 11, 12);

beforeEach(async () => {
  venue = standardVenue();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);   // a burst inside one millisecond
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  await fetchFundingRates();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const sell = () => placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.01, px: 2_900, tif: 'Ioc',
  address: signer.address, signer });

describe('nonces across a restart', () => {
  it('an order from a restarted process is accepted although its first nonces were used before the restart', async () => {
    for (let i = 0; i < 5; i++) expect(await sell()).toMatchObject({ success: true });
    resetHyperliquidClient();                    // process restart: in-memory nonce state is gone
    await fetchFundingRates();
    const r = await sell();
    expect(r).toMatchObject({ success: true });
    expect(venue.perpSzi('ETH')).toBeCloseTo(-0.06, 10);
  });

  it('control: a rejection that is not about the nonce is not resent', async () => {
    venue.injectFault({ endpoint: 'exchange', type: 'order' }, { kind: 'orderError', error: 'Insufficient margin to place order. asset=1' });
    const before = venue.actions.length;
    expect((await sell()).success).toBe(false);
    expect(venue.actions.length).toBe(before + 1);     // sent once, not resent
  });
});
