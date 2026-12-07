/**
 * Tests for the FakeHyperliquid harness itself. If these fail, no scenario
 * test built on the harness can be trusted.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  FakeHyperliquid, isValidHlPrice, isValidHlSize,
  standardVenue, checkInvariants,
} from '../src/testing';

let nonce = 1;
async function post(v: FakeHyperliquid, path: 'info' | 'exchange', body: unknown) {
  const res = await v.fetch(`https://fake/${path}`, { method: 'POST', body: JSON.stringify(body) });
  return { ok: res.ok, status: res.status, body: await res.json() as any };
}
function order(a: number, b: boolean, p: string, s: string, tif: 'Alo' | 'Ioc' | 'Gtc') {
  return { action: { type: 'order', orders: [{ a, b, p, s, r: false, t: { limit: { tif } } }], grouping: 'na' }, nonce: nonce++, signature: {} };
}
async function place(v: FakeHyperliquid, a: number, b: boolean, p: string, s: string, tif: 'Alo' | 'Ioc' | 'Gtc') {
  const r = await post(v, 'exchange', order(a, b, p, s, tif));
  return r.body.response?.data?.statuses?.[0];
}

// asset ids in standardVenue: perps BTC=0 ETH=1 PURR=2 NVDA=3; spot PURR/USDC=10000, @1(UBTC)=10001, @2(UETH)=10002
const BTC = 0, ETH = 1, PURR = 2, SPOT_PURR = 10000, SPOT_UETH = 10002;

describe('HL tick and lot rules', () => {
  it('accepts ≤5 significant figures within decimal limit', () => {
    expect(isValidHlPrice('3000.5', 4, false)).toBe(true);     // 5 sig, 1 dec ≤ 2
    expect(isValidHlPrice('0.0012345', 0, true)).toBe(true);   // 5 sig, 7 dec ≤ 8
  });
  it('rejects 6 significant figures', () => {
    expect(isValidHlPrice('3000.55', 4, false)).toBe(false);
    expect(isValidHlPrice('1.25125', 0, true)).toBe(false);
  });
  it('rejects too many decimals for szDecimals', () => {
    expect(isValidHlPrice('1.234', 4, false)).toBe(false);     // max 2 decimals for perp szDecimals 4
  });
  it('always accepts integers', () => {
    expect(isValidHlPrice('123456789', 5, false)).toBe(true);
  });
  it('size decimals bounded by szDecimals', () => {
    expect(isValidHlSize('0.12345', 5)).toBe(true);
    expect(isValidHlSize('0.123456', 5)).toBe(false);
    expect(isValidHlSize('1.5', 0)).toBe(false);
    expect(isValidHlSize('0', 2)).toBe(false);
  });
});

describe('metadata', () => {
  it('names spot pairs "@index" except legacy PURR/USDC', async () => {
    const v = standardVenue();
    const { body } = await post(v, 'info', { type: 'spotMeta' });
    expect(body.universe.map((u: any) => u.name)).toEqual(['PURR/USDC', '@1', '@2']);
    expect(body.tokens.map((t: any) => t.name)).toEqual(['USDC', 'PURR', 'UBTC', 'UETH']);
  });
  it('metaAndAssetCtxs mirrors perps', async () => {
    const v = standardVenue();
    const { body } = await post(v, 'info', { type: 'metaAndAssetCtxs' });
    expect(body[0].universe[1]).toEqual({ name: 'ETH', szDecimals: 4, maxLeverage: 25 });
    expect(body[1][1].markPx).toBe('3000');
  });
});

describe('order semantics', () => {
  let v: FakeHyperliquid;
  beforeEach(() => { v = standardVenue(); });

  it('Alo that would cross is rejected with HL BadAloPx wording', async () => {
    const st = await place(v, ETH, false, '2998.5', '1', 'Alo');  // sell below bid
    expect(st.error).toMatch(/^Post only order would have immediately matched, bbo was/);
    expect(v.perpSzi('ETH')).toBe(0);
  });

  it('Alo that does not cross rests, then fills as maker when market trades through', async () => {
    const st = await place(v, ETH, false, '3001', '1', 'Alo');    // sell above ask (3000.3)
    expect(st.resting.oid).toBeGreaterThan(0);
    expect(v.perpSzi('ETH')).toBe(0);
    v.setMark('ETH', 3002);                                        // bid now 3001.7 ≥ 3001
    expect(v.perpSzi('ETH')).toBe(-1);
    expect(v.fills.at(-1)!.crossed).toBe(false);
    const os = await post(v, 'info', { type: 'orderStatus', user: '0x', oid: st.resting.oid });
    expect(os.body.order.status).toBe('filled');
  });

  it('Ioc that cannot match is cancelled', async () => {
    const st = await place(v, ETH, true, '2999', '1', 'Ioc');     // buy below ask
    expect(st.error).toMatch(/could not immediately match/);
  });

  it('Ioc that crosses fills at the touch and charges taker fee', async () => {
    const before = v.perpUsdc;
    const st = await place(v, ETH, false, '2990', '1', 'Ioc');
    expect(st.filled.totalSz).toBe('1');
    expect(parseFloat(st.filled.avgPx)).toBeCloseTo(2999.7, 6);   // bid
    expect(v.perpSzi('ETH')).toBe(-1);
    expect(before - v.perpUsdc).toBeCloseTo(2999.7 * 0.00045, 9);
  });

  it('Ioc partial fill when depth is limited', async () => {
    v.perp('ETH').depth = 0.4;
    const st = await place(v, ETH, false, '2990', '1', 'Ioc');
    expect(st.filled.totalSz).toBe('0.4');
    expect(v.perpSzi('ETH')).toBe(-0.4);
  });

  it('rejects invalid tick, invalid size and sub-$10 orders', async () => {
    expect((await place(v, ETH, true, '3000.55', '1', 'Ioc')).error).toMatch(/tick size/);
    expect((await place(v, ETH, true, '3001', '0.00001', 'Ioc')).error).toMatch(/invalid size/);
    expect((await place(v, PURR, true, '2', '4', 'Ioc')).error).toMatch(/minimum value of \$10/);
  });

  it('rejects perp orders beyond available margin', async () => {
    // 5,000 USDC at 20x → 100k notional max. 2 BTC ≈ 200k.
    const st = await place(v, BTC, false, '99000', '2', 'Ioc');
    expect(st.error).toMatch(/Insufficient margin/);
  });

  it('spot buy needs USDC, spot sell needs inventory', async () => {
    expect((await place(v, SPOT_UETH, true, '3100', '1', 'Ioc')).filled).toBeDefined();
    expect(v.spotBalance('UETH')).toBe(1);
    expect((await place(v, SPOT_UETH, false, '2900', '2', 'Ioc')).error).toMatch(/Insufficient spot balance/);
    expect((await place(v, SPOT_PURR, true, '1.1', '100000', 'Ioc')).error).toMatch(/Insufficient spot balance/);
  });

  it('realizes PnL when a short is bought back', async () => {
    await place(v, ETH, false, '2990', '1', 'Ioc');               // short @ 2999.7
    v.setMark('ETH', 2900);
    const st = await place(v, ETH, true, '3000', '1', 'Ioc');     // buy @ 2900.29
    expect(st.filled).toBeDefined();
    expect(v.perpSzi('ETH')).toBe(0);
    expect(v.fills.at(-1)!.closedPnl).toBeCloseTo(2999.7 - 2900.29, 6);
  });

  it('cancel removes a resting order; second cancel errors', async () => {
    const st = await place(v, ETH, false, '3010', '1', 'Gtc');
    const c1 = await post(v, 'exchange', { action: { type: 'cancel', cancels: [{ a: ETH, o: st.resting.oid }] }, nonce: nonce++ });
    expect(c1.body.response.data.statuses[0]).toBe('success');
    const c2 = await post(v, 'exchange', { action: { type: 'cancel', cancels: [{ a: ETH, o: st.resting.oid }] }, nonce: nonce++ });
    expect(c2.body.response.data.statuses[0].error).toBeDefined();
  });
});

describe('nonces and faults', () => {
  it('rejects a duplicate nonce', async () => {
    const v = standardVenue();
    const body = order(ETH, false, '2990', '0.1', 'Ioc');
    expect((await post(v, 'exchange', body)).body.status).toBe('ok');
    expect((await post(v, 'exchange', body)).body.status).toBe('err');
  });

  it('injects timeouts, HTTP errors and order errors once each', async () => {
    const v = standardVenue();
    v.injectFault({ endpoint: 'info', type: 'clearinghouseState' }, { kind: 'timeout' });
    await expect(post(v, 'info', { type: 'clearinghouseState', user: '0x' })).rejects.toThrow(/aborted/);
    expect((await post(v, 'info', { type: 'clearinghouseState', user: '0x' })).ok).toBe(true);

    v.injectFault({ endpoint: 'info' }, { kind: 'http', status: 502 });
    expect((await post(v, 'info', { type: 'spotMeta' })).status).toBe(502);

    v.injectFault({ type: 'order' }, { kind: 'orderError', error: 'boom' });
    expect((await place(v, ETH, false, '2990', '0.1', 'Ioc')).error).toBe('boom');
    expect((await place(v, ETH, false, '2990', '0.1', 'Ioc')).filled).toBeDefined();
  });
});

describe('funding and liquidation', () => {
  it('a short receives funding when the rate is positive', () => {
    const v = standardVenue();
    v.seedPerpPosition('ETH', -1, 3000);
    const before = v.perpUsdc;
    v.settleFunding();                                             // rate 0.0002 × 3000
    expect(v.perpUsdc - before).toBeCloseTo(0.6, 9);
  });

  it('reports cumFunding with the configured sign convention', async () => {
    const paid = standardVenue();
    paid.seedPerpPosition('ETH', -1, 3000); paid.settleFunding();
    const p = (await post(paid, 'info', { type: 'clearinghouseState', user: '0x' })).body;
    expect(parseFloat(p.assetPositions[0].position.cumFunding.sinceOpen)).toBeCloseTo(-0.6, 9);

    const recv = standardVenue({ cumFundingPositiveMeans: 'received' });
    recv.seedPerpPosition('ETH', -1, 3000); recv.settleFunding();
    const r = (await post(recv, 'info', { type: 'clearinghouseState', user: '0x' })).body;
    expect(parseFloat(r.assetPositions[0].position.cumFunding.sinceOpen)).toBeCloseTo(0.6, 9);
  });

  it('liquidates a short when a pump wipes margin', () => {
    const v = standardVenue({ perpUsdc: 200 });
    v.seedPerpPosition('ETH', -1, 3000);                           // 3000 notional on 200 USDC
    v.setMark('ETH', 3150);                                        // −150 uPnL → AV 50 < MM 63
    expect(v.liquidations).toHaveLength(1);
    expect(v.perpSzi('ETH')).toBe(0);
  });
});

describe('invariant checker', () => {
  it('clean hedged book has no violations', () => {
    const v = standardVenue();
    v.seedPerpPosition('ETH', -1, 3000); v.setSpotBalance('UETH', 1);
    expect(checkInvariants(v, { localSymbols: ['ETH'] })).toEqual([]);
  });
  it('flags mismatch, orphan spot, unhedged short, long, and state drift', () => {
    const v = standardVenue();
    v.seedPerpPosition('ETH', -1, 3000); v.setSpotBalance('UETH', 0.5);
    v.setSpotBalance('PURR', 100);
    v.seedPerpPosition('NVDA', -1, 180);
    v.seedPerpPosition('BTC', 0.01, 100000);
    const codes = checkInvariants(v, { localSymbols: ['ETH', 'SOL'] }).map(x => `${x.code}:${x.coin}`);
    expect(codes).toEqual(expect.arrayContaining([
      'HEDGE_MISMATCH:ETH', 'ORPHAN_SPOT:PURR', 'UNHEDGED_SHORT:NVDA', 'UNEXPECTED_LONG:BTC',
      'STATE_MISMATCH:SOL', 'STATE_MISMATCH:NVDA',
    ]));
  });
});
