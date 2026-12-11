/**
 * The gate in front of OSPREY_MODE=live (mainnet, real funds). All of it must
 * pass before the runner is built:
 *
 *  1. OSPREY_LIVE_CAP_USD: the most notional the runner may hold, ≤ $200
 *     unless OSPREY_LIVE_CAP_OVERRIDE=1 (A.4.4: canary with a capped account).
 *     The per-position and total caps must not exceed it.
 *  2. OSPREY_SOAK_REPORT: a soak report file (osprey soak-report --out) whose
 *     criteria pass when re-derived from its numbers, for this build's
 *     cumFunding sign, generated within 30 days.
 *  3. A typed confirmation on an interactive terminal.
 *
 * A live runner never starts armed; it is armed and then enabled as two
 * separate steps from the dashboard or the API.
 */
import { createInterface } from 'node:readline/promises';
import { HL_CUM_FUNDING_POSITIVE_MEANS } from '@osprey/engine';
import { capsFromEnv, type Caps } from './live.js';
import { soakCriteria, type SoakReport } from './soak.js';

export const LIVE_CAP_LIMIT_USD = 200;
export const SOAK_REPORT_MAX_AGE_MS = 30 * 86400000;

export function liveCapFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.OSPREY_LIVE_CAP_USD;
  const cap = Number(raw);
  if (raw === undefined || !(cap > 0) || !Number.isFinite(cap)) throw new Error('Set OSPREY_LIVE_CAP_USD to the most notional live mode may hold, in USD');
  if (cap > LIVE_CAP_LIMIT_USD && env.OSPREY_LIVE_CAP_OVERRIDE !== '1')
    throw new Error(`OSPREY_LIVE_CAP_USD is above $${LIVE_CAP_LIMIT_USD}. Set OSPREY_LIVE_CAP_OVERRIDE=1 only after the canary (PLAN A.4.4)`);
  return cap;
}

/** The order caps for live mode: required like testnet, and never above the live cap. */
export function liveCaps(env: NodeJS.ProcessEnv, cap: number): Caps {
  const caps = capsFromEnv(env);
  if (caps.maxTotalUsd > cap) throw new Error(`OSPREY_CAP_TOTAL_USD ($${caps.maxTotalUsd}) exceeds OSPREY_LIVE_CAP_USD ($${cap})`);
  return caps;   // capsFromEnv already requires POSITION ≤ TOTAL
}

/** Re-checks a soak report from its numbers; the stored verdict is not trusted. */
export function checkSoakReport(text: string, now = Date.now()): { ok: true; report: SoakReport } | { ok: false; reason: string } {
  let report: SoakReport;
  try { report = JSON.parse(text); } catch { return { ok: false, reason: 'not JSON' }; }
  if (report?.kind !== 'osprey-soak-report' || report.version !== 1 || !Array.isArray(report.criteria))
    return { ok: false, reason: 'not an osprey soak report (osprey soak-report --out FILE)' };
  const numeric = ['generatedAt', 'since', 'lastCycle', 'hours', 'trades', 'entries', 'exits', 'rotations', 'reconciles',
    'mismatches', 'maxUnexplainedUsd', 'lastReconciledAt'] as const;
  for (const key of numeric) if (typeof report[key] !== 'number' || !Number.isFinite(report[key])) return { ok: false, reason: `missing ${key}` };
  if (report.trades !== report.entries + report.exits + report.rotations) return { ok: false, reason: 'trade counts do not add up' };
  if (Math.abs(report.hours - (report.lastCycle - report.since) / 3600_000) > 1e-6) return { ok: false, reason: 'hours do not match the window' };
  if (now - report.generatedAt > SOAK_REPORT_MAX_AGE_MS) return { ok: false, reason: 'older than 30 days; run a new soak' };
  if (report.cumFundingPositiveMeans !== HL_CUM_FUNDING_POSITIVE_MEANS)
    return { ok: false, reason: 'made with a different cumFunding sign constant; run a new soak' };
  const verified = report.criteria.find(c => c.name === 'venue facts verified')?.ok === true;
  const failed = soakCriteria({ ...report, unknownRecords: report.unknownRecords ?? [] }, verified ? undefined : 'not verified')
    .filter(c => !c.ok).map(c => c.name);
  if (failed.length) return { ok: false, reason: 'criteria not met: ' + failed.join(', ') };
  return { ok: true, report };
}

export const confirmationPhrase = (account: string, cap: number) => `LIVE ${account} ${cap}`;

/** Ask for the exact phrase on an interactive terminal. Anything else refuses. */
export async function typedConfirmation(phrase: string,
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<boolean> {
  if (!input.isTTY) return false;
  const rl = createInterface({ input, output, terminal: false });
  try {
    output.write(`\nOsprey is about to trade REAL FUNDS on Hyperliquid mainnet.\nType exactly:  ${phrase}\n> `);
    const answer = await rl.question('');
    return answer.trim() === phrase;
  } finally { rl.close(); }
}
