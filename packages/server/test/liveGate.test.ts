/**
 * The live-mode gate. Mainnet endpoints (no testnet flag in this file); no
 * test here reaches the network. Agent checks use a local fake venue.
 */
import { PassThrough } from 'node:stream';
import { Wallet } from 'ethers';
import { FakeHyperliquid, standardVenueConfig } from '@osprey/engine/src/testing';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HL_CUM_FUNDING_POSITIVE_MEANS } from '@osprey/engine';
import { LIVE_CAP_LIMIT_USD, checkSoakReport, confirmationPhrase, liveCapFromEnv, liveCaps, typedConfirmation } from '../src/liveGate.js';
import { soakCriteria, type SoakReport } from '../src/soak.js';
import { main } from '../src/cli.js';

const HOUR = 3600_000;
const now = Date.UTC(2026, 11, 20);

function passingReport(over: Partial<SoakReport> = {}): SoakReport {
  const base = { kind: 'osprey-soak-report' as const, version: 1 as const, generatedAt: now - HOUR, mode: 'testnet',
    source: 'https://api.hyperliquid-testnet.xyz', account: '0x' + 'a1'.repeat(20), cumFundingPositiveMeans: HL_CUM_FUNDING_POSITIVE_MEANS,
    since: now - 80 * HOUR, lastCycle: now - 2 * HOUR, hours: 78, cycles: 9000, entries: 12, exits: 11, rotations: 2, trades: 25,
    reconciles: 8999, mismatches: 0, maxUnexplainedUsd: 0, blocked: null, lastReconciledAt: now - 2 * HOUR, heartbeatsMissed: 0,
    openPositions: 1, unknownRecords: [], ...over };
  const criteria = soakCriteria(base);
  return { ...base, criteria, pass: criteria.every(c => c.ok) };
}

describe('live cap', () => {
  it(`is required and at most $${LIVE_CAP_LIMIT_USD} unless overridden`, () => {
    expect(() => liveCapFromEnv({})).toThrow('OSPREY_LIVE_CAP_USD');
    expect(() => liveCapFromEnv({ OSPREY_LIVE_CAP_USD: '0' })).toThrow('OSPREY_LIVE_CAP_USD');
    expect(liveCapFromEnv({ OSPREY_LIVE_CAP_USD: '200' })).toBe(200);
    expect(() => liveCapFromEnv({ OSPREY_LIVE_CAP_USD: '201' })).toThrow('OVERRIDE');
    expect(() => liveCapFromEnv({ OSPREY_LIVE_CAP_USD: '201', OSPREY_LIVE_CAP_OVERRIDE: 'true' })).toThrow('OVERRIDE');
    expect(liveCapFromEnv({ OSPREY_LIVE_CAP_USD: '1000', OSPREY_LIVE_CAP_OVERRIDE: '1' })).toBe(1000);
  });

  it('bounds the order caps', () => {
    const env = { OSPREY_CAP_POSITION_USD: '100', OSPREY_CAP_TOTAL_USD: '300', OSPREY_CAP_ORDERS_PER_MINUTE: '10' };
    expect(() => liveCaps(env, 200)).toThrow('exceeds OSPREY_LIVE_CAP_USD');
    expect(liveCaps({ ...env, OSPREY_CAP_TOTAL_USD: '200' }, 200)).toEqual({ maxPositionUsd: 100, maxTotalUsd: 200, maxOrdersPerMinute: 10 });
  });
});

describe('soak report check', () => {
  const check = (r: unknown) => checkSoakReport(JSON.stringify(r), now);

  it('accepts a passing report', () => {
    expect(check(passingReport())).toMatchObject({ ok: true });
  });

  it('re-derives every criterion instead of trusting the verdict', () => {
    const short = { ...passingReport({ since: now - 12 * HOUR, hours: 10 }), pass: true };
    expect(check(short)).toEqual({ ok: false, reason: 'criteria not met: duration' });
    const mismatch = { ...passingReport({ mismatches: 1 }), pass: true };
    expect(check(mismatch)).toEqual({ ok: false, reason: 'criteria not met: no mismatches' });
    const unexplained = { ...passingReport({ maxUnexplainedUsd: 0.01 }), pass: true };
    expect(check(unexplained)).toEqual({ ok: false, reason: 'criteria not met: unexplained balance' });
    const paper = { ...passingReport({ mode: 'paper' }), pass: true };
    expect(check(paper)).toEqual({ ok: false, reason: 'criteria not met: testnet' });
  });

  it('rejects edited numbers, stale reports and another sign constant', () => {
    expect(check({ ...passingReport(), hours: 100 })).toMatchObject({ ok: false, reason: 'hours do not match the window' });
    expect(check({ ...passingReport(), trades: 40 })).toMatchObject({ ok: false, reason: 'trade counts do not add up' });
    expect(check(passingReport({ generatedAt: now - 31 * 24 * HOUR }))).toMatchObject({ ok: false, reason: expect.stringContaining('30 days') });
    const flipped = HL_CUM_FUNDING_POSITIVE_MEANS === 'paid' ? 'received' : 'paid';
    expect(check(passingReport({ cumFundingPositiveMeans: flipped }))).toMatchObject({ ok: false, reason: expect.stringContaining('sign') });
    expect(checkSoakReport('{"pass":true}', now)).toMatchObject({ ok: false });
    expect(checkSoakReport('not json', now)).toMatchObject({ ok: false });
  });
});

describe('typed confirmation', () => {
  const phrase = confirmationPhrase('0xabc', 200);
  function tty(answer: string) {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    setTimeout(() => input.end(answer + '\n'), 5);
    return input;
  }
  it('accepts only the exact phrase on an interactive terminal', async () => {
    expect(phrase).toBe('LIVE 0xabc 200');
    expect(await typedConfirmation(phrase, tty('LIVE 0xabc 200'), new PassThrough())).toBe(true);
    expect(await typedConfirmation(phrase, tty('yes'), new PassThrough())).toBe(false);
    expect(await typedConfirmation(phrase, tty('LIVE 0xabc 2000'), new PassThrough())).toBe(false);
    const piped = Object.assign(new PassThrough(), { isTTY: false });
    piped.end(phrase + '\n');
    expect(await typedConfirmation(phrase, piped, new PassThrough())).toBe(false);
  });
});

describe('osprey run in live mode', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const env = (extra: Record<string, string>) => {
    process.env = { ...saved, OSPREY_MODE: 'live', OSPREY_STATE: join(mkdtempSync(join(tmpdir(), 'osprey-live-')), 'live.sqlite'),
      OSPREY_CAP_POSITION_USD: '100', OSPREY_CAP_TOTAL_USD: '200', OSPREY_CAP_ORDERS_PER_MINUTE: '10', ...extra };
  };

  it('refuses without a cap, above the cap limit, without a passing soak report, or unconfirmed', async () => {
    env({});
    await expect(main(['run'])).rejects.toThrow('OSPREY_LIVE_CAP_USD');
    env({ OSPREY_LIVE_CAP_USD: '500' });
    await expect(main(['run'])).rejects.toThrow('OVERRIDE');
    env({ OSPREY_LIVE_CAP_USD: '200' });
    await expect(main(['run'])).rejects.toThrow('OSPREY_SOAK_REPORT');
    const dir = mkdtempSync(join(tmpdir(), 'osprey-soak-'));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ ...passingReport({ generatedAt: Date.now(), trades: 3, entries: 3, exits: 0, rotations: 0 }), pass: true }));
    env({ OSPREY_LIVE_CAP_USD: '200', OSPREY_SOAK_REPORT: bad });
    await expect(main(['run'])).rejects.toThrow('criteria not met: trades');
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(passingReport({ generatedAt: Date.now() })));
    env({ OSPREY_LIVE_CAP_USD: '200', OSPREY_SOAK_REPORT: good });
    await expect(main(['run'])).rejects.toThrow('not confirmed');          // test stdin is not a terminal
  });

  it.each(['account', 'unapproved', 'expired'])('refuses an %s key before starting the watchdog', async kind => {
    const wallet = Wallet.createRandom();
    const account = kind === 'account' ? wallet.address.toLowerCase() : Wallet.createRandom().address;
    const agents = kind === 'unapproved' ? [] : [{ address: wallet.address, validUntil: kind === 'expired' ? 1 : Date.now() + HOUR }];
    const venue = new FakeHyperliquid(standardVenueConfig({ agents }));
    const request = vi.fn(venue.fetch);
    vi.stubGlobal('fetch', request);
    const report = join(mkdtempSync(join(tmpdir(), 'osprey-agent-')), 'report.json');
    writeFileSync(report, JSON.stringify(passingReport({ generatedAt: Date.now() })));
    env({ OSPREY_LIVE_CAP_USD: '200', OSPREY_SOAK_REPORT: report,
      OSPREY_ACCOUNT_ADDRESS: account, OSPREY_AGENT_PRIVATE_KEY: wallet.privateKey });
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => { throw new Error('watchdog started'); });
    await expect(main(['watch'])).rejects.toThrow(kind === 'account' ? 'account key' : 'not approved');
    expect('OSPREY_AGENT_PRIVATE_KEY' in process.env).toBe(false);
    if (kind === 'account') expect(request).not.toHaveBeenCalled();
  });

  it('refuses testnet tools in live mode', async () => {
    env({ OSPREY_LIVE_CAP_USD: '200' });
    await expect(main(['verify-testnet'])).rejects.toThrow('OSPREY_MODE=testnet');
  });
});
