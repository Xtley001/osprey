import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const day = ms => new Date(ms).toISOString().slice(0, 10);
export function checkHealth(dir, now = Date.now()) {
  const today = day(now);
  const yesterday = day(now - 86400000);
  const latest = Math.max(...[today, yesterday].map(d =>
    statSync(join(dir, d + '.jsonl'), {throwIfNoEntry: false})?.mtimeMs ?? 0));
  if (latest > now + 1000 || now - latest > 300000) throw Error('No recent shadow log within five minutes');
  // The host builds yesterday's report at 00:10 UTC.
  if (now - Date.parse(today + 'T00:00:00Z') < 30 * 60000) return;
  const r = JSON.parse(readFileSync(join(dir, 'reports', yesterday + '.json'), 'utf8'));
  if (r.kind !== 'osprey-shadow-report' || r.version !== 1 || !Array.isArray(r.days) ||
      r.days.length !== 1 || r.days[0] !== yesterday || r.expectedCycles !== 2880 ||
      !Number.isSafeInteger(r.cycles) || r.cycles < 2592 || r.coverage !== r.cycles / 2880 ||
      r.clean !== true || !Array.isArray(r.reasons) || r.reasons.length ||
      !Number.isSafeInteger(r.totals?.compared) || r.totals.compared < 1 ||
      r.totals.UNEXPLAINED !== 0 || r.totals['unit/interval'] !== 0)
    throw Error('Shadow report failed for ' + yesterday);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { checkHealth(process.argv[2]); }
  catch (error) { console.error('SHADOW_ALERT', error.message); process.exitCode = 1; }
}
