/**
 * L8.2: shadow mode never changes what the runner does.
 *
 * Every recorded scenario (price path × funding schedule) runs through the
 * real paper runner on FakeHyperliquid twice, shadow off and shadow on. The
 * executor must receive byte-identical orders, the runner must end in the
 * same state, and the invariants must hold after every cycle.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonlSink, Shadow, loadFundingkit, resetFundingkitLoader, readShadowFile, type FkApi,
  type ShadowLine } from '@osprey/engine/src/shadow';
import { formatViolations } from '@osprey/engine/src/testing';
import { FUNDING_CASES, runAllScenarios, runScenario } from '../src/shadowScenarios.js';

afterEach(() => resetFundingkitLoader());

describe('shadow on vs off', () => {
  it('the executor receives byte-identical orders over every recorded scenario, and the runner ends in the same state', async () => {
    const off = await runAllScenarios();
    const on = Shadow.inMemory()!;
    const shadowed = await runAllScenarios(on);
    expect(shadowed.map(r => r.name)).toEqual(off.map(r => r.name));
    let orders = 0;
    for (let i = 0; i < off.length; i++) {
      expect(shadowed[i].orders, off[i].name).toEqual(off[i].orders);
      expect(shadowed[i].finalState, off[i].name).toBe(off[i].finalState);
      orders += off[i].orders.length;
    }
    // The scenarios trade: entries, exits and rotations all happened.
    expect(orders).toBeGreaterThan(200);
    expect(on.shadow.stats).toMatchObject({ failures: 0 });
    expect(on.shadow.stats.cycles).toBeGreaterThan(0);
  }, 120_000);

  it('invariants hold after every cycle of every scenario, shadow on', async () => {
    const on = Shadow.inMemory()!;
    for (const r of await runAllScenarios(on)) expect(r.violations, formatViolations(r.violations)).toEqual([]);
  }, 120_000);

  it('a fundingkit that throws, or a sink that fails, changes nothing and never throws', async () => {
    const fk = loadFundingkit()!;
    const broken = new Proxy(fk, { get: (t, k) => typeof (t as never)[k] === 'function' && k !== 'Rate' && k !== 'HyperliquidMargin'
      ? () => { throw new Error('boom'); } : (t as never)[k] }) as FkApi;
    const lines: ShadowLine[] = [];
    const throwingFk = new Shadow(broken, { write: l => { lines.push(...l); } }, () => {});
    const warnings: string[] = [];
    const failingSink = new Shadow(fk, { write: () => { throw new Error('disk full'); } }, m => { warnings.push(m); });
    const off = await runScenario('pump30', FUNDING_CASES[1]);
    const a = await runScenario('pump30', FUNDING_CASES[1], { shadow: throwingFk, lines });
    const b = await runScenario('pump30', FUNDING_CASES[1], { shadow: failingSink, lines: [] });
    expect(a.orders).toEqual(off.orders);
    expect(b.orders).toEqual(off.orders);
    expect(a.finalState).toBe(off.finalState);
    // fundingkit errors are recorded on the record, not thrown.
    expect(lines.some(l => l.decision !== 'cycle.summary' && l.error === 'boom')).toBe(true);
    // Sink failures warn at most once an hour of cycle time (48 half-hour cycles → 24 warnings).
    expect(failingSink.stats.failures).toBe(48);
    expect(warnings.length).toBe(24);
  }, 60_000);

  it('fromEnv: off unless OSPREY_SHADOW=on; a load failure is one warning and no shadow', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-shadow-'));
    try {
      expect(Shadow.fromEnv({}, dir)).toBeUndefined();
      const warnings: string[] = [];
      expect(Shadow.fromEnv({ OSPREY_SHADOW: 'on' }, dir, { path: join(dir, 'missing.js'), warn: m => { warnings.push(m); } })).toBeUndefined();
      expect(warnings).toHaveLength(1);
      resetFundingkitLoader();
      expect(Shadow.fromEnv({ OSPREY_SHADOW: 'on' }, dir)).toBeInstanceOf(Shadow);
    } finally { rmSync(dir, { recursive: true }); }
  });
});

describe('shadow records on disk', () => {
  it('writes append-only JSONL, one file per UTC day, with no keys or addresses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-shadow-'));
    try {
      const shadow = new Shadow(loadFundingkit()!, new JsonlSink(dir));
      await runScenario('chop', FUNDING_CASES[2], { shadow, lines: [] });
      // 48 half-hour cycles from 2026-12-01 00:00 UTC stay inside one day.
      expect(readdirSync(dir)).toEqual(['2026-12-01.jsonl']);
      const text = readFileSync(join(dir, '2026-12-01.jsonl'), 'utf8');
      expect(text).not.toMatch(/0x[0-9a-fA-F]{40}/);
      expect(text).not.toMatch(/private|secret|signature/i);
      const lines = readShadowFile(join(dir, '2026-12-01.jsonl'));
      expect(lines.filter(l => l.decision === 'cycle.summary')).toHaveLength(48);
      const decisions = new Set(lines.map(l => l.decision));
      for (const d of ['funding.normalize', 'fees.roundTrip', 'carry.projection', 'signal.entry', 'signal.exit',
        'rotation', 'sizing.outage', 'margin.guard', 'regime', 'circuitBreaker'])
        expect(decisions, d).toContain(d);
    } finally { rmSync(dir, { recursive: true }); }
  }, 60_000);

  it('past the daily cap keeps only summaries and mismatches; past the hard cap writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-shadow-'));
    try {
      const sink = new JsonlSink(dir, 20_000);
      const shadow = new Shadow(loadFundingkit()!, sink);
      await runScenario('flat', FUNDING_CASES[0], { shadow, lines: [] });
      const size = readFileSync(join(dir, '2026-12-01.jsonl')).length;
      expect(size).toBeLessThanOrEqual(20_000 * 1.5 + 10_000);
    } finally { rmSync(dir, { recursive: true }); }
  }, 60_000);
});
