/**
 * Hyperliquid market metadata and wire-format rounding. Pure: no I/O.
 *
 * Sources (verify against current HL docs before relying on edge cases):
 *  - Perp asset id = index in `meta.universe`.
 *  - Spot asset id = 10000 + `spotMeta.universe[i].index` (the field, not the
 *    array position). Spot pairs are named "@{index}", except legacy names
 *    such as "PURR/USDC".
 *  - Price: at most 5 significant figures and at most MAX_DECIMALS − szDecimals
 *    decimals (MAX_DECIMALS = 6 perp, 8 spot). Integer prices are always valid.
 *  - Size: at most szDecimals decimals. Spot uses the BASE TOKEN's szDecimals.
 */

export const SPOT_ASSET_OFFSET = 10_000;
const PERP_MAX_DECIMALS = 6;
const SPOT_MAX_DECIMALS = 8;
const MAX_SIG_FIGS = 5;

export interface PerpMarket {
  maxLeverage?: number;
  coin:       string;
  asset:      number;
  szDecimals: number;
}

export interface SpotMarket {
  /** Pair name as HL uses it on the wire and in fills, e.g. "@2" or "PURR/USDC". */
  pair:       string;
  asset:      number;
  base:       string;
  quote:      string;
  /** Base token szDecimals — the lot size for spot orders. */
  szDecimals: number;
}

/**
 * Perps whose spot hedge token on HL has a different name. Everything else
 * is matched by exact token name (e.g. PURR, HYPE). Verify against HL's
 * current spot token list; a wrong entry here hedges with the wrong asset.
 */
export const HEDGE_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  BTC: 'UBTC',
  ETH: 'UETH',
  SOL: 'USOL',
};

export interface RawPerpAsset { name: string; szDecimals: number; maxLeverage?: number }
export interface RawSpotMeta {
  tokens:   Array<{ name: string; szDecimals: number; index: number }>;
  universe: Array<{ name: string; tokens: number[]; index: number }>;
}

export function buildPerpMarkets(universe: RawPerpAsset[]): Map<string, PerpMarket> {
  const m = new Map<string, PerpMarket>();
  universe.forEach((a, i) => m.set(a.name.toUpperCase(), { coin: a.name, asset: i, szDecimals: a.szDecimals, maxLeverage: a.maxLeverage }));
  return m;
}

/** Spot markets keyed by pair name (upper-cased). */
export function buildSpotMarkets(meta: RawSpotMeta): Map<string, SpotMarket> {
  const tokenByIndex = new Map(meta.tokens.map(t => [t.index, t]));
  const m = new Map<string, SpotMarket>();
  for (const u of meta.universe) {
    const base  = tokenByIndex.get(u.tokens[0]);
    const quote = tokenByIndex.get(u.tokens[1]);
    if (!base || !quote) continue;
    m.set(u.name.toUpperCase(), {
      pair: u.name, asset: SPOT_ASSET_OFFSET + u.index,
      base: base.name, quote: quote.name, szDecimals: base.szDecimals,
    });
  }
  return m;
}

/** perp coin (upper-cased) → USDC-quoted spot market holding its hedge token. */
export function buildHedgeMap(
  perps: Map<string, PerpMarket>,
  spots: Map<string, SpotMarket>,
): Map<string, SpotMarket> {
  const byBase = new Map<string, SpotMarket>();
  for (const s of spots.values()) {
    if (s.quote.toUpperCase() === 'USDC') byBase.set(s.base.toUpperCase(), s);
  }
  const m = new Map<string, SpotMarket>();
  for (const key of perps.keys()) {
    const token = (HEDGE_TOKEN_ALIASES[key] ?? key).toUpperCase();
    const s = byBase.get(token);
    if (s) m.set(key, s);
  }
  return m;
}

// ── Rounding ─────────────────────────────────────────────────────────────────

export type RoundMode = 'nearest' | 'down' | 'up';

/** Decimals HL allows for a price of this magnitude on this market. */
export function priceDecimals(px: number, szDecimals: number, isSpot: boolean): number {
  const maxDecimals = Math.max((isSpot ? SPOT_MAX_DECIMALS : PERP_MAX_DECIMALS) - szDecimals, 0);
  const intDigits = Math.floor(Math.log10(Math.abs(px))) + 1;
  const sigDecimals = MAX_SIG_FIGS - intDigits;      // < 0 means "integer only"
  return Math.max(Math.min(maxDecimals, sigDecimals), 0);
}

// floor/ceil with a tolerance for floating-point noise only, so 0.3·10 =
// 2.9999… floors to 3. The tolerance is 4 ulps (2^-50 relative): enough for the
// rounding error of one multiply, and far below one lot for any safe integer.
function scaleRound(x: number, d: number, mode: RoundMode): number {
  const f = 10 ** d;
  const scaled = x * f;
  const eps = Math.abs(scaled) * 2 ** -50;
  const r = mode === 'down' ? Math.floor(scaled + eps)
          : mode === 'up'   ? Math.ceil(scaled - eps)
          : Math.round(scaled);
  return r / f;
}

/**
 * Round a price to a valid HL tick. 'down'/'up' make the result never more
 * aggressive / never less aggressive than requested (use 'down' for sells
 * that must not cross, 'up' for buys that must cross, etc.).
 */
export function roundPx(px: number, szDecimals: number, isSpot: boolean, mode: RoundMode = 'nearest'): number {
  if (!(px > 0) || !Number.isFinite(px)) return NaN;
  const d = priceDecimals(px, szDecimals, isSpot);
  const r = scaleRound(px, d, mode);
  // Rounding up can add an integer digit (9.99995 → 10.0000); re-check once.
  const d2 = priceDecimals(r, szDecimals, isSpot);
  return d2 < d ? scaleRound(r, d2, mode) : r;
}

/** Round a size DOWN to the lot. Never rounds up: an order can't exceed what was asked for. */
export function roundSz(sz: number, szDecimals: number): number {
  if (!(sz > 0) || !Number.isFinite(sz)) return 0;
  return scaleRound(sz, szDecimals, 'down');
}

/** toFixed, then drop trailing zeros of the FRACTION only ("500" stays "500"). */
function toWire(x: number, decimals: number): string {
  const s = x.toFixed(decimals);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

export function formatPx(px: number, szDecimals: number, isSpot: boolean, mode: RoundMode = 'nearest'): string {
  const r = roundPx(px, szDecimals, isSpot, mode);
  return toWire(r, priceDecimals(r, szDecimals, isSpot));
}

export function formatSz(sz: number, szDecimals: number): string {
  return toWire(roundSz(sz, szDecimals), szDecimals);
}

// ── Nonces ───────────────────────────────────────────────────────────────────

/**
 * HL rejects a nonce a signer has already used. Date.now() collides when two
 * actions are signed in the same millisecond, so nonces are strictly
 * increasing per signer: max(now, last + 1). The state is in memory only; see
 * skipPast for recovery after a restart.
 */
export class NonceSource {
  private last = new Map<string, number>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  next(signerAddress: string): number {
    const key = signerAddress.toLowerCase();
    const n = Math.max(this.now(), (this.last.get(key) ?? 0) + 1);
    this.last.set(key, n);
    return n;
  }

  /**
   * After HL rejects `used` as already taken: issue the next nonce at least
   * `aheadMs` past it. A restarted process has lost its predecessor's nonces,
   * which may have run ahead of the clock during a burst.
   */
  skipPast(signerAddress: string, used: number, aheadMs: number): void {
    const key = signerAddress.toLowerCase();
    this.last.set(key, Math.max(this.now(), used, this.last.get(key) ?? 0) + aheadMs);
  }
}
