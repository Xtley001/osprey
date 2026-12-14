import { describe, expect, it } from 'vitest';
import { compareField, jsonValue, fromJsonValue, TOLERANCES } from '../src/shadow/compare';
import { assertNoSecrets, type ShadowRecord } from '../src/shadow/record';

describe('compareField', () => {
  it('numbers match within abs or rel tolerance, and not beyond', () => {
    expect(compareField(0.0023, 0.0023 * (1 + 5e-13), 'cost').equal).toBe(true);
    expect(compareField(0.0023, 0.0023 * (1 + 5e-9), 'cost').equal).toBe(false);
    expect(compareField(1e-20, 0, 'rate').equal).toBe(true);
    expect(compareField(100, 100.5, 'pct')).toMatchObject({ equal: false, abs: 0.5 });
  });
  it('null, undefined and Infinity all mean "never" and equal each other only', () => {
    expect(compareField(Infinity, null, 'hours').equal).toBe(true);
    expect(compareField(undefined, null, 'exact').equal).toBe(true);
    expect(compareField(0, null, 'hours').equal).toBe(false);
  });
  it('exact fields compare with Object.is', () => {
    expect(compareField('ENTER', 'ENTER', 'exact').equal).toBe(true);
    expect(compareField(true, false, 'exact').equal).toBe(false);
    expect(compareField(3, 3.0000001, 'exact').equal).toBe(false);
  });
  it('every tolerance states why', () => {
    for (const t of Object.values(TOLERANCES)) expect(t.why.length).toBeGreaterThan(20);
  });
  it('non-finite numbers survive the JSON round trip', () => {
    for (const v of [Infinity, -Infinity, NaN, 1.5, null, 'HOT', true])
      expect(Object.is(fromJsonValue(jsonValue(v)), v)).toBe(true);
  });
});

describe('assertNoSecrets', () => {
  const base: ShadowRecord = { v: 1, timestamp: 0, decision: 'regime', subject: '', inputs: {}, old: {}, new: {}, diff: {}, match: true };
  it('accepts an ordinary record', () => { expect(() => assertNoSecrets(base)).not.toThrow(); });
  it('refuses addresses, 32-byte hex and secret-named fields', () => {
    expect(() => assertNoSecrets({ ...base, inputs: { x: '0x' + 'ab'.repeat(20) } })).toThrow();
    expect(() => assertNoSecrets({ ...base, inputs: { x: 'cd'.repeat(32) } })).toThrow();
    expect(() => assertNoSecrets({ ...base, inputs: { agentPrivateKey: 1 } })).toThrow();
  });
});
