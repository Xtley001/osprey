import { createRequire } from 'node:module';
import type { DatabaseSync as Database } from 'node:sqlite';
import { DEFAULT_HARVEST_CONFIG, DEFAULT_EXEC_OPTIONS, FillRecorder, HL_REST_URL, applyCooldowns, detectRegime,
  enterPosition, exitPosition, fundingEarnedFromCumFunding, marginReductionFraction, reconcileHedge, reducePosition,
  runHarvestCycle, updateRateEma, type ExchangeClient, type ExecOptions, type HarvestConfig,
  type Position, type RegimeLabel } from '@osprey/engine';
import type { FakeVenueConfig } from '@osprey/engine/src/testing/fakeHyperliquid';
import type { Shadow, ShadowCycleInput } from '@osprey/engine/src/shadow';
import { PaperExchange, paperOptions, restore, snapshot, type MarketFrame } from './paper.js';
import { outageCapacity, outageCapacityFor } from './outage.js';
import { HEDGE_PRICE_TOLERANCE } from './verifyTestnet.js';
import { LEDGER_LOOKBACK_MS, PERP_CASH, ledgerBaseline, reconcileLedger, type Caps, type LedgerEvent,
  type LedgerState, type VenueSnapshot } from './live.js';

type EventType = 'UNHEDGED' | 'MARGIN_LOW' | 'EXIT_FAILED' | 'FUNDING_NEGATIVE' |
  'HEARTBEAT_MISSED' | 'RECONCILE_MISMATCH' | 'RECONCILED' | 'ENTRY' | 'EXIT' | 'ENTER_FAILED' |
  'MARKET_STALE' | 'MARKET_RESTORED' | 'ROTATE' | 'RECONCILE_ACKNOWLEDGED';
export type RunnerMode = 'paper' | 'testnet' | 'live';

/**
 * What a venue-backed (testnet/live) cycle needs. `exchange` is the capped,
 * fee-recording client every order goes through.
 */
export interface LiveVenue {
  account:  string;
  exchange: FillRecorder;
  caps:     Caps;
  read():   Promise<VenueSnapshot>;
  events(startTime: number, endTime: number): Promise<LedgerEvent[]>;
  options?: ExecOptions;
  /** Taker fees for the entry-cost estimate (the actual fees come from fills). */
  fees?: { perpTaker: number; spotTaker: number };
}
/** HL's minimum order value, USDC. */
const VENUE_MIN_NOTIONAL = 10;
export interface RunnerEvent { type: EventType; timestamp: number; symbol: string; message: string }
export type OnEvent = (event: RunnerEvent) => void | Promise<void>;
const HOUR = 3600000;
const LEASE_MS = 30000;
const MAX_BACKOFF_MS = 15 * 60000;
const KEEP_DELIVERED = 1000;
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

type Markets = Required<Pick<FakeVenueConfig, 'perps' | 'spotPairs' | 'spotTokens'>>;

function initialState(now: number, mode: RunnerMode = 'paper') {
  return { mode, source: HL_REST_URL, armed: false, running: false, config: { ...DEFAULT_HARVEST_CONFIG },
    startedAt: now, heartbeat: 0, missed: false, lastAudit: 0, fundingHour: Math.floor(now / HOUR),
    peak: 10000, equity: 10000, cash: { perp: 5000, spot: 5000, funding: 0, fees: 0 },
    positions: [] as Position[], recentLog: [] as RunnerEvent[],
    /** Held coins missing from the current market frame. They are frozen, not traded. */
    stale: [] as string[],
    /** Set while the watchdog cannot flatten for lack of fresh prices; reported once. */
    flattenBlocked: false,
    account: undefined as ReturnType<typeof snapshot> | undefined,
    markets: undefined as MarketFrame['markets'] | undefined,
    /** Strategy memory: survives restarts so cool-downs and the EMA are not reset. */
    strategy: emptyStrategy(),
    /** Venue-backed modes: the account this state file trades (never changes). */
    venueAccount: undefined as string | undefined,
    /** Venue-backed modes: balances explained by venue records (see live.ts). */
    ledger: undefined as LedgerState | undefined,
    /** Set by an unexplained difference. Entries stay blocked until acknowledged. */
    blocked: undefined as { reason: string; at: number } | undefined,
    stats: emptyStats(now) };
}
/** Durable counters for the soak report (the event outbox is pruned). */
function emptyStats(now: number) {
  return { since: now, cycles: 0, entries: 0, exits: 0, rotations: 0, reconciles: 0, mismatches: 0,
    maxUnexplained: 0, lastDifference: {} as Record<string, number>, unknownRecords: [] as string[],
    lastReconciledAt: 0, heartbeatsMissed: 0 };
}
function emptyStrategy() {
  return { rateEma: {} as Record<string, number>, emaAt: 0, cooldownUntil: {} as Record<string, number>,
    prevAvg: 0, regime: undefined as { label: RegimeLabel; since: number } | undefined };
}
type State = ReturnType<typeof initialState>;

// Each cycle simulates a private copy. A crash discards incomplete fills. A
// concurrent pause or watchdog write invalidates the cycle's entire result.
//
// Events are written to an outbox in the same transaction as the state they
// describe, then delivered in order, at least once, with backoff. A webhook
// outage delays alerts; it never drops them.
export class Runner {
  readonly db: Database;
  private delivering: Promise<void> | undefined;
  private deliverAgain = false;
  constructor(path: string, private readonly onEvent: OnEvent = () => {}, now = Date.now(), start = false,
    private readonly log: (event: RunnerEvent) => void = () => {}, mode: RunnerMode = 'paper',
    /** Shadow mode (L8): records each decision with fundingkit beside it. Never changes a decision. */
    private readonly shadow?: Shadow) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runner (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
        lease INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER);
      CREATE TABLE IF NOT EXISTS verifications (id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL,
        name TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL)`);
    this.db.prepare('INSERT OR IGNORE INTO runner VALUES (1, 0, ?)').run(JSON.stringify({
      ...initialState(now, mode), armed: start, running: start, config: { ...DEFAULT_HARVEST_CONFIG, enabled: start } }));
    const existing = this.read().state.mode;
    if (existing !== mode) {
      this.db.close();
      throw new Error(`State file is for ${existing} mode, not ${mode}. Use a separate OSPREY_STATE per mode.`);
    }
  }

  /** Record a verification result (verify-testnet). */
  recordVerification(network: string, name: string, ok: boolean, detail: unknown, at = Date.now()) {
    this.db.prepare('INSERT INTO verifications (network,name,ok,detail,at) VALUES (?,?,?,?,?)')
      .run(network, name, ok ? 1 : 0, JSON.stringify(detail), at);
  }
  /** Latest result per check for a network. */
  verifications(network: string): Record<string, { ok: boolean; detail: unknown; at: number }> {
    const rows = this.db.prepare(`SELECT name,ok,detail,at FROM verifications WHERE network=? AND id IN
      (SELECT max(id) FROM verifications WHERE network=? GROUP BY name)`).all(network, network);
    return Object.fromEntries(rows.map(r => [String(r.name), { ok: Number(r.ok) === 1, detail: JSON.parse(String(r.detail)), at: Number(r.at) }]));
  }
  read() {
    const row = this.db.prepare('SELECT version,state FROM runner WHERE id=1').get()!;
    const state = JSON.parse(String(row.state)) as State;
    state.stale ??= [];
    state.flattenBlocked ??= false;
    state.strategy ??= emptyStrategy();
    state.stats = { ...emptyStats(state.startedAt), ...state.stats };
    return { version: Number(row.version), state };
  }
  status() {
    const { account, markets, ...publicState } = this.read().state;
    const pending = this.db.prepare('SELECT count(*) AS n FROM events WHERE delivered_at IS NULL').get()!;
    return { ...publicState, undeliveredEvents: Number(pending.n) };
  }
  private commit(version: number, s: State, events: RunnerEvent[] = []) {
    s.recentLog = [...events].reverse().concat(s.recentLog).slice(0, 50);
    for (const e of events) {
      if (e.type === 'ENTRY') s.stats.entries++;
      else if (e.type === 'EXIT') s.stats.exits++;
      else if (e.type === 'ROTATE') s.stats.rotations++;
      else if (e.type === 'HEARTBEAT_MISSED') s.stats.heartbeatsMissed++;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('UPDATE runner SET version=version+1,state=? WHERE id=1 AND version=?')
        .run(JSON.stringify(s), version);
      if (!result.changes) { this.db.exec('ROLLBACK'); return false; }
      const insert = this.db.prepare('INSERT INTO events (event) VALUES (?)');
      for (const event of events) insert.run(JSON.stringify(event));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const event of events) this.log(event);
    if (events.length) void this.deliver().catch(() => {});
    return true;
  }

  /**
   * Delivers outbox events in id order. A failure stops the queue (order is
   * kept) and retries that event with exponential backoff. A lease stops two
   * processes sharing the state file from sending the same event at once.
   */
  deliver(now?: number): Promise<void> {
    if (this.delivering) { this.deliverAgain = true; return this.delivering; }
    this.delivering = (async () => {
      do {
        this.deliverAgain = false;
        while (await this.deliverOne(now ?? Date.now()));
      } while (this.deliverAgain);
    })().finally(() => { this.delivering = undefined; });
    return this.delivering;
  }
  private async deliverOne(now: number) {
    const row = this.db.prepare('SELECT id,event,attempts,next_at,lease FROM events WHERE delivered_at IS NULL ORDER BY id LIMIT 1').get();
    if (!row || Number(row.next_at) > now || Number(row.lease) > now) return false;
    const claimed = this.db.prepare('UPDATE events SET lease=? WHERE id=? AND lease=?')
      .run(now + LEASE_MS, row.id, row.lease);
    if (!claimed.changes) return false;
    const event = JSON.parse(String(row.event)) as RunnerEvent;
    try {
      await this.onEvent(event);
    } catch {
      const attempts = Number(row.attempts) + 1;
      this.db.prepare('UPDATE events SET attempts=?,next_at=?,lease=0 WHERE id=?')
        .run(attempts, now + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempts), row.id);
      console.error(JSON.stringify({ type: 'EVENT_DELIVERY_FAILED', event: event.type, attempts }));
      return false;
    }
    this.db.prepare('UPDATE events SET delivered_at=?,lease=0 WHERE id=?').run(now, row.id);
    this.db.prepare('DELETE FROM events WHERE delivered_at IS NOT NULL AND id <= ?').run(Number(row.id) - KEEP_DELIVERED);
    return true;
  }

  control(action: 'arm' | 'enable' | 'disable' | 'acknowledge') {
    const { state, version } = this.read();
    const events: RunnerEvent[] = [];
    if (action === 'acknowledge') {
      // The operator has inspected the difference. Re-baseline on the next
      // cycle so it is not reported again; entries may resume.
      if (!state.blocked) return this.status();
      events.push({ type: 'RECONCILE_ACKNOWLEDGED', timestamp: Date.now(), symbol: '', message: 'Acknowledged: ' + state.blocked.reason });
      state.blocked = undefined;
      state.ledger = undefined;
    } else if (action === 'arm') state.armed = true;
    else {
      if (action === 'enable' && (!state.armed || state.missed)) throw new Error('A fresh heartbeat and armed runner are required');
      state.running = action === 'enable';
      state.config.enabled = state.running;
    }
    if (!this.commit(version, state, events)) throw new Error('Concurrent state change, retry');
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

  /**
   * Fences a stale worker. With `flatten`, closes positions only at prices
   * loaded now: the worker is usually stale because market data stopped, so
   * the last saved frame is exactly the price that cannot be trusted. Without
   * fresh prices for every held coin, positions stay open and the runner
   * reports that once.
   */
  async watchdog(now: number, timeout: number, flatten: boolean, load?: () => Promise<MarketFrame>, venue?: ExchangeClient) {
    const { state, version } = this.read();
    if (now - (state.heartbeat || state.startedAt) < timeout) return;
    const events: RunnerEvent[] = [];
    if (!state.missed) events.push({ type: 'HEARTBEAT_MISSED', timestamp: now, symbol: '',
      message: 'Market cycle overdue. Entries paused.' });
    if (state.missed && (!flatten || !state.positions.length)) return;
    const wasMissed = state.missed;
    state.missed = true;
    state.armed = state.running = false;
    state.config.enabled = false;
    if (flatten && state.positions.length && state.mode !== 'paper') {
      // A real venue prices every exit from its live book: there is no stale frame to fear.
      if (!venue) {
        if (wasMissed && state.flattenBlocked) return;
        events.push({ type: 'EXIT_FAILED', timestamp: now, symbol: '', message: 'No venue client to flatten with. Positions left open.' });
        state.flattenBlocked = true;
      } else {
        state.flattenBlocked = false;
        for (const pos of [...state.positions]) await closeLive(venue, state, pos, events, now, DEFAULT_EXEC_OPTIONS);
      }
    } else if (flatten && state.positions.length) {
      let markets: MarketFrame['markets'] | undefined;
      try { markets = load ? (await load()).markets : undefined; } catch { /* reported below */ }
      const missing = markets ? heldCoins(state).filter(coin => !markets!.perps.some(p => p.name === coin)) : [];
      if (!markets || missing.length) {
        // Nothing new to record. Writing anyway would fence a recovering worker's cycle.
        if (wasMissed && state.flattenBlocked) return;
        events.push({ type: 'EXIT_FAILED', timestamp: now, symbol: missing.join(','),
          message: markets ? 'No fresh price for held coins. Positions left open.'
            : 'Fresh market data unavailable. Positions left open.' });
        state.flattenBlocked = true;
      } else {
        state.flattenBlocked = false;
        const ex = new PaperExchange(restore(markets, state.account));
        for (const pos of [...state.positions]) await close(ex, state, pos, events, now);
        recordFills(ex, state);
        state.account = snapshot(ex.venue);
        state.markets = markets;
        state.equity = equity(ex);
      }
    }
    this.commit(version, state, events);
  }

  async cycle(load: () => Promise<MarketFrame>, now = Date.now()) {
    const { version, state } = this.read();
    if (state.mode !== 'paper') throw new Error('This state file is venue-backed; use liveCycle');
    if (state.source !== HL_REST_URL) throw new Error('Market network changed. Use a separate paper state file.');
    const { markets, rates, outageMoves } = await load();
    const events: RunnerEvent[] = [];
    const emit = (type: EventType, symbol: string, message: string) => events.push({ type, symbol, message, timestamp: now });
    const pairs = new Map(rates.map(r => [r.symbol, r]));

    // A held coin missing from this frame (or whose hedge token changed) keeps
    // its last market so balances restore, but with zero funding and no trading.
    // One bad symbol must not stop management of every other position.
    const frame: Markets = { perps: [...markets.perps], spotPairs: [...markets.spotPairs ?? []],
      spotTokens: [...markets.spotTokens ?? []] };
    const stale: string[] = [];
    const held = new Set(heldCoins(state));
    for (const old of state.markets?.perps ?? []) {
      if (!held.has(old.name)) continue;
      const fresh = markets.perps.find(p => p.name === old.name);
      if (fresh && pairs.has(old.name) && fresh.hedgeToken === old.hedgeToken) continue;
      stale.push(old.name);
      frame.perps = frame.perps.filter(p => p.name !== old.name).concat({ ...old, funding: 0 });
      if (old.hedgeToken && !frame.spotTokens.some(t => t.name === old.hedgeToken)) {
        const token = state.markets!.spotTokens?.find(t => t.name === old.hedgeToken);
        const pair = state.markets!.spotPairs?.find(sp => sp.base === old.hedgeToken);
        if (token) frame.spotTokens.push(token);
        if (pair) frame.spotPairs.push(pair);
      }
    }
    for (const coin of stale) if (!state.stale.includes(coin))
      emit('MARKET_STALE', coin, 'No current market. Position frozen at last known price.');
    for (const coin of state.stale) if (!stale.includes(coin) && held.has(coin))
      emit('MARKET_RESTORED', coin, 'Market data returned. Position managed again.');
    state.stale = stale;
    const isStale = (coin: string) => stale.includes(coin);

    const venue = restore(frame, state.account);
    const ex = new PaperExchange(venue);
    // Re-applying one mark runs the venue's liquidation check at the new prices.
    const firstMarket = frame.perps[0];
    if (firstMarket) venue.setMark(firstMarket.name, firstMarket.mark);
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
      for (const coin of stale) emit('RECONCILE_MISMATCH', coin, 'Funding not settled: no current rate');
    }
    if (hour > state.fundingHour + 1) emit('RECONCILE_MISMATCH', '', 'Funding samples missing during outage');
    state.fundingHour = hour;
    const reduction = marginReductionFraction(await ex.marginState());
    if (reduction) emit('MARGIN_LOW', '', 'Reducing simulated exposure');
    for (const market of markets.perps) {
      const coin = market.name;
      if (isStale(coin)) continue;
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
      pos.spotPrice = spotMid(frame, coin) ?? pair.price;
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
    const tradable = new Set(markets.perps.map(p => p.name).filter(coin => !isStale(coin)));
    const memory = state.strategy;
    const span = state.config.exitEmaHours ?? DEFAULT_HARVEST_CONFIG.exitEmaHours ?? 6;
    for (const rate of rates) if (Number.isFinite(rate.currentRate))
      memory.rateEma[rate.symbol] = updateRateEma(memory.rateEma[rate.symbol], rate.currentRate, now - memory.emaAt, span);
    memory.emaAt = now;
    const prevAvg = memory.prevAvg;
    const detected = detectRegime(rates, memory.prevAvg, memory.regime, now);
    memory.prevAvg = detected.nextPrevAvg;
    memory.regime = { label: detected.regime.label, since: detected.since };
    memory.cooldownUntil = applyCooldowns(memory.cooldownUntil, [], state.config, now);
    const maintenanceMargin = venue.maintenanceMargin();
    const marginBuffer = margin > 0 ? 100 * (1 - maintenanceMargin / margin) : 0;
    const roundTripFees = 2 * (venue.fees.perpTaker + venue.fees.spotTaker);
    const canEnter = (coin: string) => tradable.has(coin) && Object.hasOwn(outageMoves, coin);
    const { actions } = runHarvestCycle(rates, state.positions, detected.regime,
      state.config, state.equity, state.peak, marginBuffer, roundTripFees, canEnter,
      { now, rateEma: memory.rateEma, cooldownUntil: memory.cooldownUntil });
    // Shadow (L8): a copy of what the strategy saw. Never changes what happens next.
    const shadowIn = this.shadow && shadowInput(() => ({ now, mode: state.mode, rates, positions: state.positions,
      config: state.config, regime: { prevAvg, label: detected.regime.label, trend: detected.regime.trend,
        marketAvgRate: detected.regime.marketAvgRate }, equity: state.equity, peak: state.peak, marginBuffer,
      margin: { accountValue: margin, maintenanceMargin, marginUsed: venue.marginUsed(),
        perps: [...venue.perpPositions].map(([name, p]) => ({ name, szi: p.szi, mark: venue.perp(name).mark,
          maxLeverage: venue.perp(name).maxLeverage })) },
      reduction, fees: { ...venue.fees }, roundTripFees, rateEma: memory.rateEma,
      canEnter: rates.map(r => r.symbol).filter(canEnter), cooldownUntil: memory.cooldownUntil, actions,
      outage: { moves: outageMoves, perpTaker: venue.fees.perpTaker, sizing: [],
        maxLeverage: Object.fromEntries(frame.perps.map(p => [p.name, p.maxLeverage])) } }));
    for (const action of actions) {
      if (action.type === 'SKIP') continue;
      if (action.type === 'EXIT' || action.type === 'ROTATE') {
        if (action.type === 'ROTATE' && !state.running) continue;
        const pos = state.positions.find(p => p.id === action.positionId);
        if (!pos || isStale(pos.symbol) || !await close(ex, state, pos, events, now) || action.type === 'EXIT') continue;
        if (action.type === 'ROTATE') emit('ROTATE', action.fromSymbol, 'Rotating to ' + action.toSymbol);
      }
      if (!state.running || reduction || state.positions.some(p => p.status === 'UNHEDGED')) continue;
      const coin = action.type === 'ROTATE' ? action.toSymbol : action.symbol;
      const pair = pairs.get(coin)!;
      if (!tradable.has(coin) || state.positions.some(p => p.symbol === coin) ||
        state.positions.length >= state.config.maxPositions) continue;
      const capacity = outageCapacity(venue, outageMoves, coin);
      shadowIn?.outage?.sizing.push({ coin, old: capacity, accountValue: venue.accountValue(),
        held: [...venue.perpPositions].map(([symbol, p]) => ({ coin: symbol, notional: Math.abs(p.szi) * venue.perp(symbol).mark })) });
      const notional = Math.min(state.config.capitalPerPosition / 2, capacity,
        venue.spotBalance('USDC') * state.config.marginUtilization / (1 + venue.fees.spotTaker));
      if (notional < venue.minNotional) continue;
      const firstFill = venue.fills.length;
      const result = await enterPosition(ex, { coin, sz: notional / pair.price, hedge: true }, paperOptions);
      if (result.status === 'failed') { emit('ENTER_FAILED', coin, result.reason); continue; }
      const pos = position(coin, venue.perpPositions.get(coin)?.entryPx ?? pair.price, pair.currentRate, now);
      pos.coinQty = result.spotSz;
      if (result.status === 'entered' && result.spotAvgPx) pos.spotEntryPrice = result.spotAvgPx;
      pos.spotPrice = spotMid(frame, coin) ?? pos.entryPrice;
      pos.notional = pos.entryPrice * result.perpSz;
      pos.feesPaid = venue.fills.slice(firstFill).reduce((sum, f) => sum + f.fee, 0);
      pos.status = result.status === 'entered' ? 'OPEN' : 'UNHEDGED';
      state.positions.push(pos);
      emit(result.status === 'entered' ? 'ENTRY' : 'UNHEDGED', coin, result.status);
    }
    if (shadowIn) this.shadow!.observe(shadowIn);
    state.account = snapshot(venue);
    recordFills(ex, state);
    state.markets = frame;
    state.equity = equity(ex);
    state.heartbeat = now;
    state.missed = false;
    state.flattenBlocked = false;
    if (Math.floor(now / 86400000) !== Math.floor(state.lastAudit / 86400000)) {
      const difference = Math.max(Math.abs(state.cash.perp - venue.perpUsdc),
        Math.abs(state.cash.spot - venue.spotBalance('USDC')));
      emit(difference > 0.000001 ? 'RECONCILE_MISMATCH' : 'RECONCILED', '',
        'Paper cash ledger difference ' + difference.toFixed(8) + ' USDC');
      state.lastAudit = now;
    }
    return this.commit(version, state, events);
  }

  /**
   * One cycle against a real venue (testnet or live). The venue is the source
   * of truth: positions are re-read every cycle, and every balance change
   * must be explained by a venue record (fill, funding, transfer). Anything
   * unexplained emits RECONCILE_MISMATCH and blocks entries until an operator
   * acknowledges it. Exits and hedge repair continue while blocked.
   *
   * Orders have been sent by the time this commits, so a concurrent control
   * change does not discard the result: fresh controls are merged in instead.
   */
  async liveCycle(load: () => Promise<MarketFrame>, venue: LiveVenue, now = Date.now()) {
    const start = this.read();
    const { state } = start;
    if (state.mode === 'paper') throw new Error('This state file is for paper mode');
    if (state.source !== HL_REST_URL) throw new Error('Market network changed. Use a separate state file.');
    if (state.venueAccount && state.venueAccount.toLowerCase() !== venue.account.toLowerCase())
      throw new Error(`State file trades ${state.venueAccount}, not ${venue.account}`);
    state.venueAccount = venue.account;
    const options = venue.options ?? DEFAULT_EXEC_OPTIONS;
    const fees = venue.fees ?? { perpTaker: 0.00045, spotTaker: 0.0007 };
    const ex = venue.exchange;
    const { markets, rates, outageMoves } = await load();
    const events: RunnerEvent[] = [];
    const emit = (type: EventType, symbol: string, message: string) => events.push({ type, symbol, message, timestamp: now });
    const block = (reason: string) => {
      if (!state.blocked) { state.blocked = { reason, at: now }; state.stats.mismatches++; }
      emit('RECONCILE_MISMATCH', '', reason + '. Entries blocked until acknowledged.');
    };
    const pairs = new Map(rates.map(r => [r.symbol, r]));
    const frame: Markets = { perps: markets.perps, spotPairs: markets.spotPairs ?? [], spotTokens: markets.spotTokens ?? [] };
    const price = (token: string) => token === 'USDC' || token === PERP_CASH ? 1
      : frame.spotPairs.find(sp => sp.base === token)?.mid;
    state.stats.cycles++;
    if (state.stats.cycles === 1) state.stats.since = now;

    // 1. Balances: every change since the last read must have a venue record.
    const snap = await venue.read();
    if (!state.ledger) {
      state.ledger = ledgerBaseline(snap);
      state.peak = state.equity = venueEquity(snap, price);
    } else {
      const records = await venue.events(state.ledger.watermark - LEDGER_LOOKBACK_MS, snap.time);
      const result = reconcileLedger(state.ledger, snap, records);
      state.ledger = result.ledger;
      state.stats.reconciles++;
      state.stats.lastDifference = result.difference;
      if (result.unknown.length) state.stats.unknownRecords = [...state.stats.unknownRecords, ...result.unknown].slice(-50);
      if (result.mismatch) {
        // Unpriced tokens count at 1 per unit: never report a difference as zero.
        const usd = Object.entries(result.difference).reduce((sum, [token, d]) => sum + Math.abs(d) * (price(token) ?? 1), 0);
        state.stats.maxUnexplained = Math.max(state.stats.maxUnexplained, usd);
        block(result.unknown.length ? 'Unattributed venue records: ' + result.unknown.join(', ')
          : 'Unexplained balance difference ' + JSON.stringify(result.difference));
      } else if (!Object.keys(result.difference).length) {
        state.stats.lastReconciledAt = now;
        if (Math.floor(now / 86400000) !== Math.floor(state.lastAudit / 86400000)) {
          emit('RECONCILED', '', `Venue balances explained by ${result.ledger.totals.fills} fills, ` +
            `${result.ledger.totals.funding} funding payments, ${result.ledger.totals.transfers} transfers`);
          state.lastAudit = now;
        }
      }
    }

    // 2. Positions: the venue's perps and hedge balances against local state.
    for (const coin of Object.keys(snap.perps)) {
      if (state.positions.some(p => p.symbol === coin)) continue;
      const pair = pairs.get(coin);
      block(`Venue holds a ${coin} perp the runner did not open`);
      if (snap.perps[coin].szi < 0 && pair) {
        // Adopt the short so exits and hedge repair manage it.
        const pos = position(coin, snap.perps[coin].entryPx, pair.currentRate, now);
        pos.coinQty = 0;
        state.positions.push(pos);
      }
    }
    const reduction = marginReductionFraction({ accountValue: snap.accountValue, maintenanceMargin: snap.maintenanceMargin });
    if (reduction) emit('MARGIN_LOW', '', 'Reducing exposure');
    for (const pos of [...state.positions]) {
      const coin = pos.symbol;
      const venuePerp = snap.perps[coin];
      const spot = await ex.hedgeBalance(coin);
      if (!venuePerp && !spot) {
        block(`${coin} position closed outside the runner`);
        state.positions = state.positions.filter(p => p !== pos);
        continue;
      }
      if (pos.coinQty !== undefined && Math.abs(pos.coinQty - spot) > 1e-9 * Math.max(1, spot))
        block(`${coin} hedge balance changed outside the runner (${pos.coinQty} → ${spot})`);
      if (pos.status === 'UNHEDGED') {
        await closeLive(ex, state, pos, events, now, options);
        continue;
      }
      ex.begin();
      const legs = reduction ? await reducePosition(ex, { coin, fraction: reduction }, options)
        : await reconcileHedge(ex, { coin }, options);
      pos.feesPaid += (await ex.takeFees()) ?? 0;
      if (!legs.perpSz && !legs.spotSz) {
        state.positions = state.positions.filter(p => p !== pos);
        continue;
      }
      const pair = pairs.get(coin);
      pos.coinQty = legs.spotSz;
      pos.notional = legs.perpSz * pos.entryPrice;
      if (pair) { pos.currentPrice = pair.price; pos.currentRate = pair.currentRate; }
      pos.spotPrice = spotMid(frame, coin) ?? pos.currentPrice;
      pos.hoursHeld = (now - pos.entryTime) / HOUR;
      const earned = fundingEarnedFromCumFunding(venuePerp?.cumFundingSinceOpen);
      if (Number.isFinite(earned)) pos.fundingEarned = earned;
      if (Math.abs(legs.spotSz - legs.perpSz) > 1e-10) {
        pos.status = 'UNHEDGED';
        emit('UNHEDGED', coin, 'Hedge repair incomplete');
      }
      if (pair && pair.currentRate < 0) emit('FUNDING_NEGATIVE', coin, 'Hourly funding below zero');
    }

    // 3. Strategy, on venue equity and venue margin.
    state.equity = venueEquity(snap, price);
    state.peak = Math.max(state.peak, state.equity);
    const memory = state.strategy;
    const span = state.config.exitEmaHours ?? DEFAULT_HARVEST_CONFIG.exitEmaHours ?? 6;
    for (const rate of rates) if (Number.isFinite(rate.currentRate))
      memory.rateEma[rate.symbol] = updateRateEma(memory.rateEma[rate.symbol], rate.currentRate, now - memory.emaAt, span);
    memory.emaAt = now;
    const prevAvg = memory.prevAvg;
    const detected = detectRegime(rates, memory.prevAvg, memory.regime, now);
    memory.prevAvg = detected.nextPrevAvg;
    memory.regime = { label: detected.regime.label, since: detected.since };
    memory.cooldownUntil = applyCooldowns(memory.cooldownUntil, [], state.config, now);
    // Never trade a pair whose spot does not track the perp (a mis-mapped hedge).
    const tradable = new Set(frame.perps.filter(p => {
      const mid = spotMid(frame, p.name);
      return mid !== undefined && Math.abs(mid / p.mark - 1) <= HEDGE_PRICE_TOLERANCE;
    }).map(p => p.name));
    const marginFree = snap.accountValue > 0 ? 100 * (1 - snap.maintenanceMargin / snap.accountValue) : 0;
    const roundTripFees = 2 * (fees.perpTaker + fees.spotTaker);
    const canEnter = (coin: string) => !state.blocked && tradable.has(coin) && Object.hasOwn(outageMoves, coin);
    const { actions } = runHarvestCycle(rates, state.positions, detected.regime, state.config, state.equity, state.peak,
      marginFree, roundTripFees, canEnter,
      { now, rateEma: memory.rateEma, cooldownUntil: memory.cooldownUntil });
    const maxLeverage = (c: string) => frame.perps.find(p => p.name === c)?.maxLeverage ?? 0;
    // Shadow (L8): a copy of what the strategy saw. Never changes what happens next.
    const shadowIn = this.shadow && shadowInput(() => ({ now, mode: state.mode, rates, positions: state.positions,
      config: state.config, regime: { prevAvg, label: detected.regime.label, trend: detected.regime.trend,
        marketAvgRate: detected.regime.marketAvgRate }, equity: state.equity, peak: state.peak, marginBuffer: marginFree,
      margin: { accountValue: snap.accountValue, maintenanceMargin: snap.maintenanceMargin,
        perps: Object.entries(snap.perps).map(([name, p]) => ({ name, szi: p.szi,
          mark: frame.perps.find(m => m.name === name)?.mark ?? NaN, maxLeverage: maxLeverage(name) })) },
      reduction, fees: { ...fees }, roundTripFees, rateEma: memory.rateEma,
      canEnter: rates.map(r => r.symbol).filter(canEnter), cooldownUntil: memory.cooldownUntil, actions,
      outage: { moves: outageMoves, perpTaker: fees.perpTaker, sizing: [],
        maxLeverage: Object.fromEntries(frame.perps.map(p => [p.name, p.maxLeverage])) } }));
    let totalNotional = snap.totalNotional;
    for (const action of actions) {
      if (action.type === 'SKIP') continue;
      if (action.type === 'EXIT' || action.type === 'ROTATE') {
        if (action.type === 'ROTATE' && (!state.running || state.blocked)) continue;
        const pos = state.positions.find(p => p.id === action.positionId);
        if (!pos) continue;
        const before = pos.notional;
        if (!await closeLive(ex, state, pos, events, now, options) || action.type === 'EXIT') continue;
        totalNotional = Math.max(0, totalNotional - before);
        emit('ROTATE', action.fromSymbol, 'Rotating to ' + action.toSymbol);
      }
      if (!state.running || state.blocked || reduction || state.positions.some(p => p.status === 'UNHEDGED')) continue;
      const coin = action.type === 'ROTATE' ? action.toSymbol : action.symbol;
      const pair = pairs.get(coin);
      const market = frame.perps.find(p => p.name === coin);
      if (!pair || !market || state.positions.some(p => p.symbol === coin) ||
        state.positions.length >= state.config.maxPositions) continue;
      const held = state.positions.map(p => ({ coin: p.symbol, notional: Math.abs(snap.perps[p.symbol]?.szi ?? 0) * p.currentPrice }));
      const usdc = snap.balances.USDC ?? 0;
      const capacity = outageCapacityFor(snap.accountValue, held, outageMoves, maxLeverage, coin, fees.perpTaker);
      shadowIn?.outage?.sizing.push({ coin, old: capacity, accountValue: snap.accountValue, held: structuredClone(held) });
      const notional = Math.min(state.config.capitalPerPosition / 2, venue.caps.maxPositionUsd,
        venue.caps.maxTotalUsd - totalNotional, capacity,
        usdc * state.config.marginUtilization / (1 + fees.spotTaker));
      // Leave room for rounding and price moves inside the caps.
      const sized = notional * 0.98;
      if (!(sized >= VENUE_MIN_NOTIONAL)) continue;
      ex.begin();
      const result = await enterPosition(ex, { coin, sz: sized / pair.price, hedge: true }, options);
      const feesPaid = (await ex.takeFees()) ?? 0;
      if (result.status === 'failed') { emit('ENTER_FAILED', coin, result.reason); continue; }
      const pos = position(coin, result.status === 'entered' ? result.avgPx ?? pair.price : pair.price, pair.currentRate, now);
      pos.coinQty = result.spotSz;
      if (result.status === 'entered' && result.spotAvgPx) pos.spotEntryPrice = result.spotAvgPx;
      pos.spotPrice = spotMid(frame, coin) ?? pos.entryPrice;
      pos.notional = pos.entryPrice * result.perpSz;
      pos.feesPaid = feesPaid;
      pos.status = result.status === 'entered' ? 'OPEN' : 'UNHEDGED';
      state.positions.push(pos);
      totalNotional += pos.notional;
      emit(result.status === 'entered' ? 'ENTRY' : 'UNHEDGED', coin, result.status);
    }
    if (shadowIn) this.shadow!.observe(shadowIn);
    state.heartbeat = now;
    state.missed = false;
    state.flattenBlocked = false;
    return this.commitMerged(start.version, start.state.blocked, state, events);
  }

  /** Commit a venue cycle, keeping operator controls written while it ran. */
  private commitMerged(version: number, blockedAtStart: State['blocked'], state: State, events: RunnerEvent[]) {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.commit(version, state, events)) return true;
      const fresh = this.read();
      version = fresh.version;
      state.armed = fresh.state.armed;
      state.running = fresh.state.running;
      state.config = fresh.state.config;
      // A watchdog that fired mid-cycle stays in force until the next cycle.
      if (fresh.state.missed) { state.missed = true; state.heartbeat = fresh.state.heartbeat; }
      // An acknowledgement mid-cycle clears only the block that existed at the start.
      if (blockedAtStart && !fresh.state.blocked && state.blocked?.at === blockedAtStart.at) {
        state.blocked = undefined;
        state.ledger = undefined;
      }
      state.recentLog = fresh.state.recentLog;
      state.stats.entries = fresh.state.stats.entries;
      state.stats.exits = fresh.state.stats.exits;
      state.stats.rotations = fresh.state.stats.rotations;
    }
    throw new Error('Could not commit a venue cycle after repeated concurrent changes');
  }
}

/** A deep copy of the shadow input, or undefined if building it fails: shadow mode never breaks a cycle. */
function shadowInput(build: () => ShadowCycleInput): ShadowCycleInput | undefined {
  try { return structuredClone(build()); } catch { return undefined; }
}
/** Coins with any local or paper-venue exposure. */
function heldCoins(state: State) {
  const coins = new Set(state.positions.map(p => p.symbol));
  for (const [symbol] of state.account?.perps ?? []) coins.add(symbol);
  for (const market of state.markets?.perps ?? [])
    if (state.account?.balances.some(([token, balance]) => token === market.hedgeToken && balance > 0)) coins.add(market.name);
  return [...coins];
}
function spotMid(frame: Markets, coin: string) {
  const token = frame.perps.find(p => p.name === coin)?.hedgeToken;
  return frame.spotPairs.find(sp => sp.base === token)?.mid;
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
function venueEquity(snap: VenueSnapshot, price: (token: string) => number | undefined) {
  return snap.accountValue + Object.entries(snap.balances).reduce((sum, [token, balance]) =>
    token === PERP_CASH ? sum : sum + balance * (price(token) ?? 0), 0);
}
/** Close both legs on a real venue; fees come from the venue's fills. */
async function closeLive(ex: ExchangeClient, state: State, pos: Position, events: RunnerEvent[], now: number, options: ExecOptions) {
  const recorder = ex instanceof FillRecorder ? ex : undefined;
  recorder?.begin();
  const result = await exitPosition(ex, { coin: pos.symbol, hedge: true, hedgeQty: await ex.hedgeBalance(pos.symbol) }, options);
  pos.feesPaid += (await recorder?.takeFees()) ?? 0;
  const closed = result.status === 'closed';
  if (closed) {
    state.positions = state.positions.filter(p => p !== pos);
    state.strategy.cooldownUntil = applyCooldowns(state.strategy.cooldownUntil, [pos.symbol], state.config, now);
  }
  else pos.status = 'UNHEDGED';
  events.push({ type: closed ? 'EXIT' : 'EXIT_FAILED', symbol: pos.symbol, timestamp: now,
    message: result.status === 'closed' ? 'Both legs closed' : result.reason });
  return closed;
}
async function close(ex: PaperExchange, state: State, pos: Position, events: RunnerEvent[], now: number) {
  const result = await exitPosition(ex, { coin: pos.symbol, hedge: true, hedgeQty: await ex.hedgeBalance(pos.symbol) }, paperOptions);
  const closed = result.status === 'closed';
  if (closed) {
    state.positions = state.positions.filter(p => p !== pos);
    state.strategy.cooldownUntil = applyCooldowns(state.strategy.cooldownUntil, [pos.symbol], state.config, now);
  }
  else pos.status = 'UNHEDGED';
  events.push({ type: closed ? 'EXIT' : 'EXIT_FAILED', symbol: pos.symbol, timestamp: now,
    message: result.status === 'closed' ? 'Both paper legs closed' : result.reason });
  return closed;
}
