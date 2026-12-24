import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { DEFAULT_EXEC_OPTIONS, FillRecorder, HL_IS_TESTNET, HyperliquidClient, HyperliquidExchange, RATE_POLL_INTERVAL,
  buildAgentSigner, enterPosition, exitPosition, hlInfo } from '@osprey/engine';
import { Shadow } from '@osprey/engine/src/shadow';
import { buildApp } from './app.js';
import { shadowCheckCommand, shadowReportCommand, shadowRunCommand, shadowWeekCommand } from './shadowCli.js';
import { marketFrame } from './paper.js';
import { OutageCache } from './outage.js';
import { Runner, type LiveVenue, type RunnerEvent, type RunnerMode } from './runner.js';
import { CappedExchange, capsFromEnv, fetchVenueEvents, readVenue, type Caps } from './live.js';
import { checkSoakReport, confirmationPhrase, liveCapFromEnv, liveCaps, typedConfirmation } from './liveGate.js';
import { formatSoakReport, soakReport } from './soak.js';
import { VERIFY_NETWORK, checkAgent, checkCumFundingSign, checkHedgeAliases, checkNetwork, requireApprovedAgent, verificationGap } from './verifyTestnet.js';

const USAGE = 'Usage: osprey run | watch | guard | verify-testnet [--probe COIN | --close-probe COIN] | soak-report [--out FILE] | ' +
  'shadow | shadow-report [--date D | --from D --to D] [--dir DIR] [--out FILE] | shadow-week [--dir DIR] | shadow-check [--out FILE]';

/** Account and agent key for venue-backed modes. The key is read once and removed from the environment. */
async function venueCredentials() {
  const account = process.env.OSPREY_ACCOUNT_ADDRESS ?? '';
  const key = process.env.OSPREY_AGENT_PRIVATE_KEY;
  delete process.env.OSPREY_AGENT_PRIVATE_KEY;
  if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new Error('Set OSPREY_ACCOUNT_ADDRESS to the account the agent trades');
  if (!key) throw new Error('Set OSPREY_AGENT_PRIVATE_KEY to an agent key approved by that account (never the account key)');
  const signer = await buildAgentSigner(key);
  return { account, signer, agent: await signer.getAddress() };
}

/** The order path for real orders: venue → caps → fee recording. */
function liveVenue(account: string, signer: Awaited<ReturnType<typeof buildAgentSigner>>, caps: Caps = capsFromEnv(process.env)): LiveVenue {
  const client = new HyperliquidClient();
  const capped = new CappedExchange(new HyperliquidExchange(account, signer, client), caps,
    async () => (await readVenue(account)).totalNotional);
  return { account, caps, exchange: new FillRecorder(capped), options: DEFAULT_EXEC_OPTIONS,
    read: () => readVenue(account), events: (start, end) => fetchVenueEvents(account, start, end, client) };
}

/**
 * Runs the testnet checks and records them. --probe / --close-probe open or
 * close the smallest hedged position (testnet only) so the cumFunding sign
 * has something to be measured on. The owner runs these; nothing here runs
 * on its own.
 */
async function verifyTestnet(runner: Runner, extra: string[]) {
  if (!HL_IS_TESTNET) throw new Error('verify-testnet runs only against testnet (OSPREY_MODE=testnet)');
  const { account, signer, agent } = await venueCredentials();
  const [flag, coin] = extra;
  if (flag === '--probe' || flag === '--close-probe') {
    if (!coin) throw new Error(USAGE);
    const venue = liveVenue(account, signer);
    if (flag === '--probe') {
      const mids = await hlInfo<Record<string, string>>({ type: 'allMids' });
      const px = Number(mids[coin]);
      if (!(px > 0)) throw new Error('No testnet price for ' + coin);
      const result = await enterPosition(venue.exchange, { coin, sz: 15 / px, hedge: true }, DEFAULT_EXEC_OPTIONS);
      console.log(JSON.stringify({ type: 'PROBE_OPENED', coin, result }));
    } else {
      const result = await exitPosition(venue.exchange, { coin, hedge: true, hedgeQty: await venue.exchange.hedgeBalance(coin) }, DEFAULT_EXEC_OPTIONS);
      console.log(JSON.stringify({ type: 'PROBE_CLOSED', coin, result }));
    }
    return;
  }
  if (flag) throw new Error(USAGE);
  const results = [checkNetwork(), await checkAgent(account, agent), await checkHedgeAliases(), await checkCumFundingSign(account)];
  for (const r of results) {
    runner.recordVerification(VERIFY_NETWORK, r.name, r.ok, r.detail);
    console.log(JSON.stringify({ type: 'VERIFICATION', ...r }));
  }
  const failed = results.filter(r => !r.ok).map(r => r.name);
  if (failed.length) throw new Error('Verification failed: ' + failed.join(', '));
  console.log(JSON.stringify({ type: 'VERIFIED', account, message: 'OSPREY_MODE=testnet osprey run may start' }));
}

/** Prints the A.4 soak criteria from a state file. No keys, no network. */
function soakReportCommand(extra: string[]) {
  const out = extra[0] === '--out' ? extra[1] : undefined;
  if (extra.length && (!out || extra.length !== 2)) throw new Error(USAGE);
  const path = resolve(process.env.OSPREY_STATE ?? '.osprey/testnet.sqlite');
  if (!existsSync(path)) throw new Error('No runner state at ' + path + ' (set OSPREY_STATE)');
  const runner = new Runner(path, undefined, Date.now(), false, () => {}, 'testnet');
  try {
    const report = soakReport(runner);
    console.log(formatSoakReport(report));
    if (out) {
      writeFileSync(resolve(out), JSON.stringify(report, null, 2) + '\n');
      console.log('Wrote ' + resolve(out));
    }
    if (!report.pass) process.exitCode = 1;
  } finally { runner.db.close(); }
}

export async function main(args: string[]) {
  const [command = 'run', ...extra] = args;
  if (command === '--help') { console.log(USAGE); return; }
  if (command === 'soak-report') return soakReportCommand(extra);
  if (command === 'shadow-report') { shadowReportCommand(extra); return; }
  if (command === 'shadow-week') { shadowWeekCommand(extra); return; }
  if (command === 'shadow-check') { await shadowCheckCommand(extra); return; }
  if (command === 'shadow') { if (extra.length) throw new Error(USAGE); await shadowRunCommand(); return; }
  if (!['run', 'watch', 'guard', 'testnet-guard', 'verify-testnet'].includes(command) || (extra.length && command !== 'verify-testnet'))
    throw new Error(USAGE);
  const isGuard = command === 'guard' || command === 'testnet-guard';
  const mode = (process.env.OSPREY_MODE ?? 'paper') as RunnerMode;
  if (mode !== 'paper' && mode !== 'testnet' && mode !== 'live') throw new Error('OSPREY_MODE must be paper, testnet or live');
  if (mode === 'testnet' && !HL_IS_TESTNET) throw new Error('OSPREY_MODE=testnet needs VITE_ENABLE_TESTNET=true (bin/osprey sets it)');
  if (mode === 'live' && HL_IS_TESTNET) throw new Error('OSPREY_MODE=live cannot run with testnet endpoints');
  if (command === 'verify-testnet' && mode !== 'testnet') throw new Error('verify-testnet needs OSPREY_MODE=testnet');
  if (isGuard && mode === 'paper') throw new Error('guard needs OSPREY_MODE=testnet or live');
  // Live gate (liveGate.ts): cap, soak report, then a typed confirmation before anything is built.
  let caps: Caps | undefined;
  if (mode === 'live' && !isGuard) {
    const cap = liveCapFromEnv(process.env);
    caps = liveCaps(process.env, cap);
    const file = process.env.OSPREY_SOAK_REPORT;
    if (!file || !existsSync(file)) throw new Error('Set OSPREY_SOAK_REPORT to a passing report from osprey soak-report --out');
    const soak = checkSoakReport(readFileSync(file, 'utf8'));
    if (!soak.ok) throw new Error('Soak report refused: ' + soak.reason);
    // `watch` only reduces exposure (dead-man flatten); `run` opens positions and must be confirmed.
    if (command === 'run' && !await typedConfirmation(confirmationPhrase(process.env.OSPREY_ACCOUNT_ADDRESS ?? '', cap)))
      throw new Error('Live mode not confirmed. It needs the exact phrase on an interactive terminal.');
  }
  const host = process.env.HOST ?? '127.0.0.1';
  if (!['localhost', '127.0.0.1', '::1'].includes(host) && !process.env.OSPREY_API_KEY)
    throw new Error('Set OSPREY_API_KEY before binding a network interface');
  const timeout = RATE_POLL_INTERVAL * Number(process.env.OSPREY_MISSED_CYCLES ?? 3);
  if (!Number.isSafeInteger(timeout) || timeout < RATE_POLL_INTERVAL) throw new Error('Invalid OSPREY_MISSED_CYCLES');
  const webhook = process.env.OSPREY_WEBHOOK_URL ? new URL(process.env.OSPREY_WEBHOOK_URL) : null;
  const path = resolve(process.env.OSPREY_STATE ?? `.osprey/${mode}.sqlite`);
  if (isGuard && !existsSync(path)) throw new Error(`Start the ${mode} runner first`);
  let guard = null;
  let venue: LiveVenue | undefined;
  if (isGuard) {
    const key = process.env.OSPREY_AGENT_PRIVATE_KEY;
    delete process.env.OSPREY_AGENT_PRIVATE_KEY;
    guard = await (await import('./testnetGuard.js')).testnetGuard(key, process.env.OSPREY_ACCOUNT_ADDRESS, mode as 'testnet' | 'live');
  } else if (mode === 'live') {
    const { account, signer, agent } = await venueCredentials();
    await requireApprovedAgent(account, agent);
    venue = liveVenue(account, signer, caps);
  }
  const hours = Number(process.env.OSPREY_OUTAGE_HOURS ?? 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > 360) throw new Error('OSPREY_OUTAGE_HOURS must be 1..360');
  mkdirSync(dirname(path), { recursive: true });
  // Logged once when committed; the webhook is retried from the outbox until it accepts.
  const runner = new Runner(path, async (event: RunnerEvent) => {
    if (!webhook) return;
    const response = await fetch(webhook, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(event), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Webhook rejected event');
  }, Date.now(), mode !== 'live' /* live never starts armed: arm, then enable */, event => console.log(JSON.stringify(event)), mode,
  // Shadow mode (L8, OSPREY_SHADOW=on): records each decision beside fundingkit's. Never changes one.
  command === 'run' ? Shadow.fromEnv(process.env, dirname(path)) : undefined);
  if (command === 'verify-testnet') {
    try { await verifyTestnet(runner, extra); } finally { runner.db.close(); }
    return;
  }
  // Venue-backed: refuse to start until the venue facts are verified for this account.
  if (mode === 'testnet' && !isGuard) {
    const { account, signer } = await venueCredentials();
    const gap = verificationGap(runner.verifications(VERIFY_NETWORK), account);
    if (gap) { runner.db.close(); throw new Error('Testnet runner refused: ' + gap); }
    venue = liveVenue(account, signer);
  }
  const outage = new OutageCache(hours);
  let watching: Promise<void> | undefined;
  const watch = () => watching ??= runner.watchdog(Date.now(), timeout, process.env.OSPREY_DEADMAN_FLATTEN === 'true',
    () => marketFrame(), venue?.exchange).finally(() => { watching = undefined; });
  const app = command === 'run' ? await buildApp(runner) : null;
  if (app) {
    const root = fileURLToPath(new URL('../../../apps/web/dist/', import.meta.url));
    if (existsSync(resolve(root, 'index.html'))) {
      await app.register(fastifyStatic, { root });
      app.get('/app', async (_req, reply) => reply.sendFile('index.html'));
      app.get('/app/*', async (_req, reply) => reply.sendFile('index.html'));
    }
    await app.listen({ host, port: Number(process.env.PORT ?? 8787) });
  }
  let active: Promise<void> | undefined;
  const report = (error: unknown) => console.error(JSON.stringify({ type: 'RUNNER_ERROR', message: String(error) }));
  const tick = () => {
    if (active) return;
    active = (async () => {
      void runner.deliver().catch(report);
      if (guard) { await guard(runner, Date.now(), timeout); return; }
      // In `run` the watchdog has its own timer so a hung cycle cannot delay it.
      if (app && venue) await runner.liveCycle(() => marketFrame(outage), venue);
      else if (app) await runner.cycle(() => marketFrame(outage));
      else await watch();
    })().catch(report).finally(() => { active = undefined; });
  };
  tick();
  const timer = setInterval(tick, RATE_POLL_INTERVAL);
  const monitor = app ? setInterval(() => void watch().catch(report), RATE_POLL_INTERVAL) : null;
  async function stop() {
    clearInterval(timer);
    if (monitor) clearInterval(monitor);
    await app?.close();
    await Promise.allSettled([active, watching, runner.deliver()]);
    runner.db.close();
  }
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
}
