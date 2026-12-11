// ── FEE NOTICE ────────────────────────────────────────────────────────────────
// Fee values in this file are FALLBACK values (HL Tier 0 base rate).
// Runtime trading logic fetches LIVE fees from HL API via useFeeStore.
// See: src/api/fees.ts, src/store/feeStore.ts, src/hooks/useFees.ts
// NEVER use constants here for actual fee calculations — always use useFeeStore.
// ──────────────────────────────────────────────────────────────────────────────

// This package runs under two different runtimes: Vite (apps/web, exposes
// `import.meta.env.VITE_*`) and plain Node (packages/server, no import.meta.env
// at all — reading it directly throws). readEnv() checks both, so the same
// VITE_-prefixed variable names work as env vars for either consumer —
// one naming convention across the whole system rather than two.
const viteEnv: Record<string, string | undefined> =
  (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string> }).env) || {};

function readEnv(key: string): string | undefined {
  return viteEnv[key] ?? (typeof process !== 'undefined' ? process.env[key] : undefined);
}

// P0-11: Testnet switching. When VITE_ENABLE_TESTNET=true both REST and WS
// base URLs redirect to HL testnet. All consumers import these constants so the
// switch is global — no per-file hostname literals needed.
export const ENABLE_TESTNET = readEnv('VITE_ENABLE_TESTNET') === 'true';

export const HL_REST_URL = ENABLE_TESTNET
  ? (readEnv('VITE_HL_TESTNET_REST') ?? 'https://api.hyperliquid-testnet.xyz')
  : (readEnv('VITE_HL_REST_URL')     ?? 'https://api.hyperliquid.xyz');

export const HL_WS_URL = ENABLE_TESTNET
  ? (readEnv('VITE_HL_TESTNET_WS') ?? 'wss://api.hyperliquid-testnet.xyz/ws')
  : (readEnv('VITE_HL_WS_URL')     ?? 'wss://api.hyperliquid.xyz/ws');

// OP-09 hardened: real trading requires explicit opt-in (=== 'true'), not opt-out.
export const ENABLE_REAL_TRADING  = readEnv('VITE_ENABLE_REAL_TRADING')  === 'true';
export const ENABLE_AGENT_KEYS    = readEnv('VITE_ENABLE_AGENT_KEYS')    !== 'false';
export const WALLETCONNECT_PROJECT = readEnv('VITE_WALLETCONNECT_PROJECT_ID') ?? '';

/** The one poll interval: web scanner, harvest cycle, runner and SSE stream (README, INTERNALS). */
export const RATE_POLL_INTERVAL = 30_000;
export const MIN_OI_THRESHOLD   = 1_000_000;
export const ROTATION_THRESHOLD = 0.00003;

// ── Rate tier thresholds ───────────────────────────────────────────────────────
export const RATE_TIERS = {
  // APRs are GROSS (rate × 8760) on the perp notional; see projections.ts for net.
  subThreshold: 0.00005,   // 0.005%/hr — floor for consideration (43.8% gross APR)
  core:         0.0001,    // 0.010%/hr — steady positive carry (87.6% gross APR)
  elevated:     0.0002,    // 0.020%/hr — elevated rates (175.2% gross APR)
  hot:          0.0005,    // 0.050%/hr — hot regime (438% gross APR)
  exit:         0.00003,   // 0.003%/hr — exit threshold (below break-even after fees)
} as const;

export function classifyTier(rate: number): 'sub' | 'core' | 'elevated' | 'hot' {
  if (rate >= RATE_TIERS.hot)      return 'hot';
  if (rate >= RATE_TIERS.elevated) return 'elevated';
  if (rate >= RATE_TIERS.core)     return 'core';
  return 'sub';
}

export const DEFAULT_STRATEGY = {
  entryRateThreshold: 0.00005,
  exitRateThreshold:  0.00003,
  minHoursElevated:   0,
  maxHoldHours:       720,
  capitalUSDC:        1000,
  rebalanceThreshold: 2,    // 2% — tight hedge maintenance
  // takerFee and makerFee: loaded at runtime from useFeeStore
  takerFee:           0.00045,  // HL Tier 0 base (overridden by useFeeStore)
  makerFee:           0.00015,  // HL Tier 0 base (overridden by useFeeStore)
} as const;

// ── Pair categorisation ───────────────────────────────────────────────────────
/**
 * Category from venue metadata, never from a symbol list. A perp on a
 * builder-deployed dex (perpDexs, HIP-3; stocks and commodities live there)
 * is 'HIP-3'. A perp on the main dex is 'Crypto', even if a HIP-1 spot token
 * shares its name (PURR, HFUN): HIP-1 is a spot standard, not a perp class.
 */
export function classifyPairCategory(
  _symbol: string,
  isPrelaunch = false,
  dex = '',
): 'HIP-3' | 'Pre-launch' | 'Crypto' {
  if (dex) return 'HIP-3';
  if (isPrelaunch) return 'Pre-launch';
  return 'Crypto';
}
