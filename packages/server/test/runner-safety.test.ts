import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FundingRate } from '@osprey/engine';
import type { MarketFrame } from '../src/paper.js';
import { OutageCache } from '../src/outage.js';
import { Runner, type RunnerEvent } from '../src/runner.js';

const start = Date.UTC(2026, 11, 10, 10, 59, 45);
const DAY = 86400000;
type Coin = { symbol: string; token: string; price: number; rate: number; decimals: number };
const ETH: Coin = { symbol: 'ETH', token: 'UETH', price: 2000, rate: 0.001, decimals: 4 };
const BTC: Coin = { symbol: 'BTC', token: 'UBTC', price: 50000, rate: 0.001, decimals: 5 };

function frame(...coins: Coin[]): MarketFrame {
  const rates: FundingRate[] = coins.map(c => ({ symbol: c.symbol, price: c.price, currentRate: c.rate,
    category: 'Crypto', change24h: 0, rate8hEquiv: c.rate * 8, annualYield: c.rate * 8760, openInterest: 1e8,
    volume24h: 2e6, heat: 'hot', trend: 'stable', persistenceHours: 1, sparkline7d: [] }));
  return { rates, outageMoves: Object.fromEntries(coins.map(c => [c.symbol, 0.5])), markets: {
    perps: coins.map(c => ({ name: c.symbol, mark: c.price, funding: c.rate, szDecimals: c.decimals, maxLeverage: 20, hedgeToken: c.token })),
    spotTokens: coins.map(c => ({ name: c.token, szDecimals: c.decimals })),
    spotPairs: coins.map(c => ({ base: c.token, mid: c.price })),
  } };
}
const types = (runner: Runner) => runner.status().recentLog.map(e => e.type);

describe('a held coin missing from the market frame', () => {
  it('freezes that coin, keeps managing the rest, and resumes when data returns', async () => {
    const runner = new Runner(':memory:', undefined, start, true);
    try {
      await runner.cycle(async () => frame(ETH, BTC), start);
      expect(runner.status().positions.map(p => p.symbol).sort()).toEqual(['BTC', 'ETH']);
      const ethBefore = runner.status().positions.find(p => p.symbol === 'ETH')!;

      // ETH vanishes for two polls; BTC turns negative and must still exit.
      expect(await runner.cycle(async () => frame({ ...BTC, rate: -0.001 }), start + 30000)).toBe(true);
      let s = runner.status();
      expect(s.heartbeat).toBe(start + 30000);
      expect(s.stale).toEqual(['ETH']);
      expect(s.positions.map(p => p.symbol)).toEqual(['ETH']);
      expect(s.positions[0]).toEqual(ethBefore);
      expect(new Map(runner.read().state.account!.balances).get('UBTC')).toBe(0);
      expect(types(runner)).toContain('MARKET_STALE');
      expect(types(runner)).toContain('EXIT');

      await runner.cycle(async () => frame(BTC), start + 60000);
      expect(types(runner).filter(t => t === 'MARKET_STALE')).toHaveLength(1);
      // The hour boundary passed while ETH was stale: no fabricated funding.
      expect(runner.status().positions.find(p => p.symbol === 'ETH')!.fundingEarned).toBe(0);
      expect(types(runner)).toContain('RECONCILE_MISMATCH');

      await runner.cycle(async () => frame({ ...ETH, rate: -0.001 }, BTC), start + 90000);
      s = runner.status();
      expect(s.stale).toEqual([]);
      expect(types(runner)).toContain('MARKET_RESTORED');
      expect(s.positions.some(p => p.symbol === 'ETH')).toBe(false);
      expect(new Map(runner.read().state.account!.balances).get('UETH')).toBe(0);
    } finally { runner.db.close(); }
  });
});

describe('dead-man flatten', () => {
  it('never flattens at the last saved prices', async () => {
    const runner = new Runner(':memory:', undefined, start, true);
    try {
      await runner.cycle(async () => frame(ETH), start);
      await runner.watchdog(start + 90000, 90000, true, async () => { throw new Error('HL down'); });
      let s = runner.status();
      expect(s).toMatchObject({ missed: true, running: false, armed: false, flattenBlocked: true });
      expect(s.positions).toHaveLength(1);
      expect(types(runner)).toEqual(expect.arrayContaining(['HEARTBEAT_MISSED', 'EXIT_FAILED']));

      // Still blocked: no new event and no write that would fence a recovering worker.
      const version = runner.read().version;
      await runner.watchdog(start + 120000, 90000, true, async () => frame());
      expect(runner.read().version).toBe(version);

      // Without a load function there is no fresh price either.
      const other = new Runner(':memory:', undefined, start, true);
      await other.cycle(async () => frame(ETH), start);
      await other.watchdog(start + 90000, 90000, true);
      expect(other.status().positions).toHaveLength(1);
      other.db.close();

      // Fresh prices arrive: flatten at those prices, not the saved 2000.
      const { state, version: v } = runner.read();
      state.flattenBlocked = false;
      runner.db.prepare('UPDATE runner SET version=?,state=? WHERE id=1').run(v + 1, JSON.stringify(state));
      await runner.watchdog(start + 150000, 90000, true, async () => frame({ ...ETH, price: 2200 }));
      s = runner.status();
      expect(s.positions).toEqual([]);
      const saved = runner.read().state;
      expect(saved.markets!.perps[0].mark).toBe(2200);
      expect(saved.account!.perps).toEqual([]);
      // Short 0.25 ETH closed ~200 higher: the loss is booked, not hidden by a stale mark.
      expect(saved.cash.perp).toBeLessThan(5000 - 45);
    } finally { runner.db.close(); }
  });

  it('reports a held coin that the fresh frame lacks and leaves it open', async () => {
    const runner = new Runner(':memory:', undefined, start, true);
    try {
      await runner.cycle(async () => frame(ETH, BTC), start);
      await runner.watchdog(start + 90000, 90000, true, async () => frame(BTC));
      const failed = runner.status().recentLog.find(e => e.type === 'EXIT_FAILED')!;
      expect(failed.symbol).toBe('ETH');
      expect(runner.status().positions).toHaveLength(2);
    } finally { runner.db.close(); }
  });
});

describe('event outbox', () => {
  it('retries a failing webhook with backoff and delivers in order exactly once on success', async () => {
    let fail = true;
    const delivered: RunnerEvent[] = [];
    let calls = 0;
    const runner = new Runner(':memory:', async e => {
      calls++;
      if (fail) throw new Error('503');
      delivered.push(e);
    }, start, true);
    try {
      await runner.cycle(async () => frame(ETH, BTC), start);
      const now = Date.now();
      await runner.deliver(now);
      const committed = [...runner.status().recentLog].reverse();
      expect(committed.map(e => e.type)).toEqual(['ENTRY', 'ENTRY', 'RECONCILED']);
      expect(runner.status().undeliveredEvents).toBe(3);
      const before = calls;
      await runner.deliver(now + 500);
      expect(calls).toBe(before);
      fail = false;
      await runner.deliver(now + 60000);
      expect(delivered).toEqual(committed);
      expect(runner.status().undeliveredEvents).toBe(0);
      await runner.deliver(now + 120000);
      expect(delivered).toHaveLength(3);
    } finally { runner.db.close(); }
  });

  it('keeps undelivered events across a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-outbox-'));
    const path = join(dir, 'paper.sqlite');
    const first = new Runner(path, async () => { throw new Error('down'); }, start, true);
    const received: RunnerEvent[] = [];
    let second: Runner | undefined;
    try {
      await first.cycle(async () => frame(ETH), start);
      await first.deliver();
      first.db.close();
      second = new Runner(path, e => { received.push(e); }, start, true);
      await second.deliver(Date.now() + 60000);
      expect(received.map(e => e.type)).toEqual(['ENTRY', 'RECONCILED']);
    } finally {
      if (first.db.isOpen) first.db.close();
      second?.db.close();
      rmSync(dir, { recursive: true });
    }
  });
});

describe('outage cache', () => {
  it('never blocks, bounds concurrency, backs off failures and survives the day roll', async () => {
    let active = 0, peak = 0;
    const calls: string[] = [];
    let gate: Promise<void> = Promise.resolve();
    const cache = new OutageCache(24, async coin => {
      calls.push(coin);
      active++; peak = Math.max(peak, active);
      await gate;
      await new Promise(r => setTimeout(r, 1));
      active--;
      return coin === 'NEW' ? undefined : 0.3;
    }, 2, 3600000);
    const coins = ['A', 'B', 'C', 'D', 'E', 'NEW'];

    expect(cache.moves(coins, start)).toEqual({});
    await cache.settled();
    expect(peak).toBe(2);
    expect(cache.moves(coins, start + 1000)).toEqual({ A: 0.3, B: 0.3, C: 0.3, D: 0.3, E: 0.3 });
    await cache.settled();
    expect(calls.filter(c => c === 'NEW')).toHaveLength(1);
    cache.moves(coins, start + 3600000);
    await cache.settled();
    expect(calls.filter(c => c === 'NEW')).toHaveLength(2);

    let release!: () => void;
    gate = new Promise(r => { release = r; });
    expect(cache.moves(['A'], start + DAY)).toEqual({ A: 0.3 });
    release();
    await cache.settled();
  });
});
