/**
 * Harvest Store — live-only orchestration.
 * Phase 1: demo mode removed entirely.
 * Phase 2: equity curve wired, circuit breaker, fixed shouldRotate (Bugs B1+B2).
 *
 * Agent Key required for automated trading.
 * WalletConnect can only be used for approveAgent signing, never trade orders.
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { HarvestConfig, HarvestLogEntry, HarvestState } from '@osprey/engine';
import {
  DEFAULT_HARVEST_CONFIG,
  applyCooldowns,
  fundingEarnedFromCumFunding,
  hasSpotHedge,
  reconcileHedge,
  reducePosition,
  marginReductionFraction,
  runHarvestCycle,
  setHistoryCache,
  fetchFundingHistory,
  fetchAccountState,
  enterPosition,
  exitPosition,
  HyperliquidExchange,
  FillRecorder,
  DEFAULT_EXEC_OPTIONS,
  type ExecOptions,
  type ExchangeClient,
} from '@osprey/engine';
import type { Position } from '@osprey/engine';
import { useScannerStore } from './scannerStore';
import { usePositionStore } from './positionStore';
import { useAppStore } from './appStore';
import { useEquityCurveStore } from './equityCurveStore';
import { detectInjectedWallet, buildSigner } from '../api/signing';
import { getActiveSigner } from '../hooks/useWallet';
import { useFeeStore } from './feeStore';
import { toast } from '../components/shared/Toast';

let _logId = 1;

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

interface HarvestStore extends HarvestState {
  /** P0-09: arm gate — must be true before toggle() enables the engine. */
  armed:         boolean;
  /** Per-symbol re-entry cool-down (ms timestamps); persisted across reloads. */
  cooldownUntil: Record<string, number>;
  arm:           () => void;
  updateConfig:  (delta: Partial<HarvestConfig>) => void;
  toggle:        () => void;
  runCycle:      () => Promise<void>;
  clearLog:      () => void;
}

export const useHarvestStore = create<HarvestStore>()(
  persist(
    (set, get) => ({
  config:          { ...DEFAULT_HARVEST_CONFIG },
  armed:           false,
  cooldownUntil:   {},
  running:         false,
  lastRunAt:       0,
  nextRunAt:       0,
  log:             [],
  totalAutoEarned: 0,
  totalAutoFees:   0,

  updateConfig: (delta) => {
    set(s => ({ config: { ...s.config, ...delta } }));
  },

  // P0-09: arm() is called by ArmEngineModal's explicit "Arm" button only.
  arm: () => set({ armed: true }),

  toggle: () => {
    const { config, armed } = get();
    const willEnable = !config.enabled;
    // P0-09: guard — enabling requires prior arm() call from the modal.
    if (willEnable && !armed) return;
    set(s => ({
      config: { ...s.config, enabled: !s.config.enabled },
      // Reset armed when engine is disabled so next enable requires a fresh confirm.
      armed: willEnable ? s.armed : false,
    }));
    if (willEnable) {
      toast.success('Harvest engine enabled (live mode)');
    } else {
      toast.info('Harvest engine paused');
    }
  },

  clearLog: () => set({ log: [] }),

  runCycle: async () => {
    const { config, running } = get();
    if (!config.enabled || running) return;

    set({ running: true, lastRunAt: Date.now() });

    try {
      const pairs     = useScannerStore.getState().pairs;
      const positions = usePositionStore.getState().positions;
      const appState  = useAppStore.getState();
      const regime = appState.updateRegime(pairs);
      const wallet = appState.wallet;

      if (pairs.length === 0) { set({ running: false }); return; }

      // Update live margin buffer (CALC_AUDIT.md §6.3 — liquidation buffer check)
      // Phase 4.2: also sync funding accrual (F-03) from cumFunding.sinceOpen.
      // Use updatePosition (SET) not creditFunding (ADDITIVE) — see §1 of UPDATE.md.
      if (wallet.connected && wallet.address) {
        try {
          const acct = await fetchAccountState(wallet.address);
          if (acct) {
            appState.setWallet({ balance: acct.balance });
            appState.setAccountMarginBuffer(acct.marginBuffer);

            // Phase 4.2 / P0-03 / F-03: funding sync from HL (absolute SET, not additive)
            for (const hlPos of acct.positions) {
              const local = positions.find(p => p.symbol === hlPos.position.coin);
              if (!local) continue;
              const liveFunding = fundingEarnedFromCumFunding(hlPos.position.cumFunding?.sinceOpen);
              if (isFinite(liveFunding) && liveFunding !== local.fundingEarned) {
                usePositionStore.getState().updatePosition(local.id, { fundingEarned: liveFunding });
              }
            }
          }
        } catch { /* non-critical — keep previous values */ }
      }

      // Phase 4.1 / P0-04 / F-04: update hoursHeld per position before passing to engine
      // Use vi.setSystemTime in tests to advance time without real delays.
      const now = Date.now();
      for (const pos of positions) {
        const hoursHeld = Math.floor((now - pos.entryTime) / 3_600_000);
        if (hoursHeld !== pos.hoursHeld) {
          usePositionStore.getState().updatePosition(pos.id, { hoursHeld });
        }
      }
      // Re-read positions after hoursHeld updates so runHarvestCycle sees fresh values
      const positionsWithHours = usePositionStore.getState().positions;

      // Pre-fetch 7d funding history for top 50 candidates (30s poll uses this already in scannerStore)
      // Here we supplement the engine's internal cache for signal computation
      const topCandidates = [...pairs]
        .filter(p => p.currentRate >= config.entryThreshold * 0.8)
        .sort((a, b) => b.currentRate - a.currentRate)
        .slice(0, 50);

      await Promise.allSettled(
        topCandidates.map(async (p) => {
          try {
            const history = await fetchFundingHistory(p.symbol, Date.now() - 168 * 3_600_000, Date.now());
            setHistoryCache(p.symbol, history);
          } catch { /* skip — signal engine sees empty history */ }
        })
      );

      // Compute equity for circuit breaker
      const trades    = usePositionStore.getState().trades;
      const closedNet = trades.reduce((s, t) => s + t.net, 0);
      const openNet   = positions.reduce((s, p) => s + (p.fundingEarned - p.feesPaid), 0);
      const currentEquity = closedNet + openNet;
      const hwm = useEquityCurveStore.getState().highWaterMark;

      // Full round-trip fee fraction for rotation cost (Bug B1 fix)
      const fees = useFeeStore.getState().fees;
      const roundTripFees = fees.perpTaker + fees.spotTaker + fees.perpMaker + fees.spotMaker;

      const accountMarginBuffer = appState.accountMarginBuffer;

      // P0-7: in hl_spot mode only perps with a spot hedge market may be entered.
      // If hedge metadata can't be loaded, enter nothing this cycle.
      let canEnter: (symbol: string) => boolean = () => true;
      if (config.hedgeMode === 'hl_spot') {
        try {
          const flags = await Promise.all(pairs.map(p => hasSpotHedge(p.symbol)));
          const hedgeable = new Set(pairs.filter((_, i) => flags[i]).map(p => p.symbol));
          canEnter = (symbol) => hedgeable.has(symbol);
        } catch {
          canEnter = () => false;
        }
      }

      const { actions, logLines } = runHarvestCycle(
        pairs,
        positionsWithHours,
        regime,
        config,
        currentEquity,
        hwm,
        accountMarginBuffer,
        roundTripFees,
        canEnter,
        { now, cooldownUntil: get().cooldownUntil },
      );
      const startCooldown = (symbol: string) =>
        set(s => ({ cooldownUntil: applyCooldowns(s.cooldownUntil, [symbol], config, Date.now()) }));

      // Append equity curve point
      useEquityCurveStore.getState().append({ timestamp: Date.now(), cumulativeNet: currentEquity });

      const newEntries: HarvestLogEntry[] = logLines.map(l => ({ ...l, id: _logId++ }));
      set(s => ({
        log: [...newEntries, ...s.log].slice(0, 500),
        nextRunAt: Date.now() + 30_000,
      }));

      const hedge = config.hedgeMode === 'hl_spot';
      const log = (type: LogType, symbol: string, message: string) =>
        set(s => ({ log: [{ id: _logId++, timestamp: Date.now(), type, symbol, message }, ...s.log] }));

      // One exchange per cycle, built lazily on the first action that trades.
      // Wrapped in a FillRecorder so fees are read from the venue's fills (P1-8).
      let exchange: FillRecorder | null = null;
      let signerError: string | null = null;
      const getExchange = async (): Promise<FillRecorder | null> => {
        if (exchange || signerError) return exchange;
        if (!wallet.address) { signerError = 'no wallet address'; return null; }
        const r = await resolveSigner(wallet);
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
        set(s => ({ totalAutoEarned: s.totalAutoEarned + pos.fundingEarned, totalAutoFees: s.totalAutoFees + totalFees }));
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
        usePositionStore.getState().openPosition({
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
          r = await exitPosition(ex, { coin, hedge, hedgeQty }, HARVEST_EXEC_OPTIONS);
        } catch (e) {
          r = { status: 'unhedged', reason: `venue error during exit: ${e instanceof Error ? e.message : String(e)}` };
        }
        return { ...r, fees: await ex.takeFees() };
      };
      /** Keep tracking a position whose exit didn't finish; retried every cycle. */
      const markUnhedged = (id: string, spotLeft: number | undefined) =>
        usePositionStore.getState().updatePosition(id, spotLeft === undefined ? { status: 'UNHEDGED' } : { status: 'UNHEDGED', coinQty: spotLeft });

      // ── Retry UNHEDGED positions first: flatten them before anything new ──
      const unhedged = usePositionStore.getState().positions.filter(p => p.status === 'UNHEDGED');
      for (const pos of unhedged) {
        const ex = await getExchange();
        if (!ex) { log('EXIT_FAILED', pos.symbol, signerMessage('Cannot repair unhedged position')); break; }
        const r = await safeExit(ex, pos.symbol, hedgeQtyOf(pos));
        if (r.status === 'closed') {
          usePositionStore.getState().closePosition(pos.id);
          bookExitTotals(pos, r.fees);
          log('EXIT', pos.symbol, `Unhedged ${pos.symbol} position flattened`);
        } else {
          if (r.spotSz !== undefined) usePositionStore.getState().updatePosition(pos.id, { coinQty: r.spotSz });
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
      const tracked = usePositionStore.getState().positions.filter(p => p.status !== 'UNHEDGED');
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
                ? await reducePosition(ex, { coin: pos.symbol, fraction: cut, hedgeQty: pos.coinQty }, HARVEST_EXEC_OPTIONS)
                : await reconcileHedge(ex, { coin: pos.symbol, hedgeQty: pos.coinQty }, HARVEST_EXEC_OPTIONS);
              const repairFees = await ex.takeFees();
              if (r.perpSz === 0 && r.spotSz === 0) {
                usePositionStore.getState().closePosition(pos.id);
                bookExitTotals(pos, repairFees ?? 0);
                log('INFO', pos.symbol, `${pos.symbol}: nothing left on the venue — position closed`);
              } else {
                if (repairFees) usePositionStore.getState().updatePosition(pos.id, { feesPaid: pos.feesPaid + repairFees });
                if (r.spotSz === pos.coinQty) continue;
                const px = pos.entryPrice;
                usePositionStore.getState().updatePosition(pos.id, { coinQty: r.spotSz, notional: r.perpSz * px });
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
          usePositionStore.getState().positions,
          { ...DEFAULT_PORTFOLIO_CONFIG,
            totalCapitalUSDC: appState.wallet.balance || DEFAULT_PORTFOLIO_CONFIG.totalCapitalUSDC,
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
          r = await enterPosition(ex, { coin: symbol, sz: alloc.perpNotional / pair.price, hedge }, HARVEST_EXEC_OPTIONS);
        } catch (e) {
          log(failType, symbol, `${context}entry failed before any order: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        }
        if (r.status === 'failed') {
          // A failed entry can still have paid fees (perp filled, then unwound).
          const wasted = await ex.takeFees();
          if (wasted) set(s => ({ totalAutoFees: s.totalAutoFees + wasted }));
          log(failType, symbol, `${context}entry failed: ${r.reason}`);
          toast.error(`${symbol}: entry failed — ${r.reason}`);
          return false;
        }
        if (r.status === 'unhedged') {
          recordEntry(symbol, pair, r.perpSz, r.spotSz, null, 'UNHEDGED', await ex.takeFees());
          // Live state decides what to sell when flattening (min(balance, |perp|)).
          const rec = usePositionStore.getState().positions.find(p => p.symbol === symbol && p.status === 'UNHEDGED');
          if (rec) usePositionStore.getState().updatePosition(rec.id, { coinQty: undefined });
          log(failType, symbol, `${context}entry left ${symbol} unhedged (${r.reason}) — will flatten next cycle`);
          toast.error(`${symbol}: entry left an unhedged leg — flattening next cycle`);
          return false;
        }
        recordEntry(symbol, pair, r.perpSz, r.spotSz, r.avgPx, 'OPEN', await ex.takeFees(), r.spotAvgPx);
        if (config.hedgeMode === 'external_spot') toast.info(`${symbol}: Perp short entered. Manage spot hedge on your external exchange.`);
        else if (config.hedgeMode === 'perp_only') toast.warning(`${symbol}: PERP ONLY — no hedge placed. Directional exposure is live.`);
        else toast.success(`Harvest entered ${symbol} · ${r.perpSz} perp / ${r.spotSz} spot · OI $${(pair.openInterest / 1e6).toFixed(1)}M`);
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
          usePositionStore.getState().closePosition(action.positionId);
          startCooldown(action.symbol);
          const net = bookExitTotals(pos, r.fees);
          if (net !== undefined) toast.info(`Exit ${action.symbol} · Net $${net.toFixed(2)}`);
        }

        // ── ENTER ─────────────────────────────────────────────────────────────
        if (action.type === 'ENTER') {
          if (!wallet.connected || !wallet.address) {
            toast.error('Harvest engine: wallet not connected');
            set(s => ({
              config: { ...s.config, enabled: false },
              log: [{ id: _logId++, timestamp: Date.now(), type: 'ERROR' as const, symbol: action.symbol, message: 'Wallet not connected — harvest engine disabled' }, ...s.log],
            }));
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
          usePositionStore.getState().closePosition(action.positionId);
          startCooldown(action.fromSymbol);
          bookExitTotals(oldPos, r.fees);
          if (await enter(action.toSymbol, 'ROTATE_FAILED', `Rotated out of ${action.fromSymbol}; `)) {
            toast.success(`Rotated ${action.fromSymbol} → ${action.toSymbol} · +$${action.gain.toFixed(2)}/day`);
          }
        }
      }

    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      set(s => ({
        log: [{ id: _logId++, timestamp: Date.now(), type: 'ERROR' as const, symbol: '', message: `Cycle error: ${msg}` }, ...s.log],
      }));
    } finally {
      set({ running: false });
    }
  },
    }),
    {
      name:    'osprey-harvest-v1',
      storage: createJSONStorage(() => localStorage),
      // Persist config, activity log, and lifetime totals — but NEVER persist an
      // enabled/armed/running engine. On reload the auto-trader always starts
      // paused so it can't silently resume placing live orders (audit P0-5).
      partialize: (s) => ({
        config:          { ...s.config, enabled: false },
        log:             s.log,
        totalAutoEarned: s.totalAutoEarned,
        totalAutoFees:   s.totalAutoFees,
        cooldownUntil:   s.cooldownUntil,
      }),
    }
  )
);
