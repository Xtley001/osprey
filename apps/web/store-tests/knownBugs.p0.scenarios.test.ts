/**
 * P0 execution bugs, reproduced end-to-end: the real harvestStore.runCycle()
 * and the real @osprey/engine HL client run against FakeHyperliquid (HL wire
 * protocol). No per-function mocks of order placement.
 *
 * `it.fails` = documents a known bug; asserts the CORRECT behaviour. When the
 * fix lands, flip it to `it`. Plain `it` = control tests proving the harness
 * really drives the store. IDs match PLAN.md section A.1.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import { DEFAULT_HARVEST_CONFIG, fetchFundingRates, type HarvestConfig } from '@osprey/engine';
import { standardVenue, checkInvariants, formatViolations, type FakeHyperliquid } from '@osprey/engine/src/testing';
import { useHarvestStore } from '../src/store/harvestStore';
import { useAppStore } from '../src/store/appStore';
import { usePositionStore } from '../src/store/positionStore';
import { useScannerStore } from '../src/store/scannerStore';

vi.mock('../src/components/shared/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('../src/api/signing', () => ({
  detectInjectedWallet:  vi.fn().mockReturnValue(null),
  buildSigner:           vi.fn(),
  getInjectedWalletName: vi.fn().mockReturnValue('Mock'),
  generateAgentKey:      vi.fn(),
  encryptAgentKey:       vi.fn(),
  decryptAgentKey:       vi.fn(),
}));
vi.mock('../src/api/walletConnect', () => ({
  connectWalletConnect: vi.fn().mockRejectedValue(new Error('WC unavailable')),
}));

// Fixed throwaway key: deterministic, and avoids ethers' randomBytes path, which
// fails jsdom's cross-realm Uint8Array check.
const signer = new Wallet('0x' + '11'.repeat(32));
let venue: FakeHyperliquid;

async function setup(config: Partial<HarvestConfig> = {}) {
  venue = standardVenue();
  // Only PURR is a candidate unless a test says otherwise.
  for (const c of ['BTC', 'ETH', 'NVDA']) venue.setFunding(c, 0);
  vi.stubGlobal('fetch', venue.fetch);

  const walletMod = await import('../src/hooks/useWallet');
  vi.spyOn(walletMod, 'getActiveSigner').mockReturnValue(async () => signer);

  useHarvestStore.setState({
    config: { ...DEFAULT_HARVEST_CONFIG, enabled: true, hedgeMode: 'hl_spot', regimeGate: false, rotationEnabled: false, ...config },
    armed: true, running: false, log: [],
  });
  useAppStore.setState({
    wallet: {
      address: signer.address, connected: true, balance: 10_000, network: 'mainnet',
      canTradeAutonomously: true, method: 'agentKey', walletName: 'Agent Key', agentAddress: signer.address,
    } as any,
    prevRegimeAvg: 0, accountMarginBuffer: 100,
  });
  usePositionStore.setState({ positions: [], trades: [] });
}

/**
 * Seed an already-open, correctly hedged 512-PURR position at $1.
 * 512, not 500: a whole-unit size ending in 0 is truncated by formatSz (P0-9,
 * "500" is sent as "5"), which would mask the bug each scenario targets.
 */
function seedHedgedPurr() {
  venue.seedPerpPosition('PURR', -512, 1);
  venue.setSpotBalance('PURR', 512);
  usePositionStore.getState().openPosition({
    symbol: 'PURR', entryTime: Date.now(), entryPrice: 1, entryRate: 0.0002, notional: 512,
    fundingEarned: 0, feesPaid: 0, currentPrice: 1, currentRate: 0.0002, hedgeDrift: 0, hoursHeld: 0,
  });
}

async function cycle() {
  useScannerStore.setState({ pairs: await fetchFundingRates() });
  await useHarvestStore.getState().runCycle();
}

/** Venue rejections for the perp leg only (spot pairs have their own coin name). */
function perpRejects(coin: string) {
  return venue.rejects.filter(r => r.coin === coin).map(r => r.error).join('; ');
}

function invariants() {
  return checkInvariants(venue, { localSymbols: usePositionStore.getState().positions.map(p => p.symbol) });
}

beforeEach(async () => { await setup(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('harness control', () => {
  it('seeded hedged position is clean before any cycle', () => {
    seedHedgedPurr();
    expect(invariants()).toEqual([]);
  });

  it('runCycle really trades on the fake venue: negative funding after a dip closes the perp', async () => {
    seedHedgedPurr();
    venue.movePrice('PURR', 0.95);
    venue.setFunding('PURR', -0.0001);
    await cycle();
    expect(venue.perpSzi('PURR')).toBe(0);
    expect(usePositionStore.getState().positions).toHaveLength(0);
  });
});

describe('P0-1 exits must sell the spot leg', () => {
  it.fails('negative funding after a dip leaves the account flat (no orphan spot)', async () => {
    seedHedgedPurr();
    venue.movePrice('PURR', 0.95);
    venue.setFunding('PURR', -0.0001);
    await cycle();
    const v = invariants();
    expect(v, formatViolations(v)).toEqual([]);
  });
});

describe('P0-4 exit price must track the market, not entry', () => {
  it.fails('negative funding after a 5% pump still closes the short', async () => {
    seedHedgedPurr();
    venue.movePrice('PURR', 1.05);
    venue.setFunding('PURR', -0.0001);
    await cycle();
    expect(perpRejects('PURR')).toBe('');   // today: Ioc buy at entry px can't match
    expect(venue.perpSzi('PURR')).toBe(0);
  });
});

describe('P0-3 rebalancing must not accumulate exposure', () => {
  it.fails('three cycles after a 20% move keep perp and spot quantities equal', async () => {
    seedHedgedPurr();
    venue.movePrice('PURR', 1.2);
    for (let i = 0; i < 3; i++) await cycle();
    const v = invariants();
    expect(v, formatViolations(v)).toEqual([]);
  });
});

describe('P0-6 entries', () => {
  it.fails('a qualifying pair is entered with both legs', async () => {
    await cycle();
    expect(perpRejects('PURR')).toBe('');   // today: post-only rejected, no taker fallback
    expect(venue.perpSzi('PURR')).toBeLessThan(0);
    const v = invariants();
    expect(v, formatViolations(v)).toEqual([]);
  });
});

describe('P0-2 rotation must move the whole hedged position', () => {
  // Isolated from P0-6 and P0-1 so it fails only for P0-2:
  //  - ETH's book is widened so the rotation's post-only sell (mark × 0.9995)
  //    rests instead of being rejected (P0-6), and the market then trades up
  //    through it on Osprey's first open-orders poll, so the order really fills.
  //  - Only ETH's invariants are checked; the orphaned PURR spot is P0-1's.
  it.fails('rotating PURR → ETH ends with ETH hedged by spot, not a naked short', async () => {
    await setup({ rotationEnabled: true, maxPositions: 1 });
    seedHedgedPurr();
    venue.movePrice('PURR', 0.95);           // so today's close order can fill
    venue.setFunding('PURR', 0.00006);
    venue.setFunding('ETH', 0.001);
    venue.perp('ETH').spreadBps = 20;        // bid 2997 < 2998.5 → the Alo rests
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.type === 'openOrders' || body.type === 'frontendOpenOrders') venue.setMark('ETH', 3010);
      return venue.fetch(input, init);
    });

    await cycle();

    // The rotation itself completed (so this test exercises P0-2, not P0-6)…
    expect(usePositionStore.getState().positions.map(p => p.symbol)).toEqual(['ETH']);
    expect(venue.perpSzi('ETH')).toBeLessThan(0);
    // …and the new ETH short must be hedged.
    const v = invariants().filter(x => x.coin === 'ETH');
    expect(v, formatViolations(v)).toEqual([]);
  }, 10_000);
});
