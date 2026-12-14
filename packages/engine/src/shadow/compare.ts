/**
 * Field comparison for shadow records. Every numeric field names its
 * tolerance class; each class states its bound and why. Booleans, enums and
 * counts must match exactly.
 */

export type Value = number | string | boolean | null;

export interface Tolerance { abs: number; rel: number; why: string }

/**
 * Two values match when |old − new| ≤ abs OR |old − new| ≤ rel × max(|old|, |new|).
 * The bounds are a few ulps (rel 1e-12) because both sides evaluate the same
 * formula in f64; anything larger is a real difference and gets classified.
 */
export const TOLERANCES = {
  /** Decimal funding per interval or per year. */
  rate:  { abs: 1e-18, rel: 1e-12, why: 'same product of the hourly rate; scaling by 8 or 8760 may round the last ulp differently' },
  /** Round-trip cost, decimal of notional. */
  cost:  { abs: 1e-15, rel: 1e-12, why: 'fundingkit takes bps: × 1e4 then ÷ 1e4 adds up to two roundings' },
  /** Hours. */
  hours: { abs: 1e-9,  rel: 1e-12, why: 'one division each; fundingkit divides in the rate interval, then scales to hours' },
  /** Annual return, decimal. */
  apr:   { abs: 1e-12, rel: 1e-12, why: 'same terms in a different operation order' },
  /** USD amounts. */
  usd:   { abs: 1e-9,  rel: 1e-12, why: 'the same USD terms summed in a different order; 1e-9 USD is far below a cent' },
  /** Percent of account value, or a fraction of it. */
  pct:   { abs: 1e-9,  rel: 1e-12, why: 'ratio of the same two USD figures' },
} as const satisfies Record<string, Tolerance>;

export type ToleranceClass = keyof typeof TOLERANCES | 'exact';

export interface FieldDiff {
  equal: boolean;
  class: ToleranceClass;
  abs?: number;
  rel?: number;
}

/** "Never" has three spellings across the two sides: null, undefined and Infinity. */
function never(v: unknown) { return v === null || v === undefined || v === Infinity; }

export function compareField(old: unknown, nu: unknown, cls: ToleranceClass): FieldDiff {
  if (cls === 'exact') return { equal: Object.is(old, nu) || (never(old) && never(nu)), class: cls };
  if (never(old) || never(nu)) return { equal: never(old) && never(nu), class: cls };
  if (typeof old !== 'number' || typeof nu !== 'number') return { equal: false, class: cls };
  if (Number.isNaN(old) || Number.isNaN(nu)) return { equal: Number.isNaN(old) && Number.isNaN(nu), class: cls };
  const t = TOLERANCES[cls];
  const abs = Math.abs(old - nu);
  const scale = Math.max(Math.abs(old), Math.abs(nu));
  const rel = scale > 0 ? abs / scale : 0;
  return { equal: abs <= t.abs || rel <= t.rel, class: cls, abs, rel };
}

/** JSON-safe value: Infinity and NaN are not JSON. */
export function jsonValue(v: unknown): Value {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : v === Infinity ? 'Infinity' : v === -Infinity ? '-Infinity' : 'NaN';
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  return String(v);
}

export function fromJsonValue(v: Value): unknown {
  if (v === 'Infinity') return Infinity;
  if (v === '-Infinity') return -Infinity;
  if (v === 'NaN') return NaN;
  return v;
}
