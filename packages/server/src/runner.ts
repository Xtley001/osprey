import { createRequire } from 'node:module';
import type { DatabaseSync as Database } from 'node:sqlite';
import { DEFAULT_HARVEST_CONFIG, HL_REST_URL, detectRegime, enterPosition, exitPosition, marginReductionFraction,
  reconcileHedge, reducePosition, runHarvestCycle, type HarvestConfig, type Position } from '@osprey/engine';
import { PaperExchange, paperOptions, restore, snapshot, type MarketFrame } from './paper.js';
import { outageCapacity } from './outage.js';

type EventType = 'UNHEDGED' | 'MARGIN_LOW' | 'EXIT_FAILED' | 'FUNDING_NEGATIVE' |
  'HEARTBEAT_MISSED' | 'RECONCILE_MISMATCH' | 'RECONCILED' | 'ENTRY' | 'EXIT' | 'ENTER_FAILED';
export interface RunnerEvent { type: EventType; timestamp: number; symbol: string; message: string }
export type OnEvent = (event: RunnerEvent) => void | Promise<void>;
const HOUR = 3600000;
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function initialState(now: number) {
  return { mode: 'paper' as const, source: HL_REST_URL, armed: false, running: false, config: { ...DEFAULT_HARVEST_CONFIG },
    startedAt: now, heartbeat: 0, missed: false, lastAudit: 0, fundingHour: Math.floor(now / HOUR),
    peak: 10000, equity: 10000, cash: { perp: 5000, spot: 5000, funding: 0, fees: 0 },
    positions: [] as Position[], recentLog: [] as RunnerEvent[],
    account: undefined as ReturnType<typeof snapshot> | undefined,
    markets: undefined as MarketFrame['markets'] | undefined };
}
type State = ReturnType<typeof initialState>;

// Each cycle simulates a private copy. A crash discards incomplete fills. A
// concurrent pause or watchdog write invalidates the cycle's entire result.
export class Runner {
  readonly db: Database;
  constructor(path: string, private readonly onEvent: OnEvent = () => {}, now = Date.now(), start = false) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS runner (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL)');
    this.db.prepare('INSERT OR IGNORE INTO runner VALUES (1, 0, ?)').run(JSON.stringify({
      ...initialState(now), armed: start, running: start, config: { ...DEFAULT_HARVEST_CONFIG, enabled: start } }));
  }
  read() {
    const row = this.db.prepare('SELECT version,state FROM runner WHERE id=1').get()!;
    return { version: Number(row.version), state: JSON.parse(String(row.state)) as State };
  }
  status() {
    const { account, markets, ...publicState } = this.read().state;
    return publicState;
  }
  private commit(version: number, s: State, events: RunnerEvent[] = []) {
    s.recentLog = [...events].reverse().concat(s.recentLog).slice(0, 50);
    const result = this.db.prepare('UPDATE runner SET version=version+1,state=? WHERE id=1 AND version=?')
      .run(JSON.stringify(s), version);
    if (!result.changes) return false;
    for (const event of events) void Promise.resolve().then(() => this.onEvent(event)).catch(() =>
      console.error(JSON.stringify({ type: 'EVENT_DELIVERY_FAILED', event: event.type })));
    return true;
  }
  control(action: 'arm' | 'enable' | 'disable') {
    const { state, version } = this.read();
    if (action === 'arm') state.armed = true;
    else {
      if (action === 'enable' && (!state.armed || state.missed)) throw new Error('A fresh heartbeat and armed runner are required');
      state.running = action === 'enable';
      state.config.enabled = state.running;
    }
    if (!this.commit(version, state)) throw new Error('Concurrent state change, retry');
    return this.status();
  }
  configure(patch: Partial<HarvestConfig>) {
    const { state, version } = this.read();
    for (const [key, value] of Object.entries(patch)) {
      const expected = DEFAULT_HARVEST_CONFIG[key as keyof HarvestConfig];
      if (!Object.hasOwn(DEFAULT_HARVEST_CONFIG, key) || typeof value !== typeof expected ||
        (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) ||
        (key === 'marginUtilization' && Number(value) > 1) ||
        (key === 'enabled' && value !== state.running) ||
        (key === 'hedgeMode' && value !== 'hl_spot') || (key === 'maxPositions' && !Number.isInteger(value)))
        throw new Error('Invalid configuration field ' + key);
    }
    Object.assign(state.config, patch);
    if (!this.commit(version, state)) throw new Error('Concurrent state change, retry');
    return state.config;
  }

  async watchdog(now: number, timeout: number, flatten: boolean) {
    const { state, version } = this.read();
    if (now - (state.heartbeat || state.startedAt) < timeout) return;
    const events: RunnerEvent[] = [];
    if (!state.missed) events.push({ type: 'HEARTBEAT_MISSED', timestamp: now, symbol: '',
      message: 'Market cycle overdue. Entries paused.' });
    if (state.missed && (!flatten || !state.positions.length)) return;
    state.missed = true;
    state.armed = state.running = false;
    state.config.enabled = false;
    if (flatten && state.markets) {
      const ex = new PaperExchange(restore(state.markets, state.account));
      for (const pos of [...state.positions]) await close(ex, state, pos, events, now);
      recordFills(ex, state);
      state.account = snapshot(ex.venue);
      state.equity = equity(ex);
    }
    this.commit(version, state, events);
  }

  async cycle(load: () => Promise<MarketFrame>, now = Date.now()) {
    const { version, state } = this.read();
    if (state.source !== HL_REST_URL) throw new Error('Market network changed. Use a separate paper state file.');
    const { markets, rates, outageMoves } = await load();
    const marketByCoin = new Map(markets.perps.map(p => [p.name, p]));
    const pairs = new Map(rates.map(r => [r.symbol, r]));
    for (const p of state.markets?.perps ?? []) {
      if ((state.positions.some(pos => pos.symbol === p.name) ||
          state.account?.perps.some(([symbol]) => symbol === p.name) ||
          state.account?.balances.some(([token, balance]) => token === p.hedgeToken && balance > 0)) &&
          (!marketByCoin.has(p.name) || !pairs.has(p.name) || marketByCoin.get(p.name)?.hedgeToken !== p.hedgeToken))
        throw new Error('Missing current hedge market for ' + p.name);
    }
    const venue = restore(markets, state.account);
    const ex = new PaperExchange(venue);
    const firstMarket = markets.perps[0];
    if (firstMarket) venue.setMark(firstMarket.name, firstMarket.mark);
    const events: RunnerEvent[] = [];
    const emit = (type: EventType, symbol: string, message: string) => events.push({ type, symbol, message, timestamp: now });
    const hour = Math.floor(now / HOUR);
    // Only settle an observed boundary. An outage has no historical rate samples.
    if (hour === state.fundingHour + 1) {
      const payment = [...venue.perpPositions].reduce((sum, [coin, pos]) => {
        const market = venue.perp(coin);
        return sum - pos.szi * market.mark * market.funding;
      }, 0);
      state.cash.perp += payment;
      state.cash.funding += payment;
      venue.settleFunding();
    }
    if (hour > state.fundingHour + 1) emit('RECONCILE_MISMATCH', '', 'Funding samples missing during outage');
    state.fundingHour = hour;
    const reduction = marginReductionFraction(await ex.marginState());
    if (reduction) emit('MARGIN_LOW', '', 'Reducing simulated exposure');
    for (const market of markets.perps) {
      const coin = market.name;
      const pair = pairs.get(coin)!;
      let pos = state.positions.find(p => p.symbol === coin);
      const perp = venue.perpSzi(coin);
      const spot = await ex.hedgeBalance(coin);
      if (!pos && !perp && !spot) continue;
      if (!pos || Math.abs(-perp - spot) > 1e-10 || Math.abs((pos.coinQty ?? 0) - spot) > 1e-10)
        emit('RECONCILE_MISMATCH', coin, 'Local position and paper legs differ');
      if (!pos) {
        pos = position(coin, pair.price, pair.currentRate, now);
        state.positions.push(pos);
      }
      if (pos.status === 'UNHEDGED') {
        await close(ex, state, pos, events, now);
        continue;
      }
      const legs = reduction ? await reducePosition(ex, { coin, fraction: reduction }, paperOptions)
        : await reconcileHedge(ex, { coin }, paperOptions);
      if (!legs.perpSz && !legs.spotSz) {
        state.positions = state.positions.filter(p => p !== pos);
        continue;
      }
      pos.coinQty = legs.spotSz;
      pos.notional = legs.perpSz * pos.entryPrice;
      pos.currentPrice = pair.price;
      pos.currentRate = pair.currentRate;
      pos.hoursHeld = (now - pos.entryTime) / HOUR;
      pos.fundingEarned = -(venue.perpPositions.get(coin)?.sinceOpen ?? 0);
      if (Math.abs(legs.spotSz - legs.perpSz) > 1e-10) {
        pos.status = 'UNHEDGED';
        emit('UNHEDGED', coin, 'Hedge repair incomplete');
      }
      if (pair.currentRate < 0) emit('FUNDING_NEGATIVE', coin, 'Hourly funding below zero');
    }
    state.equity = equity(ex);
    state.peak = Math.max(state.peak, state.equity);
    const margin = venue.accountValue();
    const { actions } = runHarvestCycle(rates, state.positions, detectRegime(rates).regime,
      state.config, state.equity, state.peak, margin > 0 ? 100 * (1 - venue.marginUsed() / margin) : 0,
      2 * (venue.fees.perpTaker + venue.fees.spotTaker), coin => marketByCoin.has(coin) && Object.hasOwn(outageMoves, coin));
    for (const action of actions) {
      if (action.type === 'SKIP') continue;
      if (action.type === 'EXIT' || action.type === 'ROTATE') {
        if (action.type === 'ROTATE' && !state.running) continue;
        const pos = state.positions.find(p => p.id === action.positionId);
        if (!pos || !await close(ex, state, pos, events, now) || action.type === 'EXIT') continue;
      }
      if (!state.running || reduction || state.positions.some(p => p.status === 'UNHEDGED')) continue;
      const coin = action.type === 'ROTATE' ? action.toSymbol : action.symbol;
      const pair = pairs.get(coin)!;
      if (state.positions.some(p => p.symbol === coin) || state.positions.length >= state.config.maxPositions) continue;
      const notional = Math.min(state.config.capitalPerPosition / 2,
        outageCapacity(venue, outageMoves, coin),
        venue.spotBalance('USDC') * state.config.marginUtilization / (1 + venue.fees.spotTaker));
      if (notional < venue.minNotional) continue;
      const firstFill = venue.fills.length;
      const result = await enterPosition(ex, { coin, sz: notional / pair.price, hedge: true }, paperOptions);
      if (result.status === 'failed') { emit('ENTER_FAILED', coin, result.reason); continue; }
      const pos = position(coin, venue.perpPositions.get(coin)?.entryPx ?? pair.price, pair.currentRate, now);
      pos.coinQty = result.spotSz;
      pos.notional = pos.entryPrice * result.perpSz;
      pos.feesPaid = venue.fills.slice(firstFill).reduce((sum, f) => sum + f.fee, 0);
      pos.status = result.status === 'entered' ? 'OPEN' : 'UNHEDGED';
      state.positions.push(pos);
      emit(result.status === 'entered' ? 'ENTRY' : 'UNHEDGED', coin, result.status);
    }
    state.account = snapshot(venue);
    recordFills(ex, state);
    state.markets = markets;
    state.equity = equity(ex);
    state.heartbeat = now;
    state.missed = false;
    if (Math.floor(now / 86400000) !== Math.floor(state.lastAudit / 86400000)) {
      const difference = Math.max(Math.abs(state.cash.perp - venue.perpUsdc),
        Math.abs(state.cash.spot - venue.spotBalance('USDC')));
      emit(difference > 0.000001 ? 'RECONCILE_MISMATCH' : 'RECONCILED', '',
        'Paper cash ledger difference ' + difference.toFixed(8) + ' USDC');
      state.lastAudit = now;
    }
    return this.commit(version, state, events);
  }
}

function position(symbol: string, price: number, rate: number, now: number): Position {
  return { id: symbol + '-' + now, symbol, entryTime: now, entryPrice: price, entryRate: rate,
    notional: 0, fundingEarned: 0, feesPaid: 0, currentPrice: price, currentRate: rate, hedgeDrift: 0, hoursHeld: 0 };
}
function equity(ex: PaperExchange) {
  const v = ex.venue;
  return v.accountValue() + v.spotBalance('USDC') + v.spotPairs.reduce((sum, sp) => sum + sp.mid * v.spotBalance(sp.base), 0);
}
function recordFills(ex: PaperExchange, state: State) {
  for (const fill of ex.venue.fills) {
    state.cash.fees += fill.fee;
    if (fill.isSpot) state.cash.spot += (fill.side === 'B' ? -1 : 1) * fill.px * fill.sz - fill.fee;
    else state.cash.perp += fill.closedPnl - fill.fee;
  }
  for (const liquidation of ex.venue.liquidations) {
    // The fake venue realizes all open perp P&L into cash on liquidation.
    state.cash.perp += liquidation.realizedPnl;
  }
}
async function close(ex: PaperExchange, state: State, pos: Position, events: RunnerEvent[], now: number) {
  const result = await exitPosition(ex, { coin: pos.symbol, hedge: true, hedgeQty: await ex.hedgeBalance(pos.symbol) }, paperOptions);
  const closed = result.status === 'closed';
  if (closed) state.positions = state.positions.filter(p => p !== pos);
  else pos.status = 'UNHEDGED';
  events.push({ type: closed ? 'EXIT' : 'EXIT_FAILED', symbol: pos.symbol, timestamp: now,
    message: result.status === 'closed' ? 'Both paper legs closed' : result.reason });
  return closed;
}
