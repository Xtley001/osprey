import { DEFAULT_EXEC_OPTIONS, classifyHlOrderError, formatPx, formatSz, roundSz,
  type ExchangeClient, type Market, type OrderRequest, type OrderAck, type OrderState,
  type FundingRate, HyperliquidClient, hlInfo, fetchFundingRates } from '@osprey/engine';
import { FakeHyperliquid, type FakeVenueConfig } from '@osprey/engine/src/testing/fakeHyperliquid';
import { outageMove } from './outage.js';

export interface MarketFrame {
  rates: FundingRate[];
  markets: FakeVenueConfig;
  outageMoves: Record<string, number>;
}

export async function marketFrame(hours = 24): Promise<MarketFrame> {
  const client = new HyperliquidClient();
  const [rates, mids] = await Promise.all([fetchFundingRates(client),
    hlInfo<Record<string, string>>({ type: 'allMids' })]);
  if (!rates.length) throw new Error('Empty funding snapshot');
  const markets: Required<Pick<FakeVenueConfig, 'perps' | 'spotPairs' | 'spotTokens'>> =
    { perps: [], spotPairs: [], spotTokens: [] };
  for (const rate of rates) {
    if (!(await client.hasSpotHedge(rate.symbol))) continue;
    const spot = await client.spotMarket(rate.symbol);
    const mid = Number(mids[spot.pair]);
    if (!(mid > 0 && Number.isFinite(mid) && rate.price > 0 && Number.isFinite(rate.price) &&
      Number.isFinite(rate.currentRate))) continue;
    if (markets.spotTokens.some(t => t.name === spot.base)) continue;
    const perp = await client.perpMarket(rate.symbol);
    markets.perps.push({ name: rate.symbol, szDecimals: perp.szDecimals, maxLeverage: perp.maxLeverage ?? 1,
      hedgeToken: spot.base, mark: rate.price, funding: rate.currentRate });
    markets.spotPairs.push({ base: spot.base, mid });
    markets.spotTokens.push({ name: spot.base, szDecimals: spot.szDecimals });
  }
  const moves: Record<string, number> = {};
  await Promise.all(markets.perps.map(async p => {
    try {
      const rise = await outageMove(p.name, hours);
      if (rise !== undefined) moves[p.name] = rise;
    } catch { /* Missing history blocks entry but existing positions can exit. */ }
  }));
  return { markets, rates, outageMoves: moves };
}

// A sampled book stays fixed within a cycle. Execute IOC at the simulated touch.
export const paperOptions = { ...DEFAULT_EXEC_OPTIONS, makerTimeoutMs: 0 };

export class PaperExchange implements ExchangeClient {
  constructor(readonly venue: FakeHyperliquid) {}

  private market(coin: string, kind: Market) {
    const perp = this.venue.perp(coin);
    if (kind === 'perp') return { asset: this.venue.perps.indexOf(perp), decimals: perp.szDecimals };
    const pair = this.venue.spotPairFor(perp.hedgeToken!);
    const token = this.venue.spotTokens.find(t => t.name === perp.hedgeToken);
    if (!pair || !token) throw new Error('No paper hedge for ' + coin);
    return { asset: 10000 + pair.index, decimals: token.szDecimals };
  }
  async book(coin: string, kind: Market) { return this.venue.bbo(this.market(coin, kind).asset); }
  async place(req: OrderRequest): Promise<OrderAck> {
    const { asset, decimals } = this.market(req.coin, req.market);
    const result = this.venue.placeOrder({ a: asset, b: req.isBuy, r: false,
      p: formatPx(req.px, decimals, req.market === 'spot', req.isBuy === (req.tif === 'Alo') ? 'down' : 'up'),
      s: formatSz(req.sz, decimals), t: { limit: { tif: req.tif } } });
    if ('error' in result) return { ok: false, kind: classifyHlOrderError(result.error), error: result.error };
    if (result.resting) return { ok: true, oid: result.resting.oid, filledSz: 0, avgPx: null, resting: true };
    return { ok: true, oid: result.filled.oid, filledSz: Number(result.filled.totalSz),
      avgPx: Number(result.filled.avgPx), resting: false };
  }
  async orderStatus(oid: number): Promise<OrderState> {
    const o = this.venue.orders.get(oid);
    return o ?? { status: 'unknown', filledSz: 0, origSz: 0 };
  }
  async cancel(coin: string, kind: Market, oid: number) {
    return this.venue.cancel(this.market(coin, kind).asset, oid) === 'success';
  }
  async perpSize(coin: string) { return this.venue.perpSzi(coin); }
  async hedgeBalance(coin: string) { return this.venue.spotBalance(this.venue.perp(coin).hedgeToken!); }
  async hasSpotHedge(coin: string) { return this.venue.perps.some(p => p.name === coin && p.hedgeToken); }
  async roundSize(coin: string, kind: Market, sz: number) { return roundSz(sz, this.market(coin, kind).decimals); }
  async roundHedgeSize(coin: string, sz: number) {
    return Math.min(await this.roundSize(coin, 'perp', sz), await this.roundSize(coin, 'spot', sz));
  }
  async marginState() {
    return { accountValue: this.venue.accountValue(), maintenanceMargin: this.venue.maintenanceMargin() };
  }
}

export function snapshot(venue: FakeHyperliquid) {
  return { perpUsdc: venue.perpUsdc, balances: [...venue.spotBalances], perps: [...venue.perpPositions] };
}
export function restore(markets: FakeVenueConfig, account?: ReturnType<typeof snapshot>) {
  const venue = new FakeHyperliquid({ ...markets, perpUsdc: account?.perpUsdc ?? 5000, spotUsdc: 5000 });
  for (const [token, balance] of account?.balances ?? []) venue.setSpotBalance(token, balance);
  for (const [symbol, pos] of account?.perps ?? []) venue.perpPositions.set(symbol, { ...pos });
  return venue;
}
