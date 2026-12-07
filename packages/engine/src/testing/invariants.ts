/**
 * Invariant checker for delta-neutral funding positions on FakeHyperliquid.
 *
 * Run after every simulated cycle. An empty array means the account is in a
 * safe state. Each violation is a short machine-readable code + detail.
 *
 *   HEDGE_MISMATCH     perp short qty ≠ spot hedge qty (beyond tolerance)
 *   UNHEDGED_SHORT     perp short with no hedge token on the venue (hl_spot mode)
 *   ORPHAN_SPOT        spot inventory with no matching perp short
 *   UNEXPECTED_LONG    a perp long — the strategy only ever shorts perps
 *   LIQUIDATED         the venue liquidated the account
 *   STATE_MISMATCH     local tracked symbols ≠ venue perp positions
 */

import type { FakeHyperliquid } from './fakeHyperliquid';

export interface InvariantViolation { code: string; coin?: string; detail: string }

export interface InvariantOptions {
  /** Hedge tolerance in coins per position. Default: one lot of the coarser leg. */
  tolerance?: (coin: string) => number;
  /** Symbols the app believes it holds. Omit to skip STATE_MISMATCH. */
  localSymbols?: string[];
  /** 'hl_spot' (default) checks the spot hedge. 'perp_only' skips hedge checks. */
  hedgeMode?: 'hl_spot' | 'external_spot' | 'perp_only';
}

export function checkInvariants(venue: FakeHyperliquid, opts: InvariantOptions = {}): InvariantViolation[] {
  const v: InvariantViolation[] = [];
  const hedgeMode = opts.hedgeMode ?? 'hl_spot';

  const lot = (coin: string): number => {
    if (opts.tolerance) return opts.tolerance(coin);
    const p = venue.perp(coin);
    const tok = p.hedgeToken ? venue.spotTokens.find(t => t.name === p.hedgeToken) : undefined;
    const dec = Math.min(p.szDecimals, tok?.szDecimals ?? p.szDecimals);
    return 10 ** -dec;
  };

  const hedgedTokens = new Set<string>();

  for (const [coin, pos] of venue.perpPositions) {
    if (pos.szi > 0) {
      v.push({ code: 'UNEXPECTED_LONG', coin, detail: `perp szi=${pos.szi}` });
      continue;
    }
    if (hedgeMode !== 'hl_spot') continue;
    const p = venue.perp(coin);
    if (!p.hedgeToken || !venue.spotPairFor(p.hedgeToken)) {
      v.push({ code: 'UNHEDGED_SHORT', coin, detail: `no HL spot market hedges ${coin}; short ${-pos.szi} is naked` });
      continue;
    }
    hedgedTokens.add(p.hedgeToken);
    const spot = venue.spotBalance(p.hedgeToken);
    const diff = spot - Math.abs(pos.szi);
    if (Math.abs(diff) > lot(coin) + 1e-12) {
      v.push({
        code: 'HEDGE_MISMATCH', coin,
        detail: `perp short ${-pos.szi} vs spot ${p.hedgeToken} ${spot} (diff ${diff > 0 ? '+' : ''}${diff})`,
      });
    }
  }

  if (hedgeMode === 'hl_spot') {
    for (const [token, bal] of venue.spotBalances) {
      if (token === 'USDC' || hedgedTokens.has(token)) continue;
      const tok = venue.spotTokens.find(t => t.name === token);
      const dust = 10 ** -(tok?.szDecimals ?? 8);
      if (bal > dust) v.push({ code: 'ORPHAN_SPOT', coin: token, detail: `spot ${token} ${bal} with no perp short` });
    }
  }

  for (const liq of venue.liquidations) {
    v.push({ code: 'LIQUIDATED', detail: `coins ${liq.coins.join(',')} at account value ${liq.accountValueBefore.toFixed(2)}` });
  }

  if (opts.localSymbols) {
    const local = new Set(opts.localSymbols);
    const remote = new Set(venue.perpPositions.keys());
    for (const s of local) if (!remote.has(s)) v.push({ code: 'STATE_MISMATCH', coin: s, detail: 'tracked locally, no venue position' });
    for (const s of remote) if (!local.has(s)) v.push({ code: 'STATE_MISMATCH', coin: s, detail: 'venue position not tracked locally' });
  }

  return v;
}

/** Human-readable one-liner for assertion messages. */
export function formatViolations(v: InvariantViolation[]): string {
  return v.map(x => `${x.code}${x.coin ? `[${x.coin}]` : ''}: ${x.detail}`).join('\n');
}
