/**
 * useStartupReconciliation — Phase 5.2 / P0-06 / ST-05
 *
 * After rehydration and once wallet.connected + wallet.address is available,
 * reconciles local positionStore state with the live HL account:
 *
 *   MATCH:        update fundingEarned + entryPrice from live HL data
 *   ORPHAN-ON-HL: adopt unknown HL positions into tracking (with a warning)
 *   ORPHAN-LOCAL: close locally-tracked positions that no longer exist on HL
 *
 * Mounted once in App.tsx / AppShell via:
 *   useStartupReconciliation();
 */

import { useEffect, useRef } from 'react';
import { useAppStore }      from '../store/appStore';
import { usePositionStore } from '../store/positionStore';
import { fetchAccountState, fundingEarnedFromCumFunding } from '@osprey/engine';
import { toast }             from '../components/shared/Toast';

/** Reconcile local positions with the live HL account (see the header comment). */
export async function reconcileWithVenue(address: string): Promise<void> {
  try {
    const acct = await fetchAccountState(address);
    if (!acct) return;

    const localPositions = usePositionStore.getState().positions;
    const hlPositions    = acct.positions ?? [];

    // ── MATCH / ORPHAN-ON-HL ──────────────────────────────────────────────
    for (const hlPos of hlPositions) {
      const coin = hlPos.position.coin;
      const szi  = parseFloat(hlPos.position.szi ?? '0');
      if (szi === 0) continue;   // closed on HL, handled below

      const local = localPositions.find(p => p.symbol === coin);
      const cumFunding = fundingEarnedFromCumFunding(hlPos.position.cumFunding?.sinceOpen);
      const entryPx    = parseFloat(hlPos.position.entryPx ?? '0');

      if (local) {
        // MATCH — sync funding + entryPrice from authoritative HL source
        usePositionStore.getState().updatePosition(local.id, {
          fundingEarned: isFinite(cumFunding) ? cumFunding : local.fundingEarned,
          entryPrice:    isFinite(entryPx) && entryPx > 0 ? entryPx : local.entryPrice,
        });
      } else {
        // ORPHAN-ON-HL — adopt into tracking with a user-visible warning
        const notional = Math.abs(szi) * entryPx;
        console.warn(`[Reconcile] Adopting unmanaged HL position: ${coin} (sz=${szi}, entryPx=${entryPx})`);
        toast.warning(
          `Unmanaged position detected: ${coin} $${notional.toFixed(0)} — adopted into tracking. Entry time unknown.`
        );
        usePositionStore.getState().openPosition({
          symbol:       coin,
          entryTime:    Date.now(),   // real entry time unknown — logged above
          entryPrice:   isFinite(entryPx) ? entryPx : 0,
          entryRate:    0,            // unknown
          notional:     notional,
          fundingEarned: isFinite(cumFunding) ? cumFunding : 0,
          feesPaid:     0,            // unknown — logged
          currentPrice: isFinite(entryPx) ? entryPx : 0,
          currentRate:  0,
          hedgeDrift:   0,
          hoursHeld:    0,
        });
      }
    }

    // ── ORPHAN-LOCAL — no perp on HL for a tracked position ──────────────
    // Its spot leg may still be on the account (e.g. a crash mid-exit), so
    // don't just forget it: mark it UNHEDGED. The next harvest cycle sells
    // any leftover hedge and then drops it (no orders if nothing is left).
    const hlCoins = new Set(
      hlPositions
        .filter(p => parseFloat(p.position.szi ?? '0') !== 0)
        .map(p => p.position.coin)
    );

    const orphanedLocal = localPositions.filter(p => !hlCoins.has(p.symbol));
    for (const local of orphanedLocal) {
      console.warn(`[Reconcile] Perp for ${local.symbol} not found on HL — marking UNHEDGED for cleanup`);
      usePositionStore.getState().updatePosition(local.id, { status: 'UNHEDGED' });
    }
    if (orphanedLocal.length > 0) {
      toast.info(
        `${orphanedLocal.length} position(s) have no perp on HL; any leftover spot hedge will be sold on the next cycle.`
      );
    }
  } catch (err) {
    console.error('[Reconcile] Startup reconciliation failed:', err);
  }
}

export function useStartupReconciliation() {
  const wallet    = useAppStore(s => s.wallet);
  const hasRun    = useRef(false);

  useEffect(() => {
    // Run once per wallet connection, not on every render
    if (!wallet.connected || !wallet.address || hasRun.current) return;
    hasRun.current = true;

    reconcileWithVenue(wallet.address);
  }, [wallet.connected, wallet.address]);

  // Reset hasRun when wallet disconnects so next connection triggers reconcile
  useEffect(() => {
    if (!wallet.connected) {
      hasRun.current = false;
    }
  }, [wallet.connected]);
}
