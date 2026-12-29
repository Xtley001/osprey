import { describe, expect, it } from 'vitest';
import { Shadow, type ShadowRecord } from '@osprey/engine/src/shadow';
import { FUNDING_CASES, runScenario } from '../src/shadowScenarios.js';

describe('P1-12: paper and live measure the entry margin buffer the same way', () => {
  it.each([98, 99])('checks entry pauses at a %i percent threshold', async liquidationBufferPct => {
    const on = Shadow.inMemory()!;
    const schedule = FUNDING_CASES[0];
    await runScenario('flat', { ...schedule, config: { ...schedule.config, liquidationBufferPct } }, on);
    const guard = on.lines.find((l): l is ShadowRecord => l.decision === 'margin.guard' && Number(l.inputs.positions) > 0)!;
    expect(guard.old.entriesPaused).toBe(liquidationBufferPct === 99);
    expect(guard.old.entriesPaused).toBe(guard.new.entriesPaused);
  }, 60_000);

  it('the paper cycle passes the maintenance-margin buffer, as testnet and live do', async () => {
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
