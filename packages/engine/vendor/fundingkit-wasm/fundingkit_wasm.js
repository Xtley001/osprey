/* @ts-self-types="./fundingkit_wasm.d.ts" */

class FundingTerms {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FundingTermsFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_fundingterms_free(ptr, 0);
    }
    /**
     * @param {any} interval
     * @param {number} interest
     * @param {number} floor
     * @param {number} cap
     * @param {number | null} [multiplier]
     * @param {number | null} [damper]
     */
    constructor(interval, interest, floor, cap, multiplier, damper) {
        const ret = wasm.fundingterms_new(interval, interest, floor, cap, !isLikeNone(multiplier), isLikeNone(multiplier) ? 0 : multiplier, !isLikeNone(damper), isLikeNone(damper) ? 0 : damper);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        FundingTermsFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) FundingTerms.prototype[Symbol.dispose] = FundingTerms.prototype.free;
exports.FundingTerms = FundingTerms;

class FundingVenue {
    static __wrap(ptr) {
        const obj = Object.create(FundingVenue.prototype);
        obj.__wbg_ptr = ptr;
        FundingVenueFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FundingVenueFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_fundingvenue_free(ptr, 0);
    }
    /**
     * @param {number} premium
     * @param {FundingTerms} terms
     * @returns {Rate}
     */
    fundingRate(premium, terms) {
        _assertClass(terms, FundingTerms);
        const ret = wasm.fundingvenue_fundingRate(this.__wbg_ptr, premium, terms.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return Rate.__wrap(ret[0]);
    }
    /**
     * @param {Float64Array | number[]} samples
     * @param {number} start_ms
     * @param {number} now_ms
     * @param {FundingTerms} terms
     * @returns {Rate}
     */
    predictNext(samples, start_ms, now_ms, terms) {
        _assertClass(terms, FundingTerms);
        const val2 = +start_ms;
        const val3 = +now_ms;
        const ptr0 = passArrayF64ToWasm0(samples, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.fundingvenue_predictNext(this.__wbg_ptr, ptr0, len0, val2, val3, terms.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return Rate.__wrap(ret[0]);
    }
}
if (Symbol.dispose) FundingVenue.prototype[Symbol.dispose] = FundingVenue.prototype.free;
exports.FundingVenue = FundingVenue;

class HyperliquidMargin {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        HyperliquidMarginFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_hyperliquidmargin_free(ptr, 0);
    }
    /**
     * @param {number} mark
     * @param {number} qty
     * @param {number} equity
     * @returns {number | undefined}
     */
    liquidationDistance(mark, qty, equity) {
        const ret = wasm.hyperliquidmargin_liquidationDistance(this.__wbg_ptr, mark, qty, equity);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * @param {number} mark
     * @param {number} qty
     * @param {number} equity
     * @returns {number | undefined}
     */
    liquidationPrice(mark, qty, equity) {
        const ret = wasm.hyperliquidmargin_liquidationPrice(this.__wbg_ptr, mark, qty, equity);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * @param {number} notional
     * @returns {number}
     */
    maintenance(notional) {
        const ret = wasm.hyperliquidmargin_maintenance(this.__wbg_ptr, notional);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * @param {Float64Array | number[]} lower_bounds
     * @param {Float64Array | number[]} max_leverages
     */
    constructor(lower_bounds, max_leverages) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passArrayF64ToWasm0(lower_bounds, wasm.__wbindgen_malloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArrayF64ToWasm0(max_leverages, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 8, 8); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 8, 8); }
            throw e;
        }
        const ret = wasm.hyperliquidmargin_new(ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        HyperliquidMarginFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} mark
     * @param {number} qty
     * @param {number} shock
     * @param {number} buffer
     * @returns {number}
     */
    requiredPerpEquity(mark, qty, shock, buffer) {
        const ret = wasm.hyperliquidmargin_requiredPerpEquity(this.__wbg_ptr, mark, qty, shock, buffer);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
    /**
     * @param {number} required
     * @param {number} equity
     * @param {number} spot_cash
     * @param {number} withdrawable
     * @returns {number}
     */
    transfer(required, equity, spot_cash, withdrawable) {
        const ret = wasm.hyperliquidmargin_transfer(this.__wbg_ptr, required, equity, spot_cash, withdrawable);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0];
    }
}
if (Symbol.dispose) HyperliquidMargin.prototype[Symbol.dispose] = HyperliquidMargin.prototype.free;
exports.HyperliquidMargin = HyperliquidMargin;

/**
 * A funding rate: decimal fraction per interval (`new Rate(0.0001, "1h")` = 0.01% per hour).
 */
class Rate {
    static __wrap(ptr) {
        const obj = Object.create(Rate.prototype);
        obj.__wbg_ptr = ptr;
        RateFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RateFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_rate_free(ptr, 0);
    }
    /**
     * The interval the rate applies to, in milliseconds.
     * @returns {number}
     */
    get intervalMs() {
        const ret = wasm.rate_intervalMs(this.__wbg_ptr);
        return ret;
    }
    /**
     * The interval as a short string, e.g. "8h".
     * @returns {string}
     */
    get interval() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.rate_interval(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * `interval` is a string like `"8h"` or a whole number of milliseconds.
     * @param {number} value
     * @param {any} interval_
     */
    constructor(value, interval_) {
        const ret = wasm.rate_new(value, interval_);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        RateFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Decimal rate per `intervalMs`.
     * @returns {number}
     */
    get value() {
        const ret = wasm.rate_value(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) Rate.prototype[Symbol.dispose] = Rate.prototype.free;
exports.Rate = Rate;

/**
 * Annual rate of `rate` as a decimal: "simple" (APR) or "compound" (APY), 365-day year.
 * @param {Rate} rate
 * @param {string} method
 * @returns {number}
 */
function annualize(rate, method) {
    _assertClass(rate, Rate);
    const ptr0 = passStringToWasm0(method, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.annualize(rate.__wbg_ptr, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}
exports.annualize = annualize;

/**
 * Realized annual rate of consecutive rates (`Rate` or `{ value, interval }`).
 * @param {any} rates
 * @param {string} method
 * @returns {number}
 */
function annualizeHistory(rates, method) {
    const ptr0 = passStringToWasm0(method, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.annualizeHistory(rates, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}
exports.annualizeHistory = annualizeHistory;

/**
 * @param {string} input
 * @returns {string}
 */
function backtestJson(input) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(input, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.backtestJson(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}
exports.backtestJson = backtestJson;

/**
 * Hours until funding at `rate` pays back `cost` (decimal of notional); null if never.
 * @param {Rate} rate
 * @param {number} cost
 * @returns {any}
 */
function breakevenHours(rate, cost) {
    _assertClass(rate, Rate);
    const ret = wasm.breakevenHours(rate.__wbg_ptr, cost);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}
exports.breakevenHours = breakevenHours;

/**
 * The per-`interval` Rate whose annual rate is `annual`.
 * @param {number} annual
 * @param {string} method
 * @param {any} interval_
 * @returns {Rate}
 */
function deannualize(annual, method, interval_) {
    const val2 = +annual;
    const ptr0 = passStringToWasm0(method, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.deannualize(val2, ptr0, len0, interval_);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Rate.__wrap(ret[0]);
}
exports.deannualize = deannualize;

/**
 * @param {Float64Array | number[]} equity
 * @returns {number}
 */
function drawdown(equity) {
    const ptr0 = passArrayF64ToWasm0(equity, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.drawdown(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}
exports.drawdown = drawdown;

/**
 * @param {any} history
 * @param {number} span
 * @returns {Rate}
 */
function ema(history, span) {
    const ret = wasm.ema(history, span);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Rate.__wrap(ret[0]);
}
exports.ema = ema;

/**
 * Carry of holding `notional` for `hold` at `rate`, paying `cost` once.
 * Returns `{ gross, fees, net, apr }`.
 * @param {Rate} rate
 * @param {any} hold
 * @param {number} cost
 * @param {number} notional
 * @returns {any}
 */
function netCarry(rate, hold, cost, notional) {
    _assertClass(rate, Rate);
    const ret = wasm.netCarry(rate.__wbg_ptr, hold, cost, notional);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}
exports.netCarry = netCarry;

/**
 * Turn a quoted number into a Rate: `normalize(0.01, "percent", "1h")` is `Rate(0.0001, "1h")`.
 * @param {number} value
 * @param {string} unit
 * @param {any} interval_
 * @returns {Rate}
 */
function normalize(value, unit, interval_) {
    const val2 = +value;
    const ptr0 = passStringToWasm0(unit, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.normalize(val2, ptr0, len0, interval_);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Rate.__wrap(ret[0]);
}
exports.normalize = normalize;

/**
 * @param {any} history
 * @param {Rate} threshold
 * @returns {number}
 */
function persistence(history, threshold) {
    _assertClass(threshold, Rate);
    const ret = wasm.persistence(history, threshold.__wbg_ptr);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}
exports.persistence = persistence;

/**
 * P&L attribution, equity curves and metrics: `name` is `attribute`,
 * `attribute_ledger`, `equity_curve` or `metrics`; JSON in, JSON out.
 * @param {string} name
 * @param {string} input
 * @returns {string}
 */
function pnlJson(name, input) {
    let deferred4_0;
    let deferred4_1;
    try {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(input, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.pnlJson(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}
exports.pnlJson = pnlJson;

/**
 * @param {Rate} current
 * @param {Rate} previous
 * @returns {string[]}
 */
function regime(current, previous) {
    _assertClass(current, Rate);
    _assertClass(previous, Rate);
    const ret = wasm.regime(current.__wbg_ptr, previous.__wbg_ptr);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]);
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}
exports.regime = regime;

/**
 * Cost of opening and closing every leg (`{ maker, taker }` in bps) once, as a
 * decimal of one leg's notional.
 * @param {any} legs
 * @param {number} maker_fraction
 * @returns {number}
 */
function roundTripCost(legs, maker_fraction) {
    const ret = wasm.roundTripCost(legs, maker_fraction);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}
exports.roundTripCost = roundTripCost;

/**
 * @param {any} history
 * @returns {number | undefined}
 */
function sharpe(history) {
    const ret = wasm.sharpe(history);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    return ret[0] === 0 ? undefined : ret[1];
}
exports.sharpe = sharpe;

/**
 * Funding earned short `shortLeg` and long `longLeg`, per the shorter interval.
 * @param {Rate} short_leg
 * @param {Rate} long_leg
 * @returns {Rate}
 */
function spread(short_leg, long_leg) {
    _assertClass(short_leg, Rate);
    _assertClass(long_leg, Rate);
    const ret = wasm.spread(short_leg.__wbg_ptr, long_leg.__wbg_ptr);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Rate.__wrap(ret[0]);
}
exports.spread = spread;

/**
 * Express `rate` per a different interval by linear scaling: 0.0001 per 1h → 0.0008 per 8h.
 * @param {Rate} rate
 * @param {any} interval_
 * @returns {Rate}
 */
function toInterval(rate, interval_) {
    _assertClass(rate, Rate);
    const ret = wasm.toInterval(rate.__wbg_ptr, interval_);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Rate.__wrap(ret[0]);
}
exports.toInterval = toInterval;

class venues {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        venuesFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_venues_free(ptr, 0);
    }
    /**
     * @returns {FundingVenue}
     */
    static get binance() {
        const ret = wasm.venues_binance();
        return FundingVenue.__wrap(ret);
    }
    /**
     * @returns {FundingVenue}
     */
    static get bybit() {
        const ret = wasm.venues_bybit();
        return FundingVenue.__wrap(ret);
    }
    /**
     * @returns {FundingVenue}
     */
    static get dydx() {
        const ret = wasm.venues_dydx();
        return FundingVenue.__wrap(ret);
    }
    /**
     * @returns {FundingVenue}
     */
    static get hyperliquid() {
        const ret = wasm.venues_hyperliquid();
        return FundingVenue.__wrap(ret);
    }
    /**
     * @returns {FundingVenue}
     */
    static get okx() {
        const ret = wasm.venues_okx();
        return FundingVenue.__wrap(ret);
    }
}
if (Symbol.dispose) venues.prototype[Symbol.dispose] = venues.prototype.free;
exports.venues = venues;

/**
 * Fill `qty` against one side of a book: `levels` is `[[price, size], ...]`, best first.
 * Returns `{ avgPrice, worstPrice, slippage }`.
 * @param {any} levels
 * @param {string} side
 * @param {number} qty
 * @returns {any}
 */
function walkBook(levels, side, qty) {
    const val2 = +qty;
    const ptr0 = passStringToWasm0(side, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.walkBook(levels, ptr0, len0, val2);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}
exports.walkBook = walkBook;
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_208446807d0d1e30: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg___wbindgen_number_get_934b640d0889af78: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64((arg0 >>> 0) + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_7ce8eee7fd327545: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 1, len1, true);
            getDataViewMemory0().setInt32((arg0 >>> 0) + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_from_eac91875c8a5ffa4: function(arg0) {
            const ret = Array.from(arg0);
            return ret;
        },
        __wbg_get_2080c49015e35254: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_d7176cfb76d71114: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_unchecked_e6325ad374eff861: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_isArray_bcf1376d0d732d08: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_length_b03a0fabb109b1e9: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_new_cd4348290afae586: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_set_2793479888329cb6: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbindgen_generic_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_generic_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./fundingkit_wasm_bg.js": import0,
    };
}

const FundingTermsFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_fundingterms_free(ptr, 1));
const FundingVenueFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_fundingvenue_free(ptr, 1));
const HyperliquidMarginFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_hyperliquidmargin_free(ptr, 1));
const RateFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_rate_free(ptr, 1));
const venuesFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_venues_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
function decodeText(bytes) {
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

const wasmPath = `${__dirname}/fundingkit_wasm_bg.wasm`;
const wasmBytes = require('fs').readFileSync(wasmPath);
const wasmModule = new WebAssembly.Module(wasmBytes);
let wasmInstance = new WebAssembly.Instance(wasmModule, __wbg_get_imports());
let wasm = wasmInstance.exports;
wasm.__wbindgen_start();
