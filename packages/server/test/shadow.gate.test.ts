/**
 * L8.4 gate on the recorded set: zero UNEXPLAINED differences, no unit
 * difference without a verdict, and every difference carries a written verdict.
 */
import { expect, it } from 'vitest';
import { Shadow, buildReport, EXPLANATIONS } from '@osprey/engine/src/shadow';
import { runAllScenarios } from '../src/shadowScenarios.js';

it('the recorded scenarios have zero UNEXPLAINED shadow differences', async () => {
  const on = Shadow.inMemory()!;
  const results = await runAllScenarios(on);
  const report = buildReport(on.lines, []);
  expect(report.unexplained.map(r => `${r.decision} ${r.subject} ${JSON.stringify(r.diff)}`)).toEqual([]);
  expect(report.totals.UNEXPLAINED).toBe(0);
  expect(report.totals['unit/interval']).toBe(0);
  expect(report.clean).toBe(true);
  // Every decision type was exercised.
  for (const [d, s] of Object.entries(report.decisions)) if (d !== 'stats.ema') expect(s.compared, d).toBeGreaterThan(0);
  // Each verdict found names who is right.
  for (const v of report.verdicts) expect(EXPLANATIONS.find(e => e.id === v.id)?.verdict.kind).toBeDefined();
  expect(results.every(r => r.violations.length === 0)).toBe(true);
}, 120_000);
