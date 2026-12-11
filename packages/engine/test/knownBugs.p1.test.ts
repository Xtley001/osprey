/**
 * Known P1 strategy bugs (PLAN.md A.2). Each test states the CORRECT
 * behaviour. Written as `it.fails` before the fix, flipped to `it` with it.
 */
import { describe, it, expect } from 'vitest';
import { runHarvestCycle, detectRegime, DEFAULT_HARVEST_CONFIG } from '../src';
import type { FundingRate, Position, HarvestConfig, RegimeState } from '../src';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

function pair(symbol: string, currentRate: number, overrides: Partial<FundingRate> = {}): FundingRate {
  return {
    symbol, category: 'Crypto', price: 60_000, change24h: 0, currentRate,
    rate8hEquiv: currentRate * 8, annualYield: currentRate * 8760,
    openInterest: 50_000_000, volume24h: 1e8, heat: 'hot', trend: 'stable',
    persistenceHours: 0, sparkline7d: [], ...overrides,
  };
}

function position(overrides: Partial<Position> = {}): Position {
  return {
    id: 'BTC-1', symbol: 'BTC', entryTime: NOW - 10 * HOUR, entryPrice: 60_000, entryRate: 0.0004,
    notional: 2_500, fundingEarned: 5, feesPaid: 1, currentPrice: 60_000, currentRate: 0.0004,
    hedgeDrift: 0, hoursHeld: 10, coinQty: 2_500 / 60_000, status: 'OPEN', ...overrides,
  };
}

const CONFIG: HarvestConfig = {
  ...DEFAULT_HARVEST_CONFIG,
  enabled: true,
  maxPositions: 3,
  entryThreshold: 0.0001,
  exitThreshold: 0.00003,
  maxHoldHours: 72,
  rotationEnabled: false,
  regimeGate: false,
  maxDrawdownPct: 0,
  maxPairLossPct: 0,
  liquidationBufferPct: 0,
};

const REGIME: RegimeState = { label: 'HOT', marketAvgRate: 0.0006, breadth: 1, trend: 'stable', hoursInRegime: 1, confidence: 90 };

const exitsOf = (r: ReturnType<typeof runHarvestCycle>) => r.actions.filter(a => a.type === 'EXIT');
const entriesOf = (r: ReturnType<typeof runHarvestCycle>) => r.actions.filter(a => a.type === 'ENTER');

describe('P1-2 negative-rate hysteresis and cool-down', () => {
  it.fails('one slightly negative print does not exit while the EMA is well above the exit floor', () => {
    const r = runHarvestCycle([pair('BTC', -0.00001)], [position()], REGIME, CONFIG, 0, 0, undefined, 0, () => true,
      { now: NOW, rateEma: { BTC: 0.0004 } });
    expect(exitsOf(r)).toEqual([]);
  });

  it('a rate below the hard floor exits at once, whatever the EMA', () => {
    const r = runHarvestCycle([pair('BTC', -0.001)], [position()], REGIME, CONFIG, 0, 0, undefined, 0, () => true,
      { now: NOW, rateEma: { BTC: 0.0004 } });
    expect(exitsOf(r)).toHaveLength(1);
  });

  it('a negative rate with the EMA below the exit floor exits', () => {
    const r = runHarvestCycle([pair('BTC', -0.00001)], [position()], REGIME, CONFIG, 0, 0, undefined, 0, () => true,
      { now: NOW, rateEma: { BTC: 0.00001 } });
    expect(exitsOf(r)).toHaveLength(1);
  });

  it.fails('a symbol in cool-down is not re-entered', () => {
    const r = runHarvestCycle([pair('BTC', 0.0005)], [], REGIME, CONFIG, 0, 0, undefined, 0, () => true,
      { now: NOW, cooldownUntil: { BTC: NOW + HOUR } });
    expect(entriesOf(r)).toEqual([]);
  });

  it('control: an expired cool-down allows entry', () => {
    const r = runHarvestCycle([pair('BTC', 0.0005)], [], REGIME, CONFIG, 0, 0, undefined, 0, () => true,
      { now: NOW, cooldownUntil: { BTC: NOW - 1 } });
    expect(entriesOf(r)).toHaveLength(1);
  });
});

describe('P1-3 max-hold on a still-profitable pair', () => {
  it.fails('extends the hold while the rate is at or above the entry threshold', () => {
    const r = runHarvestCycle([pair('BTC', 0.0004)], [position({ hoursHeld: 100 })], REGIME, CONFIG, 0, 0);
    expect(exitsOf(r)).toEqual([]);
  });

  it('control: exits at max-hold once the rate falls below the entry threshold', () => {
    const r = runHarvestCycle([pair('BTC', 0.00005)], [position({ hoursHeld: 100 })], REGIME, CONFIG, 0, 0);
    expect(exitsOf(r)).toHaveLength(1);
  });
});

describe('P1-5 regime trend and time in regime', () => {
  it.fails('an unchanged negative market average is a stable trend', () => {
    const rates = Array.from({ length: 5 }, (_, i) => pair('C' + i, -0.0001));
    expect(detectRegime(rates, -0.0001).regime.trend).toBe('stable');
  });

  it('a market average rising from below zero is rising', () => {
    const rates = Array.from({ length: 5 }, (_, i) => pair('C' + i, -0.00005));
    expect(detectRegime(rates, -0.0002).regime.trend).toBe('rising');
  });

  it.fails('hoursInRegime counts from when the current label started', () => {
    const rates = Array.from({ length: 5 }, (_, i) => pair('C' + i, 0.001));
    const { regime } = detectRegime(rates, 0.001, { label: 'HOT', since: NOW - 5 * HOUR }, NOW);
    expect(regime.hoursInRegime).toBe(5);
  });

  it.fails('a label change restarts the regime clock', () => {
    const rates = Array.from({ length: 5 }, (_, i) => pair('C' + i, 0.001));
    const r = detectRegime(rates, 0.001, { label: 'COLD', since: NOW - 5 * HOUR }, NOW);
    expect(r.regime.hoursInRegime).toBe(0);
    expect(r.since).toBe(NOW);
  });
});

describe('P1-6 rotation uses the entry filter', () => {
  const rotating = { ...CONFIG, rotationEnabled: true, rotationAdvantage: 0.00001, entryThreshold: 0.0005 };
  const held = position({ symbol: 'BTC', currentRate: 0.0001 });

  it.fails('does not rotate into a pair below the entry threshold', () => {
    const r = runHarvestCycle([pair('BTC', 0.0001), pair('ETH', 0.0004)], [held], REGIME, rotating, 0, 0, undefined, 0.0001);
    expect(r.actions.filter(a => a.type === 'ROTATE')).toEqual([]);
  });

  it.fails('does not rotate into a pair in cool-down', () => {
    const r = runHarvestCycle([pair('BTC', 0.0001), pair('ETH', 0.002)], [held], REGIME, rotating, 0, 0, undefined, 0.0001,
      () => true, { now: NOW, cooldownUntil: { ETH: NOW + HOUR } });
    expect(r.actions.filter(a => a.type === 'ROTATE')).toEqual([]);
  });

  it('control: rotates into a qualifying pair', () => {
    const r = runHarvestCycle([pair('BTC', 0.0001), pair('ETH', 0.002)], [held], REGIME, rotating, 0, 0, undefined, 0.0001);
    expect(r.actions.filter(a => a.type === 'ROTATE')).toHaveLength(1);
  });
});

describe('P1-7 per-pair loss limit includes leg price P&L', () => {
  const lossConfig = { ...CONFIG, maxPairLossPct: 5 };   // 5% of $2,500 = $125

  it.fails('exits when the basis between the legs loses more than the limit', () => {
    // Perp short marked up 10%, spot hedge only 1.7%: legs lose ~$208 net.
    const pos = position({ currentPrice: 66_000, spotEntryPrice: 60_000, spotPrice: 61_000 });
    const r = runHarvestCycle([pair('BTC', 0.0004, { price: 66_000 })], [pos], REGIME, lossConfig, 0, 0);
    expect(exitsOf(r)).toHaveLength(1);
  });

  it('control: a move both legs share is not a loss', () => {
    const pos = position({ currentPrice: 66_000, spotEntryPrice: 60_000, spotPrice: 66_000 });
    const r = runHarvestCycle([pair('BTC', 0.0004, { price: 66_000 })], [pos], REGIME, lossConfig, 0, 0);
    expect(exitsOf(r)).toEqual([]);
  });
});
