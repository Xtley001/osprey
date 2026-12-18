/**
 * Classify shadow mismatches. Every mismatch lands in exactly one category:
 *
 *   rounding/float       the same formula, different f64 rounding (rel ≤ 1e-9)
 *   unit/interval        off by a unit factor (8, 24, 8760, 100, 1e4 …): a unit bug somewhere
 *   formula difference   a registered, written verdict below says which side is right
 *   data source/timing   a registered verdict: the sides saw different data, by design
 *   UNEXPLAINED          anything else, including a shadow record that disagrees with the live action
 *
 * Only `rounding/float` and registered verdicts count as explained. A
 * `unit/interval` hit needs a verdict added here before a day can be clean.
 * Classification runs when the report is built, so adding a verdict
 * re-classifies old files.
 */
import { fromJsonValue, TOLERANCES } from './compare';
import type { ShadowRecord } from './record';

export const CATEGORIES = ['rounding/float', 'unit/interval', 'formula difference', 'data source/timing', 'UNEXPLAINED'] as const;
export type Category = typeof CATEGORIES[number];

export type Verdict =
  | { kind: 'old engine wrong'; planItem: string; test: string }
  | { kind: 'fundingkit wrong'; forSessionA: string }
  | { kind: 'convention'; convention: string }
  | { kind: 'data'; why: string };

export interface Explanation {
  id: string;
  category: Exclude<Category, 'rounding/float' | 'UNEXPLAINED'>;
  title: string;
  verdict: Verdict;
  /** Fields this explanation covers. */
  fields: string[];
  applies(r: ShadowRecord): boolean;
}

const num = (v: unknown) => fromJsonValue(v as never) as number;
const close = (a: number, b: number, rel = 1e-9) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));
const never = (v: unknown) => v === null || v === 'Infinity';

export const EXPLANATIONS: Explanation[] = [
  {
    id: 'paper-initial-margin-buffer',
    category: 'formula difference',
    title: 'Paper mode measures the entry margin buffer against initial margin; testnet/live against maintenance margin',
    verdict: { kind: 'old engine wrong', planItem: 'A.2 P1-12',
      test: 'packages/server/test/knownBugs.shadow.test.ts' },
    fields: ['bufferPct', 'entriesPaused'],
    // Old = 100(1 − initial/AV) exactly; new = 100(1 − maintenance/AV), and fundingkit's
    // maintenance equals the venue's to tolerance. Nothing else may differ.
    applies: r => r.decision === 'margin.guard' && r.inputs.bufferBasis === undefined && r.inputs.mode === 'paper' && typeof r.inputs.marginUsed === 'number' &&
      num(r.inputs.accountValue) > 0 && r.diff.maintenance?.equal !== false && r.diff.reduction?.equal !== false &&
      close(num(r.old.bufferPct), 100 * (1 - num(r.inputs.marginUsed) / num(r.inputs.accountValue))) &&
      close(num(r.new.bufferPct), 100 * (1 - num(r.new.maintenance) / num(r.inputs.accountValue))),
  },
  {
    id: 'breakeven-nothing-to-pay-back',
    category: 'formula difference',
    title: 'Break-even with no cost to recover and no positive rate: Osprey says never (∞), fundingkit says 0 hours',
    verdict: { kind: 'convention', convention: 'fundingkit returns 0 when cost ≤ 0 (already paid back) before looking at the ' +
      'rate; Osprey returns ∞ when the rate is ≤ 0 (no income). Both are defensible; no decision uses the value in this ' +
      'case (rotation also requires a positive rate gain, and computeBreakEvenHours is display only). Documented in docs/SHADOW.md.' },
    fields: ['breakEvenHours', 'breakevenHours', 'breakevenRoundTripRate'],
    applies: r => (r.decision === 'rotation' || r.decision === 'carry.projection') &&
      Object.entries(r.diff).every(([f, d]) => d.equal || (['breakEvenHours', 'breakevenHours', 'breakevenRoundTripRate'].includes(f) &&
        never(r.old[f]) && num(r.new[f]) === 0)) &&
      (r.decision === 'rotation' ? num(r.inputs.roundTripFees) <= 0 : num(r.new.cost) <= 0 || !(num(r.inputs.ratePerHour) > 0)),
  },
  {
    id: 'regime-empty-market',
    category: 'formula difference',
    title: 'Regime with no main-dex markets: Osprey reports NEUTRAL; fundingkit classifies an average of 0 as COLD',
    verdict: { kind: 'convention', convention: 'With no market data Osprey deliberately reports NEUTRAL so the regime gate ' +
      'neither opens nor closes on missing data; fundingkit.regime has no "no data" input. The switch-over keeps the ' +
      'Osprey guard in front of the fundingkit call.' },
    fields: ['label'],
    applies: r => r.decision === 'regime' && r.inputs.markets === 0 && r.old.label === 'NEUTRAL' && r.new.label === 'COLD',
  },
  {
    id: 'ema-history-gaps',
    category: 'data source/timing',
    title: 'EMA over settled history with missing hours: Osprey weights by elapsed time, fundingkit assumes contiguous hours',
    verdict: { kind: 'data', why: 'fundingkit.stats.ema documents that input must be contiguous hourly observations ' +
      '(docs/functions/hourly-stats.md). Osprey decays the weight over the gap. The values agree when there is no gap; ' +
      'the switch-over must fill or split gaps before calling fundingkit.' },
    fields: ['ema'],
    applies: r => r.decision === 'stats.ema' && num(r.inputs.gaps) > 0,
  },
];

/** Ratios that mean "a unit was dropped or applied twice". */
const UNIT_RATIOS = [8, 24, 8760, 365, 100, 10_000, 3_600_000, 3_600];

export interface Classified {
  category: Category | 'match';
  explanation?: Explanation;
  /** Mismatching fields. */
  fields: string[];
}

function unitRatio(a: unknown, b: unknown) {
  const x = num(a), y = num(b);
  if (!(Number.isFinite(x) && Number.isFinite(y)) || x === 0 || y === 0) return false;
  const ratio = Math.abs(x / y);
  return UNIT_RATIOS.some(u => close(ratio, u, 1e-6) || close(ratio, 1 / u, 1e-6));
}

export function classify(r: ShadowRecord): Classified {
  const fields = Object.entries(r.diff).filter(([, d]) => !d.equal).map(([f]) => f);
  if (r.match) return { category: 'match', fields };
  // A reconstructed old decision that disagrees with the live action is a shadow bug.
  if (r.diff.liveAgrees && (r.old.liveAgrees === false)) return { category: 'UNEXPLAINED', fields };
  const explanation = EXPLANATIONS.find(e => e.applies(r) && fields.every(f => e.fields.includes(f)));
  if (explanation) return { category: explanation.category, explanation, fields };
  if (r.error) return { category: 'UNEXPLAINED', fields };
  const numeric = fields.every(f => r.diff[f].class !== 'exact');
  if (numeric && fields.every(f => unitRatio(r.old[f], r.new[f]))) return { category: 'unit/interval', fields };
  // Beyond the ulp tolerance but still within 1e-9 relative: float noise, not a formula difference.
  if (numeric && fields.every(f => (r.diff[f].rel ?? Infinity) <= 1e-9 ||
    (r.diff[f].abs ?? Infinity) <= TOLERANCES[r.diff[f].class as keyof typeof TOLERANCES].abs * 1e3))
    return { category: 'rounding/float', fields };
  return { category: 'UNEXPLAINED', fields };
}

/** Explained means a clean day may contain it. */
export function isExplained(c: Classified['category']) {
  return c === 'match' || c === 'rounding/float' || c === 'formula difference' || c === 'data source/timing';
}
