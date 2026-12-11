import { verifyTypedData } from 'ethers';
import { createL1ActionHash } from '@nktkas/hyperliquid/signing';

/**
 * FakeHyperliquid — an in-memory Hyperliquid venue that speaks HL's HTTP wire
 * protocol (POST /info, POST /exchange). Install its `fetch` as the global
 * fetch and production code runs against it unchanged.
 *
 * Purpose: test execution logic against realistic venue behaviour instead of
 * canned "success" mocks. It models:
 *   - perp and spot order books (best bid/ask around a mid, optional depth)
 *   - order validation: lot size (szDecimals), tick rule (≤ 5 significant
 *     figures and ≤ MAX_DECIMALS − szDecimals decimals; integers always OK),
 *     $10 minimum notional
 *   - TIF semantics: Alo rejected if it would cross, Ioc cancelled if it
 *     cannot match, Gtc/Alo rest and fill when the market trades through
 *   - separate perp margin (cross) and spot balances, fees, realized PnL
 *   - hourly funding settlement, maintenance-margin liquidation
 *   - nonce uniqueness, fault injection (timeouts, HTTP errors, order errors)
 *   - HL spot naming: pairs are "@{index}" except legacy "PURR/USDC"
 *
 * Fidelity notes (verify against current HL docs when changing):
 *   - Error strings for BadAloPx, IocCancel, Tick, MinTradeNtl, PerpMargin and
 *     InsufficientSpotBalance follow HL's documented error responses.
 *   - Nonce-duplicate wording is approximate.
 *   - cumFunding sign: `cumFundingPositiveMeans` (default 'paid') is NOT yet
 *     verified against mainnet — confirm on testnet before relying on it.
 *   - Spot fees are charged in USDC here (HL charges in the received token).
 *   - Liquidation is simplified: all perps closed at mark when account value
 *     falls below maintenance margin (half of initial margin at max leverage).
 *
 * The headless paper runner also uses this simulator for local fills.
 */

export interface FakePerpConfig {
  name:          string;
  szDecimals:    number;
  maxLeverage:   number;
  mark:          number;
  funding:       number;    // hourly rate, decimal
  openInterest?: number;    // in coins
  spreadBps?:    number;    // full bid/ask spread, default 2
  depth?:        number;    // coins available at the touch per order (default unlimited)
  /** Spot token that hedges this perp on HL (e.g. BTC → 'UBTC'), if any. */
  hedgeToken?:   string;
}

export interface FakeSpotTokenConfig { name: string; szDecimals: number }

export interface FakeSpotPairConfig {
  /** Base token name. Pair is named "@{index}" unless `legacyName` is given. */
  base:        string;
  mid:         number;
  spreadBps?:  number;
  depth?:      number;
  legacyName?: string;      // e.g. 'PURR/USDC'
}

export interface FakeFees { perpTaker: number; perpMaker: number; spotTaker: number; spotMaker: number }

export interface FakeVenueConfig {
  perps:       FakePerpConfig[];
  spotTokens?: FakeSpotTokenConfig[];   // USDC is added automatically as token 0
  spotPairs?:  FakeSpotPairConfig[];    // quote is always USDC
  perpUsdc?:   number;
  spotUsdc?:   number;
  /** Cross leverage used for initial margin. Default 20 (capped at maxLeverage). */
  leverage?:   number;
  fees?:       Partial<FakeFees>;
  minNotional?: number;
  cumFundingPositiveMeans?: 'paid' | 'received';
  /**
   * Builder-deployed (HIP-3) perp dexes. Served by `perpDexs` and by
   * `metaAndAssetCtxs` with `dex`; names are "<dex>:<coin>" as on HL. Market
   * data only: orders on these dexes are not simulated.
   */
  dexes?: { name: string; perps: FakePerpConfig[] }[];
  /**
   * Verify every /exchange signature with HL's L1 scheme (msgpack action hash,
   * phantom agent source "a" mainnet / "b" testnet) and reject actions not
   * signed by `address`, as HL does for an unknown signer.
   */
  requireSigner?: { address: string; isTestnet: boolean };
  /** Agent wallets the account has approved (served by `extraAgents`). */
  agents?: { address: string; name?: string; validUntil?: number }[];
}

const L1_DOMAIN = { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: '0x0000000000000000000000000000000000000000' };
const L1_TYPES = { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] };

/** Address that signed an L1 action, under HL's scheme. Throws on a malformed signature. */
export function recoverL1Signer(
  body: { action: Record<string, unknown>; nonce: number; signature: { r: string; s: string; v: number }; vaultAddress?: string | null },
  isTestnet: boolean,
): string {
  const connectionId = createL1ActionHash({ action: body.action, nonce: body.nonce,
    ...(body.vaultAddress ? { vaultAddress: body.vaultAddress as `0x${string}` } : {}) });
  return verifyTypedData(L1_DOMAIN, L1_TYPES, { source: isTestnet ? 'b' : 'a', connectionId }, body.signature);
}

export interface FakeFill {
  coin: string; oid: number; side: 'B' | 'A'; px: number; sz: number;
  fee: number; crossed: boolean; time: number; closedPnl: number; isSpot: boolean;
  /** Unique per fill, like HL's tid. */
  tid?: number;
}

/** One funding payment to the account (userFunding). usdc > 0 = received. */
export interface FakeFundingPayment { time: number; coin: string; usdc: number; szi: number; fundingRate: number }

/** A non-funding ledger update (userNonFundingLedgerUpdates), HL delta shape. */
export interface FakeLedgerUpdate { time: number; hash: string; delta: Record<string, unknown> }

export interface FakeLiquidation { time: number; coins: string[]; accountValueBefore: number; realizedPnl: number }

export type FakeFault =
  | { kind: 'timeout' }
  | { kind: 'http'; status: number }
  | { kind: 'orderError'; error: string };

interface FaultRule {
  endpoint?: 'info' | 'exchange';
  type?:     string;
  fault:     FakeFault;
  remaining: number;
}

interface PerpPos {
  szi: number; entryPx: number;
  sinceOpen: number; allTime: number; sinceChange: number;
}

interface RestingOrder {
  oid: number; asset: number; coin: string; isBuy: boolean;
  px: number; sz: number; origSz: number; tif: 'Gtc' | 'Alo'; time: number;
}

type OrderStatusName = 'open' | 'filled' | 'canceled' | 'rejected';

interface OrderRecord {
  oid: number; coin: string; isBuy: boolean; px: number; origSz: number;
  filledSz: number; status: OrderStatusName; time: number;
}

type WireOrder = {
  a: number; b: boolean; p: string; s: string; r: boolean;
  t: { limit?: { tif: 'Alo' | 'Ioc' | 'Gtc' } };
};

/** HL returns at most this many rows per fundingHistory request (checked 2026-12-11). */
export const FUNDING_HISTORY_PAGE = 500;
const PERP_MAX_DECIMALS = 6;
const SPOT_MAX_DECIMALS = 8;
const SPOT_ASSET_OFFSET = 10_000;

const DEFAULT_FEES: FakeFees = {
  perpTaker: 0.00045, perpMaker: 0.00015, spotTaker: 0.0007, spotMaker: 0.0004,
};

// ── Wire-format validation (exported for direct testing) ─────────────────────

/** HL tick rule. `p` is the wire string exactly as signed. */
export function isValidHlPrice(p: string, szDecimals: number, isSpot: boolean): boolean {
  if (!/^\d+(\.\d+)?$/.test(p)) return false;
  if (/^\d+$/.test(p)) return true;                          // integers always allowed
  const maxDecimals = Math.max((isSpot ? SPOT_MAX_DECIMALS : PERP_MAX_DECIMALS) - szDecimals, 0);
  const decimals = p.split('.')[1].length;
  if (decimals > maxDecimals) return false;
  const sigDigits = p.replace('.', '').replace(/^0+/, '').length;
  return sigDigits <= 5;
}

/** HL lot rule: size may not have more decimals than szDecimals. */
export function isValidHlSize(s: string, szDecimals: number): boolean {
  if (!/^\d+(\.\d+)?$/.test(s)) return false;
  const decimals = s.includes('.') ? s.split('.')[1].length : 0;
  return decimals <= szDecimals && parseFloat(s) > 0;
}

function roundTo(x: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
}

function okResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `HTTP ${status}`,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

// ── The venue ────────────────────────────────────────────────────────────────

export class FakeHyperliquid {
  readonly perps:      FakePerpConfig[];
  readonly spotTokens: FakeSpotTokenConfig[];
  readonly spotPairs:  (FakeSpotPairConfig & { name: string; index: number })[];
  readonly fees:       FakeFees;
  readonly minNotional: number;
  readonly leverage:   number;
  readonly cumFundingPositiveMeans: 'paid' | 'received';
  readonly dexes: { name: string; perps: FakePerpConfig[] }[];
  readonly requireSigner?: { address: string; isTestnet: boolean };
  readonly agents: { address: string; name?: string; validUntil?: number }[];
  /** Every /exchange action accepted, in order (for asserting what was signed and sent). */
  readonly actions: Record<string, unknown>[] = [];

  perpUsdc: number;
  readonly spotBalances = new Map<string, number>();
  readonly perpPositions = new Map<string, PerpPos>();
  readonly resting = new Map<number, RestingOrder>();
  readonly orders = new Map<number, OrderRecord>();
  readonly fills: FakeFill[] = [];
  readonly liquidations: FakeLiquidation[] = [];
  readonly rejects: { coin: string; error: string; time: number }[] = [];
  readonly fundingHistory = new Map<string, { time: number; fundingRate: string; premium: string }[]>();
  readonly fundingPayments: FakeFundingPayment[] = [];
  readonly ledgerUpdates: FakeLedgerUpdate[] = [];
  private nextTid = 1;

  private nonces = new Set<number>();
  private nextOid = 1000;
  private faults: FaultRule[] = [];

  constructor(cfg: FakeVenueConfig) {
    this.perps      = cfg.perps.map(p => ({ ...p }));
    this.spotTokens = [{ name: 'USDC', szDecimals: 8 }, ...(cfg.spotTokens ?? [])];
    this.spotPairs  = (cfg.spotPairs ?? []).map((sp, i) => ({
      ...sp, index: i, name: sp.legacyName ?? `@${i}`,
    }));
    this.fees        = { ...DEFAULT_FEES, ...cfg.fees };
    this.minNotional = cfg.minNotional ?? 10;
    this.leverage    = cfg.leverage ?? 20;
    this.cumFundingPositiveMeans = cfg.cumFundingPositiveMeans ?? 'paid';
    this.requireSigner = cfg.requireSigner;
    this.agents = (cfg.agents ?? []).map(a => ({ ...a }));
    this.dexes = (cfg.dexes ?? []).map(d => ({ name: d.name, perps: d.perps.map(p => ({ ...p })) }));
    this.perpUsdc    = cfg.perpUsdc ?? 0;
    this.spotBalances.set('USDC', cfg.spotUsdc ?? 0);
  }

  // ── Test controls ──────────────────────────────────────────────────────────

  perp(coin: string): FakePerpConfig {
    const p = this.perps.find(x => x.name === coin);
    if (!p) throw new Error(`FakeHyperliquid: unknown perp ${coin}`);
    return p;
  }

  spotPairFor(base: string) {
    return this.spotPairs.find(sp => sp.base === base);
  }

  setMark(coin: string, mark: number): void {
    this.perp(coin).mark = mark;
    this.matchResting();
    this.checkLiquidation();
  }

  setSpotMid(base: string, mid: number): void {
    const sp = this.spotPairFor(base);
    if (!sp) throw new Error(`FakeHyperliquid: no spot pair for ${base}`);
    sp.mid = mid;
    this.matchResting();
  }

  /** Move a perp and its hedge spot pair together (spot follows perp 1:1). */
  movePrice(coin: string, price: number): void {
    const p = this.perp(coin);
    if (p.hedgeToken && this.spotPairFor(p.hedgeToken)) this.setSpotMid(p.hedgeToken, price);
    this.setMark(coin, price);
  }

  setFunding(coin: string, rate: number): void { this.perp(coin).funding = rate; }

  seedPerpPosition(coin: string, szi: number, entryPx: number): void {
    this.perp(coin);
    this.perpPositions.set(coin, { szi, entryPx, sinceOpen: 0, allTime: 0, sinceChange: 0 });
  }

  setSpotBalance(token: string, amount: number): void { this.spotBalances.set(token, amount); }

  /** A USDC deposit into the perp account, recorded in the ledger like HL's bridge deposit. */
  deposit(usdc: number): void {
    this.perpUsdc += usdc;
    this.ledgerUpdates.push({ time: Date.now(), hash: '0xdep' + this.ledgerUpdates.length, delta: { type: 'deposit', usdc: String(usdc) } });
  }

  spotBalance(token: string): number { return this.spotBalances.get(token) ?? 0; }

  perpSzi(coin: string): number { return this.perpPositions.get(coin)?.szi ?? 0; }

  injectFault(match: { endpoint?: 'info' | 'exchange'; type?: string }, fault: FakeFault, times = 1): void {
    this.faults.push({ ...match, fault, remaining: times });
  }

  /** Settle one hour of funding on every open perp position. */
  /** Remove all pending injected faults. */
  clearFaults(): void { this.faults.length = 0; }

  settleFunding(): void {
    for (const [coin, pos] of this.perpPositions) {
      const p = this.perp(coin);
      const paid = pos.szi * p.mark * p.funding;   // positive = account pays
      this.perpUsdc -= paid;
      this.fundingPayments.push({ time: Date.now(), coin, usdc: -paid, szi: pos.szi, fundingRate: p.funding });
      pos.sinceOpen += paid; pos.allTime += paid; pos.sinceChange += paid;
      const hist = this.fundingHistory.get(coin) ?? [];
      hist.push({ time: Date.now(), fundingRate: String(p.funding), premium: '0' });
      this.fundingHistory.set(coin, hist);
    }
    this.checkLiquidation();
  }

  // ── Account maths ──────────────────────────────────────────────────────────

  unrealizedPnl(coin: string): number {
    const pos = this.perpPositions.get(coin);
    if (!pos) return 0;
    return pos.szi * (this.perp(coin).mark - pos.entryPx);
  }

  accountValue(): number {
    let v = this.perpUsdc;
    for (const coin of this.perpPositions.keys()) v += this.unrealizedPnl(coin);
    return v;
  }

  private effLeverage(p: FakePerpConfig): number {
    return Math.min(this.leverage, p.maxLeverage);
  }

  marginUsed(): number {
    let m = 0;
    for (const [coin, pos] of this.perpPositions) {
      const p = this.perp(coin);
      m += Math.abs(pos.szi) * p.mark / this.effLeverage(p);
    }
    return m;
  }

  maintenanceMargin(): number {
    let m = 0;
    for (const [coin, pos] of this.perpPositions) {
      const p = this.perp(coin);
      m += Math.abs(pos.szi) * p.mark / p.maxLeverage / 2;
    }
    return m;
  }

  private checkLiquidation(): void {
    if (this.perpPositions.size === 0) return;
    const av = this.accountValue();
    if (av >= this.maintenanceMargin()) return;
    const coins = [...this.perpPositions.keys()];
    const realizedPnl = av - this.perpUsdc;
    for (const coin of coins) this.perpUsdc += this.unrealizedPnl(coin);
    this.perpPositions.clear();
    this.liquidations.push({ time: Date.now(), coins, accountValueBefore: av, realizedPnl });
  }

  // ── Books ──────────────────────────────────────────────────────────────────

  bbo(asset: number): { bid: number; ask: number; depth: number } {
    const m = this.market(asset);
    const mid    = m.isSpot ? m.spot!.mid : m.perp!.mark;
    const spread = (m.isSpot ? m.spot!.spreadBps : m.perp!.spreadBps) ?? 2;
    const depth  = (m.isSpot ? m.spot!.depth : m.perp!.depth) ?? Infinity;
    const half   = mid * spread / 2 / 10_000;
    return { bid: mid - half, ask: mid + half, depth };
  }

  private market(asset: number) {
    if (asset >= SPOT_ASSET_OFFSET) {
      const spot = this.spotPairs[asset - SPOT_ASSET_OFFSET];
      if (!spot) return { exists: false as const, isSpot: true, coin: '', szDecimals: 0 };
      const token = this.spotTokens.find(t => t.name === spot.base)!;
      return { exists: true as const, isSpot: true, spot, coin: spot.name, szDecimals: token.szDecimals };
    }
    const perp = this.perps[asset];
    if (!perp) return { exists: false as const, isSpot: false, coin: '', szDecimals: 0 };
    return { exists: true as const, isSpot: false, perp, coin: perp.name, szDecimals: perp.szDecimals };
  }

  // ── Fills ──────────────────────────────────────────────────────────────────

  /** Returns an error string if the fill is not allowed (margin / balance). */
  private applyFill(asset: number, oid: number, isBuy: boolean, sz: number, px: number, crossed: boolean): string | null {
    const m = this.market(asset);
    if (!m.exists) return 'Asset not found';
    const notional = sz * px;

    if (m.isSpot) {
      const base = m.spot!.base;
      const fee  = notional * (crossed ? this.fees.spotTaker : this.fees.spotMaker);
      if (isBuy) {
        if (this.spotBalance('USDC') + 1e-9 < notional + fee) return `Insufficient spot balance asset=${asset}`;
        this.spotBalances.set('USDC', this.spotBalance('USDC') - notional - fee);
        this.spotBalances.set(base, roundTo(this.spotBalance(base) + sz, m.szDecimals));
      } else {
        if (this.spotBalance(base) + 1e-12 < sz) return `Insufficient spot balance asset=${asset}`;
        this.spotBalances.set(base, roundTo(this.spotBalance(base) - sz, m.szDecimals));
        this.spotBalances.set('USDC', this.spotBalance('USDC') + notional - fee);
      }
      this.fills.push({ coin: m.coin, oid, side: isBuy ? 'B' : 'A', px, sz, fee, crossed, time: Date.now(), closedPnl: 0, isSpot: true, tid: this.nextTid++ });
      return null;
    }

    const perp = m.perp!;
    const coin = perp.name;
    const pos  = this.perpPositions.get(coin) ?? { szi: 0, entryPx: 0, sinceOpen: 0, allTime: 0, sinceChange: 0 };
    const delta = isBuy ? sz : -sz;
    const increasing = pos.szi === 0 || Math.sign(pos.szi) === Math.sign(delta);

    if (increasing) {
      const lev = this.effLeverage(perp);
      const extraMargin = notional / lev;
      if (this.accountValue() - this.marginUsed() + 1e-9 < extraMargin) {
        return `Insufficient margin to place order. asset=${asset}`;
      }
    }

    const fee = notional * (crossed ? this.fees.perpTaker : this.fees.perpMaker);
    let closedPnl = 0;

    if (increasing) {
      const newAbs = Math.abs(pos.szi) + sz;
      pos.entryPx = (Math.abs(pos.szi) * pos.entryPx + sz * px) / newAbs;
      pos.szi = roundTo(pos.szi + delta, perp.szDecimals);
    } else {
      const closing = Math.min(Math.abs(pos.szi), sz);
      closedPnl = closing * (px - pos.entryPx) * Math.sign(pos.szi);
      this.perpUsdc += closedPnl;
      pos.szi = roundTo(pos.szi + Math.sign(delta) * closing, perp.szDecimals);
      const remaining = roundTo(sz - closing, perp.szDecimals);
      if (remaining > 0) {
        pos.szi = Math.sign(delta) * remaining;
        pos.entryPx = px;
        pos.sinceOpen = 0; pos.sinceChange = 0;
      }
    }

    this.perpUsdc -= fee;
    if (pos.szi === 0) this.perpPositions.delete(coin);
    else this.perpPositions.set(coin, pos);

    this.fills.push({ coin, oid, side: isBuy ? 'B' : 'A', px, sz, fee, crossed, time: Date.now(), closedPnl, isSpot: false, tid: this.nextTid++ });
    return null;
  }

  private matchResting(): void {
    for (const o of [...this.resting.values()]) {
      const { bid, ask } = this.bbo(o.asset);
      const fills = o.isBuy ? ask <= o.px : bid >= o.px;
      if (!fills) continue;
      this.resting.delete(o.oid);
      const rec = this.orders.get(o.oid)!;
      const err = this.applyFill(o.asset, o.oid, o.isBuy, o.sz, o.px, false);
      if (err) { rec.status = 'rejected'; this.rejects.push({ coin: o.coin, error: err, time: Date.now() }); continue; }
      rec.filledSz = rec.origSz;
      rec.status = 'filled';
    }
  }

  // ── Order placement (wire) ─────────────────────────────────────────────────

  placeOrder(o: WireOrder) {
    const m = this.market(o.a);
    const reject = (error: string) => {
      this.rejects.push({ coin: m.coin, error, time: Date.now() });
      return { error };
    };
    if (!m.exists) return reject(`Asset ${o.a} not found`);

    const tif = o.t?.limit?.tif ?? 'Gtc';
    if (!isValidHlSize(o.s, m.szDecimals)) return reject(`Order has invalid size. asset=${o.a}`);
    if (!isValidHlPrice(o.p, m.szDecimals, m.isSpot)) return reject(`Price must be divisible by tick size. asset=${o.a}`);

    const px = parseFloat(o.p);
    const sz = parseFloat(o.s);
    if (px * sz < this.minNotional) return reject(`Order must have minimum value of $${this.minNotional}. asset=${o.a}`);

    const { bid, ask, depth } = this.bbo(o.a);
    const crosses = o.b ? px >= ask : px <= bid;
    const oid = this.nextOid++;
    const rec: OrderRecord = { oid, coin: m.coin, isBuy: o.b, px, origSz: sz, filledSz: 0, status: 'open', time: Date.now() };

    if (tif === 'Alo' && crosses) {
      return reject(`Post only order would have immediately matched, bbo was ${bid}@${ask}. asset=${o.a}`);
    }
    if (tif === 'Ioc' && !crosses) {
      return reject(`Order could not immediately match against any resting orders. asset=${o.a}`);
    }

    if (crosses) {
      const fillSz = roundTo(Math.min(sz, depth), m.szDecimals);
      const fillPx = o.b ? ask : bid;
      const err = this.applyFill(o.a, oid, o.b, fillSz, fillPx, true);
      if (err) return reject(err);
      rec.filledSz = fillSz;
      const remaining = roundTo(sz - fillSz, m.szDecimals);
      if (remaining > 0 && tif === 'Gtc') {
        this.resting.set(oid, { oid, asset: o.a, coin: m.coin, isBuy: o.b, px, sz: remaining, origSz: sz, tif: 'Gtc', time: Date.now() });
        this.orders.set(oid, rec);
        return { resting: { oid } };
      }
      rec.status = remaining > 0 ? 'canceled' : 'filled';
      this.orders.set(oid, rec);
      return { filled: { totalSz: String(fillSz), avgPx: String(fillPx), oid } };
    }

    this.resting.set(oid, { oid, asset: o.a, coin: m.coin, isBuy: o.b, px, sz, origSz: sz, tif: tif as 'Gtc' | 'Alo', time: Date.now() });
    this.orders.set(oid, rec);
    return { resting: { oid } };
  }

  cancel(a: number, oid: number): unknown {
    const o = this.resting.get(oid);
    if (!o || o.asset !== a) return { error: 'Order was never placed, already canceled, or filled.' };
    this.resting.delete(oid);
    const rec = this.orders.get(oid);
    if (rec) rec.status = 'canceled';
    return 'success';
  }

  // ── Info endpoint ──────────────────────────────────────────────────────────

  private info(body: Record<string, unknown>): unknown {
    switch (body.type) {
      case 'perpDexs':
        return [null, ...this.dexes.map(d => ({ name: d.name, fullName: d.name.toUpperCase(), deployer: '0x0' }))];
      case 'metaAndAssetCtxs': {
        const dex = typeof body.dex === 'string' ? body.dex : '';
        const perps = dex ? this.dexes.find(d => d.name === dex)?.perps : this.perps;
        if (!perps) return null;
        return [
          { universe: perps.map(p => ({ name: p.name, szDecimals: p.szDecimals, maxLeverage: p.maxLeverage })) },
          perps.map(p => ({
            funding: String(p.funding),
            openInterest: String(p.openInterest ?? 0),
            prevDayPx: String(p.mark),
            dayNtlVlm: '0',
            premium: '0',
            oraclePx: String(p.mark),
            markPx: String(p.mark),
            midPx: String(p.mark),
            impactPxs: null,
          })),
        ];
      }
      case 'meta':
        return { universe: this.perps.map(p => ({ name: p.name, szDecimals: p.szDecimals, maxLeverage: p.maxLeverage })) };
      case 'allMids':
        // Perps by name, spot pairs by pair name ('@n' or a legacy name), as on HL.
        return Object.fromEntries([...this.perps.map(p => [p.name, String(p.mark)]),
          ...this.spotPairs.map(sp => [sp.name, String(sp.mid)])]);
      case 'spotMeta':
        return this.spotMetaBody();
      case 'clearinghouseState':
        return this.clearinghouseBody();
      case 'spotClearinghouseState':
        return {
          balances: [...this.spotBalances.entries()].map(([coin, total]) => ({
            coin, token: this.spotTokens.findIndex(t => t.name === coin),
            total: String(total), hold: '0', entryNtl: '0',
          })),
        };
      case 'openOrders':
      case 'frontendOpenOrders':
        return [...this.resting.values()].map(o => ({
          coin: o.coin, side: o.isBuy ? 'B' : 'A', limitPx: String(o.px),
          sz: String(o.sz), oid: o.oid, timestamp: o.time, origSz: String(o.origSz),
        }));
      case 'orderStatus': {
        const rec = this.orders.get(Number(body.oid));
        if (!rec) return { status: 'unknownOid' };
        return {
          status: 'order',
          order: {
            order: { coin: rec.coin, side: rec.isBuy ? 'B' : 'A', limitPx: String(rec.px), sz: String(rec.origSz - rec.filledSz), oid: rec.oid, origSz: String(rec.origSz), timestamp: rec.time },
            status: rec.status,
            statusTimestamp: Date.now(),
          },
        };
      }
      case 'userFills':
      case 'userFillsByTime':
        return this.fills.filter(f => body.type === 'userFills' ||
          (f.time >= Number(body.startTime ?? 0) && f.time <= Number(body.endTime ?? Infinity))).map(f => ({
          coin: f.coin, px: String(f.px), sz: String(f.sz), side: f.side, time: f.time,
          oid: f.oid, crossed: f.crossed, fee: String(f.fee), closedPnl: String(f.closedPnl),
          feeToken: 'USDC', dir: '', startPosition: '0', hash: '0x', tid: f.tid ?? f.oid,
        }));
      case 'userFunding': {
        const start = Number(body.startTime ?? 0), end = Number(body.endTime ?? Infinity);
        return this.fundingPayments.filter(f => f.time >= start && f.time <= end).map(f => ({
          time: f.time, hash: '0x' + '0'.repeat(64),
          delta: { type: 'funding', coin: f.coin, usdc: String(f.usdc), szi: String(f.szi), fundingRate: String(f.fundingRate), nSamples: null },
        }));
      }
      case 'extraAgents':
        return this.agents.map(a => ({ address: a.address, name: a.name ?? 'osprey', validUntil: a.validUntil ?? Date.now() + 86400000 * 180 }));
      case 'userNonFundingLedgerUpdates': {
        const start = Number(body.startTime ?? 0), end = Number(body.endTime ?? Infinity);
        return this.ledgerUpdates.filter(u => u.time >= start && u.time <= end);
      }
      case 'l2Book': {
        const coin = String(body.coin);
        const asset = this.assetForCoin(coin);
        if (asset === null) return null;
        const { bid, ask, depth } = this.bbo(asset);
        const sz = String(isFinite(depth) ? depth : 1_000_000);
        return { coin, time: Date.now(), levels: [[{ px: String(bid), sz, n: 1 }], [{ px: String(ask), sz, n: 1 }]] };
      }
      case 'fundingHistory': {
        // Oldest first from startTime, capped per request like HL.
        const start = Number(body.startTime ?? 0), end = Number(body.endTime ?? Infinity);
        return (this.fundingHistory.get(String(body.coin)) ?? [])
          .filter(h => h.time >= start && h.time <= end)
          .sort((a, b) => a.time - b.time)
          .slice(0, FUNDING_HISTORY_PAGE)
          .map(h => ({ coin: body.coin, ...h }));
      }
      case 'candleSnapshot':
        return [];
      case 'userFees':
        return {
          dailyUserVlm: [],
          feeSchedule: { cross: String(this.fees.perpTaker), add: String(this.fees.perpMaker), taker: String(this.fees.perpTaker), maker: String(this.fees.perpMaker) },
          userCrossRate: '0', userAddRate: '0', activeReferralDiscount: '0', discount: { bps: '0' },
        };
      case 'userRateLimit':
        return { cumVlm: '0', nRequestsUsed: 0, nRequestsCap: 10_000 };
      default:
        return null;
    }
  }

  private spotMetaBody() {
    return {
      tokens: this.spotTokens.map((t, i) => ({
        name: t.name, szDecimals: t.szDecimals, weiDecimals: 8, index: i,
        tokenId: `0x${i.toString(16).padStart(32, '0')}`, isCanonical: true,
      })),
      universe: this.spotPairs.map(sp => ({
        name: sp.name,
        tokens: [this.spotTokens.findIndex(t => t.name === sp.base), 0],
        index: sp.index,
        isCanonical: sp.legacyName !== undefined,
      })),
    };
  }

  private clearinghouseBody() {
    const av = this.accountValue();
    const used = this.marginUsed();
    let ntl = 0;
    const sign = this.cumFundingPositiveMeans === 'paid' ? 1 : -1;
    const assetPositions = [...this.perpPositions.entries()].map(([coin, pos]) => {
      const p = this.perp(coin);
      const value = Math.abs(pos.szi) * p.mark;
      ntl += value;
      const lev = this.effLeverage(p);
      return {
        type: 'oneWay',
        position: {
          coin,
          szi: String(pos.szi),
          entryPx: String(pos.entryPx),
          positionValue: String(value),
          unrealizedPnl: String(this.unrealizedPnl(coin)),
          returnOnEquity: '0',
          liquidationPx: null,
          leverage: { type: 'cross', value: lev },
          marginUsed: String(value / lev),
          maxLeverage: p.maxLeverage,
          cumFunding: {
            allTime: String(sign * pos.allTime),
            sinceOpen: String(sign * pos.sinceOpen),
            sinceChange: String(sign * pos.sinceChange),
          },
        },
      };
    });
    const summary = { accountValue: String(av), totalNtlPos: String(ntl), totalRawUsd: String(this.perpUsdc), totalMarginUsed: String(used) };
    return {
      marginSummary: summary,
      crossMarginSummary: summary,
      crossMaintenanceMarginUsed: String(this.maintenanceMargin()),
      withdrawable: String(Math.max(0, av - used)),
      assetPositions,
      time: Date.now(),
    };
  }

  private assetForCoin(coin: string): number | null {
    const pi = this.perps.findIndex(p => p.name === coin);
    if (pi >= 0) return pi;
    const sp = this.spotPairs.find(s => s.name === coin);
    return sp ? SPOT_ASSET_OFFSET + sp.index : null;
  }

  // ── Exchange endpoint ──────────────────────────────────────────────────────

  private exchange(body: { action?: Record<string, unknown>; nonce?: number; signature?: { r: string; s: string; v: number }; vaultAddress?: string | null }): unknown {
    const nonce = Number(body.nonce);
    if (!Number.isFinite(nonce)) return { status: 'err', response: 'Missing nonce' };
    if (this.requireSigner) {
      let who = '';
      try { who = recoverL1Signer(body as Parameters<typeof recoverL1Signer>[0], this.requireSigner.isTestnet); } catch { /* malformed */ }
      if (who.toLowerCase() !== this.requireSigner.address.toLowerCase())
        return { status: 'err', response: `User or API Wallet ${who || 'unknown'} does not exist.` };
    }
    if (this.nonces.has(nonce)) return { status: 'err', response: `Invalid nonce: duplicate nonce ${nonce}` };
    this.nonces.add(nonce);

    const action = body.action ?? {};
    this.actions.push(action);
    switch (action.type) {
      case 'order': {
        const orderFault = this.takeFault('exchange', 'order', 'orderError');
        const orders = (action.orders as WireOrder[]) ?? [];
        const statuses = orders.map(o =>
          orderFault && orderFault.kind === 'orderError' ? { error: orderFault.error } : this.placeOrder(o));
        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      }
      case 'cancel': {
        const cancels = (action.cancels as { a: number; o: number }[]) ?? [];
        return { status: 'ok', response: { type: 'cancel', data: { statuses: cancels.map(c => this.cancel(c.a, c.o)) } } };
      }
      case 'usdClassTransfer': {
        const amount = parseFloat(String(action.amount));
        const toPerp = Boolean(action.toPerp);
        this.ledgerUpdates.push({ time: Date.now(), hash: '0xcls' + this.ledgerUpdates.length,
          delta: { type: 'accountClassTransfer', usdc: String(amount), toPerp } });
        if (toPerp) {
          if (this.spotBalance('USDC') < amount) { this.ledgerUpdates.pop(); return { status: 'err', response: 'Insufficient balance' }; }
          this.spotBalances.set('USDC', this.spotBalance('USDC') - amount);
          this.perpUsdc += amount;
        } else {
          if (this.accountValue() - this.marginUsed() < amount) { this.ledgerUpdates.pop(); return { status: 'err', response: 'Insufficient balance' }; }
          this.perpUsdc -= amount;
          this.spotBalances.set('USDC', this.spotBalance('USDC') + amount);
        }
        return { status: 'ok', response: { type: 'default' } };
      }
      case 'scheduleCancel':
        return { status: 'ok', response: { type: 'default' } };
      default:
        return { status: 'err', response: `Unsupported action ${String(action.type)}` };
    }
  }

  // ── Faults ─────────────────────────────────────────────────────────────────

  private takeFault(endpoint: 'info' | 'exchange', type: string | undefined, onlyKind?: FakeFault['kind']): FakeFault | null {
    const rule = this.faults.find(f =>
      f.remaining > 0 &&
      (!f.endpoint || f.endpoint === endpoint) &&
      (!f.type || f.type === type) &&
      (onlyKind ? f.fault.kind === onlyKind : f.fault.kind !== 'orderError'));
    if (!rule) return null;
    rule.remaining--;
    return rule.fault;
  }

  // ── fetch ──────────────────────────────────────────────────────────────────

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const endpoint = url.endsWith('/exchange') ? 'exchange' : url.endsWith('/info') ? 'info' : null;
    if (!endpoint) return okResponse({ error: 'not found' }, 404);

    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const type = endpoint === 'info'
      ? String(body.type)
      : String((body.action as Record<string, unknown> | undefined)?.type);

    const fault = this.takeFault(endpoint, type);
    if (fault?.kind === 'timeout') throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    if (fault?.kind === 'http') return okResponse({ error: 'fault' }, fault.status);

    const result = endpoint === 'info' ? this.info(body) : this.exchange(body);
    return okResponse(result);
  };
}
