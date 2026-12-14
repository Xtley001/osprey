/* tslint:disable */
/* eslint-disable */

export class FundingTerms {
    free(): void;
    [Symbol.dispose](): void;
    constructor(interval: any, interest: number, floor: number, cap: number, multiplier?: number | null, damper?: number | null);
}

export class FundingVenue {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    fundingRate(premium: number, terms: FundingTerms): Rate;
    predictNext(samples: Float64Array | number[], start_ms: number, now_ms: number, terms: FundingTerms): Rate;
}

export class HyperliquidMargin {
    free(): void;
    [Symbol.dispose](): void;
    liquidationDistance(mark: number, qty: number, equity: number): number | undefined;
    liquidationPrice(mark: number, qty: number, equity: number): number | undefined;
    maintenance(notional: number): number;
    constructor(lower_bounds: Float64Array | number[], max_leverages: Float64Array | number[]);
    requiredPerpEquity(mark: number, qty: number, shock: number, buffer: number): number;
    transfer(required: number, equity: number, spot_cash: number, withdrawable: number): number;
}

/**
 * A funding rate: decimal fraction per interval (`new Rate(0.0001, "1h")` = 0.01% per hour).
 */
export class Rate {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `interval` is a string like `"8h"` or a whole number of milliseconds.
     */
    constructor(value: number, interval_: any);
    /**
     * The interval the rate applies to, in milliseconds.
     */
    readonly intervalMs: number;
    /**
     * The interval as a short string, e.g. "8h".
     */
    readonly interval: string;
    /**
     * Decimal rate per `intervalMs`.
     */
    readonly value: number;
}

/**
 * Annual rate of `rate` as a decimal: "simple" (APR) or "compound" (APY), 365-day year.
 */
export function annualize(rate: Rate, method: string): number;

/**
 * Realized annual rate of consecutive rates (`Rate` or `{ value, interval }`).
 */
export function annualizeHistory(rates: any, method: string): number;

export function backtestJson(input: string): string;

/**
 * Hours until funding at `rate` pays back `cost` (decimal of notional); null if never.
 */
export function breakevenHours(rate: Rate, cost: number): any;

/**
 * The per-`interval` Rate whose annual rate is `annual`.
 */
export function deannualize(annual: number, method: string, interval_: any): Rate;

export function drawdown(equity: Float64Array | number[]): number;

export function ema(history: any, span: number): Rate;

/**
 * Carry of holding `notional` for `hold` at `rate`, paying `cost` once.
 * Returns `{ gross, fees, net, apr }`.
 */
export function netCarry(rate: Rate, hold: any, cost: number, notional: number): any;

/**
 * Turn a quoted number into a Rate: `normalize(0.01, "percent", "1h")` is `Rate(0.0001, "1h")`.
 */
export function normalize(value: number, unit: string, interval_: any): Rate;

export function persistence(history: any, threshold: Rate): number;

/**
 * P&L attribution, equity curves and metrics: `name` is `attribute`,
 * `attribute_ledger`, `equity_curve` or `metrics`; JSON in, JSON out.
 */
export function pnlJson(name: string, input: string): string;

export function regime(current: Rate, previous: Rate): string[];

/**
 * Cost of opening and closing every leg (`{ maker, taker }` in bps) once, as a
 * decimal of one leg's notional.
 */
export function roundTripCost(legs: any, maker_fraction: number): number;

export function sharpe(history: any): number | undefined;

/**
 * Funding earned short `shortLeg` and long `longLeg`, per the shorter interval.
 */
export function spread(short_leg: Rate, long_leg: Rate): Rate;

/**
 * Express `rate` per a different interval by linear scaling: 0.0001 per 1h → 0.0008 per 8h.
 */
export function toInterval(rate: Rate, interval_: any): Rate;

export class venues {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    static readonly binance: FundingVenue;
    static readonly bybit: FundingVenue;
    static readonly dydx: FundingVenue;
    static readonly hyperliquid: FundingVenue;
    static readonly okx: FundingVenue;
}

/**
 * Fill `qty` against one side of a book: `levels` is `[[price, size], ...]`, best first.
 * Returns `{ avgPrice, worstPrice, slippage }`.
 */
export function walkBook(levels: any, side: string, qty: number): any;
