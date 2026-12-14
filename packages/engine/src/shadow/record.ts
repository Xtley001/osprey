/**
 * Shadow records: append-only JSONL, one file per UTC day
 * (<dir>/YYYY-MM-DD.jsonl), size-capped, with no secrets in them.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FieldDiff, Value } from './compare';

export const DECISIONS = [
  'funding.normalize',   // hourly rate → 8h equivalent and simple APR
  'fees.roundTrip',      // round-trip fee fraction the engine is given
  'carry.projection',    // cost, gross/net APR, break-even (projectCarry, computeBreakEvenHours)
  'signal.entry',        // ENTER / WAIT / AVOID + persistence
  'signal.exit',         // exit or hold + live P&L of both legs
  'rotation',            // rotate or not, break-even, daily gain
  'sizing.outage',       // largest new short the perp margin carries through the worst outage move
  'margin.guard',        // maintenance margin, entry buffer, reduction fraction
  'regime',              // HOT / NEUTRAL / COLD + trend
  'circuitBreaker',      // drawdown from peak, tripped or not
  'stats.ema',           // EMA of settled hourly history
] as const;
export type Decision = typeof DECISIONS[number];

export interface ShadowRecord {
  v: 1;
  timestamp: number;
  decision: Decision;
  /** Symbol or position the decision is about; '' for account-wide decisions. */
  subject: string;
  inputs: Record<string, Value>;
  old: Record<string, Value>;
  new: Record<string, Value>;
  /** Only the compared fields. */
  diff: Record<string, FieldDiff>;
  match: boolean;
  /** Set when fundingkit threw; `new` is then empty. */
  error?: string;
}

/** Counts for one cycle, so matches that are not written in full are still counted. */
export interface ShadowSummary {
  v: 1;
  timestamp: number;
  decision: 'cycle.summary';
  counts: Partial<Record<Decision, { compared: number; matched: number; written: number }>>;
}

export type ShadowLine = ShadowRecord | ShadowSummary;

/** Default cap per daily file. Past it, only the cycle summaries and mismatches are written. */
export const DEFAULT_DAILY_CAP_BYTES = 64 * 1024 * 1024;
/** Hard cap: nothing more is written to the day's file. */
export const HARD_CAP_FACTOR = 1.5;

// Anything that looks like a key, signature or address is refused, not redacted.
const SECRET_KEY = /key|secret|private|signature|password|mnemonic|seed|wallet/i;
const SECRET_VALUE = /0x[0-9a-fA-F]{40,}|\b[0-9a-fA-F]{64}\b/;

/** Throws if a record would carry anything resembling a secret. */
export function assertNoSecrets(line: ShadowLine) {
  const text = JSON.stringify(line);
  if (SECRET_VALUE.test(text)) throw new Error('shadow record contains a key-like value');
  const visit = (o: unknown, path: string) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (SECRET_KEY.test(k)) throw new Error('shadow record field looks secret: ' + path + k);
      visit(v, path + k + '.');
    }
  };
  visit(line, '');
}

export function dayOf(timestamp: number) { return new Date(timestamp).toISOString().slice(0, 10); }

export interface ShadowSink { write(lines: ShadowLine[]): void }

/** In-memory sink for tests and the scenario check. */
export class MemorySink implements ShadowSink {
  readonly lines: ShadowLine[] = [];
  write(lines: ShadowLine[]) { for (const l of lines) { assertNoSecrets(l); this.lines.push(l); } }
}

/** Daily JSONL files under `dir`. */
export class JsonlSink implements ShadowSink {
  private sizes = new Map<string, number>();
  constructor(readonly dir: string, readonly capBytes = DEFAULT_DAILY_CAP_BYTES) { mkdirSync(dir, { recursive: true }); }

  private size(file: string) {
    let s = this.sizes.get(file);
    if (s === undefined) { s = existsSync(file) ? statSync(file).size : 0; this.sizes.set(file, s); }
    return s;
  }

  write(lines: ShadowLine[]) {
    const byFile = new Map<string, string[]>();
    for (const line of lines) {
      assertNoSecrets(line);
      const file = join(this.dir, dayOf(line.timestamp) + '.jsonl');
      const size = this.size(file);
      const full = size >= this.capBytes;
      // Past the soft cap keep summaries and mismatches; past the hard cap keep nothing.
      if (size >= this.capBytes * HARD_CAP_FACTOR) continue;
      if (full && line.decision !== 'cycle.summary' && (line as ShadowRecord).match) continue;
      const text = JSON.stringify(line) + '\n';
      this.sizes.set(file, size + Buffer.byteLength(text));
      (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(text);
    }
    for (const [file, texts] of byFile) appendFileSync(file, texts.join(''));
  }
}

/** Read one day's (or several days') records. Torn last lines are skipped. */
export function readShadowFile(path: string): ShadowLine[] {
  const out: ShadowLine[] = [];
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try { out.push(JSON.parse(raw) as ShadowLine); } catch { /* torn write at a crash */ }
  }
  return out;
}
