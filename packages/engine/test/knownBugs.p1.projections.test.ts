/**
 * P1-1: published yield figures must say gross or net, and net must be
 * funding after round-trip fees on both legs over a stated hold time.
 * The expected numbers here are computed inline, independent of the code.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const internals = readFileSync(fileURLToPath(new URL('../../../INTERNALS.md', import.meta.url)), 'utf8');

/** Rows of the markdown table whose header contains `marker`. */
function table(marker: string): Record<string, string>[] {
  const lines = internals.split('\n');
  const at = lines.findIndex(l => l.startsWith('|') && l.includes(marker));
  if (at < 0) return [];
  const cells = (l: string) => l.split('|').slice(1, -1).map(c => c.trim());
  const head = cells(lines[at]);
  const rows: Record<string, string>[] = [];
  for (let i = at + 2; i < lines.length && lines[i].startsWith('|'); i++)
    rows.push(Object.fromEntries(cells(lines[i]).map((c, j) => [head[j], c])));
  return rows;
}
const num = (s: string) => parseFloat(s.replace(/[$,%~]/g, ''));

describe('P1-1 INTERNALS yield table', () => {
  it.fails('has separate gross and net columns, with the hold time and fee basis stated', () => {
    const rows = table('Capital');
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0])).toEqual(expect.arrayContaining(['Gross APY', 'Net APY (7d hold)']));
    expect(internals).toMatch(/round[- ]trip/i);
  });

  it.fails('net = funding minus one round trip on both legs per 7-day hold, on capital in both legs', () => {
    // HL tier 0, all taker (worst case): perp 4.5 bps + spot 7 bps per side, twice.
    const cost = 2 * (4.5 + 7) / 10_000;
    for (const row of table('Capital')) {
      const capital = num(row['Capital']);
      const rate = num(row['Avg rate']) / 100;
      const perp = capital / 2;
      const gross = perp * rate * 8760 / capital;
      const net = (perp * rate * 168 - perp * cost) * (8760 / 168) / capital;
      expect(num(row['Gross APY']) / 100).toBeCloseTo(gross, 2);
      expect(num(row['Net APY (7d hold)']) / 100).toBeCloseTo(net, 2);
    }
  });
});
