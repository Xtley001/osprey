import { describe, it, expect } from 'vitest';
import { updateRateEma, emaFromHistory, applyCooldowns, positionPnl, DEFAULT_HARVEST_CONFIG } from '../src';
import type { Position } from '../src';

const HOUR = 3_600_000;

describe('updateRateEma', () => {
  it('seeds with the first sample and ignores non-finite rates', () => {
    expect(updateRateEma(undefined, 0.0003, 0, 6)).toBe(0.0003);
    expect(updateRateEma(0.0003, NaN, HOUR, 6)).toBe(0.0003);
  });
  it('one hour moves by 2/(N+1); a 30s sample moves far less', () => {
    expect(updateRateEma(0, 1, HOUR, 6)).toBeCloseTo(2 / 7, 12);
    expect(updateRateEma(0, 1, 30_000, 6)).toBeLessThan(0.005);
  });
  it('120 samples 30s apart equal one hourly step', () => {
    let ema = 0;
    for (let i = 0; i < 120; i++) ema = updateRateEma(ema, 1, 30_000, 6);
    expect(ema).toBeCloseTo(2 / 7, 10);
  });
  it('emaFromHistory sorts by time', () => {
    const h = [{ timestamp: 2 * HOUR, rate: 1, symbol: 'X' }, { timestamp: HOUR, rate: 0, symbol: 'X' }];
    expect(emaFromHistory(h, 6)).toBeCloseTo(2 / 7, 12);
    expect(emaFromHistory([], 6)).toBeUndefined();
  });
});

describe('applyCooldowns', () => {
  it('adds exited symbols and drops expired entries', () => {
    const next = applyCooldowns({ OLD: 5, KEEP: 10 * HOUR }, ['ETH'], DEFAULT_HARVEST_CONFIG, HOUR);
    expect(next).toEqual({ KEEP: 10 * HOUR, ETH: HOUR + 6 * HOUR });
  });
  it('a zero cool-down adds nothing', () => {
    expect(applyCooldowns({}, ['ETH'], { ...DEFAULT_HARVEST_CONFIG, reentryCooldownHours: 0 }, 0)).toEqual({});
  });
});

describe('positionPnl', () => {
  const base: Position = { id: 'x', symbol: 'BTC', entryTime: 0, entryPrice: 100, entryRate: 0, notional: 1000,
    fundingEarned: 3, feesPaid: 1, currentPrice: 100, currentRate: 0, hedgeDrift: 0, hoursHeld: 0, coinQty: 10 };
  it('funding minus fees when prices are unchanged', () => expect(positionPnl(base)).toBe(2));
  it('a shared move cancels', () => expect(positionPnl({ ...base, currentPrice: 130, spotPrice: 130 })).toBe(2));
  it('basis loss: perp up 10, spot up 4 on 10 coins', () =>
    expect(positionPnl({ ...base, currentPrice: 110, spotPrice: 104 })).toBe(-58));
  it('uses the spot entry price when known', () =>
    expect(positionPnl({ ...base, spotEntryPrice: 101 })).toBe(-8));
});
