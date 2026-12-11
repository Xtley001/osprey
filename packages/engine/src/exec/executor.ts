/**
 * Two-leg execution for delta-neutral funding positions: short perp + long
 * spot hedge. Venue-agnostic: talks only to an ExchangeClient.
 *
 * Rules:
 *  - Every fill is confirmed from the venue (orderStatus), partial fills
 *    included. Nothing counts as filled because it left the open-orders list.
 *  - Entries are maker-first at the touch from the live book, then taker for
 *    whatever remains, capped at `slippage` from the touch. Same policy on
 *    both legs, keyed on the error kind, never message text.
 *  - The hedge leg is sized from the perp leg's FILLED quantity.
 *  - Exits close the perp at the live book ± slippage cap AND sell the spot
 *    hedge, retrying. If a leg can't be closed the result is 'unhedged' so the
 *    caller keeps tracking it and retries next cycle.
 */
import type { ExchangeClient, Market, OrderErrorKind } from './exchange';

export interface ExecOptions {
  /** Max distance from the touch for taker orders, as a fraction (0.02 = 2%). */
  slippage:       number;
  /** How long a maker order may rest before the remainder goes taker. 0 = skip maker. */
  makerTimeoutMs: number;
  pollMs:         number;
  /** Taker attempts per leg before giving up (book is re-read each time). */
  takerAttempts:  number;
  sleep:          (ms: number) => Promise<void>;
}

export const DEFAULT_EXEC_OPTIONS: ExecOptions = {
  slippage:       0.02,
  makerTimeoutMs: 15_000,
  pollMs:         2_000,
  takerAttempts:  3,
  sleep:          (ms) => new Promise(r => setTimeout(r, ms)),
};

const EPS = 1e-12;
/** Cancel + status re-reads for a resting order, independent of takerAttempts. */
const CANCEL_ATTEMPTS = 3;

export interface FillResult {
  filledSz: number;
  /** Size-weighted average price of what filled; null when nothing did. */
  avgPx:    number | null;
  makerSz:  number;
  /** Kind of the last refusal, if the target wasn't reached. */
  lastError?: { kind: OrderErrorKind; error: string };
  /**
   * True when an order's final state could not be read. filledSz is then a
   * lower bound; callers must reconcile from live positions/balances.
   */
  uncertain?: boolean;
}

const isFinal = (s: string) => s === 'filled' || s === 'canceled' || s === 'rejected';

/**
 * Fill up to `sz` on one market. `maker` tries a post-only order at the
 * touch first; the remainder (or everything, if !maker) goes Ioc.
 */
export async function fillOrder(
  ex: ExchangeClient,
  req: { coin: string; market: Market; isBuy: boolean; sz: number; maker: boolean },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<FillResult> {
  let filled = 0, notional = 0, makerSz = 0, uncertain = false;
  let lastError: FillResult['lastError'];
  const add = (sz: number, px: number | null) => { filled += sz; if (px) notional += sz * px; };
  const remaining = async () => ex.roundSize(req.coin, req.market, req.sz - filled);

  if (req.maker && opts.makerTimeoutMs > 0) {
    const book = await ex.book(req.coin, req.market);
    if (book) {
      // Join the passive side: buys at the bid, sells at the ask.
      const px = req.isBuy ? book.bid : book.ask;
      const ack = await ex.place({ coin: req.coin, market: req.market, isBuy: req.isBuy, sz: req.sz, px, tif: 'Alo' });
      if (!ack.ok) {
        lastError = ack;                                   // e.g. wouldCross: go taker
      } else {
        let state = await ex.orderStatus(ack.oid);
        // Counted polls, not wall-clock, so an injected sleep fully controls timing.
        // 'unknown' (status read failed) is treated like 'open': keep waiting.
        for (let polls = Math.ceil(opts.makerTimeoutMs / Math.max(opts.pollMs, 1)); !isFinal(state.status) && polls > 0; polls--) {
          await opts.sleep(opts.pollMs);
          state = await ex.orderStatus(ack.oid);
        }
        if (!isFinal(state.status)) {
          // Cancel whatever is resting, then read what filled before the cancel.
          // Never send more while this order's fate is unknown: it could still fill.
          for (let i = 0; i < CANCEL_ATTEMPTS && !isFinal(state.status); i++) {
            await ex.cancel(req.coin, req.market, ack.oid);
            state = await ex.orderStatus(ack.oid);
          }
        }
        makerSz = state.filledSz;
        add(state.filledSz, px);
        if (!isFinal(state.status)) {
          uncertain = true;
          return { filledSz: filled, avgPx: filled > 0 ? notional / filled : null, makerSz, uncertain,
            lastError: { kind: 'network', error: `order ${ack.oid} state unknown after cancel` } };
        }
      }
    }
  }

  for (let i = 0; i < opts.takerAttempts; i++) {
    const sz = await remaining();
    if (sz <= EPS) break;
    const book = await ex.book(req.coin, req.market);
    if (!book) { lastError = { kind: 'network', error: 'no order book' }; continue; }
    const px = req.isBuy ? book.ask * (1 + opts.slippage) : book.bid * (1 - opts.slippage);
    const ack = await ex.place({ coin: req.coin, market: req.market, isBuy: req.isBuy, sz, px, tif: 'Ioc' });
    if (!ack.ok) {
      lastError = ack;
      // Refusals that a retry can't fix.
      if (ack.kind === 'minNotional' || ack.kind === 'margin' || ack.kind === 'balance' || ack.kind === 'lot' || ack.kind === 'cap') break;
      continue;
    }
    // Ioc never rests; confirm the fill from the venue, falling back to the
    // ack's filled size (also venue-reported) if the status read fails.
    const state = await ex.orderStatus(ack.oid);
    const got = state.status === 'unknown' ? ack.filledSz : state.filledSz;
    add(got, ack.avgPx ?? px);
  }

  return {
    filledSz: filled,
    avgPx: filled > 0 && notional > 0 ? notional / filled : null,
    makerSz,
    ...(uncertain ? { uncertain } : {}),
    ...(filled + EPS < req.sz && lastError ? { lastError } : {}),
  };
}

// ── Entry ─────────────────────────────────────────────────────────────────────

export type EnterResult =
  | { status: 'entered';  perpSz: number; spotSz: number; avgPx: number | null; makerPerpSz: number;
      /** Average price of the spot hedge fills; null when unhedged or unknown. */
      spotAvgPx: number | null }
  | { status: 'failed';   reason: string }
  | { status: 'unhedged'; perpSz: number; spotSz: number; reason: string };

/**
 * Short `sz` of the perp and (if `hedge`) buy the same quantity of its spot
 * hedge. If the hedge can't be bought, the uncovered perp is bought back.
 */
export async function enterPosition(
  ex: ExchangeClient,
  p: { coin: string; sz: number; hedge: boolean },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<EnterResult> {
  if (p.hedge && !(await ex.hasSpotHedge(p.coin))) {
    return { status: 'failed', reason: `${p.coin} has no spot hedge market` };
  }
  const target = await ex.roundHedgeSize(p.coin, p.sz);
  if (target <= 0) return { status: 'failed', reason: `size ${p.sz} rounds to zero` };
  const perpBefore = await ex.perpSize(p.coin);
  try {
    return await enterLegs(ex, p, target, perpBefore, opts);
  } catch (e) {
    // Orders may have filled before the failure: the caller must treat the
    // symbol as unhedged and reconcile from live venue state.
    return { status: 'unhedged', perpSz: 0, spotSz: 0,
      reason: `venue state unknown after error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function enterLegs(
  ex: ExchangeClient,
  p: { coin: string; hedge: boolean },
  target: number,
  perpBefore: number,
  opts: ExecOptions,
): Promise<EnterResult> {

  // Fill sizes come from the live position/balance (before vs after), which
  // stays correct even when an order's status could not be read.
  const perpFill = await fillOrder(ex, { coin: p.coin, market: 'perp', isBuy: false, sz: target, maker: true }, opts);
  const perp = { ...perpFill, filledSz: await ex.roundSize(p.coin, 'perp', perpBefore - (await ex.perpSize(p.coin))) };
  if (perp.filledSz <= EPS) {
    return { status: 'failed', reason: `perp leg did not fill${perp.lastError ? `: ${perp.lastError.error}` : ''}` };
  }
  if (!p.hedge) return { status: 'entered', perpSz: perp.filledSz, spotSz: 0, avgPx: perp.avgPx, makerPerpSz: perp.makerSz, spotAvgPx: null };

  // Hedge exactly what the perp filled (on a lot valid for both legs).
  const spotTarget = await ex.roundHedgeSize(p.coin, perp.filledSz);
  const spotBefore = await ex.hedgeBalance(p.coin);
  const spotFill: FillResult = spotTarget > 0
    ? await fillOrder(ex, { coin: p.coin, market: 'spot', isBuy: true, sz: spotTarget, maker: true }, opts)
    : { filledSz: 0, avgPx: null, makerSz: 0 };
  const spot = { ...spotFill, filledSz: await ex.roundSize(p.coin, 'spot', (await ex.hedgeBalance(p.coin)) - spotBefore) };

  const uncovered = await ex.roundSize(p.coin, 'perp', perp.filledSz - spot.filledSz);
  if (uncovered <= EPS) {
    return { status: 'entered', perpSz: perp.filledSz, spotSz: spot.filledSz, avgPx: perp.avgPx, makerPerpSz: perp.makerSz, spotAvgPx: spot.avgPx };
  }

  // Spot leg came up short: buy back the uncovered perp so we hold no naked short.
  await fillOrder(ex, { coin: p.coin, market: 'perp', isBuy: true, sz: uncovered, maker: false }, opts);
  const perpLeft = await ex.roundSize(p.coin, 'perp', perpBefore - (await ex.perpSize(p.coin)));
  const stillUncovered = await ex.roundSize(p.coin, 'perp', perpLeft - spot.filledSz);
  const why = `spot leg filled ${spot.filledSz} of ${spotTarget}${spot.lastError ? ` (${spot.lastError.error})` : ''}`;

  if (stillUncovered > EPS) {
    return { status: 'unhedged', perpSz: perpLeft, spotSz: spot.filledSz, reason: `${why}; perp unwind incomplete` };
  }
  if (spot.filledSz <= EPS) return { status: 'failed', reason: `${why}; perp unwound` };
  return { status: 'entered', perpSz: perpLeft, spotSz: spot.filledSz, avgPx: perp.avgPx, makerPerpSz: perp.makerSz, spotAvgPx: spot.avgPx };
}

// ── Exit ──────────────────────────────────────────────────────────────────────

export type ExitResult =
  | { status: 'closed' }
  | { status: 'unhedged'; perpSz: number; spotSz: number; reason: string };

/**
 * Close the perp short and sell the spot hedge, both read live from the venue.
 * `hedgeQty` caps how much spot is sold (so unrelated holdings of the same
 * token are left alone); it defaults to the live perp size.
 */
export async function exitPosition(
  ex: ExchangeClient,
  p: { coin: string; hedge: boolean; hedgeQty?: number },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<ExitResult> {
  const szi = await ex.perpSize(p.coin);
  const perpToClose = Math.abs(szi);
  const isBuy = szi < 0;                                   // close a short by buying

  // What is left is read back from the venue, not inferred from order acks.
  let perpLeft = perpToClose;
  if (perpToClose > EPS) {
    await fillOrder(ex, { coin: p.coin, market: 'perp', isBuy, sz: perpToClose, maker: false }, opts);
    perpLeft = await ex.roundSize(p.coin, 'perp', Math.abs(await ex.perpSize(p.coin)));
  }

  let spotLeft = 0;
  if (p.hedge && (await ex.hasSpotHedge(p.coin))) {
    const balance = await ex.hedgeBalance(p.coin);
    const want = p.hedgeQty ?? perpToClose;
    const toSell = await ex.roundSize(p.coin, 'spot', Math.min(balance, want));
    if (toSell > EPS) {
      await fillOrder(ex, { coin: p.coin, market: 'spot', isBuy: false, sz: toSell, maker: false }, opts);
      const sold = balance - (await ex.hedgeBalance(p.coin));
      spotLeft = await ex.roundSize(p.coin, 'spot', toSell - sold);
    }
  }

  if (perpLeft <= EPS && spotLeft <= EPS) return { status: 'closed' };
  return {
    status: 'unhedged', perpSz: perpLeft, spotSz: spotLeft,
    reason: [perpLeft > EPS && `perp ${perpLeft} still open`, spotLeft > EPS && `spot ${spotLeft} unsold`].filter(Boolean).join('; '),
  };
}

// ── Rotation ──────────────────────────────────────────────────────────────────

export type RotateResult =
  | { status: 'rotated'; enter: Extract<EnterResult, { status: 'entered' }> }
  | { status: 'exitFailed'; exit: Extract<ExitResult, { status: 'unhedged' }> }
  | { status: 'enterFailed'; enter: Exclude<EnterResult, { status: 'entered' }> };

/** Rotation = full two-leg exit, then full two-leg entry. Never enters if the exit didn't complete. */
export async function rotate(
  ex: ExchangeClient,
  p: { from: string; to: string; sz: number; hedge: boolean; hedgeQty?: number },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<RotateResult> {
  const exit = await exitPosition(ex, { coin: p.from, hedge: p.hedge, hedgeQty: p.hedgeQty }, opts);
  if (exit.status !== 'closed') return { status: 'exitFailed', exit };
  const enter = await enterPosition(ex, { coin: p.to, sz: p.sz, hedge: p.hedge }, opts);
  return enter.status === 'entered' ? { status: 'rotated', enter } : { status: 'enterFailed', enter };
}

// ── Hedge integrity ───────────────────────────────────────────────────────────

export interface LegState { perpSz: number; spotSz: number }

/**
 * Make the perp short and our spot hedge equal in COIN QUANTITY (which is
 * delta-neutral at any price; price drift never needs rebalancing). Only ever
 * REDUCES the larger leg, so it can't add exposure. `hedgeQty` is how much of
 * the spot balance belongs to this position (undefined = all of it).
 * Also repairs half-finished entries/exits after a crash.
 */
export async function reconcileHedge(
  ex: ExchangeClient,
  p: { coin: string; hedgeQty?: number },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<LegState> {
  const short = async () => Math.max(0, -(await ex.perpSize(p.coin)));   // our shorts only
  let perpSz  = await short();
  const balance = await ex.hedgeBalance(p.coin);
  let owned   = p.hedgeQty === undefined ? balance : Math.min(balance, p.hedgeQty);

  const excessPerp = await ex.roundSize(p.coin, 'perp', perpSz - owned);
  if (excessPerp > EPS) {
    await fillOrder(ex, { coin: p.coin, market: 'perp', isBuy: true, sz: excessPerp, maker: false }, opts);
    perpSz = await short();
  }
  const excessSpot = await ex.roundSize(p.coin, 'spot', owned - perpSz);
  if (excessSpot > EPS) {
    await fillOrder(ex, { coin: p.coin, market: 'spot', isBuy: false, sz: excessSpot, maker: false }, opts);
    const after = await ex.hedgeBalance(p.coin);
    owned = Math.max(0, owned - (balance - after));
  }
  return { perpSz, spotSz: owned };
}

/**
 * Reduce a hedged position by `fraction` (0..1] on BOTH legs: buy back that
 * much perp, then sell the same quantity of spot the perp actually lost.
 * Any mismatch left over (e.g. the spot sell failed) is fixed by reconcileHedge.
 */
export async function reducePosition(
  ex: ExchangeClient,
  p: { coin: string; fraction: number; hedgeQty?: number },
  opts: ExecOptions = DEFAULT_EXEC_OPTIONS,
): Promise<LegState> {
  const short = async () => Math.max(0, -(await ex.perpSize(p.coin)));
  const before = await short();
  const qty = await ex.roundHedgeSize(p.coin, before * Math.min(1, Math.max(0, p.fraction)));
  let hedgeQty = p.hedgeQty;
  if (qty > EPS) {
    await fillOrder(ex, { coin: p.coin, market: 'perp', isBuy: true, sz: qty, maker: false }, opts);
    const sell = await ex.roundSize(p.coin, 'spot', before - (await short()));
    if (sell > EPS) {
      const balBefore = await ex.hedgeBalance(p.coin);
      await fillOrder(ex, { coin: p.coin, market: 'spot', isBuy: false, sz: sell, maker: false }, opts);
      const sold = balBefore - (await ex.hedgeBalance(p.coin));
      if (hedgeQty !== undefined) hedgeQty = Math.max(0, hedgeQty - sold);
    }
  }
  return reconcileHedge(ex, { coin: p.coin, hedgeQty }, opts);
}

/**
 * Margin buffer rule: keep perp account value ≥ `minRatio` × maintenance
 * margin. Returns the fraction to cut ALL positions by (0 = nothing to do),
 * aiming for `targetRatio` so it doesn't trigger again on the next tick.
 * Maintenance scales with size, so cutting by f scales it by (1 − f).
 */
export function marginReductionFraction(
  m: { accountValue: number; maintenanceMargin: number },
  minRatio = 3,
  targetRatio = 4,
): number {
  if (m.maintenanceMargin <= 0) return 0;
  if (m.accountValue >= minRatio * m.maintenanceMargin) return 0;
  if (m.accountValue <= 0) return 1;
  return Math.min(1, Math.max(0, 1 - m.accountValue / (targetRatio * m.maintenanceMargin)));
}
