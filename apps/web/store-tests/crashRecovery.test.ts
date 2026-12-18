/**
 * Crash/restart recovery (PLAN H.2, M3 gate): kill the runner at EVERY request
 * of an entry, exit and rotation, restart, and require hedged-or-flat with
 * local tracking matching the venue.
 *
 * "Kill" = the venue becomes unreachable after n requests AND local state is
 * rolled back to what had been persisted at that moment (anything the dying
 * cycle wrote afterwards never happened). "Restart" = fresh HL client, startup
 * reconciliation (reconcileWithVenue), then two ordinary harvest cycles.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Wallet } from 'ethers';
import * as engine from '@osprey/engine';
import { resetHyperliquidClient } from '@osprey/engine';
import { standardVenue, checkInvariants, formatViolations, type FakeHyperliquid } from '@osprey/engine/src/testing';
import { useHarvestStore, HARVEST_EXEC_OPTIONS } from '../src/store/harvestStore';
import { useAppStore } from '../src/store/appStore';
import { usePositionStore } from '../src/store/positionStore';
import { useScannerStore } from '../src/store/scannerStore';
import { toast } from '../src/components/shared/Toast';
import { reconcileWithVenue } from '../src/hooks/useStartupReconciliation';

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

const signer = new Wallet('0x' + '33'.repeat(32));
let venue: FakeHyperliquid;

type Op = 'enter' | 'exit' | 'rotate';

async function boot() {
  venue = standardVenue();
  for (const c of ['BTC', 'NVDA']) venue.setFunding(c, 0);
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  Object.assign(HARVEST_EXEC_OPTIONS, { makerTimeoutMs: 1, pollMs: 1, sleep: async () => {} });
  const walletMod = await import('../src/hooks/useWallet');
  vi.spyOn(walletMod, 'getActiveSigner').mockReturnValue(async () => signer);
  useHarvestStore.setState({
    config: { ...engine.DEFAULT_HARVEST_CONFIG, enabled: true, hedgeMode: 'hl_spot', regimeGate: false, rotationEnabled: true, maxPositions: 1 },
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

function seedPurr() {
  venue.seedPerpPosition('PURR', -500, 1);
  venue.setSpotBalance('PURR', 500);
  return usePositionStore.getState().openPosition({
    symbol: 'PURR', entryTime: Date.now(), entryPrice: 1, entryRate: 0.0002, notional: 500,
    fundingEarned: 0, feesPaid: 0, currentPrice: 1, currentRate: 0.0002, hedgeDrift: 0, hoursHeld: 0,
    coinQty: 500, status: 'OPEN',
  });
}

function actionsFor(op: Op, purrId: string | null) {
  if (op === 'enter')  return [{ type: 'ENTER', symbol: 'ETH' }];
  if (op === 'exit')   return [{ type: 'EXIT', positionId: purrId, symbol: 'PURR', reason: 'test' }];
  return [{ type: 'ROTATE', positionId: purrId, fromSymbol: 'PURR', toSymbol: 'ETH', gain: 1 }];
}

/** Run one cycle doing `op`; if crashAfter is set, kill the process after that many requests. */
async function runOp(op: Op, crashAfter: number | null): Promise<number> {
  const purrId = op === 'enter' ? null : seedPurr();
  let requests = 0;
  let persisted: ReturnType<typeof usePositionStore.getState>['positions'] | null = null;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (crashAfter !== null && requests >= crashAfter) {
      persisted ??= structuredClone(usePositionStore.getState().positions);
      throw new Error('process killed');
    }
    requests++;
    return venue.fetch(input, init);
  });
  const spy = vi.spyOn(engine, 'runHarvestCycle').mockReturnValue({ actions: actionsFor(op, purrId) as any, logLines: [] });
  await useHarvestStore.getState().runCycle();
  spy.mockRestore();
  if (persisted) usePositionStore.setState({ positions: persisted });     // the dead process's later writes are lost
  return requests;
}

async function restart() {
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  useHarvestStore.setState({ running: false });
  await reconcileWithVenue(signer.address);
  const spy = vi.spyOn(engine, 'runHarvestCycle').mockReturnValue({ actions: [], logLines: [] });
  await useHarvestStore.getState().runCycle();
  await useHarvestStore.getState().runCycle();
  spy.mockRestore();
}

function hedgedOrFlatAndTracked() {
  const v = checkInvariants(venue, { localSymbols: usePositionStore.getState().positions.map(p => p.symbol) });
  expect(v, formatViolations(v)).toEqual([]);
  expect(usePositionStore.getState().positions.every(p => p.status !== 'UNHEDGED')).toBe(true);
}

beforeEach(async () => { await boot(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('warns and leaves local positions untouched when startup account data is unavailable', async () => {
  seedPurr();
  const positions = usePositionStore.getState().positions;
  vi.spyOn(engine, 'fetchAccountState').mockResolvedValueOnce(null);
  vi.mocked(toast.error).mockClear();
  await reconcileWithVenue(signer.address);
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Could not verify positions'));
  expect(usePositionStore.getState().positions).toBe(positions);
});

describe.each<Op>(['enter', 'exit', 'rotate'])('crash during %s', (op) => {
  it('control: without a crash the operation completes cleanly', async () => {
    await runOp(op, null);
    hedgedOrFlatAndTracked();
    expect(venue.perpSzi('PURR')).toBe(0);
    if (op !== 'exit') expect(venue.perpSzi('ETH')).toBeLessThan(0);
  });

  it('killed at every request, then restarted → hedged or flat, tracking matches the venue', async () => {
    const total = await runOp(op, null);
    expect(total).toBeGreaterThan(5);
    for (let n = 0; n < total; n++) {
      await boot();
      await runOp(op, n);
      await restart();
      try {
        hedgedOrFlatAndTracked();
      } catch (e) {
        throw new Error(`crash after ${n} of ${total} requests: ${(e as Error).message}`);
      }
    }
  }, 120_000);
});
