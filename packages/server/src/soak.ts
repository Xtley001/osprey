/**
 * `osprey soak-report`: the A.4 testnet soak criteria, read from a runner
 * state file. The JSON form (--out) is the file `OSPREY_MODE=live` asks for;
 * the live gate re-checks every criterion from the numbers, not the verdict.
 *
 * A.4.3: testnet soak, 72h, ≥ 20 entries/exits/rotations, reconciled against
 * HL account state with zero unexplained balance.
 */
import { HL_CUM_FUNDING_POSITIVE_MEANS } from '@osprey/engine';
import type { Runner } from './runner.js';
import { VERIFY_NETWORK, verificationGap } from './verifyTestnet.js';

export const SOAK_MIN_HOURS = 72;
export const SOAK_MIN_TRADES = 20;
/** The last clean reconciliation must be this recent relative to the last cycle. */
export const SOAK_RECONCILE_FRESH_MS = 3600_000;

export interface SoakCriterion { name: string; ok: boolean; value: string; required: string }
export interface SoakReport {
  kind:          'osprey-soak-report';
  version:       1;
  generatedAt:   number;
  mode:          string;
  source:        string;
  account:       string | null;
  cumFundingPositiveMeans: string;
  since:         number;
  lastCycle:     number;
  hours:         number;
  cycles:        number;
  entries:       number;
  exits:         number;
  rotations:     number;
  trades:        number;
  reconciles:    number;
  mismatches:    number;
  maxUnexplainedUsd: number;
  blocked:       string | null;
  lastReconciledAt: number;
  heartbeatsMissed: number;
  openPositions: number;
  unknownRecords: string[];
  criteria:      SoakCriterion[];
  pass:          boolean;
}

/** The pass/fail list from the numbers. Used to build a report and to re-check one from a file. */
export function soakCriteria(r: Omit<SoakReport, 'criteria' | 'pass'>, verificationProblem?: string): SoakCriterion[] {
  return [
    { name: 'testnet', ok: r.mode === 'testnet' && /testnet/i.test(r.source), value: `${r.mode} @ ${r.source}`, required: 'testnet mode on the testnet API' },
    { name: 'venue facts verified', ok: !verificationProblem, value: verificationProblem ?? 'cumFunding sign and hedge aliases verified', required: 'osprey verify-testnet passed' },
    { name: 'duration', ok: r.hours >= SOAK_MIN_HOURS, value: r.hours.toFixed(1) + 'h', required: `≥ ${SOAK_MIN_HOURS}h` },
    { name: 'trades', ok: r.trades >= SOAK_MIN_TRADES, value: `${r.trades} (${r.entries} entries, ${r.exits} exits, ${r.rotations} rotations)`, required: `≥ ${SOAK_MIN_TRADES}` },
    { name: 'reconciled', ok: r.reconciles > 0 && r.lastCycle - r.lastReconciledAt <= SOAK_RECONCILE_FRESH_MS,
      value: `${r.reconciles} reads, last clean ${r.lastReconciledAt ? new Date(r.lastReconciledAt).toISOString() : 'never'}`, required: 'clean within 1h of the last cycle' },
    { name: 'no mismatches', ok: r.mismatches === 0 && r.unknownRecords.length === 0,
      value: `${r.mismatches} mismatches, ${r.unknownRecords.length} unattributed records`, required: '0' },
    { name: 'unexplained balance', ok: r.maxUnexplainedUsd === 0 && !r.blocked, value: '$' + r.maxUnexplainedUsd.toFixed(6) + (r.blocked ? ` (blocked: ${r.blocked})` : ''), required: '$0' },
  ];
}

export function soakReport(runner: Runner, now = Date.now()): SoakReport {
  const { state } = runner.read();
  const s = state.stats;
  const base = {
    kind: 'osprey-soak-report' as const, version: 1 as const, generatedAt: now, mode: state.mode, source: state.source,
    account: state.venueAccount ?? null, cumFundingPositiveMeans: HL_CUM_FUNDING_POSITIVE_MEANS,
    since: s.since, lastCycle: state.heartbeat, hours: s.cycles && state.heartbeat > s.since ? (state.heartbeat - s.since) / 3600_000 : 0,
    cycles: s.cycles, entries: s.entries, exits: s.exits, rotations: s.rotations, trades: s.entries + s.exits + s.rotations,
    reconciles: s.reconciles, mismatches: s.mismatches, maxUnexplainedUsd: s.maxUnexplained, blocked: state.blocked?.reason ?? null,
    lastReconciledAt: s.lastReconciledAt, heartbeatsMissed: s.heartbeatsMissed, openPositions: state.positions.length,
    unknownRecords: s.unknownRecords,
  };
  const problem = state.venueAccount
    ? verificationGap(runner.verifications(VERIFY_NETWORK), state.venueAccount, state.heartbeat || now)
    : 'no account traded yet';
  const criteria = soakCriteria(base, problem);
  return { ...base, criteria, pass: criteria.every(c => c.ok) };
}

export function formatSoakReport(r: SoakReport): string {
  const lines = [
    `Osprey testnet soak report  ${new Date(r.generatedAt).toISOString()}`,
    `account ${r.account ?? '-'}  ${r.mode} @ ${r.source}`,
    `window ${r.since ? new Date(r.since).toISOString() : '-'} → ${r.lastCycle ? new Date(r.lastCycle).toISOString() : '-'}  (${r.cycles} cycles, ${r.heartbeatsMissed} missed heartbeats, ${r.openPositions} open)`,
    '',
    ...r.criteria.map(c => `${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(20)} ${c.value}   (required ${c.required})`),
    '',
    r.pass ? 'RESULT: PASS' : 'RESULT: FAIL',
  ];
  return lines.join('\n');
}
