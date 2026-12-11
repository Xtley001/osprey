/**
 * The exchange surface the executor needs. Hyperliquid implements it today;
 * other venues (and the fundingkit `legkit` extraction) implement the same.
 */

export type Market = 'perp' | 'spot';
export type Tif = 'Alo' | 'Ioc' | 'Gtc';

/**
 * Why an order was refused. Callers branch on this, never on message text.
 *   wouldCross  post-only order would have taken liquidity
 *   noMatch     Ioc found nothing to match within its limit
 *   tick / lot  price or size not on the venue's grid
 *   minNotional below the venue's minimum order value
 *   margin      not enough perp margin
 *   balance     not enough spot balance
 *   nonce       nonce reused or out of window
 *   network     timeout / HTTP / transport failure: the order MAY have landed
 *   cap         refused locally by a risk cap (never sent)
 */
export type OrderErrorKind =
  | 'wouldCross' | 'noMatch' | 'tick' | 'lot' | 'minNotional'
  | 'margin' | 'balance' | 'nonce' | 'network' | 'cap' | 'other';

export interface OrderRequest {
  coin:    string;   // perp symbol; for market 'spot', the perp whose hedge is traded
  market:  Market;
  isBuy:   boolean;
  sz:      number;
  px:      number;
  tif:     Tif;
}

export type OrderAck =
  | { ok: true;  oid: number; filledSz: number; avgPx: number | null; resting: boolean }
  | { ok: false; kind: OrderErrorKind; error: string };

export interface OrderState {
  status:   'open' | 'filled' | 'canceled' | 'rejected' | 'unknown';
  origSz:   number;
  filledSz: number;
}

export interface Book { bid: number; ask: number }

/** One fill as the venue reports it (HL userFills / userFillsByTime). */
export interface VenueFill {
  oid:      number;
  coin:     string;
  px:       number;
  sz:       number;
  side:     'B' | 'A';
  /** Fee in feeToken units. */
  fee:      number;
  feeToken: string;
  time:     number;
  crossed:  boolean;
  closedPnl: number;
}

export interface ExchangeClient {
  book(coin: string, market: Market): Promise<Book | null>;
  place(req: OrderRequest): Promise<OrderAck>;
  cancel(coin: string, market: Market, oid: number): Promise<boolean>;
  orderStatus(oid: number): Promise<OrderState>;
  /** Signed perp size (negative = short). 0 when flat. */
  perpSize(coin: string): Promise<number>;
  /** Spot balance of the perp's hedge token (ETH → UETH). 0 when none. */
  hedgeBalance(coin: string): Promise<number>;
  hasSpotHedge(coin: string): Promise<boolean>;
  /** Round DOWN to a quantity valid on both legs. */
  roundHedgeSize(coin: string, sz: number): Promise<number>;
  /** Round DOWN to the lot of one market. */
  roundSize(coin: string, market: Market, sz: number): Promise<number>;
  /** Perp account value and the maintenance margin it must stay above. */
  marginState(): Promise<{ accountValue: number; maintenanceMargin: number }>;
  /** Fills since startTime (ms), if the venue reports them. Used for actual fees. */
  userFills?(startTime: number): Promise<VenueFill[]>;
}

/** Map Hyperliquid's documented error texts to a kind. Keep all text matching here. */
export function classifyHlOrderError(error: string): OrderErrorKind {
  const e = error.toLowerCase();
  if (e.includes('post only order would have immediately matched')) return 'wouldCross';
  if (e.includes('could not immediately match')) return 'noMatch';
  if (e.includes('tick size')) return 'tick';
  if (e.includes('invalid size')) return 'lot';
  if (e.includes('minimum value')) return 'minNotional';
  if (e.includes('insufficient margin')) return 'margin';
  if (e.includes('insufficient spot balance') || e.includes('insufficient balance')) return 'balance';
  if (e.includes('nonce')) return 'nonce';
  if (/^http \d+|abort|timeout|network|fetch failed/.test(e)) return 'network';
  return 'other';
}
