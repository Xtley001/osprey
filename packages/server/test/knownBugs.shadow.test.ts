/**
 * Osprey bugs found by shadow mode (PLAN.md section A). Each `it.fails`
 * asserts the correct behaviour and flips to `it` when the bug is fixed.
 */
import { describe, expect, it } from 'vitest';
import { Shadow, type ShadowRecord } from '@osprey/engine/src/shadow';
import { FUNDING_CASES, runScenario } from '../src/shadowScenarios.js';

describe('P1-12: paper and live measure the entry margin buffer the same way', () => {
  // runHarvestCycle pauses entries when accountMarginBuffer < liquidationBufferPct. liveCycle passes
  // 100 × (1 − maintenance / account value); the paper cycle passes 100 × (1 − initial margin / account
  // value). Paper is meant to rehearse live, so the same account must give the same buffer.
  it.fails('the paper cycle passes the maintenance-margin buffer, as testnet and live do', async () => {
    const on = Shadow.inMemory()!;
    await runScenario('flat', FUNDING_CASES[0], on);
    const guards = on.lines.filter((l): l is ShadowRecord => l.decision === 'margin.guard' && Number(l.inputs.positions) > 0);
    expect(guards.length).toBeGreaterThan(0);
    for (const g of guards) {
      const av = Number(g.inputs.accountValue);
      const live = 100 * (1 - Number(g.inputs.maintenanceMargin) / av);
      expect(Number(g.old.bufferPct)).toBeCloseTo(live, 9);
    }
  }, 60_000);
});
