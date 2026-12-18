/**
 * `osprey shadow-report` and `osprey shadow-check` (PLAN L8.3, L8.4).
 * Neither needs keys or the network.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Shadow, buildReport, formatReport, readShadowFile, CYCLES_PER_DAY, MIN_COVERAGE, type ShadowLine, type ShadowReport } from '@osprey/engine/src/shadow';
import { formatViolations } from '@osprey/engine/src/testing';
import { runAllScenarios } from './shadowScenarios.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const SHADOW_REPORT_USAGE = 'Usage: osprey shadow-report [--date YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD] [--dir DIR] [--out FILE.md]';

/** Where records live: OSPREY_SHADOW_DIR, else <dir of OSPREY_STATE>/shadow. */
export function shadowDir(env: Record<string, string | undefined>) {
  return resolve(env.OSPREY_SHADOW_DIR ?? join(dirname(resolve(env.OSPREY_STATE ?? '.osprey/paper.sqlite')), 'shadow'));
}

/** Check each completed UTC day independently. Excess cycles cannot offset an outage. */
export function shadowWeek(dir: string, now = Date.now()) {
  const days = Array.from({ length: 7 }, (_, i) =>
    new Date(now - (7 - i) * 86_400_000).toISOString().slice(0, 10));
  const checks = days.map(day => {
    const path = join(dir, 'reports', day + '.json');
    if (!existsSync(path)) return { day, clean: false, detail: 'missing report' };
    try {
      const r: ShadowReport = JSON.parse(readFileSync(path, 'utf8'));
      if (r.kind !== 'osprey-shadow-report' || r.version !== 1 ||
          !Array.isArray(r.days) || r.days.length !== 1 || r.days[0] !== day ||
          r.expectedCycles !== CYCLES_PER_DAY || !Number.isSafeInteger(r.cycles) || r.cycles < 0 ||
          r.coverage !== r.cycles / CYCLES_PER_DAY || !Array.isArray(r.reasons) || !r.totals)
        return { day, clean: false, detail: 'invalid or misdated report' };
      const clean = r.clean === true && r.reasons.length === 0 && r.coverage >= MIN_COVERAGE &&
        r.totals.UNEXPLAINED === 0 && r.totals['unit/interval'] === 0 &&
        Number.isSafeInteger(r.totals.compared) && r.totals.compared > 0;
      return { day, clean, detail: r.reasons.join(', ') || (clean ? 'clean' : 'failed report checks') };
    } catch {
      return { day, clean: false, detail: 'unreadable report' };
    }
  });
  const streak = checks.reduce((n, check) => check.clean ? n + 1 : 0, 0);
  return { checks, streak, ready: streak === 7 };
}

export function shadowWeekCommand(args: string[]) {
  if (args.length && (args.length !== 2 || args[0] !== '--dir' || !args[1]))
    throw new Error('Usage: osprey shadow-week [--dir DIR]');
  const result = shadowWeek(args[1] ?? shadowDir(process.env));
  for (const check of result.checks) console.log(check.day, check.detail);
  console.log(`Consecutive clean UTC days: ${result.streak}/7`);
  if (!result.ready) process.exitCode = 1;
}

function daysBetween(from: string, to: string) {
  const out: string[] = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function parse(args: string[]) {
  const opts: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith('--') || args[i + 1] === undefined) throw new Error(SHADOW_REPORT_USAGE);
    opts[args[i].slice(2)] = args[i + 1];
  }
  for (const k of Object.keys(opts)) if (!['date', 'from', 'to', 'dir', 'out'].includes(k)) throw new Error(SHADOW_REPORT_USAGE);
  return opts;
}

/**
 * Report on one UTC day (default: yesterday, the last complete day) or a range.
 * Writes <dir>/reports/<range>.md and .json. Exit code 1 when not clean.
 */
export function shadowReportCommand(args: string[], env = process.env, now = Date.now()) {
  const o = parse(args);
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const from = o.date ?? o.from ?? yesterday;
  const to = o.date ?? o.to ?? from;
  if (!DAY.test(from) || !DAY.test(to) || from > to || (o.date && (o.from || o.to))) throw new Error(SHADOW_REPORT_USAGE);
  const dir = o.dir ? resolve(o.dir) : shadowDir(env);
  const days = daysBetween(from, to);
  const lines: ShadowLine[] = [];
  const files = existsSync(dir) ? readdirSync(dir) : [];
  for (const day of days) if (files.includes(day + '.jsonl')) lines.push(...readShadowFile(join(dir, day + '.jsonl')));
  const report = buildReport(lines, days);
  const text = formatReport(report);
  const name = from === to ? from : `${from}_${to}`;
  const out = resolve(o.out ?? join(dir, 'reports', name + '.md'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  writeFileSync(out.replace(/\.md$/, '') + '.json', JSON.stringify(report, null, 2) + '\n');
  console.log(text);
  console.log(`Wrote ${out}`);
  if (!report.clean) process.exitCode = 1;
  return report;
}

/**
 * The L8.4 gate on the recorded set: every scenario with shadow off and on.
 * Fails on any UNEXPLAINED or unverdicted unit difference, any invariant
 * violation, or any difference in the orders the executor received.
 */
export async function shadowCheckCommand(args: string[]) {
  const out = args[0] === '--out' ? args[1] : undefined;
  if (args.length && (!out || args.length !== 2)) throw new Error('Usage: osprey shadow-check [--out FILE.md]');
  const on = Shadow.inMemory();
  if (!on) throw new Error('fundingkit did not load; shadow-check needs it');
  const off = await runAllScenarios();
  const shadowed = await runAllScenarios(on);
  const problems: string[] = [];
  for (let i = 0; i < off.length; i++) {
    if (JSON.stringify(off[i].orders) !== JSON.stringify(shadowed[i].orders)) problems.push(`${off[i].name}: orders differ with shadow on`);
    if (off[i].finalState !== shadowed[i].finalState) problems.push(`${off[i].name}: final state differs with shadow on`);
    if (shadowed[i].violations.length) problems.push(`${off[i].name}: invariants\n${formatViolations(shadowed[i].violations)}`);
  }
  const report = buildReport(on.lines, []);
  const orders = off.reduce((s, r) => s + r.orders.length, 0);
  const text = formatReport(report) + `\n## Gate\n\nScenarios ${off.length}, orders and cancels ${orders} (identical with shadow on: ` +
    `${problems.some(p => p.includes('differ')) ? 'NO' : 'yes'}), invariant violations ` +
    `${shadowed.reduce((s, r) => s + r.violations.length, 0)}.\n` + (problems.length ? '\n' + problems.join('\n') + '\n' : '');
  console.log(text);
  if (out) { writeFileSync(resolve(out), text); console.log('Wrote ' + resolve(out)); }
  if (!report.clean || problems.length) process.exitCode = 1;
  return { report, problems };
}

// ── Read-only shadow run (L8.5) ──────────────────────────────────────────────

/** Environment variables that could hold a key. Shadow mode refuses to start if any is set. */
const KEY_LIKE = /PRIVATE_KEY|MNEMONIC|SECRET|SEED_PHRASE|API_SECRET/i;

/**
 * Read-only means no keys loaded and no orders placed. Throws unless the
 * environment is paper mode with no key-like variable set.
 */
export function assertReadOnly(env: Record<string, string | undefined>) {
  const mode = env.OSPREY_MODE ?? 'paper';
  if (mode !== 'paper') throw new Error(`Shadow run refused: OSPREY_MODE=${mode}. It runs read-only in paper mode only.`);
  const keys = Object.keys(env).filter(k => KEY_LIKE.test(k) && env[k]);
  if (keys.length) throw new Error(`Shadow run refused: ${keys.join(', ')} set. Shadow mode loads no keys; unset them.`);
}

/**
 * A fetch that refuses every request to an order endpoint (Hyperliquid's
 * POST /exchange: orders, cancels, transfers, leverage). Market data (/info)
 * passes through.
 */
export function noOrdersFetch(inner: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/\/exchange\/?(\?|$)/.test(new URL(url, 'http://x').pathname + '?')) throw new Error('Shadow run: order endpoint refused (' + url + ')');
    return inner(input, init);
  }) as typeof fetch;
}

/** Install the guard and prove it holds before the first cycle. */
export async function installNoOrdersGuard(exchangeUrl: string) {
  globalThis.fetch = noOrdersFetch(globalThis.fetch);
  try {
    await fetch(exchangeUrl, { method: 'POST', body: '{}' });
  } catch (e) {
    if (String(e).includes('order endpoint refused')) return;
    throw e;
  }
  throw new Error('Shadow run refused: the order-endpoint guard did not hold');
}

export interface ShadowRunOptions {
  /** Market frames; default live Hyperliquid data via marketFrame(). */
  load?: () => Promise<import('./paper.js').MarketFrame>;
  /** Stop after this many cycles (tests); default run until SIGINT/SIGTERM. */
  cycles?: number;
  now?: () => number;
  intervalMs?: number;
}

/**
 * `osprey shadow`: the paper runner on live market data with shadow mode on.
 * Paper fills only (FakeHyperliquid), no keys, no order endpoint. Refuses to
 * start if fundingkit cannot load: a shadow run without fundingkit records nothing.
 */
export async function shadowRunCommand(env: Record<string, string | undefined> = process.env, opts: ShadowRunOptions = {}) {
  assertReadOnly(env);
  const { HL_REST_URL, RATE_POLL_INTERVAL } = await import('@osprey/engine');
  await installNoOrdersGuard(HL_REST_URL + '/exchange');
  const path = resolve(env.OSPREY_STATE ?? '.osprey/shadow.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  const shadow = Shadow.fromEnv({ ...env, OSPREY_SHADOW: 'on' }, dirname(path));
  if (!shadow) throw new Error('Shadow run refused: fundingkit did not load (see the warning above)');
  const { Runner } = await import('./runner.js');
  const { marketFrame } = await import('./paper.js');
  const { OutageCache } = await import('./outage.js');
  const outage = new OutageCache(Number(env.OSPREY_OUTAGE_HOURS ?? 24));
  const load = opts.load ?? (() => marketFrame(outage));
  const now = opts.now ?? Date.now;
  const runner = new Runner(path, undefined, now(), true, e => console.log(JSON.stringify(e)), 'paper', shadow);
  console.log(JSON.stringify({ type: 'SHADOW_STARTED', state: path, records: shadowDir({ ...env, OSPREY_STATE: path }),
    readOnly: { keys: 'none', orders: 'paper only; /exchange refused' } }));
  let done = 0;
  try {
    await new Promise<void>(finish => {
      let active = false;
      const tick = async () => {
        if (active) return;
        active = true;
        try { await runner.cycle(load, now()); }
        catch (e) { console.error(JSON.stringify({ type: 'SHADOW_CYCLE_ERROR', message: String(e) })); }
        finally { active = false; }
        if (opts.cycles !== undefined && ++done >= opts.cycles) stop();
      };
      const timer = setInterval(() => void tick(), opts.intervalMs ?? RATE_POLL_INTERVAL);
      const stop = () => { clearInterval(timer); finish(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      void tick();
    });
  } finally { runner.db.close(); }
  return { cycles: done, shadow: shadow.stats };
}
