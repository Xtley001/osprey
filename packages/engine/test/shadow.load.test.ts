/**
 * L8.1: fundingkit is optional at runtime. A missing or broken build must
 * cost one warning and nothing else.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FUNDINGKIT_WASM_DIR, loadFundingkit, resetFundingkitLoader } from '../src/shadow/fundingkit';
import { bpsFromDecimal, hourly, holdInterval, HOUR_MS } from '../src/shadow/units';

afterEach(() => resetFundingkitLoader());

describe('fundingkit loader', () => {
  it('loads the vendored WASM build and exposes the functions the shadow path uses', () => {
    const fk = loadFundingkit({ warn: () => { throw new Error('should not warn'); } });
    expect(fk).toBeDefined();
    const r = new fk!.Rate(0.0001, '1h');
    try {
      expect(fk!.breakevenHours(r, 0.0023)).toBeCloseTo(23, 12);
    } finally { r.free(); }
  });

  it('returns undefined and warns exactly once when the build cannot be loaded', () => {
    const warnings: string[] = [];
    const warn = (m: string) => { warnings.push(m); };
    const missing = join(FUNDINGKIT_WASM_DIR, 'does-not-exist.js');
    expect(loadFundingkit({ path: missing, warn })).toBeUndefined();
    expect(loadFundingkit({ path: missing, warn })).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/fundingkit unavailable.*shadow mode off/);
  });

  it('treats a module without the expected API as a load failure', () => {
    const warnings: string[] = [];
    // Any CommonJS module that is not fundingkit: its own package.json-less loader.
    const notFk = join(FUNDINGKIT_WASM_DIR, 'package.json');
    expect(loadFundingkit({ path: notFk, warn: m => { warnings.push(m); } })).toBeUndefined();
    expect(warnings[0]).toMatch(/missing .*netCarry/);
  });

  it('the vendored files match the pinned hashes in PIN.json', () => {
    const pin = JSON.parse(readFileSync(join(FUNDINGKIT_WASM_DIR, 'PIN.json'), 'utf8')) as
      { commit: string; files: Record<string, string> };
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(pin.files).sort()).toEqual(
      ['fundingkit_wasm.d.ts', 'fundingkit_wasm.js', 'fundingkit_wasm_bg.wasm', 'package.json']);
    for (const [name, sha] of Object.entries(pin.files)) {
      const actual = createHash('sha256').update(readFileSync(join(FUNDINGKIT_WASM_DIR, name))).digest('hex');
      expect(actual, name).toBe(sha);
    }
  });
});

describe('units (the one place Osprey units become fundingkit units)', () => {
  it('fees: Osprey decimals per side → fundingkit bps per side', () => {
    expect(bpsFromDecimal(0.00045)).toBeCloseTo(4.5, 12);
    expect(bpsFromDecimal(-0.00003)).toBeCloseTo(-0.3, 12);
    expect(() => bpsFromDecimal(NaN)).toThrow();
  });
  it('holds: Osprey hours → fundingkit interval in whole milliseconds', () => {
    expect(holdInterval(168)).toBe(168 * HOUR_MS);
    expect(holdInterval(1.5)).toBe(5_400_000);
    expect(() => holdInterval(0)).toThrow();
  });
  it('rates: Osprey hourly decimal → fundingkit Rate per 1h', () => {
    const fk = loadFundingkit()!;
    const r = hourly(fk, 0.0001);
    try {
      expect(r.value).toBe(0.0001);
      expect(r.intervalMs).toBe(HOUR_MS);
    } finally { r.free(); }
  });
});

describe('isolation from the web bundle and the live path', () => {
  it('the package entry point (imported by apps/web) does not reach the shadow module', () => {
    const index = readFileSync(join(__dirname, '../src/index.ts'), 'utf8');
    expect(index).not.toMatch(/shadow/);
  });
});
