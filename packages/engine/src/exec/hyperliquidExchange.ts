/**
 * ExchangeClient for Hyperliquid, on top of the HL API client.
 */
import type { Signer } from 'ethers';
import {
  getHyperliquidClient, hlInfo, placeMarketOrder, placeSpotOrder, cancelOrder,
  type HyperliquidClient, type OrderResult,
} from '../api/hyperliquid';
import { roundSz } from '../api/marketMetadata';
import {
  classifyHlOrderError,
  type Book, type ExchangeClient, type Market, type OrderAck, type OrderRequest, type OrderState, type VenueFill,
} from './exchange';

interface L2Level { px: string; sz: string }
interface ClearinghouseState {
  assetPositions?: Array<{ position: { coin: string; szi: string } }>;
  marginSummary?: { accountValue: string };
  crossMaintenanceMarginUsed?: string;
}
interface SpotState { balances?: Array<{ coin: string; total: string }> }

export class HyperliquidExchange implements ExchangeClient {
  constructor(
    private readonly address: string,
    private readonly signer: Signer,
    private readonly client: HyperliquidClient = getHyperliquidClient(),
  ) {}

  private async wireCoin(coin: string, market: Market): Promise<string> {
    return market === 'perp' ? (await this.client.perpMarket(coin)).coin : (await this.client.spotMarket(coin)).pair;
  }

  async book(coin: string, market: Market): Promise<Book | null> {
    try {
      const data = await hlInfo<{ levels?: [L2Level[], L2Level[]] } | null>({ type: 'l2Book', coin: await this.wireCoin(coin, market) });
      const bid = parseFloat(data?.levels?.[0]?.[0]?.px ?? '');
      const ask = parseFloat(data?.levels?.[1]?.[0]?.px ?? '');
      return bid > 0 && ask > 0 ? { bid, ask } : null;
    } catch {
      return null;
    }
  }

  async place(req: OrderRequest): Promise<OrderAck> {
    // Post-only rounds away from the touch (never crosses); Ioc rounds toward
    // it (never less aggressive than asked).
    const passive = req.tif === 'Alo';
    const pxRound = req.isBuy === passive ? 'down' : 'up';
    const params = { coin: req.coin, isBuy: req.isBuy, sz: req.sz, px: req.px, tif: req.tif, pxRound,
      address: this.address, signer: this.signer } as const;
    const r: OrderResult = req.market === 'perp' ? await placeMarketOrder(params) : await placeSpotOrder(params);
    if (!r.success || !r.orderId) {
      const error = r.error ?? 'order returned no id';
      return { ok: false, kind: classifyHlOrderError(error), error };
    }
    return { ok: true, oid: Number(r.orderId), filledSz: r.filledSz ?? 0, avgPx: r.avgPx ?? null, resting: !!r.filledAsMaker };
  }

  async cancel(coin: string, market: Market, oid: number): Promise<boolean> {
    const name = market === 'spot' ? await this.wireCoin(coin, 'spot') : coin;
    return (await cancelOrder({ coin: name, orderId: oid, address: this.address, signer: this.signer })).success;
  }

  async orderStatus(oid: number): Promise<OrderState> {
    try {
      const d = await hlInfo<{ status: string; order?: { order: { sz: string; origSz: string }; status: string } }>(
        { type: 'orderStatus', user: this.address, oid });
      if (d.status !== 'order' || !d.order) return { status: 'unknown', origSz: 0, filledSz: 0 };
      const origSz = parseFloat(d.order.order.origSz);
      const remaining = parseFloat(d.order.order.sz);
      const s = d.order.status;
      const status: OrderState['status'] =
        s === 'open' || s === 'filled' || s === 'rejected' ? s
        : s.toLowerCase().includes('cancel') ? 'canceled'
        : 'unknown';
      return { status, origSz, filledSz: Math.max(0, origSz - remaining) };
    } catch {
      return { status: 'unknown', origSz: 0, filledSz: 0 };
    }
  }

  async perpSize(coin: string): Promise<number> {
    const d = await hlInfo<ClearinghouseState>({ type: 'clearinghouseState', user: this.address });
    const p = d.assetPositions?.find(a => a.position.coin === coin);
    return p ? parseFloat(p.position.szi) || 0 : 0;
  }

  async hedgeBalance(coin: string): Promise<number> {
    const token = (await this.client.spotMarket(coin)).base;
    const d = await hlInfo<SpotState>({ type: 'spotClearinghouseState', user: this.address });
    return parseFloat(d.balances?.find(b => b.coin === token)?.total ?? '0') || 0;
  }

  async marginState(): Promise<{ accountValue: number; maintenanceMargin: number }> {
    const d = await hlInfo<ClearinghouseState>({ type: 'clearinghouseState', user: this.address });
    return {
      accountValue:      parseFloat(d.marginSummary?.accountValue ?? '0') || 0,
      maintenanceMargin: parseFloat(d.crossMaintenanceMarginUsed ?? '0') || 0,
    };
  }

  async userFills(startTime: number): Promise<VenueFill[]> {
    const d = await hlInfo<Array<Record<string, unknown>>>({ type: 'userFillsByTime', user: this.address, startTime });
    if (!Array.isArray(d)) throw new Error('userFillsByTime: unexpected response');
    return d.map(f => ({
      oid: Number(f.oid), coin: String(f.coin), px: parseFloat(String(f.px)), sz: parseFloat(String(f.sz)),
      side: f.side === 'B' ? 'B' : 'A', fee: parseFloat(String(f.fee ?? '0')) || 0,
      feeToken: String(f.feeToken ?? 'USDC'), time: Number(f.time), crossed: !!f.crossed,
      closedPnl: parseFloat(String(f.closedPnl ?? '0')) || 0,
    }));
  }

  hasSpotHedge(coin: string): Promise<boolean> { return this.client.hasSpotHedge(coin); }
  roundHedgeSize(coin: string, sz: number): Promise<number> { return this.client.roundHedgeSize(coin, sz); }

  async roundSize(coin: string, market: Market, sz: number): Promise<number> {
    const d = market === 'perp' ? (await this.client.perpMarket(coin)).szDecimals : (await this.client.spotMarket(coin)).szDecimals;
    return roundSz(sz, d);
  }
}
