/**
 * Recorded scenarios for shadow mode (L8.4): every price path in
 * engine/src/testing/scenarios.ts × a set of funding schedules, run through
 * the real paper runner (FakeHyperliquid fills), with invariants checked
 * after every cycle and every order the executor sends captured.
 *
 * Used by the shadow tests and by `osprey shadow-check`.
 */
import type { FundingRate, HarvestConfig } from '@osprey/engine';
import { FakeHyperliquid, PRICE_PATHS, checkInvariants, standardVenueConfig,
  type InvariantViolation } from '@osprey/engine/src/testing';
import type { Shadow, ShadowLine } from '@osprey/engine/src/shadow';
import type { MarketFrame } from './paper.js';
import { restore } from './paper.js';
import { Runner } from './runner.js';

const START = Date.UTC(2026, 11, 1, 0, 0, 0);
const STEP_MS = 30 * 60_000;
const STEPS = 48;
const COINS = ['BTC', 'ETH', 'PURR'] as const;

type Schedule = (coin: string, step: number) => number;
interface FundingCase { name: string; rate: Schedule; config: Partial<HarvestConfig> }

/** Funding schedules chosen to hit every decision: entries, exits of each kind, rotations, regimes. */
export const FUNDING_CASES: FundingCase[] = [
  { name: 'steady-carry', config: {}, rate: coin => ({ BTC: 0.00012, ETH: 0.0002, PURR: 0.00008 } as Record<string, number>)[coin] },
  // ETH is held alone; BTC jumps far enough that one round trip pays back in under the 2h rotation cap.
  { name: 'rotation', config: { maxPositions: 1, reentryCooldownHours: 0 },
    rate: (coin, step) => coin === 'ETH' ? 0.00015 : coin === 'BTC' ? (step < 16 ? 0.0001 : step < 32 ? 0.002 : 0.00005) : 0.00006 },
  { name: 'negative-flip', config: { reentryCooldownHours: 1 },
    rate: (coin, step) => coin === 'ETH' ? (Math.floor(step / 6) % 2 ? -0.0003 : 0.0004) : coin === 'PURR' ? (step % 5 === 4 ? -0.00002 : 0.0001) : 0.00007 },
  { name: 'decay-below-floor', config: {}, rate: (_coin, step) => Math.max(-0.00001, 0.0003 - step * 0.00001) },
  // ETH falls between the exit floor and the entry threshold: held until max hold, then exited.
  { name: 'max-hold', config: { maxHoldHours: 4, maxPairLossPct: 0 },
    rate: (coin, step) => coin === 'ETH' ? (step < 4 ? 0.0001 : 0.00004) : 0.00001 },
  { name: 'tight-limits', config: { maxHoldHours: 6, maxPairLossPct: 0.02, reentryCooldownHours: 0 },
    rate: (coin, step) => coin === 'ETH' ? 0.00004 : coin === 'BTC' ? 0.0002 + (step % 7) * 0.00002 : 0.0001 },
  { name: 'hot-regime', config: { regimeGate: true }, rate: (coin, step) => (step < 24 ? 0.0007 : 0.00002) * (coin === 'PURR' ? 0.5 : 1) },
];

/** Price factor per step: flat lead-in, the scenario path, then hold its last value. */
function factors(path: keyof typeof PRICE_PATHS): number[] {
  const body = path === 'gapUp' || path === 'gapDown' ? PRICE_PATHS[path](1) : PRICE_PATHS[path](1, 16);
  const lead = Array.from({ length: 12 }, () => 1);
  const out = [...lead, ...body];
  while (out.length < STEPS) out.push(out[out.length - 1]);
  return out.slice(0, STEPS);
}

/** One market frame as the CLI would load it, from the standard venue at this step. */
function frameAt(path: number[], step: number, rate: Schedule): MarketFrame {
  const cfg = standardVenueConfig();
  const f = path[step];
  // The spot hedge lags the perp by 0.1% on moves: a small, real basis.
  const spotF = 1 + (f - 1) * 0.999;
  const perps = cfg.perps.filter(p => p.hedgeToken).map(p => ({ ...p, mark: p.mark * f, funding: rate(p.name, step) }));
  const rates: FundingRate[] = cfg.perps.map(p => {
    const r = p.hedgeToken ? rate(p.name, step) : 0.0003;   // NVDA: no hedge, never tradable
    return { symbol: p.name, price: p.mark * f, currentRate: r, category: 'Crypto', change24h: 0,
      rate8hEquiv: r * 8, annualYield: r * 8760, openInterest: 1e8, volume24h: 1e7, heat: 'hot',
      trend: 'stable', persistenceHours: 0, sparkline7d: [] } satisfies FundingRate;
  });
  return { rates, outageMoves: Object.fromEntries(COINS.map(c => [c, 0.3])), markets: {
    perps, spotTokens: cfg.spotTokens!, spotPairs: cfg.spotPairs!.map(sp => ({ ...sp, mid: sp.mid * spotF })) } };
}

export interface ScenarioResult {
  name: string;
  lines: ShadowLine[];
  /** Every order and cancel the executor sent, in order, as JSON. */
  orders: string[];
  violations: InvariantViolation[];
  /** Runner state at the end, without timestamps. */
  finalState: string;
}

/** Capture every order and cancel sent to any FakeHyperliquid while `fn` runs. */
async function captureOrders<T>(fn: () => Promise<T>): Promise<{ result: T; orders: string[] }> {
  const orders: string[] = [];
  const proto = FakeHyperliquid.prototype;
  const place = proto.placeOrder;
  const cancel = proto.cancel;
  proto.placeOrder = function (this: FakeHyperliquid, ...args: Parameters<typeof place>) {
    orders.push(JSON.stringify(['order', ...args]));
    return place.apply(this, args);
  };
  proto.cancel = function (this: FakeHyperliquid, ...args: Parameters<typeof cancel>) {
    orders.push(JSON.stringify(['cancel', ...args]));
    return cancel.apply(this, args);
  };
  try { return { result: await fn(), orders }; } finally { proto.placeOrder = place; proto.cancel = cancel; }
}

export async function runScenario(path: keyof typeof PRICE_PATHS, funding: FundingCase,
  shadow?: { shadow: Shadow; lines: ShadowLine[] }): Promise<ScenarioResult> {
  const name = `${path} × ${funding.name}`;
  const price = factors(path);
  const runner = new Runner(':memory:', undefined, START, true, () => {}, 'paper', shadow?.shadow);
  const violations: InvariantViolation[] = [];
  const first = shadow?.lines.length ?? 0;
  try {
    runner.configure({ regimeGate: false, ...funding.config });
    const { orders } = await captureOrders(async () => {
      for (let step = 0; step < STEPS; step++) {
        const frame = frameAt(price, step, funding.rate);
        await runner.cycle(async () => frame, START + step * STEP_MS);
        const { state } = runner.read();
        const venue: FakeHyperliquid = restore(frame.markets, state.account);
        for (const v of checkInvariants(venue, { localSymbols: state.positions.map(p => p.symbol) }))
          violations.push({ ...v, detail: `${name} step ${step}: ${v.detail}` });
      }
    });
    const { heartbeat, startedAt, recentLog, stats, ...rest } = runner.read().state;
    return { name, lines: shadow ? shadow.lines.slice(first) : [], orders, violations,
      finalState: JSON.stringify({ ...rest, positions: rest.positions.map(({ id, entryTime, ...p }) => p) }) };
  } finally { runner.db.close(); }
}

/** Every price path × every funding case. */
export async function runAllScenarios(shadow?: { shadow: Shadow; lines: ShadowLine[] }) {
  const out: ScenarioResult[] = [];
  for (const path of Object.keys(PRICE_PATHS) as Array<keyof typeof PRICE_PATHS>)
    for (const funding of FUNDING_CASES) out.push(await runScenario(path, funding, shadow));
  return out;
}

/** One market frame of a recorded scenario (for tests of the shadow run command). */
export function scenarioFrame(path: keyof typeof PRICE_PATHS, funding: FundingCase, step: number): MarketFrame {
  return frameAt(factors(path), step % STEPS, funding.rate);
}
