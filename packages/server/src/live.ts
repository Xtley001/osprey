/**
 * Venue-backed (testnet / live) pieces of the runner:
 *
 *  - readVenue: one snapshot of the account from Hyperliquid itself
 *    (clearinghouseState + spotClearinghouseState).
 *  - fetchVenueEvents + reconcileLedger: every balance change must be explained
 *    by a venue record (userFills, userFunding, userNonFundingLedgerUpdates).
 *    Local state is compared with the venue, never the simulator with itself.
 *  - CappedExchange: hard per-key limits (H.4) enforced before an order is sent.
 */
import {
  hlInfo, type ExchangeClient, type Book, type Market, type OrderAck, type OrderRequest, type OrderState,
  type VenueFill, type HyperliquidClient,
} from '@osprey/engine';

// ── Snapshot ────────────────────────────────────────────────────────────────

/** Token balances. Perp cash (account value minus unrealized P&L) is 'USDC:perp'. */
export type Balances = Record<string, number>;
export const PERP_CASH = 'USDC:perp';

export interface VenuePerp { szi: number; entryPx: number; unrealizedPnl: number; cumFundingSinceOpen: string | undefined }
export interface VenueSnapshot {
  /** Venue clock (clearinghouseState.time), the cut-off for explaining changes. */
  time:              number;
  balances:          Balances;
  perps:             Record<string, VenuePerp>;
  accountValue:      number;
  maintenanceMargin: number;
  /** Sum of |position| × mark over all perps. */
  totalNotional:     number;
}

interface RawClearinghouse {
  time?: number;
  marginSummary?: { accountValue?: string; totalNtlPos?: string };
  crossMaintenanceMarginUsed?: string;
  assetPositions?: Array<{ position: { coin: string; szi: string; entryPx: string; unrealizedPnl: string;
    cumFunding?: { sinceOpen?: string } } }>;
}

const num = (v: unknown) => { const n = parseFloat(String(v ?? '')); return Number.isFinite(n) ? n : 0; };

export async function readVenue(account: string): Promise<VenueSnapshot> {
  // Spot first: if a fill lands between the two reads it is already in spot
  // and its time is ≤ the perp read's time, so it counts as explained.
  const spot = await hlInfo<{ balances?: Array<{ coin: string; total: string }> }>({ type: 'spotClearinghouseState', user: account });
  const ch = await hlInfo<RawClearinghouse>({ type: 'clearinghouseState', user: account });
  if (!ch || !Array.isArray(spot?.balances)) throw new Error('Venue account state unavailable');
  const perps: Record<string, VenuePerp> = {};
  let unrealized = 0;
  for (const { position: p } of ch.assetPositions ?? []) {
    const szi = num(p.szi);
    if (!szi) continue;
    perps[p.coin] = { szi, entryPx: num(p.entryPx), unrealizedPnl: num(p.unrealizedPnl), cumFundingSinceOpen: p.cumFunding?.sinceOpen };
    unrealized += num(p.unrealizedPnl);
  }
  const accountValue = num(ch.marginSummary?.accountValue);
  const balances: Balances = { [PERP_CASH]: accountValue - unrealized };
  for (const b of spot.balances) balances[b.coin] = (balances[b.coin] ?? 0) + num(b.total);
  return { time: Number(ch.time ?? Date.now()), balances, perps, accountValue,
    maintenanceMargin: num(ch.crossMaintenanceMarginUsed), totalNotional: num(ch.marginSummary?.totalNtlPos) };
}

// ── Venue events → balance deltas ────────────────────────────────────────────

export interface LedgerEvent {
  key:    string;
  time:   number;
  kind:   'fill' | 'funding' | 'transfer' | 'unknown';
  deltas: Balances;
  label:  string;
}

const add = (d: Balances, token: string, x: number) => { if (x) d[token] = (d[token] ?? 0) + x; };

/** A fill's effect on balances. Spot fills are on '@n' or 'BASE/USDC' pairs. */
export function fillDeltas(f: VenueFill, spotBase: (pair: string) => string | undefined): Balances {
  const d: Balances = {};
  const isSpot = f.coin.startsWith('@') || f.coin.includes('/');
  if (!isSpot) {
    add(d, PERP_CASH, f.closedPnl);
    add(d, f.feeToken === 'USDC' ? PERP_CASH : f.feeToken, -f.fee);
    return d;
  }
  const base = spotBase(f.coin);
  if (!base) throw new Error(`Unknown spot pair ${f.coin}`);
  const sign = f.side === 'B' ? 1 : -1;
  add(d, base, sign * f.sz);
  add(d, 'USDC', -sign * f.sz * f.px);
  add(d, f.feeToken || 'USDC', -f.fee);
  return d;
}

/**
 * A non-funding ledger update. Types the runner cannot attribute come back
 * as 'unknown' so the caller reports them instead of guessing.
 */
export function ledgerDeltas(delta: Record<string, unknown>, account: string): { kind: LedgerEvent['kind']; deltas: Balances } {
  const d: Balances = {};
  const me = account.toLowerCase();
  const incoming = (to: unknown) => String(to ?? '').toLowerCase() === me;
  switch (delta.type) {
    case 'deposit': add(d, PERP_CASH, num(delta.usdc)); break;
    case 'withdraw': add(d, PERP_CASH, -(num(delta.usdc) + num(delta.fee))); break;
    case 'accountClassTransfer': {
      const x = num(delta.usdc);
      add(d, PERP_CASH, delta.toPerp ? x : -x);
      add(d, 'USDC', delta.toPerp ? -x : x);
      break;
    }
    case 'internalTransfer':
    case 'subAccountTransfer': {
      const x = num(delta.usdc);
      if (incoming(delta.destination)) add(d, PERP_CASH, x);
      else add(d, PERP_CASH, -(x + num(delta.fee)));
      break;
    }
    case 'spotTransfer': {
      const token = String(delta.token ?? '');
      const x = num(delta.amount);
      if (incoming(delta.destination)) add(d, token, x);
      else { add(d, token, -x); add(d, 'USDC', -num(delta.fee)); }
      break;
    }
    default: return { kind: 'unknown', deltas: d };
  }
  return { kind: 'transfer', deltas: d };
}

export async function fetchVenueEvents(
  account: string, startTime: number, endTime: number, client: Pick<HyperliquidClient, 'spotMarket'>,
): Promise<LedgerEvent[]> {
  const [fills, funding, ledger] = await Promise.all([
    hlInfo<Array<Record<string, unknown>>>({ type: 'userFillsByTime', user: account, startTime, endTime }),
    hlInfo<Array<{ time: number; hash?: string; delta: { coin: string; usdc: string } }>>({ type: 'userFunding', user: account, startTime, endTime }),
    hlInfo<Array<{ time: number; hash?: string; delta: Record<string, unknown> }>>({ type: 'userNonFundingLedgerUpdates', user: account, startTime, endTime }),
  ]);
  if (!Array.isArray(fills) || !Array.isArray(funding) || !Array.isArray(ledger)) throw new Error('Venue history unavailable');
  const bases = new Map<string, string>();
  for (const f of fills) {
    const coin = String(f.coin);
    if ((coin.startsWith('@') || coin.includes('/')) && !bases.has(coin)) {
      try { bases.set(coin, (await client.spotMarket(coin)).base); } catch { /* reported as unknown below */ }
    }
  }
  const out: LedgerEvent[] = [];
  for (const raw of fills) {
    const f: VenueFill = { oid: Number(raw.oid), coin: String(raw.coin), px: num(raw.px), sz: num(raw.sz),
      side: raw.side === 'B' ? 'B' : 'A', fee: num(raw.fee), feeToken: String(raw.feeToken ?? 'USDC'),
      time: Number(raw.time), crossed: !!raw.crossed, closedPnl: num(raw.closedPnl) };
    const key = `fill:${String(raw.tid ?? '')}:${f.oid}:${String(raw.hash ?? '')}`;
    try {
      out.push({ key, time: f.time, kind: 'fill', deltas: fillDeltas(f, pair => bases.get(pair)), label: `${f.side} ${f.sz} ${f.coin}` });
    } catch (e) {
      out.push({ key, time: f.time, kind: 'unknown', deltas: {}, label: (e as Error).message });
    }
  }
  for (const u of funding)
    out.push({ key: `funding:${u.time}:${u.delta.coin}`, time: u.time, kind: 'funding',
      deltas: { [PERP_CASH]: num(u.delta.usdc) }, label: `funding ${u.delta.coin}` });
  for (const u of ledger) {
    const { kind, deltas } = ledgerDeltas(u.delta, account);
    out.push({ key: `ledger:${u.hash ?? ''}:${u.time}:${String(u.delta.type)}`, time: u.time, kind, deltas, label: String(u.delta.type) });
  }
  return out.sort((a, b) => a.time - b.time);
}

// ── Ledger reconciliation ────────────────────────────────────────────────────

/** How far back each read looks, so a record that shows up late is still counted once. */
export const LEDGER_LOOKBACK_MS = 10 * 60_000;

export interface LedgerState {
  /** Balances the venue records say the account should hold now. */
  expected:  Balances;
  /** Snapshot time up to which records have been applied. */
  watermark: number;
  /** Keys of records applied within the lookback window. */
  seen:      Record<string, number>;
  /** Consecutive reads with an unexplained difference. */
  streak:    number;
  /** Explained changes since the baseline, by kind, for the soak report. */
  totals:    { fills: number; funding: number; transfers: number };
}

export function ledgerBaseline(snap: VenueSnapshot): LedgerState {
  return { expected: { ...snap.balances }, watermark: snap.time, seen: {}, streak: 0, totals: { fills: 0, funding: 0, transfers: 0 } };
}

export interface ReconcileResult {
  ledger:     LedgerState;
  /** actual − expected per token, only where it exceeds the tolerance. */
  difference: Balances;
  /** Venue records the runner cannot attribute (unknown ledger type, unknown pair). */
  unknown:    string[];
  /** True once a difference has persisted for two reads (one late record is not a mismatch). */
  mismatch:   boolean;
}

const tolerance = (x: number) => 2e-6 + 1e-9 * Math.abs(x);

/** Apply new venue records up to the snapshot time and compare with the snapshot. */
export function reconcileLedger(prev: LedgerState, snap: VenueSnapshot, events: LedgerEvent[]): ReconcileResult {
  // De-duplicate against everything seen before, then keep only what the
  // next read (from the new watermark − lookback) can return again.
  const ledger: LedgerState = { expected: { ...prev.expected }, watermark: Math.max(prev.watermark, snap.time),
    seen: { ...prev.seen }, streak: prev.streak, totals: { ...prev.totals } };
  const unknown: string[] = [];
  for (const e of events) {
    if (e.time > snap.time || ledger.seen[e.key] !== undefined) continue;
    ledger.seen[e.key] = e.time;
    if (e.kind === 'unknown') { unknown.push(e.label); continue; }
    for (const [token, x] of Object.entries(e.deltas)) ledger.expected[token] = (ledger.expected[token] ?? 0) + x;
    if (e.kind === 'fill') ledger.totals.fills++;
    else if (e.kind === 'funding') ledger.totals.funding++;
    else ledger.totals.transfers++;
  }
  for (const [key, time] of Object.entries(ledger.seen))
    if (time < ledger.watermark - LEDGER_LOOKBACK_MS) delete ledger.seen[key];
  const difference: Balances = {};
  for (const token of new Set([...Object.keys(ledger.expected), ...Object.keys(snap.balances)])) {
    const actual = snap.balances[token] ?? 0;
    const diff = actual - (ledger.expected[token] ?? 0);
    if (Math.abs(diff) > tolerance(actual)) difference[token] = diff;
  }
  const off = Object.keys(difference).length > 0 || unknown.length > 0;
  ledger.streak = off ? prev.streak + 1 : 0;
  return { ledger, difference, unknown, mismatch: unknown.length > 0 || ledger.streak >= 2 };
}

// ── Hard caps ───────────────────────────────────────────────────────────────

export interface Caps {
  /** Max |perp position| × price per coin, USDC. */
  maxPositionUsd:     number;
  /** Max total perp notional across coins, USDC. */
  maxTotalUsd:        number;
  maxOrdersPerMinute: number;
}

/**
 * Enforces the caps before anything is sent. Orders that only reduce
 * exposure are never refused for notional; every order counts toward the
 * per-minute limit. A spot buy may not make the hedge larger than the perp
 * short (the account is assumed to hold the hedge token only for positions).
 */
export class CappedExchange implements ExchangeClient {
  private sent: number[] = [];
  constructor(
    private readonly inner: ExchangeClient,
    readonly caps: Caps,
    private readonly totalNotional: () => Promise<number>,
    private readonly clock: () => number = Date.now,
  ) {}

  private refuse(error: string): OrderAck { return { ok: false, kind: 'cap', error: 'cap: ' + error }; }

  async place(req: OrderRequest): Promise<OrderAck> {
    const now = this.clock();
    this.sent = this.sent.filter(t => t > now - 60_000);
    if (this.sent.length >= this.caps.maxOrdersPerMinute) return this.refuse(`${this.caps.maxOrdersPerMinute} orders per minute`);
    const szi = await this.inner.perpSize(req.coin);
    if (req.market === 'perp') {
      if (!req.isBuy && szi <= 0) {
        const after = (Math.abs(szi) + req.sz) * req.px;
        if (after > this.caps.maxPositionUsd) return this.refuse(`position ${req.coin} would be $${after.toFixed(2)} > $${this.caps.maxPositionUsd}`);
        const total = (await this.totalNotional()) + req.sz * req.px;
        if (total > this.caps.maxTotalUsd) return this.refuse(`total notional would be $${total.toFixed(2)} > $${this.caps.maxTotalUsd}`);
      } else if (!req.isBuy && szi > 0) {
        return this.refuse('the strategy never holds a long perp');
      } else if (req.isBuy && req.sz > Math.max(0, -szi) + 1e-12) {
        return this.refuse('perp buy larger than the short it closes');
      }
    } else if (req.isBuy) {
      const balance = await this.inner.hedgeBalance(req.coin);
      if (balance + req.sz > Math.max(0, -szi) + 1e-9) return this.refuse(`spot hedge for ${req.coin} would exceed the perp short`);
    }
    this.sent.push(now);
    return this.inner.place(req);
  }

  book(coin: string, market: Market): Promise<Book | null> { return this.inner.book(coin, market); }
  cancel(coin: string, market: Market, oid: number): Promise<boolean> { return this.inner.cancel(coin, market, oid); }
  orderStatus(oid: number): Promise<OrderState> { return this.inner.orderStatus(oid); }
  perpSize(coin: string): Promise<number> { return this.inner.perpSize(coin); }
  hedgeBalance(coin: string): Promise<number> { return this.inner.hedgeBalance(coin); }
  hasSpotHedge(coin: string): Promise<boolean> { return this.inner.hasSpotHedge(coin); }
  roundHedgeSize(coin: string, sz: number): Promise<number> { return this.inner.roundHedgeSize(coin, sz); }
  roundSize(coin: string, market: Market, sz: number): Promise<number> { return this.inner.roundSize(coin, market, sz); }
  marginState(): Promise<{ accountValue: number; maintenanceMargin: number }> { return this.inner.marginState(); }
  userFills(startTime: number): Promise<VenueFill[]> {
    return this.inner.userFills ? this.inner.userFills(startTime) : Promise.reject(new Error('fills not available'));
  }
}

/** Caps from the environment. Every value is required; there are no silent defaults for real money. */
export function capsFromEnv(env: NodeJS.ProcessEnv, prefix = 'OSPREY_CAP_'): Caps {
  const read = (name: string) => {
    const raw = env[prefix + name];
    const v = Number(raw);
    if (raw === undefined || !(v > 0) || !Number.isFinite(v)) throw new Error(`Set ${prefix + name} to a positive number`);
    return v;
  };
  const caps = { maxPositionUsd: read('POSITION_USD'), maxTotalUsd: read('TOTAL_USD'), maxOrdersPerMinute: read('ORDERS_PER_MINUTE') };
  if (caps.maxPositionUsd > caps.maxTotalUsd) throw new Error(`${prefix}POSITION_USD may not exceed ${prefix}TOTAL_USD`);
  if (!Number.isInteger(caps.maxOrdersPerMinute)) throw new Error(`${prefix}ORDERS_PER_MINUTE must be an integer`);
  return caps;
}
