import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { testnetGuard, TESTNET } from '../src/testnetGuard.js';
import { worstRise } from '../src/outage.js';
import type { FundingRate } from '@osprey/engine';
import type { MarketFrame } from '../src/paper.js';
import { Runner, type RunnerEvent } from '../src/runner.js';

const start = Date.UTC(2026, 11, 10, 10, 59, 45);
function frame(rate = 0.001): MarketFrame {
  const pair: FundingRate = { symbol: 'ETH', price: 2000, currentRate: rate, category: 'Crypto',
    change24h: 0, rate8hEquiv: rate * 8, annualYield: rate * 8760, openInterest: 1e8,
    volume24h: 2e6, heat: 'hot', trend: 'stable', persistenceHours: 1, sparkline7d: [] };
  return { rates: [pair], outageMoves: { ETH: 0.5 }, markets: {
    perps: [{ name: 'ETH', mark: 2000, funding: rate, szDecimals: 4, maxLeverage: 20, hedgeToken: 'UETH' }],
    spotTokens: [{ name: 'UETH', szDecimals: 4 }], spotPairs: [{ base: 'UETH', mid: 2000 }],
  } };
}
it('reopens a durable paper account, settles once per hour, then exits both legs on negative funding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'osprey-'));
  const path = join(dir, 'paper.sqlite');
  const events: RunnerEvent[] = [];
  const open = () => new Runner(path, e => { events.push(e); }, start, true);
  let runner = open();
  try {
    await runner.cycle(async () => frame(), start);
    expect(runner.status().positions[0].coinQty).toBe(0.25);
    await runner.deliver();
    runner.db.close();
    runner = open();
    await runner.cycle(async () => frame(), start + 30000);
    expect(runner.status().positions[0].fundingEarned).toBe(0.5);
    await runner.deliver();
    runner.db.close();
    runner = open();
    await runner.cycle(async () => frame(), start + 60000);
    expect(runner.status().positions[0].fundingEarned).toBe(0.5);
    await runner.cycle(async () => frame(-0.001), start + 90000);
    await runner.deliver();
    expect(runner.status().positions).toEqual([]);
    const account = runner.read().state.account!;
    expect(account.perps).toEqual([]);
    expect(new Map(account.balances).get('UETH')).toBe(0);
    expect(events.map(e => e.type)).toContain('FUNDING_NEGATIVE');
    expect(events.filter(e => e.type === 'ENTRY')).toHaveLength(1);
  } finally { runner.db.close(); rmSync(dir, { recursive: true }); }
});
it('a separate watchdog flattens and fences an in-flight cycle, then requires explicit rearming', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'osprey-watch-'));
  const path = join(dir, 'paper.sqlite');
  const worker = new Runner(path, undefined, start, true);
  const watcher = new Runner(path);
  try {
    await worker.cycle(async () => frame(), start);
    let release!: (value: MarketFrame) => void;
    const pending = worker.cycle(() => new Promise(r => { release = r; }), start + 30000);
    await watcher.watchdog(start + 90000, 90000, true, async () => frame());
    release(frame());
    expect(await pending).toBe(false);
    expect(worker.status()).toMatchObject({ running: false, missed: true, positions: [] });
    await watcher.watchdog(start + 95000, 90000, true, async () => frame());
    expect(worker.status().recentLog.filter(e => e.type === 'HEARTBEAT_MISSED')).toHaveLength(1);
    await worker.cycle(async () => frame(), start + 100000);
    expect(worker.status()).toMatchObject({ armed: false, running: false, missed: false, positions: [] });
    expect(() => worker.control('enable')).toThrow();
  } finally { worker.db.close(); watcher.db.close(); rmSync(dir, { recursive: true }); }
});
it('repairs an orphan paper spot leg before the strategy runs', async () => {
  const runner = new Runner(':memory:', undefined, start, true);
  try {
    await runner.cycle(async () => frame(), start);
    runner.control('disable');
    const { state } = runner.read();
    state.account!.perps = [];
    state.positions = [];
    runner.db.prepare('UPDATE runner SET state=?').run(JSON.stringify(state));
    await runner.cycle(async () => frame(), start + 30000);
    expect(new Map(runner.read().state.account!.balances).get('UETH')).toBe(0);
    expect(runner.status().recentLog.some(e => e.type === 'RECONCILE_MISMATCH')).toBe(true);
  } finally { runner.db.close(); }
});

it('caps entries against historical outage moves and skips symbols without history', async () => {
  const runner = new Runner(':memory:', undefined, start, true);
  try {
    const data = frame();
    data.outageMoves = {};
    await runner.cycle(async () => data, start);
    expect(runner.status().positions).toHaveLength(0);
    data.outageMoves.ETH = 20;
    await runner.cycle(async () => data, start + 30000);
    expect(runner.status().positions[0].notional).toBeLessThan(250);
    const candles = [100, 100, 150, 120].map((high, i) =>
      ({ timestamp: i * 3600000, low: 100, high, open: 100, close: 100, volume: 0 }));
    expect(worstRise(candles, 2)).toBe(0.5);
    expect(worstRise(candles.slice(1), 2)).toBeUndefined();
  } finally { runner.db.close(); }
});

it('signs the testnet cancel deadline only for a new, healthy testnet heartbeat', async () => {
  const runner = new Runner(':memory:', undefined, start, true);
  const transport = vi.fn(async () => Response.json({ status: 'ok', response: { type: 'default' } }));
  vi.stubGlobal('fetch', transport);
  try {
    const guard = await testnetGuard('0x' + '1'.repeat(64));
    await expect(guard(runner, start, 90000)).rejects.toThrow('testnet');
    const { state } = runner.read();
    state.source = TESTNET;
    state.heartbeat = start;
    runner.db.prepare('UPDATE runner SET state=?').run(JSON.stringify(state));
    await guard(runner, start, 90000);
    await guard(runner, start + 30000, 90000);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0] as unknown as [URL | string, RequestInit];
    expect(String(url)).toBe(TESTNET + '/exchange');
    expect(JSON.parse(String(init.body))).toMatchObject({
      action: { type: 'scheduleCancel', time: start + 90000 }, signature: { r: expect.any(String) } });
  } finally { runner.db.close(); vi.unstubAllGlobals(); }
});
it('keeps a per-symbol cool-down across a restart, then re-enters once it expires (P1-2)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'osprey-cool-'));
  const path = join(dir, 'paper.sqlite');
  let runner = new Runner(path, undefined, start, true);
  try {
    await runner.cycle(async () => frame(), start);
    expect(runner.status().positions).toHaveLength(1);
    await runner.cycle(async () => frame(-0.001), start + 30000);    // below the hard floor: exit
    expect(runner.status().positions).toEqual([]);
    runner.db.close();
    runner = new Runner(path, undefined, start, true);
    await runner.cycle(async () => frame(), start + 60000);
    expect(runner.status().positions).toEqual([]);                    // still cooling down after restart
    const until = runner.read().state.strategy.cooldownUntil.ETH;
    expect(until).toBe(start + 30000 + 6 * 3600000);
    await runner.cycle(async () => frame(), until + 1);
    expect(runner.status().positions).toHaveLength(1);
  } finally { runner.db.close(); rmSync(dir, { recursive: true }); }
});
it('records the spot hedge entry price and tracks regime time across cycles (P1-5, P1-7)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'osprey-regime-'));
  const runner = new Runner(join(dir, 'paper.sqlite'), undefined, start, true);
  try {
    await runner.cycle(async () => frame(), start);
    const pos = runner.status().positions[0];
    expect(pos.spotEntryPrice).toBeGreaterThan(2000);                 // bought at the simulated ask
    expect(pos.spotPrice).toBe(2000);
    await runner.cycle(async () => frame(), start + 2 * 3600000);
    expect(runner.read().state.strategy.regime).toEqual({ label: 'HOT', since: start });
  } finally { runner.db.close(); rmSync(dir, { recursive: true }); }
});
