/**
 * L8.3: each registered explanation is exercised against real fundingkit
 * output, and the generic categories behave as documented.
 */
import { describe, expect, it } from 'vitest';
import { classify, buildReport, loadFundingkit, shadowCycle, type ShadowCycleInput, type ShadowRecord } from '../src/shadow';
import { DEFAULT_HARVEST_CONFIG, type FundingRate } from '../src';

const fk = loadFundingkit()!;
const rate = (symbol: string, r: number, extra: Partial<FundingRate> = {}): FundingRate => ({ symbol, price: 100, currentRate: r,
  category: 'Crypto', change24h: 0, rate8hEquiv: r * 8, annualYield: r * 8760, openInterest: 1e8, volume24h: 1e7, heat: 'hot',
  trend: 'stable', persistenceHours: 0, sparkline7d: [], ...extra });

function input(over: Partial<ShadowCycleInput> = {}): ShadowCycleInput {
  return { now: Date.UTC(2026, 11, 14), mode: 'paper', rates: [rate('ETH', 0.0002)], positions: [],
    config: { ...DEFAULT_HARVEST_CONFIG }, regime: { prevAvg: 0, label: 'NEUTRAL', trend: 'rising', marketAvgRate: 0.0002 },
    equity: 10_000, peak: 10_000, marginBuffer: 100,
    margin: { accountValue: 5000, maintenanceMargin: 0, marginUsed: 0, perps: [] }, reduction: 0,
    fees: { perpMaker: 0.00015, perpTaker: 0.00045, spotMaker: 0.0004, spotTaker: 0.0007 }, roundTripFees: 0.0023,
    rateEma: {}, canEnter: ['ETH'], cooldownUntil: {}, actions: [], ...over };
}
const records = (i: ShadowCycleInput) => shadowCycle(fk, i, () => true).filter((l): l is ShadowRecord => l.decision !== 'cycle.summary');
const one = (i: ShadowCycleInput, d: string) => records(i).find(r => r.decision === d)!;

describe('registered explanations, on real fundingkit output', () => {
  it('paper-initial-margin-buffer: old buffer from initial margin, new from maintenance', () => {
    // ETH short 1 at 2000 with max leverage 20: maintenance 50, initial (at 10x) 200.
    const r = one(input({ marginBuffer: 100 * (1 - 200 / 5000), margin: { accountValue: 5000, maintenanceMargin: 50, marginUsed: 200,
      perps: [{ name: 'ETH', szi: -1, mark: 2000, maxLeverage: 20 }] } }), 'margin.guard');
    expect(r.match).toBe(false);
    expect(r.new.maintenance).toBe(50);
    expect(classify(r).category).toBe('UNEXPLAINED');
    // Only records from before P1-12 lack a declared buffer basis.
    delete r.inputs.bufferBasis;
    expect(classify(r)).toMatchObject({ category: 'formula difference', explanation: { id: 'paper-initial-margin-buffer' } });
  });

  it('the same difference in live mode is UNEXPLAINED (live already uses maintenance)', () => {
    const r = one(input({ mode: 'live', marginBuffer: 96, margin: { accountValue: 5000, maintenanceMargin: 50, marginUsed: 200,
      perps: [{ name: 'ETH', szi: -1, mark: 2000, maxLeverage: 20 }] } }), 'margin.guard');
    expect(classify(r).category).toBe('UNEXPLAINED');
  });

  it('breakeven-nothing-to-pay-back: zero fees and no positive rate', () => {
    const fees = { perpMaker: 0, perpTaker: 0, spotMaker: 0, spotTaker: 0 };
    const pos = { id: 'ETH-1', symbol: 'ETH', entryTime: 0, entryPrice: 100, entryRate: 0.0002, notional: 100, fundingEarned: 0,
      feesPaid: 0, currentPrice: 100, currentRate: -0.0001, hedgeDrift: 0, hoursHeld: 1, coinQty: 1 };
    const r = one(input({ rates: [rate('ETH', -0.0001)], fees, roundTripFees: 0, canEnter: [], positions: [pos] }), 'carry.projection');
    // computeBreakEvenHours (display) says ∞ at a negative rate; fundingkit says 0 with nothing to recover.
    expect(r.old.breakevenRoundTripRate).toBe('Infinity');
    expect(r.new.breakevenRoundTripRate).toBe(0);
    expect(classify(r)).toMatchObject({ category: 'formula difference', explanation: { id: 'breakeven-nothing-to-pay-back' } });
  });

  it('regime-empty-market: no main-dex markets', () => {
    const r = one(input({ rates: [rate('xyz:SP500', 0.0001, { dex: 'xyz' })], canEnter: [],
      regime: { prevAvg: 0, label: 'NEUTRAL', trend: 'stable', marketAvgRate: 0 } }), 'regime');
    expect(r.new.label).toBe('COLD');
    expect(classify(r)).toMatchObject({ category: 'formula difference', explanation: { id: 'regime-empty-market' } });
  });

  it('ema-history-gaps: contiguous history matches; a gap is a data/timing difference', () => {
    const h = (ts: number[]) => ts.map((t, i) => ({ symbol: 'ETH', timestamp: t * 3_600_000, rate: 0.0001 * (1 + (i % 3)) }));
    const contiguous = one(input({ history: { ETH: h([1, 2, 3, 4, 5, 6, 7, 8]) } }), 'stats.ema');
    expect(contiguous.match).toBe(true);
    const gappy = one(input({ history: { ETH: h([1, 2, 3, 7, 8, 9, 10, 11]) } }), 'stats.ema');
    expect(gappy.match).toBe(false);
    expect(classify(gappy)).toMatchObject({ category: 'data source/timing', explanation: { id: 'ema-history-gaps' } });
  });
});

describe('generic categories', () => {
  const rec = (old: number, nu: number, cls: 'rate' | 'usd' = 'rate'): ShadowRecord => ({ v: 1, timestamp: 0, decision: 'funding.normalize',
    subject: 'X', inputs: {}, old: { apr: old }, new: { apr: nu }, match: false,
    diff: { apr: { equal: false, class: cls, abs: Math.abs(old - nu), rel: Math.abs(old - nu) / Math.max(Math.abs(old), Math.abs(nu)) } } });
  it('a factor of 8760 or 8 is unit/interval', () => {
    expect(classify(rec(0.876, 0.0001)).category).toBe('unit/interval');
    expect(classify(rec(0.0008, 0.0001)).category).toBe('unit/interval');
  });
  it('a difference within 1e-9 relative is rounding/float', () => {
    expect(classify(rec(1, 1 + 1e-10)).category).toBe('rounding/float');
  });
  it('anything else is UNEXPLAINED', () => {
    expect(classify(rec(1, 1.01)).category).toBe('UNEXPLAINED');
  });
  it('a reconstructed decision that disagrees with the live action is UNEXPLAINED', () => {
    const r = one(input({ actions: [{ type: 'ENTER', symbol: 'ETH', reason: '', rate: 0.00001 }], rates: [rate('ETH', 0.00001)] }), 'signal.entry');
    expect(r.old.liveAgrees).toBe(false);
    expect(classify(r).category).toBe('UNEXPLAINED');
  });
  it('the report counts categories and is not clean with an UNEXPLAINED record', () => {
    const lines = [rec(1, 1.01), rec(0.876, 0.0001), { v: 1 as const, timestamp: 0, decision: 'cycle.summary' as const,
      counts: { 'funding.normalize': { compared: 10, matched: 8, written: 2 } } }];
    const r = buildReport(lines, []);
    expect(r.totals).toMatchObject({ compared: 10, matched: 8, UNEXPLAINED: 1, 'unit/interval': 1 });
    expect(r.clean).toBe(false);
  });
});
