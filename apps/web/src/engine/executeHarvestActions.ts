/** Execute one cycle against the venue. The caller owns positions, accounting and UI effects. */
import {
  reconcileHedge,
  reducePosition,
  marginReductionFraction,
  enterPosition,
  exitPosition,
  HyperliquidExchange,
  FillRecorder,
  DEFAULT_EXEC_OPTIONS,
  type ExecOptions,
  type FundingRate, type HarvestAction, type HarvestConfig, type HarvestLogEntry,
  type OspreyFees, type Position, type WalletState,
} from '@osprey/engine';
import { detectInjectedWallet, buildSigner } from '../api/signing';
import { getActiveSigner } from '../hooks/useWallet';

/**
 * Executor timing. Exported so tests can make maker waits instant; the app
 * uses the defaults (maker order rests up to 15s, then the rest goes taker).
 */
export const HARVEST_EXEC_OPTIONS: ExecOptions = { ...DEFAULT_EXEC_OPTIONS };

type LogType = HarvestLogEntry['type'];

/** Signer for autonomous orders: agent key, else injected browser wallet. */
async function resolveSigner(wallet: { canTradeAutonomously?: boolean }):
  Promise<{ signer: import('ethers').Signer } | { error: 'walletConnect' | 'none' | string }> {
  const getSignerFn = getActiveSigner();
  const injected = detectInjectedWallet();
  if (!wallet.canTradeAutonomously && !injected) return { error: 'walletConnect' };
  if (!getSignerFn && !injected) return { error: 'none' };
  try {
    return { signer: getSignerFn ? await getSignerFn() : await buildSigner({ mode: 'browser', provider: injected! }) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Spot quantity an exit should sell for this position. */
function hedgeQtyOf(pos: Position | undefined): number | undefined {
  return pos?.coinQty;
}

interface ExecutionCycle {
  actions: HarvestAction[];
  pairs: FundingRate[];
  positionsWithHours: Position[];
  wallet: WalletState;
  fees: OspreyFees;
  config: HarvestConfig;
  // Read current state after each fill or repair. Decisions above use the pre-execution snapshot.
  positions(): {
    positions: Position[];
    openPosition(position: Omit<Position, 'id'>): string;
    updatePosition(id: string, changes: Partial<Position>): void;
    closePosition(id: string): void;
  };
  notify: Record<'success' | 'info' | 'warning' | 'error', (message: string) => void>;
  log(type: LogType, symbol: string, message: string): void;
  startCooldown(symbol: string): void;
  addTotals(earned: number, fees: number): void;
  disable(symbol: string): void;
  sign?: typeof resolveSigner;
  options?: ExecOptions;
}

export async function executeHarvestActions({
  actions, pairs, positionsWithHours, wallet, fees, config, positions, notify,
  log, startCooldown, addTotals, disable, sign = resolveSigner, options = HARVEST_EXEC_OPTIONS,
}: ExecutionCycle): Promise<void> {
  const hedge = config.hedgeMode === 'hl_spot';
  // One exchange per cycle, built lazily on the first action that trades.
  // Wrapped in a FillRecorder so fees are read from the venue's fills (P1-8).
  let exchange: FillRecorder | null = null;
  let signerError: string | null = null;
  const getExchange = async (): Promise<FillRecorder | null> => {
    if (exchange || signerError) return exchange;
    if (!wallet.address) { signerError = 'no wallet address'; return null; }
    const r = await sign(wallet);
    if ('error' in r) { signerError = r.error; return null; }
    exchange = new FillRecorder(new HyperliquidExchange(wallet.address, r.signer));
    return exchange;
  };
  const signerMessage = (prefix: string) =>
    signerError === 'walletConnect' ? `${prefix}: connected via WalletConnect — cannot place autonomous orders; connect an Agent Key or browser wallet`
    : signerError === 'none'        ? `${prefix}: no signer available — configure Agent Key or connect browser wallet`
    : `${prefix}: failed to build signer (${signerError})`;

  /** Book a closed position. exitFees: actual fees of the closing orders; null = venue
   *  could not report fills, so the taker estimate is used. */
  const bookExitTotals = (pos: Position | undefined, exitFees: number | null) => {
    if (!pos) return;
    const exitCost = exitFees ?? pos.notional * (fees.perpTaker + (hedge ? fees.spotTaker : 0));
    const totalFees = pos.feesPaid + exitCost;
    addTotals(pos.fundingEarned, totalFees);
    return pos.fundingEarned - totalFees;
  };

  /** Open (or record as UNHEDGED) a position after an executor entry. */
  const recordEntry = (
    symbol: string, pair: { price: number; currentRate: number },
    perpSz: number, spotSz: number, avgPx: number | null, status: 'OPEN' | 'UNHEDGED',
    actualFees: number | null, spotAvgPx: number | null = null,
  ) => {
    const px = avgPx ?? pair.price;
    const notional = perpSz * px;
    positions().openPosition({
      symbol, entryTime: Date.now(), entryPrice: px, entryRate: pair.currentRate,
      notional, fundingEarned: 0,
      // Fees the venue charged; the maker estimate only if fills are unavailable.
      feesPaid: actualFees ?? notional * fees.perpMaker + spotSz * px * fees.spotMaker,
      ...(spotAvgPx ? { spotEntryPrice: spotAvgPx } : {}),
      currentPrice: pair.price, currentRate: pair.currentRate, hedgeDrift: 0, hoursHeld: 0,
      coinQty: hedge ? spotSz : 0, status,
    });
  };

  /** exitPosition, with a thrown error (venue unreachable mid-exit) reported as not closed. */
  const safeExit = async (ex: FillRecorder, coin: string, hedgeQty: number | undefined):
    Promise<({ status: 'closed' } | { status: 'unhedged'; spotSz?: number; reason: string }) & { fees: number | null }> => {
    ex.begin();
    let r: { status: 'closed' } | { status: 'unhedged'; spotSz?: number; reason: string };
    try {
      r = await exitPosition(ex, { coin, hedge, hedgeQty }, options);
    } catch (e) {
      r = { status: 'unhedged', reason: `venue error during exit: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { ...r, fees: await ex.takeFees() };
  };
  /** Keep tracking a position whose exit didn't finish; retried every cycle. */
  const markUnhedged = (id: string, spotLeft: number | undefined) =>
    positions().updatePosition(id, spotLeft === undefined ? { status: 'UNHEDGED' } : { status: 'UNHEDGED', coinQty: spotLeft });

  // ── Retry UNHEDGED positions first: flatten them before anything new ──
  const unhedged = positions().positions.filter(p => p.status === 'UNHEDGED');
  for (const pos of unhedged) {
    const ex = await getExchange();
    if (!ex) { log('EXIT_FAILED', pos.symbol, signerMessage('Cannot repair unhedged position')); break; }
    const r = await safeExit(ex, pos.symbol, hedgeQtyOf(pos));
    if (r.status === 'closed') {
      positions().closePosition(pos.id);
      bookExitTotals(pos, r.fees);
      log('EXIT', pos.symbol, `Unhedged ${pos.symbol} position flattened`);
    } else {
      if (r.spotSz !== undefined) positions().updatePosition(pos.id, { coinQty: r.spotSz });
      log('EXIT_FAILED', pos.symbol, `Still unhedged: ${r.reason} — retrying next cycle`);
    }
  }
  const unhedgedIds = new Set(unhedged.map(p => p.id));

  // ── Hedge integrity + margin (hl_spot) ───────────────────────────────
  // Hedge on COIN QUANTITY, never on price drift (P0-3): equal quantities
  // are delta-neutral at any price. reconcileHedge only ever reduces the
  // larger leg, and also finishes entries/exits a crash left half-done.
  // Margin: if account value < 3× maintenance, cut every position on both
  // legs. (USDC spot→perp transfers need the main wallet's signature, which
  // an agent key can't give, so reducing is the automatic action.)
  const tracked = positions().positions.filter(p => p.status !== 'UNHEDGED');
  if (hedge && tracked.length > 0) {
    const ex = await getExchange();
    if (ex) {
      let cut = 0;
      try { cut = marginReductionFraction(await ex.marginState()); } catch { /* retry next cycle */ }
      if (cut > 0) log('REBALANCE', '', `Margin buffer low — reducing all positions by ${(cut * 100).toFixed(1)}% on both legs`);
      for (const pos of tracked) {
        try {
          ex.begin();
          const r = cut > 0
            ? await reducePosition(ex, { coin: pos.symbol, fraction: cut, hedgeQty: pos.coinQty }, options)
            : await reconcileHedge(ex, { coin: pos.symbol, hedgeQty: pos.coinQty }, options);
          const repairFees = await ex.takeFees();
          if (r.perpSz === 0 && r.spotSz === 0) {
            positions().closePosition(pos.id);
            bookExitTotals(pos, repairFees ?? 0);
            log('INFO', pos.symbol, `${pos.symbol}: nothing left on the venue — position closed`);
          } else {
            if (repairFees) positions().updatePosition(pos.id, { feesPaid: pos.feesPaid + repairFees });
            if (r.spotSz === pos.coinQty) continue;
            const px = pos.entryPrice;
            positions().updatePosition(pos.id, { coinQty: r.spotSz, notional: r.perpSz * px });
            if (pos.coinQty !== undefined) log('REBALANCE', pos.symbol, `Hedge reconciled: ${r.perpSz} perp / ${r.spotSz} spot`);
          }
        } catch { /* venue error — retry next cycle */ }
      }
    }
  }

  // Sizing via buildPortfolio, against current positions and live balance.
  const allocate = async (symbol: string) => {
    const { buildPortfolio, DEFAULT_PORTFOLIO_CONFIG } = await import('@osprey/engine');
    return buildPortfolio(
      pairs.map(p => ({ ...p })),
      positions().positions,
      { ...DEFAULT_PORTFOLIO_CONFIG,
        totalCapitalUSDC: wallet.balance || DEFAULT_PORTFOLIO_CONFIG.totalCapitalUSDC,
        maxPositions: config.maxPositions },
    ).enter.find(a => a.symbol === symbol);
  };

  /** Shared entry path for ENTER and the second half of ROTATE. */
  const enter = async (symbol: string, failType: LogType, context: string): Promise<boolean> => {
    const pair = pairs.find(p => p.symbol === symbol);
    if (!pair || !pair.price || pair.price <= 0) { log(failType, symbol, `${context}no valid price for ${symbol}`); return false; }
    const alloc = await allocate(symbol);
    if (!alloc) {
      log(failType === 'ENTER_FAILED' ? 'SKIP' : failType, symbol,
        `${context}buildPortfolio returned no allocation for ${symbol} — maxPositions or capital cap reached`);
      return false;
    }
    const ex = (await getExchange())!;
    ex.begin();
    let r: Awaited<ReturnType<typeof enterPosition>>;
    try {
      // Errors after the first order are returned as 'unhedged' by the executor;
      // anything thrown here happened before any order was sent.
      r = await enterPosition(ex, { coin: symbol, sz: alloc.perpNotional / pair.price, hedge }, options);
    } catch (e) {
      log(failType, symbol, `${context}entry failed before any order: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    if (r.status === 'failed') {
      // A failed entry can still have paid fees (perp filled, then unwound).
      const wasted = await ex.takeFees();
      if (wasted) addTotals(0, wasted);
      log(failType, symbol, `${context}entry failed: ${r.reason}`);
      notify.error(`${symbol}: entry failed — ${r.reason}`);
      return false;
    }
    if (r.status === 'unhedged') {
      recordEntry(symbol, pair, r.perpSz, r.spotSz, null, 'UNHEDGED', await ex.takeFees());
      // Live state decides what to sell when flattening (min(balance, |perp|)).
      const rec = positions().positions.find(p => p.symbol === symbol && p.status === 'UNHEDGED');
      if (rec) positions().updatePosition(rec.id, { coinQty: undefined });
      log(failType, symbol, `${context}entry left ${symbol} unhedged (${r.reason}) — will flatten next cycle`);
      notify.error(`${symbol}: entry left an unhedged leg — flattening next cycle`);
      return false;
    }
    recordEntry(symbol, pair, r.perpSz, r.spotSz, r.avgPx, 'OPEN', await ex.takeFees(), r.spotAvgPx);
    if (config.hedgeMode === 'external_spot') notify.info(`${symbol}: Perp short entered. Manage spot hedge on your external exchange.`);
    else if (config.hedgeMode === 'perp_only') notify.warning(`${symbol}: PERP ONLY — no hedge placed. Directional exposure is live.`);
    else notify.success(`Harvest entered ${symbol} · ${r.perpSz} perp / ${r.spotSz} spot · OI $${(pair.openInterest / 1e6).toFixed(1)}M`);
    return true;
  };

  for (const action of actions) {
    // ── EXIT ──────────────────────────────────────────────────────────────
    if (action.type === 'EXIT') {
      if (unhedgedIds.has(action.positionId)) continue;          // handled above
      const pos = positionsWithHours.find(p => p.id === action.positionId);
      if (!wallet.address) continue;
      const ex = await getExchange();
      if (!ex) { log('EXIT_FAILED', action.symbol, signerMessage('No signer for exit')); continue; }

      const r = await safeExit(ex, action.symbol, hedgeQtyOf(pos));
      if (r.status !== 'closed') {
        markUnhedged(action.positionId, r.spotSz);
        log('EXIT_FAILED', action.symbol, `Exit incomplete for ${action.symbol}: ${r.reason} — marked UNHEDGED, retrying next cycle`);
        continue;
      }
      positions().closePosition(action.positionId);
      startCooldown(action.symbol);
      const net = bookExitTotals(pos, r.fees);
      if (net !== undefined) notify.info(`Exit ${action.symbol} · Net $${net.toFixed(2)}`);
    }

    // ── ENTER ─────────────────────────────────────────────────────────────
    if (action.type === 'ENTER') {
      if (!wallet.connected || !wallet.address) {
        notify.error('Harvest engine: wallet not connected');
        disable(action.symbol);
        break;
      }
      if (!(await getExchange())) { log('ENTER_FAILED', action.symbol, signerMessage('Entry skipped')); continue; }
      await enter(action.symbol, 'ENTER_FAILED', '');
    }

    // ── ROTATE = full two-leg exit, then full two-leg entry ───────────────
    if (action.type === 'ROTATE') {
      if (unhedgedIds.has(action.positionId) || !wallet.address) continue;
      const oldPos = positionsWithHours.find(p => p.id === action.positionId);
      const ex = await getExchange();
      if (!ex) { log('ROTATE_FAILED', action.fromSymbol, signerMessage('Rotation skipped')); continue; }

      const r = await safeExit(ex, action.fromSymbol, hedgeQtyOf(oldPos));
      if (r.status !== 'closed') {
        markUnhedged(action.positionId, r.spotSz);
        log('ROTATE_FAILED', action.fromSymbol, `Rotation aborted: exit of ${action.fromSymbol} incomplete (${r.reason}) — marked UNHEDGED`);
        continue;
      }
      positions().closePosition(action.positionId);
      startCooldown(action.fromSymbol);
      bookExitTotals(oldPos, r.fees);
      if (await enter(action.toSymbol, 'ROTATE_FAILED', `Rotated out of ${action.fromSymbol}; `)) {
        notify.success(`Rotated ${action.fromSymbol} → ${action.toSymbol} · +$${action.gain.toFixed(2)}/day`);
      }
    }
  }
}
