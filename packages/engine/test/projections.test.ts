import { describe, it, expect } from 'vitest';
import { roundTripCost, netCarry, breakevenHours, projectCarry } from '../src';

// Values from fundingkit's docs/functions (hand-derived goldens there).
describe('mirrors fundingkit core math', () => {
  it('round_trip_cost: perp 1.5/4.5 bps, spot 4/7 bps, all taker = 0.23%', () => {
    expect(roundTripCost([{ maker: 0.00015, taker: 0.00045 }, { maker: 0.0004, taker: 0.0007 }], 0)).toBeCloseTo(0.0023, 15);
    expect(roundTripCost([{ maker: 0.00015, taker: 0.00045 }, { maker: 0.0004, taker: 0.0007 }], 1)).toBeCloseTo(0.0011, 15);
    expect(() => roundTripCost([], 0)).toThrow();
    expect(() => roundTripCost([{ maker: 0, taker: 0 }], 1.5)).toThrow();
  });
  it('net_carry: $10,000 for 72h at 1bp/h, 0.23% cost', () => {
    const c = netCarry(0.0001, 72, 0.0023, 10_000);
    expect(c.gross).toBeCloseTo(72, 9);
    expect(c.fees).toBeCloseTo(23, 9);
    expect(c.net).toBeCloseTo(49, 9);
    expect(c.apr).toBeCloseTo(0.5961666666666667, 12);
  });
  it('breakeven_hours', () => {
    expect(breakevenHours(0.0001, 0.0023)).toBeCloseTo(23, 12);
    expect(breakevenHours(0.0001, 0)).toBe(0);
    expect(breakevenHours(0, 0.0023)).toBeNull();
    expect(breakevenHours(-0.0001, 0.0023)).toBeNull();
  });
});

describe('projectCarry', () => {
  const fees = { perpMaker: 0.00015, perpTaker: 0.00045, spotMaker: 0.0004, spotTaker: 0.0007 };
  it('net is below gross by one round trip per hold; capital figures are half the notional ones', () => {
    const p = projectCarry({ ratePerHour: 0.0001, fees });
    expect(p.holdHours).toBe(168);
    expect(p.grossApr).toBeCloseTo(0.876, 12);
    expect(p.netApr).toBeCloseTo((0.0168 - 0.0023) * 8760 / 168, 12);
    expect(p.netApyOnCapital).toBeCloseTo(p.netApr / 2, 15);
    expect(p.breakevenHours).toBeCloseTo(23, 9);
  });
  it('a longer hold amortises fees: net rises toward gross', () => {
    const short = projectCarry({ ratePerHour: 0.0001, fees, holdHours: 24 });
    const long = projectCarry({ ratePerHour: 0.0001, fees, holdHours: 720 });
    expect(short.netApr).toBeLessThan(long.netApr);
    expect(long.netApr).toBeLessThan(long.grossApr);
  });
});
