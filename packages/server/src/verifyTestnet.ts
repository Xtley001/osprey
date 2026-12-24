/**
 * `osprey verify-testnet`: checks, against the live testnet account, the two
 * venue facts the strategy's money maths rests on, and records the results in
 * the runner's state file. `OSPREY_MODE=testnet osprey run` refuses to start
 * until the latest result of every check passed.
 *
 *  - hedgeAliases: every perp → spot hedge mapping (including the aliases
 *    BTC→UBTC, ETH→UETH, SOL→USOL) resolves to a USDC spot pair whose price
 *    tracks the perp. A wrong mapping hedges with the wrong asset.
 *  - cumFundingSign: the sign of clearinghouseState cumFunding.sinceChange,
 *    compared with the account's own userFunding payments since its last fill
 *    on that coin. Needs an open position that has been through a funding hour
 *    (open one with --probe).
 *  - network / agent: the endpoint is testnet and the agent key is approved by
 *    the account the runner trades.
 */
import {
  HEDGE_TOKEN_ALIASES, HL_CUM_FUNDING_POSITIVE_MEANS, HL_IS_TESTNET, HL_REST_URL, HyperliquidClient, hlInfo,
} from '@osprey/engine';

export const VERIFY_NETWORK = 'testnet';
/** The checks a testnet runner needs before it starts. */
export const REQUIRED_CHECKS = ['network', 'agent', 'hedgeAliases', 'cumFundingSign'] as const;
/** A verification older than this must be re-run. */
export const VERIFICATION_MAX_AGE_MS = 30 * 86400000;
/** Spot mid may differ from the perp mark by at most this fraction. */
export const HEDGE_PRICE_TOLERANCE = 0.05;

export interface CheckResult { name: string; ok: boolean; detail: Record<string, unknown> }

export function checkNetwork(): CheckResult {
  return { name: 'network', ok: HL_IS_TESTNET, detail: { url: HL_REST_URL, isTestnet: HL_IS_TESTNET } };
}

export async function checkAgent(account: string, agent: string): Promise<CheckResult> {
  if (agent.toLowerCase() === account.toLowerCase()) {
    return { name: 'agent', ok: false, detail: { account, agent, hint: 'Refusing the account key. Use an approved agent key.' } };
  }
  const agents = await hlInfo<Array<{ address: string; validUntil?: number }>>({ type: 'extraAgents', user: account });
  const found = Array.isArray(agents) ? agents.find(a => a.address.toLowerCase() === agent.toLowerCase()) : undefined;
  const ok = !!found && (found.validUntil === undefined || found.validUntil > Date.now());
  return { name: 'agent', ok, detail: { account, agent, validUntil: found?.validUntil ?? null,
    hint: ok ? undefined : 'Approve this agent key from the trading account on the selected network.' } };
}

export async function requireApprovedAgent(account: string, agent: string) {
  const result = await checkAgent(account, agent);
  if (!result.ok) throw new Error(`Agent ${agent} is not approved by ${account}. ${result.detail.hint}`);
}

export async function checkHedgeAliases(client = new HyperliquidClient()): Promise<CheckResult> {
  const mids = await hlInfo<Record<string, string>>({ type: 'allMids' });
  const meta = await hlInfo<{ universe: Array<{ name: string }> }>({ type: 'meta' });
  const rows: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const excluded: string[] = [];
  const coins = new Set([...Object.keys(HEDGE_TOKEN_ALIASES), ...(meta?.universe ?? []).map(u => u.name)]);
  for (const coin of coins) {
    let hedged = false;
    try { hedged = await client.hasSpotHedge(coin); } catch { /* reported below */ }
    const alias = HEDGE_TOKEN_ALIASES[coin];
    if (!hedged) {
      // An alias with no market is a failure: the strategy would believe it can hedge.
      if (alias) failures.push(`${coin}: alias ${alias} has no USDC spot pair`);
      continue;
    }
    const spot = await client.spotMarket(coin);
    const perpMid = Number(mids?.[coin]);
    const spotMid = Number(mids?.[spot.pair]);
    const gap = perpMid > 0 && spotMid > 0 ? Math.abs(spotMid / perpMid - 1) : NaN;
    const row = { coin, base: spot.base, pair: spot.pair, perpMid, spotMid, gap };
    rows.push(row);
    if (alias && spot.base !== alias) failures.push(`${coin}: hedged by ${spot.base}, alias table says ${alias}`);
    if (!(gap <= HEDGE_PRICE_TOLERANCE)) {
      // An alias must hold. A same-name token that does not track its perp is
      // only excluded: the runner never trades a pair outside the tolerance.
      (alias ? failures : excluded).push(`${coin}: ${spot.base} price ${spotMid} vs perp ${perpMid}`);
    }
  }
  const aliasesChecked = rows.filter(r => HEDGE_TOKEN_ALIASES[String(r.coin)]).length;
  return { name: 'hedgeAliases', ok: failures.length === 0 && aliasesChecked === Object.keys(HEDGE_TOKEN_ALIASES).length,
    detail: { checked: rows.length, aliasesChecked, failures, excluded, rows } };
}

interface FundingRecord { time: number; delta: { coin: string; usdc: string; szi: string; fundingRate: string } }

/**
 * Derives which way cumFunding counts from the account's own records:
 *
 *  1. userFunding `usdc` sign: a short (szi < 0) on a positive rate receives.
 *     Every record must agree on whether usdc > 0 means received.
 *  2. cumFunding.sinceChange against the received total since the position
 *     last changed (its last fill): equal → positive means received;
 *     opposite → positive means paid.
 */
export async function checkCumFundingSign(account: string, now = Date.now()): Promise<CheckResult> {
  const ch = await hlInfo<{ assetPositions?: Array<{ position: { coin: string; szi: string; cumFunding?: { sinceChange?: string } } }> }>(
    { type: 'clearinghouseState', user: account });
  const positions = (ch?.assetPositions ?? []).map(a => a.position).filter(p => Number(p.szi) !== 0);
  if (!positions.length)
    return { name: 'cumFundingSign', ok: false, detail: { reason: 'No open perp position. Open a probe (osprey verify-testnet --probe ETH), wait past the next funding hour, then run verify-testnet again.' } };
  const fills = await hlInfo<Array<{ coin: string; time: number }>>({ type: 'userFillsByTime', user: account, startTime: now - 90 * 86400000, endTime: now });
  const samples: Array<Record<string, unknown>> = [];
  let usdcMeans: 'received' | 'paid' | 'conflict' | undefined;
  let observed: 'received' | 'paid' | 'conflict' | undefined;
  for (const p of positions) {
    const lastFill = Math.max(0, ...(fills ?? []).filter(f => f.coin === p.coin).map(f => f.time));
    const records = (await hlInfo<FundingRecord[]>({ type: 'userFunding', user: account, startTime: lastFill + 1, endTime: now }) ?? [])
      .filter(r => r.delta.coin === p.coin);
    if (!records.length) continue;
    for (const r of records) {
      const receives = -Number(r.delta.szi) * Number(r.delta.fundingRate) > 0;
      const usdc = Number(r.delta.usdc);
      if (!usdc || !Number(r.delta.fundingRate)) continue;
      const means = (usdc > 0) === receives ? 'received' : 'paid';
      usdcMeans = usdcMeans === undefined || usdcMeans === means ? means : 'conflict';
    }
    if (usdcMeans === 'conflict' || usdcMeans === undefined) continue;
    const received = records.reduce((s, r) => s + Number(r.delta.usdc), 0) * (usdcMeans === 'received' ? 1 : -1);
    const sinceChange = Number(p.cumFunding?.sinceChange);
    const tol = 1e-6 + 0.01 * Math.abs(received);
    const sign = Math.abs(sinceChange - received) <= tol ? 'received' : Math.abs(sinceChange + received) <= tol ? 'paid' : 'conflict';
    if (received === 0) continue;
    samples.push({ coin: p.coin, szi: p.szi, sinceChange, received, records: records.length, positiveMeans: sign });
    observed = observed === undefined || observed === sign ? sign : 'conflict';
  }
  if (!observed || usdcMeans === undefined)
    return { name: 'cumFundingSign', ok: false, detail: { samples, reason: 'No funding payment since the position last changed. Wait past the next funding hour.' } };
  const ok = observed === HL_CUM_FUNDING_POSITIVE_MEANS && usdcMeans === 'received';
  return { name: 'cumFundingSign', ok, detail: { observed, expected: HL_CUM_FUNDING_POSITIVE_MEANS, userFundingUsdcPositiveMeans: usdcMeans, samples,
    hint: ok ? undefined : observed === 'conflict' ? 'Records disagree; investigate before trading.'
      : `Set HL_CUM_FUNDING_POSITIVE_MEANS to '${observed}' in packages/engine/src/api/funding.ts and re-run.` } };
}

/** Why a testnet runner may not start, or undefined if every required check passed recently. */
export function verificationGap(results: Record<string, { ok: boolean; detail: unknown; at: number }>, account: string, now = Date.now()) {
  for (const name of REQUIRED_CHECKS) {
    const r = results[name];
    if (!r) return `${name} has not been verified. Run: osprey verify-testnet`;
    if (!r.ok) return `${name} failed verification: ${JSON.stringify(r.detail)}`;
    if (now - r.at > VERIFICATION_MAX_AGE_MS) return `${name} was verified more than 30 days ago. Run: osprey verify-testnet`;
  }
  const agent = results.agent.detail as { account?: string };
  if (agent.account?.toLowerCase() !== account.toLowerCase()) return `Verification was for ${agent.account}, not ${account}`;
  const sign = results.cumFundingSign.detail as { observed?: string };
  if (sign.observed !== HL_CUM_FUNDING_POSITIVE_MEANS) return 'cumFunding sign verified against a different constant; re-run verify-testnet';
  return undefined;
}
