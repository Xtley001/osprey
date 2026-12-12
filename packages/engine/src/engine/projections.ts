/**
 * Honest yield projections: every figure is labelled gross or net.
 *
 *   gross = funding only (rate × hours × perp notional)
 *   net   = gross − one round trip of fees on both legs, per stated hold
 *
 * The three functions below mirror fundingkit's core math so Osprey can swap
 * them out without changing results. fundingkit is not installable from npm
 * yet (its Node/WASM bindings need a Rust build), so the formulas live here.
 *
 * TODO(fundingkit): replace roundTripCost with `round_trip_cost`, netCarry with
 * `net_carry` and breakevenHours with `breakeven_hours` from the `fundingkit`
 * npm package when release 0.1.0 is published (github.com/Xtley001/fundingkit,
 * docs/functions/*.md). fundingkit takes fees in bps per side and the hold as
 * an interval string ("168h"); these take decimals and hours.
 */
import type { OspreyFees } from '../api/fees';

const HOURS_PER_YEAR = 8760;

/** Fees of one leg, as decimals per side (0.00045 = 4.5 bps). Negative maker = rebate. */
export interface LegFees { maker: number; taker: number }

/**
 * Cost of opening and closing every leg once, as a decimal of one leg's
 * notional: 2 × Σ (f × maker + (1 − f) × taker). `makerFraction` f is the
 * share filled as maker (0 = all taker, the worst case).
 * Mirrors fundingkit `round_trip_cost`.
 */
export function roundTripCost(legs: LegFees[], makerFraction = 0): number {
  if (legs.length === 0) throw new Error('roundTripCost: no legs');
  if (!(makerFraction >= 0 && makerFraction <= 1)) throw new Error('roundTripCost: makerFraction must be 0..1');
  let side = 0;
  for (const l of legs) {
    if (!Number.isFinite(l.maker) || !Number.isFinite(l.taker)) throw new Error('roundTripCost: non-finite fee');
    side += makerFraction * l.maker + (1 - makerFraction) * l.taker;
  }
  return 2 * side;
}

export interface Carry {
  /** Funding over the hold, USDC. */
  gross: number;
  /** One round trip of fees, USDC. */
  fees:  number;
  net:   number;
  /** Simple annualised net return on `notional`: (rate × hold − cost) × 8760 / hold. */
  apr:   number;
}

/**
 * Carry of holding `notional` for `holdHours` at a constant hourly `rate`,
 * after a one-off `cost` (decimal of notional). Mirrors fundingkit `net_carry`.
 */
export function netCarry(ratePerHour: number, holdHours: number, cost: number, notional: number): Carry {
  if (!(holdHours > 0) || !Number.isFinite(holdHours)) throw new Error('netCarry: holdHours must be > 0');
  if (!Number.isFinite(cost)) throw new Error('netCarry: non-finite cost');
  if (!(notional >= 0) || !Number.isFinite(notional)) throw new Error('netCarry: notional must be ≥ 0');
  const perHold = ratePerHour * holdHours;
  const gross = perHold * notional;
  const fees = cost * notional;
  return { gross, fees, net: gross - fees, apr: (perHold - cost) * HOURS_PER_YEAR / holdHours };
}

/**
 * Hours until funding pays back `cost`. 0 if nothing to pay back; null if the
 * rate never pays it back. Mirrors fundingkit `breakeven_hours`.
 */
export function breakevenHours(ratePerHour: number, cost: number): number | null {
  if (!Number.isFinite(cost)) throw new Error('breakevenHours: non-finite cost');
  if (cost <= 0) return 0;
  if (!(ratePerHour > 0)) return null;
  const h = cost / ratePerHour;
  return Number.isFinite(h) ? h : null;
}

/** Default hold used for net figures in the UI and docs. */
export const DEFAULT_PROJECTION_HOLD_HOURS = 168;

export interface Projection {
  holdHours:     number;
  /** Round-trip cost used, decimal of perp notional. */
  cost:          number;
  /** Funding APR on the perp notional (rate × 8760). */
  grossApr:      number;
  /** Net APR on the perp notional over the hold. */
  netApr:        number;
  /** Same, on capital in both legs (perp + spot = 2 × perp notional). */
  grossApyOnCapital: number;
  netApyOnCapital:   number;
  breakevenHours: number | null;
}

/**
 * Gross and net yield for a cash-and-carry (short perp + long spot) at an
 * hourly rate. Fees from the account's fee schedule; `makerFraction` 0 means
 * every leg pays taker (the conservative default).
 */
export function projectCarry(p: {
  ratePerHour:    number;
  fees:           Pick<OspreyFees, 'perpMaker' | 'perpTaker' | 'spotMaker' | 'spotTaker'>;
  holdHours?:     number;
  makerFraction?: number;
}): Projection {
  const holdHours = p.holdHours ?? DEFAULT_PROJECTION_HOLD_HOURS;
  const cost = roundTripCost([
    { maker: p.fees.perpMaker, taker: p.fees.perpTaker },
    { maker: p.fees.spotMaker, taker: p.fees.spotTaker },
  ], p.makerFraction ?? 0);
  const carry = netCarry(p.ratePerHour, holdHours, cost, 1);
  const grossApr = p.ratePerHour * HOURS_PER_YEAR;
  return {
    holdHours, cost, grossApr, netApr: carry.apr,
    grossApyOnCapital: grossApr / 2, netApyOnCapital: carry.apr / 2,
    breakevenHours: breakevenHours(p.ratePerHour, cost),
  };
}
