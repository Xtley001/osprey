/**
 * Harvest Store — live-only orchestration.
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
  runHarvestCycle,
  fetchFundingHistory,
  fetchAccountState,
} from '@osprey/engine';
import type { FundingEvent } from '@osprey/engine';
import { useScannerStore } from './scannerStore';
import { usePositionStore } from './positionStore';
import { useAppStore } from './appStore';
import { useEquityCurveStore } from './equityCurveStore';
import { executeHarvestActions } from '../engine/executeHarvestActions';
export { HARVEST_EXEC_OPTIONS } from '../engine/executeHarvestActions';
import { useFeeStore } from './feeStore';
import { toast } from '../components/shared/Toast';

let _logId = 1;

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
    (set, get) => {
      // Retain the last successful history per symbol for this store only.
      const history = new Map<string, FundingEvent[]>();
      return {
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

            // Refresh margin and replace funding with the venue's cumulative total.
            if (wallet.connected && wallet.address) {
              try {
                const acct = await fetchAccountState(wallet.address);
                if (acct) {
                  appState.setWallet({ balance: acct.balance });
                  appState.setAccountMarginBuffer(acct.marginBuffer);

                  // funding sync from HL (absolute SET, not additive)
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

            // update hoursHeld per position before passing to engine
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
            const topCandidates = [...pairs]
              .filter(p => p.currentRate >= config.entryThreshold * 0.8)
              .sort((a, b) => b.currentRate - a.currentRate)
              .slice(0, 50);

            await Promise.allSettled(
              topCandidates.map(async (p) => {
                try {
                  const events = await fetchFundingHistory(p.symbol, Date.now() - 168 * 3_600_000, Date.now());
                  history.set(p.symbol, events);
                } catch { /* keep the last successful observations, if any */ }
              })
            );

            // Compute equity for circuit breaker
            const trades    = usePositionStore.getState().trades;
            const closedNet = trades.reduce((s, t) => s + t.net, 0);
            const openNet   = positions.reduce((s, p) => s + (p.fundingEarned - p.feesPaid), 0);
            const currentEquity = closedNet + openNet;
            const hwm = useEquityCurveStore.getState().highWaterMark;

            // Full round-trip fee fraction for rotation cost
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
              { now, history, cooldownUntil: get().cooldownUntil },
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

            await executeHarvestActions({
              actions, pairs, positionsWithHours, wallet, fees, config, startCooldown,
              positions: usePositionStore.getState,
              notify: toast,
              log: (type, symbol, message) =>
                set(s => ({ log: [{ id: _logId++, timestamp: Date.now(), type, symbol, message }, ...s.log] })),
              addTotals: (earned, paid) => set(s => ({
                totalAutoEarned: s.totalAutoEarned + earned,
                totalAutoFees: s.totalAutoFees + paid,
              })),
              disable: symbol => set(s => ({
                config: { ...s.config, enabled: false },
                log: [{ id: _logId++, timestamp: Date.now(), type: 'ERROR' as const, symbol,
                  message: 'Wallet not connected — harvest engine disabled' }, ...s.log],
              })),
            });
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            set(s => ({
              log: [{ id: _logId++, timestamp: Date.now(), type: 'ERROR' as const, symbol: '', message: `Cycle error: ${msg}` }, ...s.log],
            }));
          } finally {
            set({ running: false });
          }
        },
      };
    },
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
