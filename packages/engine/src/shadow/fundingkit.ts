/**
 * Optional loader for fundingkit (the vendored WASM build, see
 * vendor/fundingkit-wasm/README.md). Shadow mode is the only user.
 *
 * Loading is lazy and never throws: if the build is missing, corrupt, or no
 * longer has the functions below, Osprey logs one warning and runs without
 * shadow records. Nothing on the live decision path imports this file.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/** Directory of the vendored build. Its PIN.json names the fundingkit commit. */
export const FUNDINGKIT_WASM_DIR = fileURLToPath(new URL('../../vendor/fundingkit-wasm/', import.meta.url));
const DEFAULT_ENTRY = FUNDINGKIT_WASM_DIR + 'fundingkit_wasm.js';

/** A fundingkit Rate (WASM object): decimal per `intervalMs`. Call free() when done. */
export interface FkRate { readonly value: number; readonly intervalMs: number; free(): void }
export interface FkRateLike { value: number; interval: string | number }
export interface FkCarry { gross: number; fees: number; net: number; apr: number }
export interface FkMargin {
  maintenance(notional: number): number;
  liquidationPrice(mark: number, qty: number, equity: number): number | undefined;
  liquidationDistance(mark: number, qty: number, equity: number): number | undefined;
  requiredPerpEquity(mark: number, qty: number, shock: number, buffer: number): number;
  transfer(required: number, equity: number, spotCash: number, withdrawable: number): number;
  free(): void;
}

/** The subset of the fundingkit WASM API the shadow path uses (fundingkit_wasm.d.ts). */
export interface FkApi {
  Rate: new (value: number, interval: string | number) => FkRate;
  HyperliquidMargin: new (lowerBounds: number[], maxLeverages: number[]) => FkMargin;
  toInterval(rate: FkRate, interval: string | number): FkRate;
  annualize(rate: FkRate, method: 'simple' | 'compound'): number;
  /** Legs in bps per side. */
  roundTripCost(legs: Array<{ maker: number; taker: number }>, makerFraction: number): number;
  breakevenHours(rate: FkRate, cost: number): number | null;
  netCarry(rate: FkRate, hold: string | number, cost: number, notional: number): FkCarry;
  persistence(history: FkRateLike[], threshold: FkRate): number;
  ema(history: FkRateLike[], span: number): FkRate;
  regime(current: FkRate, previous: FkRate): string[];
  drawdown(equity: number[]): number;
  pnlJson(name: string, input: string): string;
}

const REQUIRED: Array<keyof FkApi> = ['Rate', 'HyperliquidMargin', 'toInterval', 'annualize', 'roundTripCost',
  'breakevenHours', 'netCarry', 'persistence', 'ema', 'regime', 'drawdown', 'pnlJson'];

let cached: FkApi | undefined;
let failed = false;

export interface LoadOptions {
  /** Module to load instead of the vendored build (tests, or a fresh build in CI). */
  path?: string;
  /** Where the one warning goes. Default console.warn. */
  warn?: (message: string) => void;
}

/** fundingkit, or undefined (after one warning) when it cannot be loaded. */
export function loadFundingkit(opts: LoadOptions = {}): FkApi | undefined {
  if (cached) return cached;
  if (failed) return undefined;
  const path = opts.path ?? process.env.OSPREY_FUNDINGKIT_WASM ?? DEFAULT_ENTRY;
  try {
    const mod = createRequire(import.meta.url)(path) as Partial<FkApi>;
    const missing = REQUIRED.filter(name => typeof mod?.[name] !== 'function');
    if (missing.length) throw new Error('missing ' + missing.join(', '));
    cached = mod as FkApi;
    return cached;
  } catch (error) {
    failed = true;
    (opts.warn ?? console.warn)(`[shadow] fundingkit unavailable (${path}): ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}. ` +
      'Osprey runs normally; shadow mode off.');
    return undefined;
  }
}

/** Forget the cached result. Tests only. */
export function resetFundingkitLoader() { cached = undefined; failed = false; }
