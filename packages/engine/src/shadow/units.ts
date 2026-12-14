/**
 * Every unit conversion between Osprey and fundingkit, written once.
 *
 *   Osprey                         fundingkit
 *   fee: decimal per side (0.00045) bps per side (4.5)        bpsFromDecimal
 *   hold: hours (168)               interval, whole ms         holdInterval
 *   rate: decimal per hour          Rate(value, "1h")          hourly
 *   cost: decimal of notional       decimal of notional        (same)
 *   APR: decimal (0.876)            decimal                    (same)
 *   margin buffer / drawdown: %     fraction                   pctFromFraction
 *
 * Verified against fundingkit docs/functions/{round_trip_cost,net_carry,
 * breakeven_hours}.md and the WASM signatures in fundingkit_wasm.d.ts.
 */
import type { FkApi, FkRate } from './fundingkit';

export const HOUR_MS = 3_600_000;

function finite(x: number, what: string) {
  if (!Number.isFinite(x)) throw new Error(`${what} must be finite`);
  return x;
}

/** Osprey fee (decimal per side, negative = rebate) → fundingkit bps per side. */
export function bpsFromDecimal(fee: number): number {
  return finite(fee, 'fee') * 10_000;
}

/** Osprey `{maker, taker}` decimals → fundingkit FeeLeg in bps. */
export function feeLeg(maker: number, taker: number) {
  return { maker: bpsFromDecimal(maker), taker: bpsFromDecimal(taker) };
}

/** Osprey hold in hours → fundingkit interval as a whole number of milliseconds. */
export function holdInterval(hours: number): number {
  if (!(finite(hours, 'hold') > 0)) throw new Error('hold must be > 0 hours');
  return Math.round(hours * HOUR_MS);
}

/** Osprey hourly rate (decimal per hour) → fundingkit Rate. Caller frees it. */
export function hourly(fk: FkApi, ratePerHour: number): FkRate {
  return new fk.Rate(finite(ratePerHour, 'rate'), '1h');
}

/** fundingkit fraction → Osprey percent. */
export function pctFromFraction(f: number): number { return f * 100; }

/** Settled hourly history (oldest first) → fundingkit rate-likes. */
export function hourlyHistory(rates: number[]) {
  return rates.map(value => ({ value, interval: '1h' }));
}
