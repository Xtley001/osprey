/**
 * Stateful model-based soak (PLAN H.2): fast-check generates random sequences
 * of {enter, exit, rotate, price move, funding tick, one-shot fault, crash
 * mid-operation + restart} against FakeHyperliquid. After every command the
 * runner does what harvestStore does each cycle (recover from venue state,
 * reconcile hedges by quantity, apply the margin rule) and the invariants
 * must hold, with no liquidations.
 *
 * A "crash" cuts the venue off after N requests in the middle of an entry,
 * exit or rotation, and the in-flight result is lost (as if the process died
 * before persisting it). The restarted runner sees only its persisted
 * positions plus live venue state and must reach hedged-or-flat.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fc from 'fast-check';
import { Wallet } from 'ethers';
import {
  enterPosition, exitPosition, rotate, reconcileHedge, reducePosition, marginReductionFraction,
  HyperliquidExchange, resetHyperliquidClient, type ExecOptions,
} from '../src';
import { standardVenue, checkInvariants, formatViolations, type FakeHyperliquid, type FakeFault } from '../src/testing';
import { DEFAULT_HARVEST_CONFIG } from '../src';
import { buildReport, loadFundingkit, shadowCycle, type ShadowLine } from '../src/shadow';

// Shadow (L8.4): every maintenance cycle's margin guard, computed with fundingkit beside Osprey.
const fk = loadFundingkit()!;
const shadowLines: ShadowLine[] = [];
function shadowMarginGuard(venue: FakeHyperliquid, m: { accountValue: number; maintenanceMargin: number }, reduction: number) {
  const perps = [...venue.perpPositions].map(([name, p]) => ({ name, szi: p.szi, mark: venue.perp(name).mark, maxLeverage: venue.perp(name).maxLeverage }));
  const lines = shadowCycle(fk, { now: 0, mode: 'testnet', rates: [], positions: [], config: { ...DEFAULT_HARVEST_CONFIG },
    regime: { prevAvg: 0, label: 'NEUTRAL', trend: 'stable', marketAvgRate: 0 }, equity: 1, peak: 1,
    marginBuffer: m.accountValue > 0 ? 100 * (1 - m.maintenanceMargin / m.accountValue) : 0,
    margin: { ...m, perps }, reduction, fees: { perpTaker: 0.00045, spotTaker: 0.0007 }, roundTripFees: 0.0023,
    rateEma: {}, canEnter: [], cooldownUntil: {}, actions: [] });
  // Keep only the margin guard: the other decisions have no inputs in this model.
  for (const l of lines) {
    if (l.decision === 'margin.guard') shadowLines.push(l);
    else if (l.decision === 'cycle.summary') shadowLines.push({ ...l, counts: { 'margin.guard': l.counts['margin.guard'] } });
  }
}

const COINS = ['ETH', 'BTC', 'PURR'] as const;
type Coin = typeof COINS[number];
const BASE: Record<Coin, number> = { ETH: 3000, BTC: 100_000, PURR: 1 };
const SIZE: Record<Coin, number> = { ETH: 0.3, BTC: 0.01, PURR: 800 };
const FAST: ExecOptions = { slippage: 0.02, makerTimeoutMs: 0, pollMs: 1, takerAttempts: 3, sleep: async () => {} };
const signer = Wallet.createRandom();

class Runner {
  /** Persisted positions: coin → hedge quantity we own (undefined = adopt live balance). */
  held = new Map<Coin, number | undefined>();
  ex!: HyperliquidExchange;
  crashAfter: number | null = null;
  steps = 0;

  constructor(readonly venue: FakeHyperliquid) { this.restart(); }

  /** Fresh process: new client and exchange, persisted `held` survives. */
  restart() {
    this.crashAfter = null;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (this.crashAfter !== null && this.crashAfter-- <= 0) throw new Error('process crashed');
      return this.venue.fetch(input, init);
    });
    resetHyperliquidClient();
    this.ex = new HyperliquidExchange(signer.address, signer);
  }

  /** One maintenance cycle: adopt untracked venue exposure, reconcile, margin rule. */
  async maintain() {
    for (const c of COINS) {
      if (!this.held.has(c) && (this.venue.perpSzi(c) !== 0 || this.venue.spotBalance(this.hedgeToken(c)) > 0)) {
        this.held.set(c, undefined);                           // adopt: live state decides
      }
    }
    // Venue errors skip that step; the next cycle retries (as harvestStore does).
    let f = 0;
    try {
      const m = await this.ex.marginState();
      f = marginReductionFraction(m);
      shadowMarginGuard(this.venue, m, f);
    } catch { /* retry next cycle */ }
    for (const [c, q] of [...this.held]) {
      try {
        const r = f > 0
          ? await reducePosition(this.ex, { coin: c, fraction: f, hedgeQty: q }, FAST)
          : await reconcileHedge(this.ex, { coin: c, hedgeQty: q }, FAST);
        if (r.perpSz === 0 && r.spotSz === 0) this.held.delete(c);
        else this.held.set(c, r.spotSz);
      } catch { /* retry next cycle */ }
    }
  }

  hedgeToken(c: Coin) { return this.venue.perp(c).hedgeToken!; }

  check() {
    const v = checkInvariants(this.venue);
    expect(v, formatViolations(v)).toEqual([]);
    expect(this.venue.liquidations).toHaveLength(0);
    this.steps++;
  }
}

type Cmd = fc.AsyncCommand<object, Runner>;
const ok = () => true;
const run = (name: string, f: (r: Runner) => Promise<void>): Cmd => ({
  check: ok,
  async run(_m, r) {
    await f(r);
    await r.maintain();
    // A fault or crash can leave the first maintenance pass short (e.g. its own
    // order timed out); the next cycle must finish the job.
    if (checkInvariants(r.venue).length > 0) await r.maintain();
    r.check();
  },
  toString: () => name,
});

const coin = fc.constantFrom(...COINS);
const commands = [
  coin.map(c => run(`enter ${c}`, async r => {
    if (r.held.has(c)) return;
    const e = await enterPosition(r.ex, { coin: c, sz: SIZE[c], hedge: true }, FAST);
    if (e.status === 'entered') r.held.set(c, e.spotSz);
    if (e.status === 'unhedged') r.held.set(c, undefined);
  })),
  coin.map(c => run(`exit ${c}`, async r => {
    if (!r.held.has(c)) return;
    const x = await exitPosition(r.ex, { coin: c, hedge: true, hedgeQty: r.held.get(c) }, FAST);
    if (x.status === 'closed') r.held.delete(c); else r.held.set(c, x.spotSz);
  })),
  fc.tuple(coin, coin).map(([a, b]) => run(`rotate ${a}→${b}`, async r => {
    if (!r.held.has(a) || r.held.has(b) || a === b) return;
    const x = await rotate(r.ex, { from: a, to: b, sz: SIZE[b], hedge: true, hedgeQty: r.held.get(a) }, FAST);
    if (x.status === 'exitFailed') { r.held.set(a, x.exit.spotSz); return; }
    r.held.delete(a);
    if (x.status === 'rotated') r.held.set(b, x.enter.spotSz);
    if (x.status === 'enterFailed' && x.enter.status === 'unhedged') r.held.set(b, undefined);
  })),
  fc.tuple(coin, fc.double({ min: 0.9, max: 1.1, noNaN: true })).map(([c, f]) => run(`move ${c} ×${f.toFixed(3)}`, async r => {
    const p = r.venue.perp(c).mark * f;
    // Keep prices within ±40% of start so position sizes stay above min notional.
    r.venue.movePrice(c, Math.min(BASE[c] * 1.4, Math.max(BASE[c] * 0.6, p)));
  })),
  fc.constant(run('funding tick', async r => { r.venue.settleFunding(); })),
  fc.constantFrom<[string, { endpoint?: 'info' | 'exchange'; type?: string }, FakeFault]>(
    ['order timeout', { endpoint: 'exchange', type: 'order' }, { kind: 'timeout' }],
    ['order 502', { endpoint: 'exchange', type: 'order' }, { kind: 'http', status: 502 }],
    ['order reject', { endpoint: 'exchange', type: 'order' }, { kind: 'orderError', error: 'Order could not immediately match against any resting orders. asset=1' }],
    ['status timeout', { endpoint: 'info', type: 'orderStatus' }, { kind: 'timeout' }],
    ['book 500', { endpoint: 'info', type: 'l2Book' }, { kind: 'http', status: 500 }],
    ['account 500', { endpoint: 'info', type: 'clearinghouseState' }, { kind: 'http', status: 500 }],
  ).map(([name, match, fault]) => run(`fault: ${name}`, async r => { r.venue.injectFault(match, fault, 1); })),
  // Crash mid-operation: the process dies after n requests; the result is lost.
  fc.tuple(fc.constantFrom('enter', 'exit', 'rotate'), coin, coin, fc.integer({ min: 1, max: 25 })).map(([op, a, b, n]) =>
    run(`crash during ${op} ${a}${op === 'rotate' ? `→${b}` : ''} after ${n} requests`, async r => {
      r.crashAfter = n;
      try {
        if (op === 'enter' && !r.held.has(a)) await enterPosition(r.ex, { coin: a, sz: SIZE[a], hedge: true }, FAST);
        if (op === 'exit' && r.held.has(a)) await exitPosition(r.ex, { coin: a, hedge: true, hedgeQty: r.held.get(a) }, FAST);
        if (op === 'rotate' && r.held.has(a) && !r.held.has(b) && a !== b) {
          await rotate(r.ex, { from: a, to: b, sz: SIZE[b], hedge: true, hedgeQty: r.held.get(a) }, FAST);
        }
      } catch { /* the process is dead either way */ }
      r.restart();
    })),
];

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('model-based soak', () => {
  it('random enter/exit/rotate/move/funding/fault/crash sequences keep every invariant (≥ 5,000 steps)', async () => {
    let total = 0;
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 80, size: 'max' }), async cmds => {
        const runner = new Runner(standardVenue({ perpUsdc: 3_000, spotUsdc: 20_000 }));
        await fc.asyncModelRun(() => ({ model: {}, real: runner }), cmds);
        // Wind down: exiting everything must leave the account flat. Like the
        // store, a failed exit is retried next cycle (queued one-shot faults
        // can eat a whole exit's attempts) — it must succeed within a few.
        for (let cycle = 0; cycle < 5 && runner.held.size > 0; cycle++) {
          for (const c of [...runner.held.keys()]) {
            const x = await exitPosition(runner.ex, { coin: c, hedge: true, hedgeQty: runner.held.get(c) }, FAST).catch(() => null);
            if (x?.status === 'closed') runner.held.delete(c);
          }
        }
        expect([...runner.held.keys()]).toEqual([]);
        await runner.maintain();
        runner.check();
        for (const c of COINS) expect(runner.venue.perpSzi(c)).toBe(0);
        total += runner.steps;
      }),
      { numRuns: 160 },
    );
    expect(total).toBeGreaterThanOrEqual(5_000);
    // fundingkit's maintenance margin and the reduction rule on it agree with the venue on every cycle.
    const report = buildReport(shadowLines, []);
    expect(report.decisions['margin.guard'].compared).toBeGreaterThanOrEqual(5_000);
    expect(report.totals.compared).toBe(report.totals.matched);
  }, 300_000);
});
