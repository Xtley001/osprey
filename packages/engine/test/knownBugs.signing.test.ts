/**
 * Order signing must follow Hyperliquid's L1 scheme: keccak(msgpack(action) ‖
 * nonce ‖ vault flag), signed as the phantom agent {source, connectionId} with
 * source "a" on mainnet and "b" on testnet. The old code hashed JSON and
 * always used "a", so every real order would be rejected. The fake venue
 * never checked signatures, which is why no test caught it.
 *
 * The expected hash comes from @nktkas/hyperliquid's createL1ActionHash; the
 * recovery below is independent of the code under test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet, verifyTypedData } from 'ethers';
import { createL1ActionHash } from '@nktkas/hyperliquid/signing';
import { placeMarketOrder, resetHyperliquidClient, fetchFundingRates, signL1, scheduleCancel } from '../src';
import { standardVenue, type FakeHyperliquid } from '../src/testing';

const DOMAIN = { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: '0x0000000000000000000000000000000000000000' };
const TYPES = { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] };

function recover(body: { action: Record<string, unknown>; nonce: number; signature: { r: string; s: string; v: number } }, source: 'a' | 'b') {
  const connectionId = createL1ActionHash({ action: body.action, nonce: body.nonce });
  return verifyTypedData(DOMAIN, TYPES, { source, connectionId }, body.signature);
}

let venue: FakeHyperliquid;
const signer = new Wallet('0x' + '7'.repeat(64));
const sent: Array<Parameters<typeof recover>[0]> = [];

beforeEach(async () => {
  venue = standardVenue();
  sent.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/exchange')) sent.push(JSON.parse(String(init.body)));
    return venue.fetch(url, init);
  });
  resetHyperliquidClient();
  await fetchFundingRates();
});
afterEach(() => vi.unstubAllGlobals());

describe('HL L1 signing', () => {
  it('a mainnet order signature recovers to the signer under the msgpack phantom-agent scheme', async () => {
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.1, px: 2990, address: signer.address, signer, tif: 'Ioc' });
    expect(r.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(recover(sent[0], 'a')).toBe(signer.address);
  });

  it('the fake venue rejects an order whose signature does not recover to the expected signer', async () => {
    venue = standardVenue({ requireSigner: { address: Wallet.createRandom().address, isTestnet: false } });
    vi.stubGlobal('fetch', venue.fetch);
    resetHyperliquidClient();
    await fetchFundingRates();
    const r = await placeMarketOrder({ coin: 'ETH', isBuy: false, sz: 0.1, px: 2990, address: signer.address, signer, tif: 'Ioc' });
    expect(r.success).toBe(false);
    expect(venue.perpSzi('ETH')).toBe(0);
  });

  it('testnet signatures use source "b" and do not verify as mainnet', async () => {
    const action = { type: 'scheduleCancel', time: 1_800_000_000_000 };
    const signature = await signL1(signer, action, 42, true);
    expect(recover({ action, nonce: 42, signature }, 'b')).toBe(signer.address);
    expect(recover({ action, nonce: 42, signature }, 'a')).not.toBe(signer.address);
  });

  it('scheduleCancel is signed by the agent and accepted by a venue that checks signers', async () => {
    venue = standardVenue({ requireSigner: { address: signer.address, isTestnet: false } });
    vi.stubGlobal('fetch', venue.fetch);
    const r = await scheduleCancel({ time: 1_800_000_000_000, signer });
    expect(r).toEqual({ success: true });
    expect(venue.actions).toEqual([{ type: 'scheduleCancel', time: 1_800_000_000_000 }]);
  });
});
