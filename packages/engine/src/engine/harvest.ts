/**
 * Harvest Engine — pure TypeScript, no React deps.
 * Circuit breaker, per-pair loss limit, liquidation buffer, exit hysteresis
 * and per-symbol re-entry cool-down.
 *
 * Called once per rate refresh cycle (every 30s).
 * Returns a list of actions; the caller executes them.
 */

import type { FundingRate, FundingEvent } from '../types/funding';
import type { Position } from '../types/position';
import type { HarvestConfig, HarvestLogEntry } from '../types/harvest';
import type { RegimeState } from '../types/account';
import { shouldRotate } from './regime';
import { computeSignal } from './signals';
import { RATE_TIERS } from '../utils/constants';
import { DEFAULT_HARVEST_CONFIG } from '../types/harvest';

export type HarvestAction =
  | { type: 'ENTER';  symbol: string; reason: string; rate: number }
  | { type: 'EXIT';   positionId: string; symbol: string; reason: string }
  | { type: 'ROTATE'; positionId: string; fromSymbol: string; toSymbol: string; reason: string; gain: number }
  | { type: 'SKIP';   symbol: string; reason: string };

export interface HarvestDecision {
  actions:  HarvestAction[];
  logLines: Omit<HarvestLogEntry, 'id'>[];
}

// Legacy alias
export type AutoTraderDecision = HarvestDecision;

/**
 * State the strategy needs across cycles. The caller owns and persists it
 * (the headless runner keeps it in its SQLite state) so a restart neither
 * forgets a cool-down nor resets the rate EMA.
 */
export interface HarvestContext {
  /** Settled observations supplied by this caller, used for signals and as an EMA fallback. */
  history?: ReadonlyMap<string, FundingEvent[]>;
  /** Clock for cool-downs. Default Date.now(). */
  now?:           number;
  /** Per-symbol EMA of the hourly rate (see updateRateEma). */
  rateEma?:       Record<string, number>;
  /** Per-symbol time (ms) before which the symbol may not be entered. */
  cooldownUntil?: Record<string, number>;
}

const HOUR_MS = 3_600_000;

/**
 * Time-aware EMA of an hourly rate. `spanHours` is the EMA span N (weight
 * 2/(N+1) per hour); a sample `dtMs` after the previous one gets the weight
 * that many hours would have had, so a 30s poll does not overweight noise.
 */
export function updateRateEma(prev: number | undefined, rate: number, dtMs: number, spanHours: number): number {
  if (prev === undefined || !Number.isFinite(prev)) return rate;
  if (!Number.isFinite(rate)) return prev;
  const hourly = 2 / (Math.max(1, spanHours) + 1);
  const alpha = 1 - (1 - hourly) ** (Math.max(0, dtMs) / HOUR_MS);
  return prev + alpha * (rate - prev);
}

/** EMA of settled hourly rates, oldest first; undefined when there is no history. */
export function emaFromHistory(history: FundingEvent[], spanHours: number): number | undefined {
  const sorted = [...history].sort((a, b) => a.timestamp - b.timestamp);
  let ema: number | undefined;
  let last = 0;
  for (const e of sorted) {
    ema = ema === undefined ? e.rate : updateRateEma(ema, e.rate, e.timestamp - last, spanHours);
    last = e.timestamp;
  }
  return ema;
}

/**
 * Symbols that left the book this cycle (exits and rotations away) start a
 * cool-down. Returns the updated map with expired entries dropped.
 */
export function applyCooldowns(
  cooldownUntil: Record<string, number>,
  exitedSymbols: string[],
  config: HarvestConfig,
  now: number,
): Record<string, number> {
  const hours = config.reentryCooldownHours ?? DEFAULT_HARVEST_CONFIG.reentryCooldownHours ?? 0;
  const next: Record<string, number> = {};
  for (const [symbol, until] of Object.entries(cooldownUntil)) if (until > now) next[symbol] = until;
  if (hours > 0) for (const symbol of exitedSymbols) next[symbol] = Math.max(next[symbol] ?? 0, now + hours * HOUR_MS);
  return next;
}

/**
 * Live P&L of a two-leg position in USDC: short perp price P&L + long spot
 * price P&L + funding − fees. Equal coin quantities cancel on a shared move;
 * what remains is the basis between the legs.
 */
export function positionPnl(pos: Position): number {
  const qty = pos.coinQty ?? (pos.entryPrice > 0 ? pos.notional / pos.entryPrice : 0);
  const perpPnl = qty * (pos.entryPrice - pos.currentPrice);
  const spotEntry = pos.spotEntryPrice ?? pos.entryPrice;
  const spotNow = pos.spotPrice ?? pos.currentPrice;
  const spotPnl = qty * (spotNow - spotEntry);
  return perpPnl + spotPnl + pos.fundingEarned - pos.feesPaid;
}

type LogFn = (
  type:    HarvestLogEntry['type'],
  symbol:  string,
  message: string,
  rate?:   number,
  pnl?:    number
) => void;

// ── Main cycle ────────────────────────────────────────────────────────────────

export function runHarvestCycle(
  pairs:                FundingRate[],
  positions:            Position[],
  regime:               RegimeState,
  config:               HarvestConfig,
  currentEquity:        number,
  highWaterMark:        number,
  accountMarginBuffer?: number,   // % of account equity available; from HL API
  roundTripFees?:       number,   // sum of all 4 leg fee fractions
  /**
   * Which symbols may be entered or rotated into. In hl_spot mode pass
   * hasSpotHedge: a perp with no spot market can only be held naked.
   */
  canEnter:             (symbol: string) => boolean = () => true,
  context:              HarvestContext = {},
): HarvestDecision {
  const actions:  HarvestAction[]               = [];
  const logLines: Omit<HarvestLogEntry, 'id'>[] = [];
  const now = context.now ?? Date.now();
  const coolingDown = (symbol: string) => (context.cooldownUntil?.[symbol] ?? 0) > now;
  const spanHours = config.exitEmaHours ?? DEFAULT_HARVEST_CONFIG.exitEmaHours ?? 6;
  // Without a tracked EMA, fall back to settled history, then to the live rate
  // (which makes the soft exit act on one print, the old behaviour).
  const emaOf = (symbol: string, rate: number) =>
    context.rateEma?.[symbol] ?? emaFromHistory(context.history?.get(symbol) ?? [], spanHours) ?? rate;
  const signalFor = (pair: FundingRate) => computeSignal(
    pair.currentRate, context.history?.get(pair.symbol) ?? [], config.entryThreshold, config.exitThreshold,
  );
  const entryAllowed = (symbol: string) => canEnter(symbol) && !coolingDown(symbol);

  const log: LogFn = (type, symbol, message, rate, pnl) => {
    logLines.push({ timestamp: now, type, symbol, message, rate, pnl });
  };

  // ── 1. Immediate exits: negative rates ──────────────────────────────────────
  checkNegativeRateExits(positions, pairs, config, actions, log, emaOf);

  // ── 2. Regime gate ──────────────────────────────────────────────────────────
  if (config.regimeGate && regime.label === 'COLD') {
    log('INFO', '', 'Regime COLD — new entries paused. Monitoring existing positions.');
    checkExits(positions, pairs, config, actions, log, emaOf);
    return { actions, logLines };
  }

  // ── 3. Standard exits ───────────────────────────────────────────────────────
  checkExits(positions, pairs, config, actions, log, emaOf);

  // ── 4. Circuit breaker — runs AFTER exits so today's exits reduce drawdown ──
  const circuitTripped = checkCircuitBreaker(currentEquity, highWaterMark, config, log);

  // ── 5. Rotations — allowed even when circuit is tripped ─────────────────────
  if (config.rotationEnabled) {
    checkRotations(positions, pairs, config, actions, log, roundTripFees ?? 0, entryAllowed, signalFor);
  }

  // ── 6. New entries — blocked when circuit is tripped ────────────────────────
  const activeSymbols  = new Set(positions.map(p => p.symbol));
  const slotsAvailable = config.maxPositions - positions.length;

  if (!circuitTripped && slotsAvailable > 0) {
    checkEntries(pairs.filter(p => entryAllowed(p.symbol)), activeSymbols, slotsAvailable, config, actions, log, signalFor, accountMarginBuffer);
  } else if (circuitTripped) {
    log('INFO', '', `Circuit breaker active — entries blocked. Drawdown exceeds ${config.maxDrawdownPct}% from peak.`);
  } else {
    log('INFO', '', `All ${config.maxPositions} position slots active — scanning for rotation opportunities`);
  }

  return { actions, logLines };
}

// ── Circuit breaker ───────────────────────────────────────────────────────────
function checkCircuitBreaker(
  currentEquity: number,
  hwm:           number,
  config:        HarvestConfig,
  log:           LogFn,
): boolean {
  if (config.maxDrawdownPct <= 0) return false;   // disabled
  if (hwm <= 0)                   return false;   // no baseline — engine hasn't earned anything yet
  const drawdownPct = ((hwm - currentEquity) / hwm) * 100;
  if (drawdownPct >= config.maxDrawdownPct) {
    log('ERROR', '',
      `⛔ Circuit breaker: drawdown ${drawdownPct.toFixed(1)}% ≥ limit ${config.maxDrawdownPct}%. New entries paused.`
    );
    return true;
  }
  return false;
}

// ── Negative funding: hysteresis ─────────────────────────────────────────────
// One negative print is often noise; exiting pays a full round trip and the
// pair is usually re-entered next cycle. Exit at once only below the hard
// floor; otherwise require the rate EMA to confirm (below the exit floor).
function checkNegativeRateExits(
  positions: Position[],
  pairs:     FundingRate[],
  config:    HarvestConfig,
  actions:   HarvestAction[],
  log:       LogFn,
  emaOf:     (symbol: string, rate: number) => number,
) {
  const hardFloor = -(config.negativeHardExit ?? DEFAULT_HARVEST_CONFIG.negativeHardExit ?? 0);
  for (const pos of positions) {
    const live = pairs.find(p => p.symbol === pos.symbol);
    const currentRate = live?.currentRate ?? pos.currentRate;
    if (!(currentRate < 0)) continue;              // NaN is not negative
    const ema = emaOf(pos.symbol, currentRate);
    const hard = currentRate < hardFloor;
    if (!hard && ema >= config.exitThreshold) {
      log('INFO', pos.symbol,
        `Negative rate ${(currentRate * 100).toFixed(4)}%/hr; EMA ${(ema * 100).toFixed(4)}%/hr still above exit floor. Holding.`,
        currentRate);
      continue;
    }
    const why = hard ? `below hard floor ${(hardFloor * 100).toFixed(4)}%/hr` : `EMA ${(ema * 100).toFixed(4)}%/hr confirms`;
    actions.push({
      type: 'EXIT',
      positionId: pos.id,
      symbol: pos.symbol,
      reason: `NEGATIVE RATE — ${(currentRate * 100).toFixed(4)}%/hr, ${why}. Exiting.`,
    });
    log('EXIT', pos.symbol,
      `⚠ Negative rate ${(currentRate * 100).toFixed(4)}%/hr (${why}) — exit`,
      currentRate,
      pos.fundingEarned - pos.feesPaid
    );
  }
}

// ── Standard exit checks ─────────────────────────────────────────────────────
function checkExits(
  positions: Position[],
  pairs:     FundingRate[],
  config:    HarvestConfig,
  actions:   HarvestAction[],
  log:       LogFn,
  emaOf:     (symbol: string, rate: number) => number,
) {
  for (const pos of positions) {
    if (actions.some(a => a.type === 'EXIT' && a.positionId === pos.id)) continue;

    const live = pairs.find(p => p.symbol === pos.symbol);
    const currentRate = live?.currentRate ?? pos.currentRate;
    const net = pos.fundingEarned - pos.feesPaid;

    // Rate below exit floor, confirmed by the EMA (same hysteresis as above;
    // negative rates were already decided there).
    if (currentRate >= 0 && currentRate < config.exitThreshold && emaOf(pos.symbol, currentRate) < config.exitThreshold) {
      actions.push({
        type: 'EXIT',
        positionId: pos.id,
        symbol: pos.symbol,
        reason: `Rate ${(currentRate * 100).toFixed(4)}%/hr below exit floor ${(config.exitThreshold * 100).toFixed(4)}%/hr`,
      });
      log('EXIT', pos.symbol,
        `Exiting — rate ${(currentRate * 100).toFixed(4)}%/hr below floor. Net: $${net.toFixed(2)}`,
        currentRate, net
      );
      continue;
    }

    // Max hold time: only exit a pair that would no longer be entered.
    // Exiting a pair still above the entry threshold pays a round trip and
    // re-enters it next cycle, so the hold is extended instead.
    if (pos.hoursHeld >= config.maxHoldHours && currentRate < config.entryThreshold) {
      actions.push({
        type: 'EXIT',
        positionId: pos.id,
        symbol: pos.symbol,
        reason: `Max hold ${config.maxHoldHours}h reached`,
      });
      log('EXIT', pos.symbol,
        `Exiting — max hold ${config.maxHoldHours}h reached. Net: $${net.toFixed(2)}`,
        currentRate, net
      );
      continue;
    }

    // Per-pair loss limit on live P&L of both legs + funding − fees.
    // pos.notional = perp notional = capital/2 (the earning leg)
    if (config.maxPairLossPct > 0) {
      const unrealizedLoss = -positionPnl(pos);  // positive = net loss
      const lossThreshold  = pos.notional * (config.maxPairLossPct / 100);
      if (unrealizedLoss > lossThreshold) {
        actions.push({
          type: 'EXIT',
          positionId: pos.id,
          symbol: pos.symbol,
          reason: `Per-pair loss limit: -$${unrealizedLoss.toFixed(2)} exceeds ${config.maxPairLossPct}% of $${pos.notional.toFixed(0)} notional`,
        });
        log('EXIT', pos.symbol,
          `⚠ Loss limit hit: -$${unrealizedLoss.toFixed(2)} on $${pos.notional.toFixed(0)} notional`,
          currentRate,
          -unrealizedLoss
        );
        continue;
      }
    }
  }
}

// ── Rotation checks ───────────────────────────────────────────────────────────
function checkRotations(
  positions:     Position[],
  pairs:         FundingRate[],
  config:        HarvestConfig,
  actions:       HarvestAction[],
  log:           LogFn,
  roundTripFees: number,   // full round-trip fee fraction (all four legs)
  canEnter:      (symbol: string) => boolean,
  signalFor:     (pair: FundingRate) => ReturnType<typeof computeSignal>,
) {
  // A rotation target must pass exactly the filter a new entry passes.
  const heldSymbols = new Set(positions.map(p => p.symbol));
  const bestPair = entryCandidates(pairs.filter(p => canEnter(p.symbol)), heldSymbols, config)
    .find(p => signalFor(p).label === 'ENTER');

  if (!bestPair) return;

  for (const pos of positions) {
    if (actions.some(a => (a.type === 'EXIT' || a.type === 'ROTATE') && 'positionId' in a && a.positionId === pos.id)) continue;

    const currentRate = pairs.find(p => p.symbol === pos.symbol)?.currentRate ?? pos.currentRate;

    const { rotate, breakEvenHours, gain } = shouldRotate(
      currentRate,
      bestPair.currentRate,
      pos.notional,
      roundTripFees,
      config.rotationAdvantage,
      2.0                      // max break-even hours
    );

    if (rotate) {
      actions.push({
        type: 'ROTATE',
        positionId: pos.id,
        fromSymbol: pos.symbol,
        toSymbol:   bestPair.symbol,
        reason: `${bestPair.symbol} pays ${((bestPair.currentRate - currentRate) * 100).toFixed(4)}%/hr more. Break-even in ${breakEvenHours.toFixed(1)}h`,
        gain,
      });
      log('ROTATE', pos.symbol,
        `Rotating ${pos.symbol} → ${bestPair.symbol}. Rate gain: ${((bestPair.currentRate - currentRate) * 100).toFixed(4)}%/hr. Est. daily gain: $${gain.toFixed(2)}`,
        bestPair.currentRate
      );
      break; // one rotation per cycle
    }
  }
}

// ── Entry checks ──────────────────────────────────────────────────────────────
function checkEntries(
  pairs:               FundingRate[],
  activeSymbols:       Set<string>,
  slotsAvailable:      number,
  config:              HarvestConfig,
  actions:             HarvestAction[],
  log:                 LogFn,
  signalFor:           (pair: FundingRate) => ReturnType<typeof computeSignal>,
  accountMarginBuffer?: number,
) {
  // Liquidation buffer pre-check
  if (config.liquidationBufferPct > 0 && accountMarginBuffer !== undefined && accountMarginBuffer < config.liquidationBufferPct) {
    log('INFO', '', `Entries paused — margin buffer ${accountMarginBuffer.toFixed(1)}% below ${config.liquidationBufferPct}% minimum.`);
    return;
  }

  const candidates = entryCandidates(pairs, activeSymbols, config);

  let entered = 0;
  for (const pair of candidates) {
    if (entered >= slotsAvailable) break;

    const signal = signalFor(pair);

    if (signal.label === 'ENTER') {
      const tierLabel =
        pair.currentRate >= RATE_TIERS.hot      ? '🔥 HOT' :
        pair.currentRate >= RATE_TIERS.elevated  ? '📈 ELEVATED' : '✅ CORE';

      actions.push({ type: 'ENTER', symbol: pair.symbol, reason: signal.reason, rate: pair.currentRate });
      log('ENTRY', pair.symbol,
        `Entering [${tierLabel}] — ${signal.reason} (${(pair.currentRate * 100).toFixed(4)}%/hr, OI $${(pair.openInterest / 1e6).toFixed(1)}M)`,
        pair.currentRate
      );
      entered++;
    } else {
      log('SKIP', pair.symbol, `Skip — ${signal.reason}`, pair.currentRate);
    }
  }

  if (entered === 0 && candidates.length === 0) {
    log('INFO', '', `No pairs above ${(config.entryThreshold * 100).toFixed(4)}%/hr entry threshold with sufficient liquidity`);
  }
}

/** Pairs a new entry (or rotation) may target, best rate first. */
function entryCandidates(pairs: FundingRate[], held: Set<string>, config: HarvestConfig): FundingRate[] {
  return pairs
    .filter(p =>
      !held.has(p.symbol) &&
      p.openInterest >= config.minOI &&
      p.currentRate >= config.entryThreshold &&
      p.currentRate >= 0
    )
    .sort((a, b) => b.currentRate - a.currentRate);
}
