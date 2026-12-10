import { fetchCandles, type Candle } from '@osprey/engine';
import type { FakeHyperliquid } from '@osprey/engine/src/testing/fakeHyperliquid';

const HOUR = 3600000;
const history = new Map<string, { day: number; rise: number }>();

// Conservative high/low range over overlapping outage windows. Include
// intrabar excursions since a close-to-close return can miss liquidation.
export function worstRise(candles: Candle[], hours: number): number | undefined {
  if (candles.length < 2 * hours) return;
  let worst = 0;
  for (let end = 0; end < candles.length; end++) {
    const bar = candles[end];
    if (!(bar.low > 0 && Number.isFinite(bar.high) && bar.high >= bar.low) ||
      (end && bar.timestamp - candles[end - 1].timestamp !== HOUR)) return;
    let low = bar.low;
    for (let i = Math.max(0, end - hours); i < end; i++) low = Math.min(low, candles[i].low);
    worst = Math.max(worst, bar.high / low - 1);
  }
  return worst;
}

export async function outageMove(coin: string, hours: number) {
  const day = Math.floor(Date.now() / (24 * HOUR));
  const key = coin + '/' + hours;
  const saved = history.get(key);
  if (saved?.day === day) return saved.rise;
  const end = day * 24 * HOUR;
  const candles = await fetchCandles(coin, undefined, end - 30 * 24 * HOUR, end - 1);
  if (!candles.length || candles.at(-1)!.timestamp !== end - HOUR) return;
  const rise = worstRise(candles, hours);
  if (rise !== undefined) history.set(key, { day, rise });
  return rise;
}

export function outageCapacity(venue: FakeHyperliquid, moves: Record<string, number>, coin: string) {
  let available = venue.accountValue();
  function cost(symbol: string) {
    const rise = moves[symbol];
    if (!(rise >= 0 && Number.isFinite(rise))) return Infinity;
    return rise + (1 + rise) / (2 * venue.perp(symbol).maxLeverage);
  }
  for (const [symbol, pos] of venue.perpPositions)
    available -= Math.abs(pos.szi) * venue.perp(symbol).mark * cost(symbol);
  return Math.max(0, available) / (cost(coin) + venue.fees.perpTaker + 0.001);
}
