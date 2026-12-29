// Read only the scheduled main-branch jobs. Manual replays cannot fill a missing night.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const venues = ['hyperliquid', 'binance', 'bybit', 'okx', 'dydx'];
export const requiredJobs = ['venue-contracts', ...venues.flatMap(v =>
  ['adapter-contracts (' + v + ')', 'adapter-contracts-ts (' + v + ')'])];

export function venueWeek(runs, jobs, now = Date.now()) {
  const days = Array.from({length: 7}, (_, i) => new Date(now - (7 - i) * 86400000).toISOString().slice(0, 10));
  const checks = days.map(day => {
    const scheduled = runs.filter(r => r.event === 'schedule' && r.head_branch === 'main' &&
      r.created_at.slice(0, 10) === day);
    if (scheduled.length !== 1) return {day, clean: false, reason: scheduled.length ? 'ambiguous' : 'missing'};
    const [r] = scheduled;
    const info = { day, revision: r.head_sha, run: r.html_url };
    if (r.status !== 'completed' || r.run_attempt !== 1)
      return {...info, clean: false, reason: 'incomplete or rerun'};
    const list = jobs(r.id);
    const failed = requiredJobs.filter(name => {
      const matches = list.filter(j => j.name === name);
      return matches.length !== 1 || matches[0].conclusion !== 'success';
    });
    return {...info, clean: failed.length === 0, failed};
  });
  return {checks, streak: checks.reduce((n, c) => c.clean ? n + 1 : 0, 0)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = path => JSON.parse(execFileSync('gh', ['api', 'repos/Xtley001/fundingkit/actions/' + path],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const runs = api('workflows/nightly.yml/runs?branch=main&event=schedule&per_page=14').workflow_runs;
  const result = venueWeek(runs, id => api('runs/' + id + '/jobs?per_page=100').jobs);
  console.log(JSON.stringify(result, null, 2));
  if (result.streak !== 7) process.exitCode = 1;
}
