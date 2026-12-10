import { fetchCandles, type Candle } from '@osprey/engine';
import type { FakeHyperliquid } from '@osprey/engine/src/testing/fakeHyperliquid';

const HOUR = 3600000;
const DAY = 24 * HOUR;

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

export type RiseFetcher = (coin: string, hours: number, day: number) => Promise<number | undefined>;

/** Worst outage-window rise over the 30 complete UTC days before `day`. */
export const fetchOutageRise: RiseFetcher = async (coin, hours, day) => {
  const end = day * DAY;
  const candles = await fetchCandles(coin, undefined, end - 30 * DAY, end - 1);
  if (!candles.length || candles.at(-1)!.timestamp !== end - HOUR) return;
  return worstRise(candles, hours);
};

/**
 * Outage moves are read from cache and never block a market cycle. Missing or
 * expired coins refresh in the background with bounded concurrency. A coin
 * that fails, or has too little history, is retried only after a backoff, so a
 * new listing cannot trigger a candle request on every 30-second poll.
 * Yesterday's value stays usable while today's refresh runs, so the UTC day
 * roll does not pause entries.
 */
export class OutageCache {
  private readonly saved = new Map<string, { day: number; rise: number }>();
  private readonly retryAt = new Map<string, number>();
  private running: Promise<void> | undefined;

  constructor(readonly hours: number, private readonly fetchRise: RiseFetcher = fetchOutageRise,
    private readonly concurrency = 4, private readonly backoffMs = HOUR) {}

  moves(coins: string[], now = Date.now()): Record<string, number> {
    const day = Math.floor(now / DAY);
    const out: Record<string, number> = {};
    const due: string[] = [];
    for (const coin of coins) {
      const saved = this.saved.get(coin);
      if (saved && saved.day >= day - 1) out[coin] = saved.rise;
      if (saved?.day !== day && (this.retryAt.get(coin) ?? 0) <= now) due.push(coin);
    }
    if (due.length && !this.running)
      this.running = this.refresh(due, day, now).finally(() => { this.running = undefined; });
    return out;
  }

  /** Resolves when the in-flight background refresh, if any, has finished. */
  settled() { return this.running ?? Promise.resolve(); }

  private async refresh(coins: string[], day: number, now: number) {
    const queue = [...coins];
    const worker = async () => {
      for (let coin = queue.shift(); coin !== undefined; coin = queue.shift()) {
        try {
          const rise = await this.fetchRise(coin, this.hours, day);
          if (rise === undefined) throw new Error('Insufficient history');
          this.saved.set(coin, { day, rise });
          this.retryAt.delete(coin);
        } catch {
          this.retryAt.set(coin, now + this.backoffMs);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));
  }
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
