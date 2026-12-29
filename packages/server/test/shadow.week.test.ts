import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { shadowWeek } from '../src/shadowCli.js';

const now = Date.UTC(2027, 0, 4, 14);
const days = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'];
let dir: string;
function write(day: string, changes = {}) {
  writeFileSync(join(dir, 'reports', day + '.json'), JSON.stringify({
    kind: 'osprey-shadow-report', version: 1, days: [day], expectedCycles: 2880, cycles: 2592,
    coverage: 0.9, clean: true, reasons: [], totals: { compared: 2592, UNEXPLAINED: 0, 'unit/interval': 0 },
    ...changes,
  }));
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'osprey-week-'));
  mkdirSync(join(dir, 'reports'));
  for (const day of days) write(day);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('accepts seven completed UTC days at the minimum coverage across a year boundary', () => {
  expect(shadowWeek(dir, now)).toMatchObject({ streak: 7, ready: true });
});

it('rejects missing or malformed reports even with an extra report for today', () => {
  write('2027-01-04');
  const file = join(dir, 'reports', days[3] + '.json');
  rmSync(file);
  expect(shadowWeek(dir, now)).toMatchObject({ streak: 3, ready: false });
  writeFileSync(file, '{');
  expect(shadowWeek(dir, now).checks[3].detail).toBe('unreadable report');
});

it.each([
  { days: [days[2]] },
  { cycles: 2591, coverage: 2591 / 2880 },
  { clean: false },
  { totals: { compared: 0, UNEXPLAINED: 0, 'unit/interval': 0 } },
  { totals: { compared: 100, UNEXPLAINED: 1, 'unit/interval': 0 } },
  { totals: { compared: 100, UNEXPLAINED: 0, 'unit/interval': 1 } },
])('resets the streak on a failed day %j', changes => {
  write(days[4], changes);
  expect(shadowWeek(dir, now)).toMatchObject({ streak: 2, ready: false });
});
