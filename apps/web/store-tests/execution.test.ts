/**
 * harvestStore order flow against FakeHyperliquid. Replaces older tests that
 * mocked placeMarketOrder/placeSpotOrder with canned success — the mocking
 * style that let the P0 execution bugs pass. Actions are forced via
 * runHarvestCycle so each test targets one execution path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import * as engine from '@osprey/engine';
import { resetHyperliquidClient } from '@osprey/engine';
import { standardVenue, checkInvariants, formatViolations, type FakeHyperliquid, type FakeVenueConfig } from '@osprey/engine/src/testing';
import { useHarvestStore, HARVEST_EXEC_OPTIONS } from '../src/store/harvestStore';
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

const signer = new Wallet('0x' + '22'.repeat(32));
let venue: FakeHyperliquid;

async function setup(overrides: Partial<FakeVenueConfig> = {}) {
  // Every order must carry a valid HL L1 signature from the agent key.
  venue = standardVenue({ requireSigner: { address: signer.address, isTestnet: false }, ...overrides });
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  Object.assign(HARVEST_EXEC_OPTIONS, { makerTimeoutMs: 1, pollMs: 1, sleep: async () => {} });
  const walletMod = await import('../src/hooks/useWallet');
  vi.spyOn(walletMod, 'getActiveSigner').mockReturnValue(async () => signer);
  useHarvestStore.setState({
    config: { ...engine.DEFAULT_HARVEST_CONFIG, enabled: true, hedgeMode: 'hl_spot', regimeGate: false, rotationEnabled: false },
    armed: true, running: false, log: [],
    cooldownUntil: {},
  });
  useAppStore.setState({
    wallet: {
      address: signer.address, connected: true, balance: 10_000, network: 'mainnet',
      canTradeAutonomously: true, method: 'agentKey', walletName: 'Agent Key', agentAddress: signer.address,
    } as any,
    prevRegimeAvg: 0, accountMarginBuffer: 100,
  });
  usePositionStore.setState({ positions: [], trades: [] });
  useScannerStore.setState({ pairs: await engine.fetchFundingRates() });
}

function forceActions(actions: unknown[]) {
  return vi.spyOn(engine, 'runHarvestCycle').mockReturnValue({ actions: actions as any, logLines: [] });
}

function seedEthPosition() {
  venue.seedPerpPosition('ETH', -0.5, 3000);
  venue.setSpotBalance('UETH', 0.5);
  return usePositionStore.getState().openPosition({
    symbol: 'ETH', entryTime: Date.now(), entryPrice: 3000, entryRate: 0.0002, notional: 1500,
    fundingEarned: 0, feesPaid: 0, currentPrice: 3000, currentRate: 0.0002, hedgeDrift: 0, hoursHeld: 0,
    coinQty: 0.5, status: 'OPEN',
  });
}

const logs = (type: string) => useHarvestStore.getState().log.filter(l => l.type === type);
function clean() {
  const v = checkInvariants(venue, { localSymbols: usePositionStore.getState().positions.map(p => p.symbol) });
  expect(v, formatViolations(v)).toEqual([]);
}

beforeEach(async () => { await setup(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ENTER', () => {
  it('places both legs, signed by the agent key, and records the hedge quantity', async () => {
    const sign = vi.spyOn(signer, 'signTypedData');
    forceActions([{ type: 'ENTER', symbol: 'ETH' }]);
    await useHarvestStore.getState().runCycle();

    const [pos] = usePositionStore.getState().positions;
    expect(pos).toMatchObject({ symbol: 'ETH', status: 'OPEN' });
    expect(venue.perpSzi('ETH')).toBeCloseTo(-pos.coinQty!, 8);
    expect(venue.spotBalance('UETH')).toBeCloseTo(pos.coinQty!, 8);
    expect(sign).toHaveBeenCalled();
    clean();
  });

  it('spot leg refused → perp bought back, no position, ENTER_FAILED', async () => {
    await setup({ spotUsdc: 0 });
    forceActions([{ type: 'ENTER', symbol: 'ETH' }]);
    await useHarvestStore.getState().runCycle();

    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(venue.perpSzi('ETH')).toBe(0);
    expect(logs('ENTER_FAILED')).toHaveLength(1);
    clean();
  });

  it('order endpoint timing out → no position, lock released, ENTER_FAILED', async () => {
    venue.injectFault({ endpoint: 'exchange', type: 'order' }, { kind: 'timeout' }, 100);
    forceActions([{ type: 'ENTER', symbol: 'ETH' }]);
    await useHarvestStore.getState().runCycle();

    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(useHarvestStore.getState().running).toBe(false);
    expect(logs('ENTER_FAILED')).toHaveLength(1);
    clean();
  });

  it('an entry whose unwind also fails is tracked UNHEDGED and flattened next cycle', async () => {
    await setup({ spotUsdc: 0 });
    // Refuse perp BUYS (the unwind) on ETH (perp asset 1) for the first cycle.
    let blockUnwind = true;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const o = body.action?.type === 'order' ? body.action.orders[0] : null;
      if (blockUnwind && o && o.a === 1 && o.b === true) {
        return new Response(JSON.stringify({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin to place order. asset=1' }] } } }));
      }
      return venue.fetch(input, init);
    });
    forceActions([{ type: 'ENTER', symbol: 'ETH' }]);
    await useHarvestStore.getState().runCycle();
    expect(usePositionStore.getState().positions).toMatchObject([{ symbol: 'ETH', status: 'UNHEDGED' }]);
    expect(venue.perpSzi('ETH')).toBeLessThan(0);

    blockUnwind = false;
    forceActions([]);
    await useHarvestStore.getState().runCycle();
    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(venue.perpSzi('ETH')).toBe(0);
    clean();
  });
});

describe('EXIT', () => {
  it('account state unreachable → position kept, marked UNHEDGED, flattened once the venue is back', async () => {
    const id = seedEthPosition();
    venue.injectFault({ endpoint: 'info', type: 'clearinghouseState' }, { kind: 'http', status: 500 }, 100);
    forceActions([{ type: 'EXIT', positionId: id, symbol: 'ETH', reason: 'test' }]);
    await useHarvestStore.getState().runCycle();

    expect(usePositionStore.getState().positions).toMatchObject([{ id, status: 'UNHEDGED' }]);
    expect(logs('EXIT_FAILED')).toHaveLength(1);
    expect(venue.fills).toHaveLength(0);

    venue.clearFaults();
    forceActions([]);
    await useHarvestStore.getState().runCycle();
    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(venue.perpSzi('ETH')).toBe(0);
    expect(venue.spotBalance('UETH')).toBe(0);
    clean();
  });

  it('close orders rejected → position kept UNHEDGED, EXIT_FAILED', async () => {
    const id = seedEthPosition();
    venue.injectFault({ endpoint: 'exchange', type: 'order' }, { kind: 'orderError', error: 'Insufficient margin to place order. asset=1' }, 100);
    forceActions([{ type: 'EXIT', positionId: id, symbol: 'ETH', reason: 'test' }]);
    await useHarvestStore.getState().runCycle();

    expect(usePositionStore.getState().positions).toMatchObject([{ id, status: 'UNHEDGED' }]);
    expect(logs('EXIT_FAILED')).toHaveLength(1);
  });

  it('phantom position (nothing on the venue) → removed locally without placing orders', async () => {
    const id = usePositionStore.getState().openPosition({
      symbol: 'ETH', entryTime: Date.now(), entryPrice: 3000, entryRate: 0.0002, notional: 1500,
      fundingEarned: 0, feesPaid: 0, currentPrice: 3000, currentRate: 0.0002, hedgeDrift: 0, hoursHeld: 0,
    });
    forceActions([{ type: 'EXIT', positionId: id, symbol: 'ETH', reason: 'test' }]);
    await useHarvestStore.getState().runCycle();

    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(venue.fills).toHaveLength(0);
  });
});

describe('P1-8 fees come from the venue fills', () => {
  const feesOf = (from: number) => venue.fills.slice(from).reduce((s, f) => s + f.fee, 0);

  it('an entry records the fees actually charged, not an assumed maker fee', async () => {
    forceActions([{ type: 'ENTER', symbol: 'ETH' }]);
    await useHarvestStore.getState().runCycle();
    const [pos] = usePositionStore.getState().positions;
    expect(feesOf(0)).toBeGreaterThan(0);
    expect(pos.feesPaid).toBeCloseTo(feesOf(0), 10);
  });

  it('an exit books the fees actually charged on both legs', async () => {
    const id = seedEthPosition();
    const before = useHarvestStore.getState().totalAutoFees;
    const firstFill = venue.fills.length;
    forceActions([{ type: 'EXIT', positionId: id, symbol: 'ETH', reason: 'test' }]);
    await useHarvestStore.getState().runCycle();
    expect(usePositionStore.getState().positions).toHaveLength(0);
    expect(useHarvestStore.getState().totalAutoFees - before).toBeCloseTo(feesOf(firstFill), 10);
  });
});
