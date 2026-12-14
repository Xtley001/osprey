/**
 * L8.5: the shadow run is read-only — no keys loaded, no orders placed — and
 * refuses to start otherwise.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetFundingkitLoader } from '@osprey/engine/src/shadow';
import { assertReadOnly, noOrdersFetch, shadowReportCommand, shadowRunCommand } from '../src/shadowCli.js';
import { FUNDING_CASES, scenarioFrame } from '../src/shadowScenarios.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; resetFundingkitLoader(); process.exitCode = 0; });

describe('read-only assertions', () => {
  it('refuses any mode but paper', () => {
    expect(() => assertReadOnly({ OSPREY_MODE: 'testnet' })).toThrow(/paper mode only/);
    expect(() => assertReadOnly({ OSPREY_MODE: 'live' })).toThrow(/paper mode only/);
    expect(() => assertReadOnly({})).not.toThrow();
  });
  it('refuses to start with any key-like variable set', () => {
    expect(() => assertReadOnly({ OSPREY_AGENT_PRIVATE_KEY: '0x' + '1'.repeat(64) })).toThrow(/OSPREY_AGENT_PRIVATE_KEY/);
    expect(() => assertReadOnly({ SOME_MNEMONIC: 'a b c' })).toThrow(/SOME_MNEMONIC/);
    expect(() => assertReadOnly({ OSPREY_AGENT_PRIVATE_KEY: '' })).not.toThrow();
  });
  it('the order guard refuses /exchange and lets /info through', async () => {
    const seen: string[] = [];
    const f = noOrdersFetch((async (u: string) => { seen.push(u); return new Response('{}'); }) as typeof fetch);
    await expect(f('https://api.hyperliquid.xyz/exchange', { method: 'POST' })).rejects.toThrow(/order endpoint refused/);
    await expect(f('https://api.hyperliquid.xyz/exchange/', { method: 'POST' })).rejects.toThrow(/order endpoint refused/);
    await f('https://api.hyperliquid.xyz/info', { method: 'POST' });
    expect(seen).toEqual(['https://api.hyperliquid.xyz/info']);
  });
  it('the command refuses to start with a key set, before touching state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-shadow-run-'));
    try {
      await expect(shadowRunCommand({ OSPREY_STATE: join(dir, 's.sqlite'), OSPREY_AGENT_PRIVATE_KEY: 'x' })).rejects.toThrow(/refused/);
      expect(existsSync(join(dir, 's.sqlite'))).toBe(false);
    } finally { rmSync(dir, { recursive: true }); }
  });
});

describe('shadow run → daily report', () => {
  it('runs paper cycles with shadow on, writes the day file, and the report reads it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osprey-shadow-run-'));
    try {
      let t = Date.UTC(2026, 11, 14, 0, 0, 0);
      let step = 0;
      const res = await shadowRunCommand({ OSPREY_STATE: join(dir, 'shadow.sqlite') }, {
        load: async () => scenarioFrame('chop', FUNDING_CASES[2], step++), cycles: 6, intervalMs: 1, now: () => (t += 30_000) });
      expect(res.cycles).toBe(6);
      expect(res.shadow).toMatchObject({ cycles: 6, failures: 0 });
      expect(readdirSync(join(dir, 'shadow'))).toContain('2026-12-14.jsonl');
      const report = shadowReportCommand(['--date', '2026-12-14', '--dir', join(dir, 'shadow')]);
      expect(report.cycles).toBe(6);
      expect(report.totals.UNEXPLAINED).toBe(0);
      // Six cycles are far short of a day: not clean on coverage alone.
      expect(report.reasons).toEqual([expect.stringMatching(/coverage/)]);
      expect(readdirSync(join(dir, 'shadow', 'reports')).sort()).toEqual(['2026-12-14.json', '2026-12-14.md']);
    } finally { rmSync(dir, { recursive: true }); }
  });
});
