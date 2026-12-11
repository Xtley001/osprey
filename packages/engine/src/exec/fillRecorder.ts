/**
 * Actual fees from the venue's fill records, instead of an assumed maker or
 * taker rate. FillRecorder wraps an ExchangeClient, remembers the oid of every
 * order it places, and sums the fees the venue reports for those oids.
 */
import type { Book, ExchangeClient, Market, OrderAck, OrderRequest, OrderState, VenueFill } from './exchange';

/** A fill's fee in USDC. HL charges spot buys in the received token: convert at the fill price. */
export function feeUsd(f: VenueFill): number {
  return !f.feeToken || f.feeToken === 'USDC' ? f.fee : f.fee * f.px;
}

/** Venue clock skew allowance when asking for fills since a local time. */
const SKEW_MS = 60_000;

export class FillRecorder implements ExchangeClient {
  private oids = new Set<number>();
  private since: number;
  constructor(readonly inner: ExchangeClient, private readonly clock: () => number = Date.now) {
    this.since = clock();
  }

  /** Start a new measurement: forget recorded orders. */
  begin(): void {
    this.oids = new Set();          // a new set: takeFees still holds the old one
    this.since = this.clock();
  }

  /**
   * Fees (USDC) of the fills of every order placed since begin(), then
   * begin() again. null when the venue cannot report fills, so the caller
   * knows it is falling back to an estimate.
   */
  async takeFees(): Promise<number | null> {
    const oids = this.oids;
    const since = this.since;
    this.begin();
    if (oids.size === 0) return 0;
    if (!this.inner.userFills) return null;
    try {
      const fills = await this.inner.userFills(since - SKEW_MS);
      return fills.filter(f => oids.has(f.oid)).reduce((sum, f) => sum + feeUsd(f), 0);
    } catch {
      return null;
    }
  }

  async place(req: OrderRequest): Promise<OrderAck> {
    const ack = await this.inner.place(req);
    if (ack.ok) this.oids.add(ack.oid);
    return ack;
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
