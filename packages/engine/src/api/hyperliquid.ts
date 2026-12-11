import { HL_REST_URL, ENABLE_TESTNET } from '../utils/constants';
import { signL1Action, type AbstractWallet } from '@nktkas/hyperliquid/signing';
import type { FundingRate, FundingEvent, Candle } from '../types/funding';
import { classifyRate } from '../utils/rateColor';
import { classifyPairCategory } from '../utils/constants';
import {
  buildPerpMarkets, buildSpotMarkets, buildHedgeMap, formatPx, formatSz, roundSz, NonceSource,
  type PerpMarket, type SpotMarket, type RawPerpAsset, type RawSpotMeta, type RoundMode,
} from './marketMetadata';

// ── N-01: AbortController + timeout wrapper ───────────────────────────────────
// Every HL fetch goes through this helper so stalled requests don't block cycles.
// Default 10s timeout; order placement uses 20s to avoid premature cancellation.
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}

/** POST /info. Throws on HTTP or network failure. */
export async function hlInfo<T = unknown>(body: Record<string, unknown>): Promise<T> {
  const res = await fetchWithTimeout(`${HL_REST_URL}/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid info ${String(body.type)}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

// ── Market metadata + nonces, held by a client instance ──────────────────────
// HL orders need a numeric asset id and must respect per-market tick/lot
// rules. Metadata is loaded lazily and kept per client instance, not in
// module-level caches; the exported functions use a default instance.

export class HyperliquidClient {
  private perps = new Map<string, PerpMarket>();
  private spots: Map<string, SpotMarket> | null = null;
  private hedges: Map<string, SpotMarket> | null = null;
  readonly nonces = new NonceSource();

  /** Called with meta.universe whenever perp metadata is fetched. */
  ingestPerpUniverse(universe: RawPerpAsset[]): void {
    this.perps = buildPerpMarkets(universe);
    this.hedges = null;
  }

  perpMarketCached(coin: string): PerpMarket | undefined {
    return this.perps.get(coin.toUpperCase());
  }

  async perpMarket(coin: string): Promise<PerpMarket> {
    let m = this.perpMarketCached(coin);
    if (!m) { await fetchFundingRates(this); m = this.perpMarketCached(coin); }
    if (!m) throw new Error(`Unknown coin: ${coin}. Not listed on Hyperliquid.`);
    return m;
  }

  private async loadSpot(): Promise<void> {
    const res = await fetchWithTimeout(`${HL_REST_URL}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'spotMeta' }),
    });
    if (!res.ok) throw new Error(`spotMeta fetch failed: HTTP ${res.status}`);
    const meta = await res.json() as RawSpotMeta;
    this.spots = buildSpotMarkets({ tokens: meta.tokens ?? [], universe: meta.universe ?? [] });
    this.hedges = null;
  }

  private async hedgeMap(): Promise<Map<string, SpotMarket>> {
    if (this.perps.size === 0) await fetchFundingRates(this);
    if (!this.spots) await this.loadSpot();
    if (!this.hedges) this.hedges = buildHedgeMap(this.perps, this.spots!);
    return this.hedges;
  }

  /**
   * Spot market for a perp symbol's hedge (ETH → UETH pair "@n"), or for a
   * spot pair given by its own name ("PURR/USDC", "@2").
   */
  async spotMarket(coin: string): Promise<SpotMarket> {
    const key = coin.toUpperCase();
    const hedge = (await this.hedgeMap()).get(key) ?? this.spots!.get(key);
    if (!hedge) throw new Error(`No Hyperliquid spot market for ${coin}`);
    return hedge;
  }

  /** True when the perp has a USDC-quoted spot market for its hedge token. */
  async hasSpotHedge(coin: string): Promise<boolean> {
    return (await this.hedgeMap()).has(coin.toUpperCase());
  }

  /**
   * Round a hedge quantity DOWN to the coarser of the perp and spot lots, so
   * both legs are sent the identical size.
   */
  async roundHedgeSize(coin: string, sz: number): Promise<number> {
    const perp = await this.perpMarket(coin);
    const spot = (await this.hedgeMap()).get(coin.toUpperCase());
    return roundSz(sz, Math.min(perp.szDecimals, spot?.szDecimals ?? perp.szDecimals));
  }
}

let defaultClient = new HyperliquidClient();
export function getHyperliquidClient(): HyperliquidClient { return defaultClient; }
/** Drop all cached metadata and nonce state (tests, network switch). */
export function resetHyperliquidClient(): HyperliquidClient {
  defaultClient = new HyperliquidClient();
  return defaultClient;
}

export function getCoinIndex(coin: string): number | null {
  return defaultClient.perpMarketCached(coin)?.asset ?? null;
}
export function hasSpotHedge(coin: string): Promise<boolean> { return defaultClient.hasSpotHedge(coin); }
export function roundHedgeSize(coin: string, sz: number): Promise<number> { return defaultClient.roundHedgeSize(coin, sz); }

// ── Types for raw HL API responses ───────────────────────────────────────────
interface HLAsset {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isPrelaunch?: boolean;
}

interface HLAssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium: string;
  oraclePrice: string;
  markPx: string;
  midPx: string | null;
  impactPxs: [string, string] | null;
}

// ── Live rates ───────────────────────────────────────────────────────────────

async function postInfo(body: Record<string, unknown>): Promise<Response> {
  return fetchWithTimeout(`${HL_REST_URL}/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** metaAndAssetCtxs for one dex ('' = main dex). Throws on a bad response. */
async function fetchDexAssets(dex: string): Promise<{ universe: HLAsset[]; ctxs: HLAssetCtx[] }> {
  const res = await postInfo(dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' });
  if (!res.ok) {
    throw new Error(`Hyperliquid API error ${res.status}: ${res.statusText}`);
  }
  const raw = await res.json();
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error('Hyperliquid API returned unexpected response shape');
  }
  const meta: { universe: HLAsset[] } = raw[0];
  const ctxs: HLAssetCtx[] = raw[1];
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) {
    throw new Error('Hyperliquid API: universe or assetCtxs missing');
  }
  return { universe: meta.universe, ctxs };
}

/** Builder-deployed perp dex names from perpDexs (entry 0 is the main dex, null). */
export async function fetchPerpDexNames(): Promise<string[]> {
  const res = await postInfo({ type: 'perpDexs' });
  if (!res.ok) throw new Error(`perpDexs: HTTP ${res.status}`);
  const raw = await res.json();
  if (!Array.isArray(raw)) throw new Error('perpDexs: unexpected response');
  return raw.filter((d): d is { name: string } => !!d && typeof d.name === 'string' && d.name !== '').map(d => d.name);
}

function toFundingRate(asset: HLAsset, ctx: HLAssetCtx | undefined, dex: string): FundingRate {
  const rate  = parseFloat(ctx?.funding   ?? '0');
  const price = parseFloat(ctx?.markPx    ?? ctx?.midPx ?? '0');
  const prev  = parseFloat(ctx?.prevDayPx ?? '0');
  const oi    = parseFloat(ctx?.openInterest ?? '0') * price;
  const vol   = parseFloat(ctx?.dayNtlVlm   ?? '0');
  const change24h = prev > 0 ? ((price - prev) / prev) * 100 : 0;
  // Builder-dex names come back prefixed ("xyz:TSLA"); keep that form.
  const symbol = dex && !asset.name.startsWith(dex + ':') ? `${dex}:${asset.name}` : asset.name;
  return {
    symbol,
    category:         classifyPairCategory(symbol, !!asset.isPrelaunch, dex),
    ...(dex ? { dex } : {}),
    price,
    change24h,
    currentRate:      rate,
    rate8hEquiv:      rate * 8,
    annualYield:      rate * 8760,
    openInterest:     oi,
    volume24h:        vol,
    heat:             classifyRate(rate),
    trend:            'stable',
    persistenceHours: 0,    // populated by scannerStore after history fetch
    sparkline7d:      [],   // populated by scannerStore after history fetch
  };
}

/**
 * Funding snapshot for the main dex and every builder-deployed (HIP-3) dex.
 * Only main-dex perps are registered for trading. A failing builder dex (or
 * perpDexs itself) drops those rows, never the main dex.
 */
export async function fetchFundingRates(client: HyperliquidClient = defaultClient): Promise<FundingRate[]> {
  const [main, dexes] = await Promise.all([
    fetchDexAssets(''),
    fetchPerpDexNames().catch((e: unknown) => {
      console.warn('[fetchFundingRates] perpDexs failed:', e instanceof Error ? e.message : String(e));
      return [] as string[];
    }),
  ]);
  client.ingestPerpUniverse(main.universe);
  const rates = main.universe.map((asset, i) => toFundingRate(asset, main.ctxs[i], ''));
  const builder = await Promise.allSettled(dexes.map(async dex => ({ dex, ...(await fetchDexAssets(dex)) })));
  for (const r of builder) {
    if (r.status !== 'fulfilled') continue;
    const { dex, universe, ctxs } = r.value;
    universe.forEach((asset, i) => rates.push(toFundingRate(asset, ctxs[i], dex)));
  }
  return rates;
}

// ── Funding rate history ─────────────────────────────────────────────────────

/** HL returns at most this many rows per fundingHistory request (checked 2026-12-11). */
export const FUNDING_HISTORY_PAGE_LIMIT = 500;
const MAX_HISTORY_PAGES = 100;

/**
 * Settled funding for [startTime, endTime], oldest first. HL caps each
 * response, so this pages forward from the last row's time.
 */
export async function fetchFundingHistory(
  symbol: string,
  startTime?: number,
  endTime?: number
): Promise<FundingEvent[]> {
  const end   = endTime   ?? Date.now();
  let   start = startTime ?? end - 72 * 3_600_000;
  const out: FundingEvent[] = [];

  for (let page = 0; page < MAX_HISTORY_PAGES && start <= end; page++) {
    const res = await postInfo({ type: 'fundingHistory', coin: symbol, startTime: start, endTime: end });
    if (!res.ok) throw new Error(`fundingHistory API error ${res.status} for ${symbol}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error(`fundingHistory: unexpected response for ${symbol}`);
    let last = -Infinity;
    for (const d of data as { time: number; fundingRate: string; coin: string }[]) {
      if (out.length && d.time <= out[out.length - 1].timestamp) continue;   // page overlap
      out.push({ timestamp: d.time, rate: parseFloat(d.fundingRate), symbol: d.coin ?? symbol });
      last = Math.max(last, d.time);
    }
    if (data.length < FUNDING_HISTORY_PAGE_LIMIT || !Number.isFinite(last)) break;
    start = last + 1;
  }

  if (out.length === 0) throw new Error(`fundingHistory: no data returned for ${symbol} in requested range`);
  return out;
}

// ── OHLCV candles ────────────────────────────────────────────────────────────

export async function fetchCandles(
  symbol: string,
  hours?: number,
  startTime?: number,
  endTime?: number
): Promise<Candle[]> {
  const end   = endTime   ?? Date.now();
  const start = startTime ?? end - (hours ?? 72) * 3_600_000;

  const res = await fetchWithTimeout(`${HL_REST_URL}/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: { coin: symbol, interval: '1h', startTime: start, endTime: end },
    }),
  });

  if (!res.ok) throw new Error(`candleSnapshot API error ${res.status} for ${symbol}`);

  const data = await res.json();
  if (!Array.isArray(data)) throw new Error(`candleSnapshot: unexpected response for ${symbol}`);
  if (data.length === 0) throw new Error(`candleSnapshot: no candles returned for ${symbol} in requested range`);

  return data.map((c: {
    t: number; o: string; h: string; l: string; c: string; v: string
  }): Candle => ({
    timestamp: c.t,
    open:      parseFloat(c.o),
    high:      parseFloat(c.h),
    low:       parseFloat(c.l),
    close:     parseFloat(c.c),
    volume:    parseFloat(c.v),
  }));
}

// ── Real account state ───────────────────────────────────────────────────────

export interface HLAccountState {
  marginSummary: {
    accountValue:    string;
    totalNtlPos:     string;
    totalRawUsd:     string;
    totalMarginUsed: string;
  };
  crossMarginSummary: {
    accountValue: string;
    totalNtlPos:  string;
  };
  assetPositions: Array<{
    position: {
      coin:           string;
      szi:            string;
      entryPx:        string;
      positionValue:  string;
      unrealizedPnl:  string;
      returnOnEquity: string;
      liquidationPx:  string | null;
      leverage:       { type: string; value: number };
      cumFunding:     { allTime: string; sinceOpen: string; sinceChange: string };
    };
    type: string;
  }>;
}

export async function fetchAccountState(
  address: string
): Promise<{ balance: number; marginBuffer: number; positions: HLAccountState['assetPositions'] } | null> {
  try {
    const res = await fetchWithTimeout(`${HL_REST_URL}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'clearinghouseState', user: address }),
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    const data: HLAccountState = await res.json();
    const balance = parseFloat(
      data.marginSummary?.accountValue ??
      data.crossMarginSummary?.accountValue ??
      '0'
    );
    // CALC_AUDIT.md §6.3 — marginBuffer = (accountValue - totalMarginUsed) / accountValue × 100
    const marginUsed = parseFloat(data.marginSummary?.totalMarginUsed ?? '0');
    const marginBuffer = balance > 0
      ? Math.max(0, ((balance - marginUsed) / balance) * 100)
      : 100;
    return { balance, marginBuffer, positions: data.assetPositions ?? [] };
  } catch (e: unknown) {
    // N-04 / R9: surface fetch errors rather than silently returning null.
    // Callers in runCycle treat null as non-critical — cycle continues with
    // previous marginBuffer. This log line makes the failure observable.
    console.warn('[fetchAccountState] fetch failed:', e instanceof Error ? e.message : String(e));
    return null;
  }
}

// ── Order placement ──────────────────────────────────────────────────────────

// ── Hyperliquid signing ──────────────────────────────────────────────────────
// L1 actions (order, cancel, scheduleCancel) are signed as a "phantom agent":
// connectionId = keccak256(msgpack(action) ‖ nonce (u64 BE) ‖ vault flag),
// EIP-712 domain {Exchange, 1, chainId 1337, 0x0}, message
// {source: "a" mainnet | "b" testnet, connectionId}. Key order in the action
// matters for the msgpack hash. @nktkas/hyperliquid implements this exactly.
// See https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing

/** True when this process talks to Hyperliquid testnet (signing source "b"). */
export const HL_IS_TESTNET = ENABLE_TESTNET || /testnet/i.test(HL_REST_URL);

export async function signL1(
  signer: import('ethers').Signer,
  action: Record<string, unknown>,
  nonce: number,
  isTestnet = HL_IS_TESTNET,
): Promise<{ r: string; s: string; v: number }> {
  return signL1Action({ wallet: signer as unknown as AbstractWallet, action, nonce, isTestnet });
}

/** Resends after a nonce rejection, each further ahead: 100ms, 400ms, 1.6s, 6.4s. */
const NONCE_RESENDS = 4;

/**
 * Sign an L1 action with the signer's next nonce and POST it to /exchange.
 * A nonce rejection means HL did not apply the action, so it is re-signed
 * with a later nonce and sent again (a restarted process re-issues nonces its
 * predecessor used). Every other response is returned as is.
 */
async function signAndPost(action: Record<string, unknown>, signer: import('ethers').Signer): Promise<Response> {
  const address = await signer.getAddress();
  for (let attempt = 0; ; attempt++) {
    const nonce = defaultClient.nonces.next(address);
    const signature = await signL1(signer, action, nonce);
    const res = await fetchWithTimeout(`${HL_REST_URL}/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null }),
    });
    if (!res.ok || attempt >= NONCE_RESENDS) return res;
    // Read the body once; callers get an unread copy.
    const text = await res.text();
    let data: { status?: string; response?: unknown } | null = null;
    try { data = JSON.parse(text); } catch { /* not JSON: returned as is */ }
    if (data?.status !== 'err' || !/nonce/i.test(String(data.response)))
      return new Response(text, { status: res.status, statusText: res.statusText });
    defaultClient.nonces.skipPast(address, nonce, 100 * 4 ** attempt);
  }
}

/**
 * Dead-man's switch: cancel all open orders of the signer's account at `time`
 * (ms). HL requires `time` ≥ now + 5s. Same nonce source as orders.
 */
export async function scheduleCancel(params: { time: number; signer: import('ethers').Signer }): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await signAndPost({ type: 'scheduleCancel', time: params.time }, params.signer);
    if (!res.ok) return { success: false, error: `HTTP ${res.status}: ${res.statusText}` };
    const data = await res.json();
    return data.status === 'ok' ? { success: true } : { success: false, error: typeof data.response === 'string' ? data.response : JSON.stringify(data) };
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ── Order TIF (Time-In-Force) options ────────────────────────────────────────
//
// | TIF   | Behaviour                                     | Fee tier        |
// |-------|-----------------------------------------------|-----------------|
// | 'Ioc' | Immediate-Or-Cancel — crosses book at market  | TAKER  0.035%  |
// | 'Gtc' | Good-Till-Cancel — rests on book              | MAKER  0.010%  |
// | 'Alo' | Add-Liquidity-Only (post-only) — rejected if  | MAKER  0.010%  |
// |       | it would cross immediately; never taker        |                 |
//
// DEFAULT is 'Alo' (post-only maker) — saves 2.5 bps per leg vs 'Ioc'.
// Funding-arb entries are not time-sensitive; a resting limit 1–2 bps
// inside the spread fills within seconds on all liquid HL pairs.
//
// Fee impact per $5,000 notional round-trip:
//   Before (Ioc × 2): $1.75 + $1.75 = $3.50
//   After  (Alo + Ioc): $0.50 + $1.75 = $2.25  → saves $1.25 (−36%)
//   After  (Alo × 2):  $0.50 + $0.50 = $1.00  → saves $2.50 (−71%)
//
// Usage:
//   placeMarketOrder({ ..., tif: 'Alo' })  ← default, maker entry
//   placeMarketOrder({ ..., tif: 'Ioc' })  ← urgent exit, taker fill
//
// If an 'Alo' order would cross, HL rejects it ("Post only order would have
// immediately matched…"). Don't match that text at call sites: use the
// executor (exec/executor.ts), which branches on classifyHlOrderError kinds.

export type OrderTif = 'Ioc' | 'Gtc' | 'Alo';

// Phase 1.3 — signer is now passed in, not constructed here.
// The call site (harvestStore) builds the Signer via buildSigner() and
// passes it directly, so placeMarketOrder has no dependency on BrowserProvider
// or raw private keys.  This also makes unit tests trivially mockable.
export type OrderResult = {
  success: boolean;
  orderId?: string;
  error?: string;
  filledAsMaker?: boolean;
  /** Size filled immediately (from the `filled` status). 0 when the order rests. */
  filledSz?: number;
  avgPx?: number;
};

export interface OrderParams {
  coin:     string;
  isBuy:    boolean;
  sz:       number;
  px:       number;
  address:  string;
  signer:   import('ethers').Signer;
  /**
   * Time-in-force. Defaults to 'Alo' (post-only maker). Use 'Ioc' when an
   * immediate fill matters more than the maker/taker fee difference.
   */
  tif?:     OrderTif;
  /**
   * How to snap px to a valid tick. Default 'nearest'. Pass 'up' for a buy /
   * 'down' for a sell that must stay at least as aggressive as px.
   */
  pxRound?: RoundMode;
}

/** Sign and send one limit order. Size is rounded DOWN to the lot. */
async function postOrder(
  market: { asset: number; szDecimals: number; isSpot: boolean },
  params: OrderParams,
): Promise<OrderResult> {
  if (!params.px || !isFinite(params.px) || params.px <= 0) {
    return { success: false, error: `Invalid price: ${params.px}` };
  }
  if (!params.sz || !isFinite(params.sz) || params.sz <= 0) {
    return { success: false, error: `Invalid size: ${params.sz}` };
  }
  const s = formatSz(params.sz, market.szDecimals);
  if (parseFloat(s) <= 0) {
    return { success: false, error: `Size ${params.sz} is below the lot size (${market.szDecimals} decimals)` };
  }

  const action = {
    type: 'order',
    orders: [{
      a: market.asset,
      b: params.isBuy,
      p: formatPx(params.px, market.szDecimals, market.isSpot, params.pxRound),
      s,
      r: false,
      t: { limit: { tif: params.tif ?? 'Alo' } },
    }],
    grouping: 'na',
  };

  const res = await signAndPost(action, params.signer);
  if (!res.ok) return { success: false, error: `HTTP ${res.status}: ${res.statusText}` };

  const data = await res.json();
  if (data.status === 'ok') {
    const status = data.response?.data?.statuses?.[0];
    // e.g. Alo rejected because it would cross; surfaced so callers can react.
    if (status?.error) return { success: false, error: status.error };
    const orderId       = (status?.resting?.oid ?? status?.filled?.oid)?.toString();
    const filledAsMaker = !!status?.resting;   // resting = posted on book = maker fee
    const filledSz      = status?.filled ? parseFloat(status.filled.totalSz) : 0;
    const avgPx         = status?.filled ? parseFloat(status.filled.avgPx) : undefined;
    return { success: true, orderId, filledAsMaker, filledSz, avgPx };
  }
  return {
    success: false,
    error: data.response?.data?.statuses?.[0]?.error ?? data.error ?? (typeof data.response === 'string' ? data.response : JSON.stringify(data)),
  };
}

// The signer is passed in by the caller (harvestStore builds it), so this
// module has no dependency on BrowserProvider or raw private keys.
export async function placeMarketOrder(params: OrderParams): Promise<OrderResult> {
  try {
    const m = await defaultClient.perpMarket(params.coin);
    return await postOrder({ asset: m.asset, szDecimals: m.szDecimals, isSpot: false }, params);
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ── cancelOrder ───────────────────────────────────────────────────────────────
// Phase 1.4 / O-04
// See: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint
// Checked: 2026-06-15. Cancel action schema: { type: 'cancel', cancels: [{ a, o }] }
// where a = assetIndex (same perp index as placeMarketOrder), o = orderId number.
export async function cancelOrder(params: {
  coin:    string;
  orderId: string | number;
  address: string;
  signer:  import('ethers').Signer;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const assetIndex = params.coin.includes('/') || params.coin.startsWith('@')
      ? (await defaultClient.spotMarket(params.coin)).asset
      : (await defaultClient.perpMarket(params.coin)).asset;
    const oid = typeof params.orderId === 'string'
      ? parseInt(params.orderId, 10)
      : params.orderId;
    const action = {
      type: 'cancel',
      cancels: [{ a: assetIndex, o: oid }],
    };

    const res = await signAndPost(action, params.signer);

    if (!res.ok) return { success: false, error: `HTTP ${res.status}: ${res.statusText}` };

    const data = await res.json();
    if (data.status === 'ok') return { success: true };

    const errMsg = data.response?.data?.statuses?.[0]?.error ?? data.error ?? JSON.stringify(data);
    return { success: false, error: errMsg };
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}


// ── fetchOpenOrders ───────────────────────────────────────────────────────────
// Phase 2.1
// See: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint
// Checked: 2026-06-15. Info request: { type: 'openOrders', user: address }
// Returns an array of resting order objects; empty array when no open orders.
export interface HLOpenOrder {
  coin:      string;
  side:      'B' | 'A';   // Buy / Ask (sell)
  limitPx:   string;
  sz:        string;
  oid:       number;
  timestamp: number;
  origSz:    string;
}

export async function fetchOpenOrders(address: string): Promise<HLOpenOrder[] | null> {
  try {
    const res = await fetchWithTimeout(`${HL_REST_URL}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'openOrders', user: address }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    return data as HLOpenOrder[];
  } catch {
    return null;
  }
}

// ── placeSpotOrder ────────────────────────────────────────────────────────────
// Same /exchange order action as perps, with asset = 10000 + spotMeta pair
// index. `coin` is a perp symbol (ETH → its hedge pair, e.g. UETH "@2") or a
// spot pair name. Size uses the spot base token's szDecimals.
// See: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint
export async function placeSpotOrder(params: OrderParams): Promise<OrderResult> {
  try {
    const m = await defaultClient.spotMarket(params.coin);
    return await postOrder({ asset: m.asset, szDecimals: m.szDecimals, isSpot: true }, params);
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
