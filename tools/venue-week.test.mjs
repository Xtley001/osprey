import test from 'node:test';
import assert from 'node:assert/strict';
import { requiredJobs, venueWeek } from './venue-week.mjs';

const now = Date.UTC(2026, 11, 24, 12);
const runs = Array.from({length: 7}, (_, id) => ({
  id, created_at: new Date(now - (7 - id) * 86400000).toISOString(), status: 'completed',
  run_attempt: 1, event: 'schedule', head_branch: 'main',
}));
const green = requiredJobs.map(name => ({name, conclusion: 'success'}));
test('seven complete UTC days and eleven checks per night', () => {
  assert.equal(green.length, 11);
  assert.equal(venueWeek(runs, () => green, now).streak, 7);
  assert.equal(venueWeek(runs.slice(1), () => green, now).streak, 6);
});
test('missing, failed, skipped or duplicate contracts break the streak', () => {
  for (const list of [green.slice(1), [...green, green[0]], ...['failure', 'skipped', null].map(
    conclusion => [...green.slice(1), {...green[0], conclusion}])])
    assert.equal(venueWeek(runs, id => id === 4 ? list : green, now).streak, 2);
});
test('reject manual, wrong branch, rerun, incomplete or duplicate evidence', () => {
  for (const change of [{event: 'workflow_dispatch'}, {head_branch: 'feature'}, {run_attempt: 2}, {status: 'in_progress'}])
    assert.equal(venueWeek([...runs.slice(0, 6), {...runs[6], ...change}], () => green, now).streak, 0);
  assert.equal(venueWeek([...runs, runs[6]], () => green, now).streak, 0);
});
