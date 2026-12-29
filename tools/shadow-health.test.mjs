import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHealth } from './shadow-health.mjs';

test('monitor checks log freshness, rollover, report date, coverage and differences', t => {
  const dir = mkdtempSync(join(tmpdir(), 'osprey-health-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(join(dir,'reports'));
  const start = Date.UTC(2026,11,24);
  const now = start + 1800000;
  const stamp = (date, time) => {
    const path = join(dir,date+'.jsonl');
    writeFileSync(path,'{}\n');
    utimesSync(path, new Date(time), new Date(time));
  };
  assert.throws(() => checkHealth(dir,start), /recent/);
  stamp('2026-12-23',start-30000);
  checkHealth(dir,start+10000);
  assert.throws(() => checkHealth(dir,now), /recent/);
  stamp('2026-12-24',now);
  assert.throws(() => checkHealth(dir,now), /ENOENT/);
  const totals = { compared: 3000, UNEXPLAINED: 0, 'unit/interval': 0 };
  const save = patch => writeFileSync(join(dir,'reports','2026-12-23.json'), JSON.stringify({
    kind:'osprey-shadow-report', version:1, clean:true, days:['2026-12-23'], expectedCycles:2880,
    cycles:2592, coverage:0.9, reasons:[], totals, ...patch
  }));
  save({});
  checkHealth(dir,now);
  for (const bad of [{days:['2026-12-22']}, {cycles:2591,coverage:2591/2880}, {clean:false},
    {totals:{...totals,UNEXPLAINED:1}}, {totals:{...totals,'unit/interval':1}}]) {
    save(bad);
    assert.throws(() => checkHealth(dir,now), /failed/);
  }
});
