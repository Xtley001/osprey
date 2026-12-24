/**
 * Shadow decisions: every decision point computed with Osprey's own math
 * (old, the one the live path uses) and with fundingkit (new).
 *
 * Old values come from calling the exact Osprey functions the live path calls,
 * on the same inputs. New values substitute fundingkit for the math and keep
 * Osprey's policy (thresholds, ordering, caps) unchanged, which is what the
 * switch-over will do. Every reconstructed old decision is also checked
 * against the action the live cycle actually produced; a disagreement is a
 * shadow bug and is recorded as an unexplained `liveAgrees: false`.
 *
 * Pure: reads its input, never mutates it, never throws (fundingkit errors
 * are recorded on the record).
 */
import type { FundingEvent, FundingRate } from '../types/funding';
import type { Position } from '../types/position';
import type { HarvestConfig } from '../types/harvest';
import { DEFAULT_HARVEST_CONFIG } from '../types/harvest';
import { emaFromHistory, positionPnl, type HarvestAction } from '../engine/harvest';
import { computeSignal, type SignalLabel } from '../engine/signals';
import { shouldRotate } from '../engine/regime';
import { projectCarry, DEFAULT_PROJECTION_HOLD_HOURS } from '../engine/projections';
import { computeBreakEvenHours, type OspreyFees } from '../api/fees';
import { marginReductionFraction } from '../exec/executor';
import { RATE_TIERS } from '../utils/constants';
import type { FkApi, FkMargin, FkRate } from './fundingkit';
import { compareField, jsonValue, type FieldDiff, type ToleranceClass, type Value } from './compare';
import { feeLeg, holdInterval, hourly, hourlyHistory, pctFromFraction } from './units';
import type { Decision, ShadowLine, ShadowRecord, ShadowSummary } from './record';

export interface ShadowFees { perpMaker?: number; perpTaker: number; spotMaker?: number; spotTaker: number }
export interface ShadowPerp { name: string; mark: number; maxLeverage: number; szi: number }

/** Everything one strategy cycle decided on, as the live path saw it. */
export interface ShadowCycleInput {
  now: number;
  mode: string;
  rates: FundingRate[];
  /** Positions passed to runHarvestCycle. */
  positions: Position[];
  config: HarvestConfig;
  regime: { prevAvg: number; label: string; trend: string; marketAvgRate: number };
  equity: number;
  peak: number;
  /** accountMarginBuffer passed to runHarvestCycle, percent. */
  marginBuffer: number;
  margin: {
    accountValue: number;
    /** Maintenance margin as the venue reports it. */
    maintenanceMargin: number;
    /** Initial margin in use (paper venue), when known. */
    marginUsed?: number;
    perps: ShadowPerp[];
  };
  /** marginReductionFraction the cycle applied. */
  reduction: number;
  fees: ShadowFees;
  /** roundTripFees passed to runHarvestCycle. */
  roundTripFees: number;
  rateEma: Record<string, number>;
  /** Symbols canEnter allowed this cycle. */
  canEnter: string[];
  cooldownUntil: Record<string, number>;
  /** Settled hourly history per symbol, when the caller has it. */
  history?: Record<string, FundingEvent[]>;
  /** What runHarvestCycle returned. */
  actions: HarvestAction[];
  /** Entry sizing, one entry per coin the cycle tried to enter, in order. */
  outage?: {
    moves: Record<string, number>;
    maxLeverage: Record<string, number>;
    perpTaker: number;
    sizing: Array<{
      coin: string;
      /** Perp account value and open shorts when this entry was sized (earlier entries change them). */
      accountValue: number;
      held: Array<{ coin: string; notional: number }>;
      /** outageCapacityFor result, as the live path computed it. */
      old: number;
    }>;
  };
}

type Fields = Record<string, [unknown, unknown, ToleranceClass]>;

/** Frees every fundingkit object created through it. */
class Scope {
  private objects: Array<{ free(): void }> = [];
  constructor(readonly fk: FkApi) {}
  keep<T extends { free(): void }>(o: T): T { this.objects.push(o); return o; }
  rate(r: number): FkRate { return this.keep(hourly(this.fk, r)); }
  margin(maxLeverage: number): FkMargin { return this.keep(new this.fk.HyperliquidMargin([0], [maxLeverage])); }
  free() { for (const o of this.objects.splice(0)) { try { o.free(); } catch { /* already freed */ } } }
}

function inputsOf(o: Record<string, unknown>): Record<string, Value> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, jsonValue(v)]));
}

class Collector {
  readonly records: ShadowRecord[] = [];
  readonly counts: ShadowSummary['counts'] = {};
  constructor(readonly now: number, readonly fullDetail: (decision: Decision, subject: string) => boolean) {}

  add(decision: Decision, subject: string, inputs: Record<string, unknown>,
    old: Record<string, unknown>, compute: () => Record<string, unknown>, fields: (o: Record<string, unknown>, n: Record<string, unknown>) => Fields) {
    let nu: Record<string, unknown> = {};
    let error: string | undefined;
    try { nu = compute(); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    const diff: Record<string, FieldDiff> = {};
    let match = !error;
    if (!error) for (const [name, [a, b, cls]] of Object.entries(fields(old, nu))) {
      diff[name] = compareField(a, b, cls);
      if (!diff[name].equal) match = false;
    }
    const c = this.counts[decision] ??= { compared: 0, matched: 0, written: 0 };
    c.compared++;
    if (match) c.matched++;
    if (!match || this.fullDetail(decision, subject)) {
      c.written++;
      this.records.push({ v: 1, timestamp: this.now, decision, subject, inputs: inputsOf(inputs),
        old: inputsOf(old), new: inputsOf(nu), diff, match, ...(error ? { error } : {}) });
    }
  }
}

const HOLD = DEFAULT_PROJECTION_HOLD_HOURS;
/** shouldRotate's maximum break-even, as runHarvestCycle passes it. */
const ROTATION_MAX_BREAKEVEN_HOURS = 2.0;

/** Osprey's entry rule on a computed persistence (signals.ts computeSignal). */
function entryLabel(rate: number, entry: number, exit: number): SignalLabel {
  if (rate < 0) return 'AVOID';
  if (rate < exit) return 'AVOID';
  if (rate >= entry) return 'ENTER';
  return 'WAIT';
}

/** Osprey's entryCandidates filter (harvest.ts), best rate first. */
function candidates(rates: FundingRate[], held: Set<string>, config: HarvestConfig) {
  return rates.filter(p => !held.has(p.symbol) && p.openInterest >= config.minOI &&
    p.currentRate >= config.entryThreshold && p.currentRate >= 0).sort((a, b) => b.currentRate - a.currentRate);
}

type ExitReason = 'negative' | 'floor' | 'maxHold' | 'lossLimit' | 'hold';
/** Osprey's exit rules (harvest.ts checkNegativeRateExits + checkExits) on a given P&L. */
function exitRule(pos: Position, rate: number, ema: number, config: HarvestConfig, pnl: number): ExitReason {
  const hardFloor = -(config.negativeHardExit ?? DEFAULT_HARVEST_CONFIG.negativeHardExit ?? 0);
  if (rate < 0 && (rate < hardFloor || !(ema >= config.exitThreshold))) return 'negative';
  if (rate >= 0 && rate < config.exitThreshold && ema < config.exitThreshold) return 'floor';
  if (pos.hoursHeld >= config.maxHoldHours && rate < config.entryThreshold) return 'maxHold';
  if (config.maxPairLossPct > 0 && -pnl > pos.notional * (config.maxPairLossPct / 100)) return 'lossLimit';
  return 'hold';
}

/** Live P&L of both legs via fundingkit pnl.attribute (positionPnl's inputs). */
function fkPositionPnl(fk: FkApi, pos: Position): number {
  const qty = pos.coinQty ?? (pos.entryPrice > 0 ? pos.notional / pos.entryPrice : 0);
  const spotEntry = pos.spotEntryPrice ?? pos.entryPrice;
  const spotNow = pos.spotPrice ?? pos.currentPrice;
  const out = JSON.parse(fk.pnlJson('attribute', JSON.stringify({
    perp: { quantity: -qty, entryPrice: pos.entryPrice, exitPrice: pos.currentPrice },
    hedge: { quantity: qty, entryPrice: spotEntry, exitPrice: spotNow },
    funding: pos.fundingEarned, fees: pos.feesPaid,
  }))) as { total: number };
  return out.total;
}

/**
 * Compute every shadow decision for one cycle. `fullDetail(decision, subject)`
 * says which matching records to write in full; mismatches are always written,
 * and every comparison is counted in the cycle summary.
 */
export function shadowCycle(fk: FkApi, input: ShadowCycleInput,
  fullDetail?: (decision: Decision, subject: string) => boolean): ShadowLine[] {
  const s = new Scope(fk);
  const { config, now } = input;
  const held = new Set(input.positions.map(p => p.symbol));
  const actionSymbols = new Set(input.actions.flatMap(a => a.type === 'ROTATE' ? [a.fromSymbol, a.toSymbol] : [a.symbol]));
  // runHarvestCycle's entryAllowed: canEnter and not cooling down.
  const allowed = new Set(input.canEnter.filter(sym => !((input.cooldownUntil[sym] ?? 0) > now)));
  const cands = candidates(input.rates.filter(r => allowed.has(r.symbol)), held, config);
  const interesting = new Set([...held, ...actionSymbols, ...cands.slice(0, 10).map(c => c.symbol), '']);
  const c = new Collector(now, fullDetail ?? ((_, subject) => interesting.has(subject)));
  const history = (symbol: string) => input.history?.[symbol] ?? [];
  const fees: Required<ShadowFees> = { perpMaker: input.fees.perpMaker ?? input.fees.perpTaker, perpTaker: input.fees.perpTaker,
    spotMaker: input.fees.spotMaker ?? input.fees.spotTaker, spotTaker: input.fees.spotTaker };
  const makersKnown = input.fees.perpMaker !== undefined && input.fees.spotMaker !== undefined;
  const legs = () => [feeLeg(fees.perpMaker, fees.perpTaker), feeLeg(fees.spotMaker, fees.spotTaker)];

  try {
    // ── Funding normalization / annualization (per symbol) ────────────────
    for (const r of input.rates) {
      if (!Number.isFinite(r.currentRate)) continue;
      c.add('funding.normalize', r.symbol, { ratePerHour: r.currentRate },
        { rate8h: r.rate8hEquiv, apr: r.annualYield },
        () => ({ rate8h: s.keep(fk.toInterval(s.rate(r.currentRate), '8h')).value, apr: fk.annualize(s.rate(r.currentRate), 'simple') }),
        (o, n) => ({ rate8h: [o.rate8h, n.rate8h, 'rate'], apr: [o.apr, n.apr, 'rate'] }));
    }

    // ── Round-trip fee fraction given to the engine ─────────────────────────
    c.add('fees.roundTrip', '', { perpTaker: fees.perpTaker, spotTaker: fees.spotTaker },
      { roundTripFees: input.roundTripFees },
      () => ({ roundTripFees: fk.roundTripCost(legs(), 0) }),
      (o, n) => ({ roundTripFees: [o.roundTripFees, n.roundTripFees, 'cost'] }));

    // ── Carry projection (net APR, break-even) per symbol of interest ───────
    for (const r of input.rates) {
      if (!interesting.has(r.symbol) || !Number.isFinite(r.currentRate)) continue;
      const ofees = { perpMaker: fees.perpMaker, perpTaker: fees.perpTaker, spotMaker: fees.spotMaker, spotTaker: fees.spotTaker };
      const p = projectCarry({ ratePerHour: r.currentRate, fees: ofees, holdHours: HOLD });
      const old: Record<string, unknown> = { cost: p.cost, grossApr: p.grossApr, netApr: p.netApr,
        netApyOnCapital: p.netApyOnCapital, breakevenHours: p.breakevenHours };
      if (makersKnown) old.breakevenRoundTripRate = computeBreakEvenHours(r.currentRate,
        { ...ofees, roundTripRate: fees.perpMaker + fees.perpTaker + fees.spotMaker + fees.spotTaker } as OspreyFees);
      c.add('carry.projection', r.symbol, { ratePerHour: r.currentRate, holdHours: HOLD, ...fees }, old, () => {
        const cost = fk.roundTripCost(legs(), 0);
        const carry = fk.netCarry(s.rate(r.currentRate), holdInterval(HOLD), cost, 1);
        const n: Record<string, unknown> = { cost, grossApr: fk.annualize(s.rate(r.currentRate), 'simple'), netApr: carry.apr,
          netApyOnCapital: carry.apr / 2, breakevenHours: fk.breakevenHours(s.rate(r.currentRate), cost) };
        // Entry maker, exit taker on equal legs is a maker fraction of one half.
        if (makersKnown) n.breakevenRoundTripRate = fk.breakevenHours(s.rate(r.currentRate), fk.roundTripCost(legs(), 0.5));
        return n;
      }, (o, n) => ({ cost: [o.cost, n.cost, 'cost'], grossApr: [o.grossApr, n.grossApr, 'apr'], netApr: [o.netApr, n.netApr, 'apr'],
        netApyOnCapital: [o.netApyOnCapital, n.netApyOnCapital, 'apr'], breakevenHours: [o.breakevenHours, n.breakevenHours, 'hours'],
        ...(makersKnown ? { breakevenRoundTripRate: [o.breakevenRoundTripRate, n.breakevenRoundTripRate, 'hours'] as [unknown, unknown, ToleranceClass] } : {}) }));
    }

    // ── Regime ──────────────────────────────────────────────────────────────
    const top20 = input.rates.filter(r => !r.dex).sort((a, b) => b.openInterest - a.openInterest).slice(0, 20);
    c.add('regime', '', { prevAvg: input.regime.prevAvg, markets: top20.length },
      { label: input.regime.label, trend: input.regime.trend, marketAvgRate: input.regime.marketAvgRate },
      () => {
        const avg = top20.length ? top20.reduce((sum, p) => sum + p.currentRate, 0) / top20.length : 0;
        const [label, trend] = fk.regime(s.rate(avg), s.rate(input.regime.prevAvg));
        return { label, trend, marketAvgRate: avg };
      },
      (o, n) => ({ label: [o.label, n.label, 'exact'], trend: [o.trend, n.trend, 'exact'], marketAvgRate: [o.marketAvgRate, n.marketAvgRate, 'rate'] }));

    // ── Circuit breaker ─────────────────────────────────────────────────────
    {
      const { equity, peak } = input;
      const max = config.maxDrawdownPct;
      const oldPct = peak > 0 ? ((peak - equity) / peak) * 100 : null;
      c.add('circuitBreaker', '', { equity, peak, maxDrawdownPct: max },
        { drawdownPct: oldPct, tripped: max > 0 && peak > 0 && oldPct! >= max },
        () => {
          const pct = peak > 0 ? pctFromFraction(fk.drawdown([peak, equity])) : null;
          return { drawdownPct: pct, tripped: max > 0 && pct !== null && pct >= max };
        },
        (o, n) => ({ drawdownPct: [o.drawdownPct, n.drawdownPct, 'pct'], tripped: [o.tripped, n.tripped, 'exact'] }));
    }

    // ── Margin guard: maintenance, entry buffer, reduction ──────────────────
    {
      const m = input.margin;
      const av = m.accountValue;
      const pause = (buffer: number) => config.liquidationBufferPct > 0 && buffer < config.liquidationBufferPct;
      c.add('margin.guard', '', { bufferBasis: 'maintenance', accountValue: av, maintenanceMargin: m.maintenanceMargin, marginUsed: m.marginUsed ?? null,
        positions: m.perps.filter(p => p.szi).length, mode: input.mode },
        { maintenance: m.maintenanceMargin, bufferPct: input.marginBuffer, reduction: input.reduction, entriesPaused: pause(input.marginBuffer) },
        () => {
          let mm = 0;
          for (const p of m.perps) if (p.szi) mm += s.margin(p.maxLeverage).maintenance(Math.abs(p.szi) * p.mark);
          const buffer = av > 0 ? 100 * (1 - mm / av) : 0;
          return { maintenance: mm, bufferPct: buffer, reduction: marginReductionFraction({ accountValue: av, maintenanceMargin: mm }),
            entriesPaused: pause(buffer) };
        },
        (o, n) => ({ maintenance: [o.maintenance, n.maintenance, 'usd'], bufferPct: [o.bufferPct, n.bufferPct, 'pct'],
          reduction: [o.reduction, n.reduction, 'pct'], entriesPaused: [o.entriesPaused, n.entriesPaused, 'exact'] }));
    }

    // ── Entry signals ───────────────────────────────────────────────────────
    const entered = new Set(input.actions.filter(a => a.type === 'ENTER').map(a => a.symbol));
    for (const r of cands.concat(input.rates.filter(x => entered.has(x.symbol) && !cands.includes(x)))) {
      const h = history(r.symbol);
      const old = computeSignal(r.currentRate, h, config.entryThreshold, config.exitThreshold);
      c.add('signal.entry', r.symbol, { ratePerHour: r.currentRate, entryThreshold: config.entryThreshold,
        exitThreshold: config.exitThreshold, historyHours: h.length },
        // An ENTER action on a symbol whose own signal is not ENTER would be a shadow bug.
        { label: old.label, persistenceHours: old.persistenceHours, liveAgrees: !entered.has(r.symbol) || old.label === 'ENTER' },
        () => {
          const asc = [...h].sort((a, b) => a.timestamp - b.timestamp).map(e => e.rate);
          const label = entryLabel(r.currentRate, config.entryThreshold, config.exitThreshold);
          // Osprey counts persistence for display only when it reaches the persistence step.
          const persistence = r.currentRate < 0 || r.currentRate < config.exitThreshold ? 0
            : fk.persistence(hourlyHistory(asc), s.rate(config.entryThreshold));
          return { label, persistenceHours: persistence, liveAgrees: true };
        },
        (o, n) => ({ label: [o.label, n.label, 'exact'], persistenceHours: [o.persistenceHours, n.persistenceHours, 'exact'],
          liveAgrees: [o.liveAgrees, n.liveAgrees, 'exact'] }));
    }

    // ── EMA of settled history (only when the caller has history) ───────────
    const span = config.exitEmaHours ?? DEFAULT_HARVEST_CONFIG.exitEmaHours ?? 6;
    for (const [symbol, h] of Object.entries(input.history ?? {})) {
      if (!h.length) continue;
      const asc = [...h].sort((a, b) => a.timestamp - b.timestamp);
      const gaps = asc.slice(1).filter((e, i) => e.timestamp - asc[i].timestamp !== 3_600_000).length;
      c.add('stats.ema', symbol, { spanHours: span, observations: asc.length, gaps },
        { ema: emaFromHistory(asc, span) },
        () => ({ ema: s.keep(fk.ema(hourlyHistory(asc.map(e => e.rate)), span)).value }),
        (o, n) => ({ ema: [o.ema, n.ema, 'rate'] }));
    }

    // ── Exit signals (per position) ─────────────────────────────────────────
    const exited = new Set(input.actions.filter(a => a.type === 'EXIT').map(a => a.positionId));
    for (const pos of input.positions) {
      const rate = input.rates.find(p => p.symbol === pos.symbol)?.currentRate ?? pos.currentRate;
      const hist = history(pos.symbol);
      const ema = input.rateEma[pos.symbol] ?? emaFromHistory(hist, span) ?? rate;
      const oldPnl = positionPnl(pos);
      const oldReason = exitRule(pos, rate, ema, config, oldPnl);
      c.add('signal.exit', pos.symbol, { ratePerHour: rate, ema, hoursHeld: pos.hoursHeld, notional: pos.notional,
        coinQty: pos.coinQty ?? null, entryPrice: pos.entryPrice, currentPrice: pos.currentPrice,
        spotEntryPrice: pos.spotEntryPrice ?? null, spotPrice: pos.spotPrice ?? null,
        fundingEarned: pos.fundingEarned, feesPaid: pos.feesPaid },
        { exit: oldReason !== 'hold', reason: oldReason, pnl: oldPnl, liveAgrees: (oldReason !== 'hold') === exited.has(pos.id) },
        () => {
          const pnl = fkPositionPnl(fk, pos);
          const reason = exitRule(pos, rate, ema, config, pnl);
          return { exit: reason !== 'hold', reason, pnl, liveAgrees: true };
        },
        (o, n) => ({ exit: [o.exit, n.exit, 'exact'], reason: [o.reason, n.reason, 'exact'], pnl: [o.pnl, n.pnl, 'usd'],
          liveAgrees: [o.liveAgrees, n.liveAgrees, 'exact'] }));
    }

    // ── Rotation ────────────────────────────────────────────────────────────
    const rotationsRun = config.rotationEnabled && !(config.regimeGate && input.regime.label === 'COLD');
    const best = cands.find(p => computeSignal(p.currentRate, history(p.symbol), config.entryThreshold, config.exitThreshold).label === 'ENTER');
    const bestNew = cands.find(p => entryLabel(p.currentRate, config.entryThreshold, config.exitThreshold) === 'ENTER');
    if (rotationsRun && (best || bestNew)) {
      const rotated = new Map(input.actions.filter(a => a.type === 'ROTATE').map(a => [(a as { positionId: string }).positionId, a]));
      for (const pos of input.positions) {
        if (exited.has(pos.id)) continue;
        const current = input.rates.find(p => p.symbol === pos.symbol)?.currentRate ?? pos.currentRate;
        const o = best ? shouldRotate(current, best.currentRate, pos.notional, input.roundTripFees, config.rotationAdvantage, ROTATION_MAX_BREAKEVEN_HOURS)
          : { rotate: false, breakEvenHours: Infinity, gain: 0 };
        // Only one rotation per cycle: a later position may be skipped once one rotated.
        const firstRotation = rotated.size === 0 || rotated.has(pos.id) ||
          input.positions.findIndex(p => rotated.has(p.id)) > input.positions.indexOf(pos);
        c.add('rotation', pos.symbol, { currentRate: current, bestRate: best?.currentRate ?? null, notional: pos.notional,
          roundTripFees: input.roundTripFees, rotationAdvantage: config.rotationAdvantage },
          { target: best?.symbol ?? null, rotate: o.rotate, breakEvenHours: o.breakEvenHours, gain: o.gain,
            liveAgrees: !firstRotation || o.rotate === rotated.has(pos.id) },
          () => {
            if (!bestNew) return { target: null, rotate: false, breakEvenHours: null, gain: 0, liveAgrees: true };
            const diff = bestNew.currentRate - current;
            const be = fk.breakevenHours(s.rate(diff), input.roundTripFees);
            const rotate = diff > config.rotationAdvantage && be !== null && be < ROTATION_MAX_BREAKEVEN_HOURS;
            const gain = rotate ? fk.netCarry(s.rate(diff), holdInterval(24), input.roundTripFees, pos.notional).net : 0;
            return { target: bestNew.symbol, rotate, breakEvenHours: be, gain, liveAgrees: true };
          },
          (a, b) => ({ target: [a.target, b.target, 'exact'], rotate: [a.rotate, b.rotate, 'exact'],
            breakEvenHours: [a.breakEvenHours, b.breakEvenHours, 'hours'], gain: [a.gain, b.gain, 'usd'],
            liveAgrees: [a.liveAgrees, b.liveAgrees, 'exact'] }));
      }
    }

    // ── Entry sizing through the worst outage move ──────────────────────────
    if (input.outage) {
      const o = input.outage;
      const required = (coin: string, notional: number) => {
        const rise = o.moves[coin];
        const lev = o.maxLeverage[coin];
        // Same domain guard as outageCapacityFor: unknown move or leverage = cannot add.
        if (!(rise >= 0 && Number.isFinite(rise)) || !(lev > 0)) return Infinity;
        return s.margin(lev).requiredPerpEquity(1, -notional, rise, 0);
      };
      for (const { coin, accountValue, held: shorts, old: oldCap } of o.sizing) {
        c.add('sizing.outage', coin, { accountValue, held: shorts.length, heldNotional: shorts.reduce((x, h) => x + h.notional, 0),
          move: o.moves[coin] ?? null, maxLeverage: o.maxLeverage[coin] ?? null, perpTaker: o.perpTaker },
          { capacity: oldCap },
          () => {
            let available = accountValue;
            for (const h of shorts) if (h.notional) available -= required(h.coin, h.notional);
            return { capacity: Math.max(0, available) / (required(coin, 1) + o.perpTaker + 0.001) };
          },
          (a, b) => ({ capacity: [a.capacity, b.capacity, 'usd'] }));
      }
    }
  } finally {
    s.free();
  }
  const summary: ShadowSummary = { v: 1, timestamp: now, decision: 'cycle.summary', counts: c.counts };
  return [...c.records, summary];
}

/** Gross APR tiers, for reference in reports. */
export const SHADOW_RATE_TIERS = RATE_TIERS;
