/**
 * Testnet runner mode, on the fake venue speaking HL's wire protocol with
 * signature checks on (source "b"). Nothing here is a canned success: every
 * order is signed, sent, matched and recorded by the fake, and every balance
 * the runner reconciles comes from the fake's account state and records.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.VITE_ENABLE_TESTNET = 'true'; });

import { Wallet } from 'ethers';
import { DEFAULT_EXEC_OPTIONS, FillRecorder, HL_IS_TESTNET, HyperliquidClient, HyperliquidExchange, fetchFundingRates,
  resetHyperliquidClient, type FundingRate } from '@osprey/engine';
import { FakeHyperliquid, standardVenueConfig } from '@osprey/engine/src/testing';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MarketFrame } from '../src/paper.js';
import { Runner, type LiveVenue, type RunnerEvent } from '../src/runner.js';
import { CappedExchange, LEDGER_LOOKBACK_MS, PERP_CASH, capsFromEnv, fetchVenueEvents, ledgerBaseline, readVenue,
  reconcileLedger, type Caps } from '../src/live.js';
import { testnetGuard } from '../src/testnetGuard.js';
import { main } from '../src/cli.js';
import { formatSoakReport, soakReport } from '../src/soak.js';
import { VERIFY_NETWORK, checkCumFundingSign, checkHedgeAliases, verificationGap } from '../src/verifyTestnet.js';

const agent = new Wallet('0x' + '5'.repeat(64));
const account = '0x' + 'a1'.repeat(20);
const options = { ...DEFAULT_EXEC_OPTIONS, makerTimeoutMs: 0, sleep: async () => {} };
const caps: Caps = { maxPositionUsd: 200, maxTotalUsd: 300, maxOrdersPerMinute: 30 };
let venue: FakeHyperliquid;

function makeVenue(over: Partial<ConstructorParameters<typeof FakeHyperliquid>[0]> = {}) {
  const v = new FakeHyperliquid(standardVenueConfig({ perpUsdc: 1000, spotUsdc: 1000,
    requireSigner: { address: agent.address, isTestnet: true }, agents: [{ address: agent.address }], ...over }));
  v.setFunding('BTC', 0);
  v.setFunding('PURR', 0);
  return v;
}

beforeEach(async () => {
  venue = makeVenue();
  vi.stubGlobal('fetch', venue.fetch);
  resetHyperliquidClient();
  await fetchFundingRates();
});
afterEach(() => vi.unstubAllGlobals());

/** The market frame the CLI would load, from the fake's own markets. */
function frame(): MarketFrame {
  const perps = venue.perps.filter(p => p.hedgeToken);
  const rates = perps.map(p => ({ symbol: p.name, price: p.mark, currentRate: p.funding, category: 'Crypto',
    change24h: 0, rate8hEquiv: p.funding * 8, annualYield: p.funding * 8760, openInterest: 1e8, volume24h: 2e6,
    heat: 'hot', trend: 'stable', persistenceHours: 1, sparkline7d: [] }) as FundingRate);
  return { rates, outageMoves: Object.fromEntries(perps.map(p => [p.name, 0.3])), markets: {
    perps: perps.map(p => ({ ...p })),
    spotTokens: venue.spotTokens.filter(t => t.name !== 'USDC'),
    spotPairs: venue.spotPairs.map(sp => ({ base: sp.base, mid: sp.mid })),
  } };
}

function liveVenue(c: Caps = caps): LiveVenue {
  const client = new HyperliquidClient();
  const capped = new CappedExchange(new HyperliquidExchange(account, agent, client), c,
    async () => (await readVenue(account)).totalNotional);
  return { account, caps: c, exchange: new FillRecorder(capped), options,
    read: () => readVenue(account), events: (s, e) => fetchVenueEvents(account, s, e, client) };
}

function testnetRunner(events: RunnerEvent[] = []) {
  const runner = new Runner(':memory:', e => { events.push(e); }, Date.now(), true, () => {}, 'testnet');
  // Mechanics under test, not strategy: one funded coin, no regime gate or cool-down.
  runner.configure({ reentryCooldownHours: 0, regimeGate: false });
  return runner;
}

describe('testnet runner mode', () => {
  it('removes the agent key from the runner process environment during startup', async () => {
    vi.stubEnv('OSPREY_AGENT_PRIVATE_KEY', agent.privateKey);
    vi.stubEnv('OSPREY_ACCOUNT_ADDRESS', account);
    vi.stubEnv('OSPREY_MODE', 'testnet');
    vi.stubEnv('OSPREY_CAP_POSITION_USD', '100');
    vi.stubEnv('OSPREY_CAP_TOTAL_USD', '400');
    vi.stubEnv('OSPREY_CAP_ORDERS_PER_MINUTE', '20');
    vi.stubEnv('OSPREY_STATE', join(mkdtempSync(join(tmpdir(), 'osprey-env-')), 'runner.sqlite'));
    try {
      await expect(main(['run'])).rejects.toThrow('network has not been verified');
      expect('OSPREY_AGENT_PRIVATE_KEY' in process.env).toBe(false);
      vi.stubEnv('OSPREY_AGENT_PRIVATE_KEY', agent.privateKey);
      await main(['verify-testnet', '--close-probe', 'ETH']);
      expect('OSPREY_AGENT_PRIVATE_KEY' in process.env).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs against testnet URLs and signs as testnet', () => {
    expect(HL_IS_TESTNET).toBe(true);
  });

  it('enters within caps, then explains fills, funding and a deposit with zero unexplained balance', async () => {
    const events: RunnerEvent[] = [];
    const runner = testnetRunner(events);
    const v = liveVenue();
    try {
      await runner.liveCycle(async () => frame(), v);           // baseline, then entry
      let s = runner.status();
      expect(s.positions.map(p => p.symbol)).toEqual(['ETH']);
      expect(venue.perpSzi('ETH')).toBeLessThan(0);
      expect(Math.abs(venue.perpSzi('ETH')) * venue.perp('ETH').mark).toBeLessThanOrEqual(caps.maxPositionUsd);
      expect(s.positions[0].coinQty).toBeCloseTo(venue.spotBalance('UETH'), 10);
      expect(s.positions[0].feesPaid).toBeCloseTo(venue.fills.reduce((sum, f) => sum + f.fee, 0), 10);
      expect(s.venueAccount).toBe(account);
      // Every order the runner sent was signed by the agent for testnet (the fake rejects anything else).
      expect(venue.actions.length).toBeGreaterThanOrEqual(2);

      venue.settleFunding();
      venue.deposit(50);
      await runner.liveCycle(async () => frame(), v);
      s = runner.status();
      expect(s.blocked).toBeUndefined();
      expect(s.stats.reconciles).toBe(1);
      expect(s.stats.lastDifference).toEqual({});
      expect(s.stats.maxUnexplained).toBe(0);
      expect(s.ledger!.totals).toMatchObject({ funding: 1, transfers: 1 });
      expect(s.ledger!.totals.fills).toBeGreaterThanOrEqual(2);
      // cumFunding is read through the one sign convention: a short on positive funding earns.
      expect(s.positions[0].fundingEarned).toBeGreaterThan(0);
      expect(s.positions[0].fundingEarned).toBeCloseTo(venue.fundingPayments[0].usdc, 10);
      expect(events.some(e => e.type === 'RECONCILE_MISMATCH')).toBe(false);

      // The same records are returned again by the overlapping lookback: still counted once.
      await runner.liveCycle(async () => frame(), v);
      expect(runner.status().stats.lastDifference).toEqual({});
      expect(runner.status().ledger!.totals.funding).toBe(1);
    } finally { runner.db.close(); }
  });

  it('a balance change with no venue record emits RECONCILE_MISMATCH and blocks entries until acknowledged', async () => {
    const events: RunnerEvent[] = [];
    const runner = testnetRunner(events);
    const v = liveVenue();
    try {
      await runner.liveCycle(async () => frame(), v);
      expect(runner.status().positions).toHaveLength(1);
      venue.perpUsdc += 7;                                       // nothing on the venue explains this
      await runner.liveCycle(async () => frame(), v);            // one read: could be a late record
      expect(runner.status().blocked).toBeUndefined();
      await runner.liveCycle(async () => frame(), v);            // persists: mismatch
      let s = runner.status();
      expect(s.blocked?.reason).toContain(PERP_CASH);
      expect(s.stats.mismatches).toBe(1);
      expect(s.stats.maxUnexplained).toBeCloseTo(7, 6);
      expect(events.filter(e => e.type === 'RECONCILE_MISMATCH')).toHaveLength(1);

      // Exits continue while blocked; re-entry does not.
      venue.setFunding('ETH', -0.001);
      await runner.liveCycle(async () => frame(), v);
      expect(runner.status().positions).toEqual([]);
      expect(venue.perpSzi('ETH')).toBe(0);
      venue.setFunding('ETH', 0.0002);
      await runner.liveCycle(async () => frame(), v);
      expect(runner.status().positions).toEqual([]);
      expect(runner.status().stats.mismatches).toBe(1);          // one incident, counted once

      s = runner.control('acknowledge');
      expect(s.blocked).toBeUndefined();
      await runner.liveCycle(async () => frame(), v);            // re-baseline, entries resume
      s = runner.status();
      expect(s.positions.map(p => p.symbol)).toEqual(['ETH']);
      expect(s.stats.entries).toBe(2);
      expect(s.stats.exits).toBe(1);
      expect(events.some(e => e.type === 'RECONCILE_ACKNOWLEDGED')).toBe(true);
    } finally { runner.db.close(); }
  });

  it('a venue position the runner did not open blocks entries and is closed by hedge repair', async () => {
    const runner = testnetRunner();
    const v = liveVenue();
    try {
      await runner.liveCycle(async () => frame(), v);            // baseline + ETH entry
      venue.seedPerpPosition('BTC', -0.001, 100_000);            // opened by hand, outside the runner
      await runner.liveCycle(async () => frame(), v);
      const s = runner.status();
      expect(s.blocked?.reason).toContain('BTC');
      // Adopted and repaired: hedge repair only reduces, so the naked short is closed.
      expect(venue.perpSzi('BTC')).toBe(0);
      expect(s.positions.map(p => p.symbol)).toEqual(['ETH']);
      expect(s.stats.entries).toBe(1);
    } finally { runner.db.close(); }
  });

  it('refuses a state file from another mode or another account', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'osprey-mode-')), 'state.sqlite');
    new Runner(path, undefined, Date.now(), false).db.close();
    expect(() => new Runner(path, undefined, Date.now(), false, () => {}, 'testnet')).toThrow('paper mode');
    const runner = testnetRunner();
    try {
      await runner.liveCycle(async () => frame(), liveVenue());
      await expect(runner.liveCycle(async () => frame(), { ...liveVenue(), account: '0x' + 'b2'.repeat(20) }))
        .rejects.toThrow('trades');
      await expect(runner.cycle(async () => frame())).rejects.toThrow('venue-backed');
    } finally { runner.db.close(); }
  });
});

describe('hard caps', () => {
  it('refuse oversize positions, total notional, long perps, excess hedge and order bursts before sending', async () => {
    const inner = new HyperliquidExchange(account, agent, new HyperliquidClient());
    let clock = 0;
    const capped = new CappedExchange(inner, { maxPositionUsd: 100, maxTotalUsd: 150, maxOrdersPerMinute: 3 },
      async () => (await readVenue(account)).totalNotional, () => clock);
    const sell = (coin: string, sz: number, px: number) => capped.place({ coin, market: 'perp', isBuy: false, sz, px, tif: 'Ioc' });
    const sent = () => venue.actions.length;

    expect(await sell('ETH', 0.05, 2940)).toMatchObject({ ok: false, kind: 'cap' });     // $147 > $100
    expect(sent()).toBe(0);
    expect(await sell('ETH', 0.03, 2940)).toMatchObject({ ok: true });                   // $88
    expect(await sell('BTC', 0.0008, 98_000)).toMatchObject({ ok: false, kind: 'cap' }); // total 90 + 78 > 150
    expect(await capped.place({ coin: 'ETH', market: 'spot', isBuy: true, sz: 0.05, px: 3060, tif: 'Ioc' }))
      .toMatchObject({ ok: false, kind: 'cap' });                                          // hedge > short
    expect(await capped.place({ coin: 'ETH', market: 'perp', isBuy: true, sz: 0.05, px: 3060, tif: 'Ioc' }))
      .toMatchObject({ ok: false, kind: 'cap' });                                          // would go long
    expect(sent()).toBe(1);
    expect(await capped.place({ coin: 'ETH', market: 'spot', isBuy: true, sz: 0.03, px: 3060, tif: 'Ioc' })).toMatchObject({ ok: true });
    expect(await capped.place({ coin: 'ETH', market: 'spot', isBuy: false, sz: 0.01, px: 2940, tif: 'Ioc' })).toMatchObject({ ok: true });
    expect(await capped.place({ coin: 'ETH', market: 'spot', isBuy: false, sz: 0.01, px: 2940, tif: 'Ioc' }))
      .toMatchObject({ ok: false, kind: 'cap', error: expect.stringContaining('per minute') });
    clock += 60_001;
    expect(await capped.place({ coin: 'ETH', market: 'spot', isBuy: false, sz: 0.01, px: 2940, tif: 'Ioc' })).toMatchObject({ ok: true });
  });

  it('come only from the environment, with no defaults', () => {
    expect(() => capsFromEnv({})).toThrow('OSPREY_CAP_POSITION_USD');
    expect(() => capsFromEnv({ OSPREY_CAP_POSITION_USD: '500', OSPREY_CAP_TOTAL_USD: '100', OSPREY_CAP_ORDERS_PER_MINUTE: '10' }))
      .toThrow('may not exceed');
    expect(capsFromEnv({ OSPREY_CAP_POSITION_USD: '100', OSPREY_CAP_TOTAL_USD: '300', OSPREY_CAP_ORDERS_PER_MINUTE: '10' }))
      .toEqual({ maxPositionUsd: 100, maxTotalUsd: 300, maxOrdersPerMinute: 10 });
  });

  it('size runner entries to the per-position cap', async () => {
    const runner = testnetRunner();
    try {
      await runner.liveCycle(async () => frame(), liveVenue({ maxPositionUsd: 60, maxTotalUsd: 60, maxOrdersPerMinute: 30 }));
      const notional = Math.abs(venue.perpSzi('ETH')) * venue.perp('ETH').mark;
      expect(notional).toBeGreaterThan(10);
      expect(notional).toBeLessThanOrEqual(60);
    } finally { runner.db.close(); }
  });
});

describe('ledger reconciliation', () => {
  const snap = (balances: Record<string, number>, time: number) =>
    ({ time, balances, perps: {}, accountValue: 0, maintenanceMargin: 0, totalNotional: 0 });

  it('counts a record once across overlapping reads and reports an unknown record immediately', () => {
    const base = ledgerBaseline(snap({ [PERP_CASH]: 100 }, 1000));
    const fund = { key: 'funding:1500:ETH', time: 1500, kind: 'funding' as const, deltas: { [PERP_CASH]: 1 }, label: '' };
    const r1 = reconcileLedger(base, snap({ [PERP_CASH]: 101 }, 2000), [fund]);
    expect(r1.difference).toEqual({});
    const r2 = reconcileLedger(r1.ledger, snap({ [PERP_CASH]: 101 }, 2000 + LEDGER_LOOKBACK_MS / 2), [fund]);
    expect(r2.difference).toEqual({});
    const odd = { key: 'ledger:x', time: 2100, kind: 'unknown' as const, deltas: {}, label: 'vaultDeposit' };
    const r3 = reconcileLedger(r2.ledger, snap({ [PERP_CASH]: 101 }, 2200 + LEDGER_LOOKBACK_MS / 2), [odd]);
    expect(r3.mismatch).toBe(true);
    expect(r3.unknown).toEqual(['vaultDeposit']);
  });
});

describe('verify-testnet and the startup gate', () => {
  it('derives the cumFunding sign from the account\'s own funding records', async () => {
    const runner = testnetRunner();
    try {
      expect((await checkCumFundingSign(account)).ok).toBe(false);          // nothing open yet
      await runner.liveCycle(async () => frame(), liveVenue());
      expect((await checkCumFundingSign(account)).detail.reason).toContain('funding hour');
      venue.settleFunding();
      venue.settleFunding();
      const ok = await checkCumFundingSign(account);
      expect(ok).toMatchObject({ ok: true, detail: { observed: 'paid', userFundingUsdcPositiveMeans: 'received' } });
    } finally { runner.db.close(); }
  });

  it('fails the sign check when the venue counts the other way', async () => {
    venue = makeVenue({ cumFundingPositiveMeans: 'received' });
    vi.stubGlobal('fetch', venue.fetch);
    resetHyperliquidClient();
    await fetchFundingRates();
    const runner = testnetRunner();
    try {
      await runner.liveCycle(async () => frame(), liveVenue());
      venue.settleFunding();
      const r = await checkCumFundingSign(account);
      expect(r).toMatchObject({ ok: false, detail: { observed: 'received' } });
    } finally { runner.db.close(); }
  });

  it('checks every hedge alias against a USDC spot pair that tracks the perp', async () => {
    const missingSol = await checkHedgeAliases();
    expect(missingSol.ok).toBe(false);
    expect(missingSol.detail.failures).toEqual(['SOL: alias USOL has no USDC spot pair']);
  });

  it('refuses to start until every check passed for this account', () => {
    const runner = testnetRunner();
    try {
      expect(verificationGap(runner.verifications(VERIFY_NETWORK), account)).toContain('network has not been verified');
      runner.recordVerification(VERIFY_NETWORK, 'network', true, {});
      runner.recordVerification(VERIFY_NETWORK, 'agent', true, { account });
      runner.recordVerification(VERIFY_NETWORK, 'hedgeAliases', true, {});
      runner.recordVerification(VERIFY_NETWORK, 'cumFundingSign', false, { observed: 'received' });
      expect(verificationGap(runner.verifications(VERIFY_NETWORK), account)).toContain('cumFundingSign failed');
      runner.recordVerification(VERIFY_NETWORK, 'cumFundingSign', true, { observed: 'paid' });
      expect(verificationGap(runner.verifications(VERIFY_NETWORK), account)).toBeUndefined();
      expect(verificationGap(runner.verifications(VERIFY_NETWORK), '0x' + 'b2'.repeat(20))).toContain('not 0x');
      expect(verificationGap(runner.verifications(VERIFY_NETWORK), account, Date.now() + 31 * 86400000)).toContain('30 days');
    } finally { runner.db.close(); }
  });
});

describe('testnet guard', () => {
  it('schedules cancels only for the testnet runner trading its own account, signed by the approved agent', async () => {
    const runner = testnetRunner();
    try {
      const unapproved = testnetGuard('0x' + '6'.repeat(64), account);
      await expect(unapproved).rejects.toThrow('not approved');
      const guard = await testnetGuard('0x' + '5'.repeat(64), account);
      await expect(guard(runner, Date.now(), 90000)).rejects.toThrow('no account yet');
      await runner.liveCycle(async () => frame(), liveVenue());
      const heartbeat = runner.status().heartbeat;
      const before = venue.actions.length;
      await guard(runner, heartbeat, 90000);
      await guard(runner, heartbeat + 30000, 90000);
      const cancels = venue.actions.slice(before).filter(a => a.type === 'scheduleCancel');
      expect(cancels).toEqual([{ type: 'scheduleCancel', time: heartbeat + 90000 }]);

      const other = new Runner(':memory:', undefined, Date.now(), true);
      try { await expect(guard(other, Date.now(), 90000)).rejects.toThrow('testnet runner'); }
      finally { other.db.close(); }
    } finally { runner.db.close(); }
  });
});


describe('soak report (A.4)', () => {
  const HOUR = 3600_000;
  function verify(runner: Runner) {
    for (const name of ['network', 'hedgeAliases']) runner.recordVerification(VERIFY_NETWORK, name, true, {});
    runner.recordVerification(VERIFY_NETWORK, 'agent', true, { account });
    runner.recordVerification(VERIFY_NETWORK, 'cumFundingSign', true, { observed: 'paid' });
  }
  /** Funding flips sign each step: every flip is an exit or an entry on the fake venue. */
  async function soak(runner: Runner, steps: number, hours: number, t0 = Date.now()) {
    // Simulated hours pass in real milliseconds: lift the per-minute order cap, keep the notional caps.
    const v = liveVenue({ ...caps, maxOrdersPerMinute: 10_000 });
    for (let i = 0; i < steps; i++) {
      venue.setFunding('ETH', i % 2 === 0 ? 0.0002 : -0.001);
      if (i % 3 === 0) venue.settleFunding();
      await runner.liveCycle(async () => frame(), v, t0 + (i / (steps - 1)) * hours * HOUR);
    }
  }

  it('passes a 72h soak with ≥ 20 trades, clean reconciliation and zero unexplained balance', async () => {
    const runner = testnetRunner();
    try {
      verify(runner);
      await soak(runner, 40, 73);
      const report = soakReport(runner);
      expect(report.trades).toBeGreaterThanOrEqual(20);
      expect(report.entries - report.exits).toBe(report.openPositions);
      expect(report.exits).toBe(venue.fills.filter(f => !f.isSpot && f.side === 'B').length);
      expect(report.hours).toBeCloseTo(73, 6);
      expect(report.maxUnexplainedUsd).toBe(0);
      expect(report.criteria.filter(c => !c.ok)).toEqual([]);
      expect(report.pass).toBe(true);
      expect(formatSoakReport(report)).toContain('RESULT: PASS');
    } finally { runner.db.close(); }
  });

  it('fails on too few hours or trades, or on any unexplained balance', async () => {
    const runner = testnetRunner();
    try {
      verify(runner);
      await soak(runner, 8, 30);
      let report = soakReport(runner);
      expect(report.criteria.filter(c => !c.ok).map(c => c.name)).toEqual(['duration', 'trades']);

      venue.perpUsdc -= 0.5;                                   // nothing on the venue explains this
      await runner.liveCycle(async () => frame(), liveVenue(), Date.now() + 31 * HOUR);
      await runner.liveCycle(async () => frame(), liveVenue(), Date.now() + 32 * HOUR);
      report = soakReport(runner);
      expect(report.criteria.filter(c => !c.ok).map(c => c.name)).toEqual(['duration', 'trades', 'reconciled', 'no mismatches', 'unexplained balance']);
      expect(report.maxUnexplainedUsd).toBeCloseTo(0.5, 6);
      // Acknowledging unblocks trading but does not erase the soak's record.
      runner.control('acknowledge');
      expect(soakReport(runner).criteria.find(c => c.name === 'unexplained balance')!.ok).toBe(false);
    } finally { runner.db.close(); }
  });

  it('fails without verified venue facts, and a paper runner never passes', async () => {
    const runner = testnetRunner();
    const paper = new Runner(':memory:', undefined, Date.now(), true);
    try {
      await soak(runner, 40, 73);
      expect(soakReport(runner).criteria.filter(c => !c.ok).map(c => c.name)).toEqual(['venue facts verified']);
      expect(soakReport(paper).criteria.find(c => c.name === 'testnet')!.ok).toBe(false);
    } finally { runner.db.close(); paper.db.close(); }
  });
});
