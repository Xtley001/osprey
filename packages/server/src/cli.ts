import { mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { RATE_POLL_INTERVAL } from '@osprey/engine';
import { buildApp } from './app.js';
import { marketFrame } from './paper.js';
import { OutageCache } from './outage.js';
import { Runner, type RunnerEvent } from './runner.js';

export async function main(args: string[]) {
  const [command = 'run', ...extra] = args;
  if (command === '--help') { console.log('osprey run | watch | testnet-guard'); return; }
  if (!['run', 'watch', 'testnet-guard'].includes(command) || extra.length) throw new Error('Usage: osprey run | watch | testnet-guard');
  if ((process.env.OSPREY_MODE ?? 'paper') !== 'paper') throw new Error('Only paper mode is enabled in this release');
  const host = process.env.HOST ?? '127.0.0.1';
  if (!['localhost', '127.0.0.1', '::1'].includes(host) && !process.env.OSPREY_API_KEY)
    throw new Error('Set OSPREY_API_KEY before binding a network interface');
  const timeout = RATE_POLL_INTERVAL * Number(process.env.OSPREY_MISSED_CYCLES ?? 3);
  if (!Number.isSafeInteger(timeout) || timeout < RATE_POLL_INTERVAL) throw new Error('Invalid OSPREY_MISSED_CYCLES');
  const webhook = process.env.OSPREY_WEBHOOK_URL ? new URL(process.env.OSPREY_WEBHOOK_URL) : null;
  const path = resolve(process.env.OSPREY_STATE ?? '.osprey/paper.sqlite');
  if (command === 'testnet-guard' && !existsSync(path)) throw new Error('Start the testnet paper runner first');
  const guard = command === 'testnet-guard'
    ? await (await import('./testnetGuard.js')).testnetGuard(process.env.OSPREY_AGENT_PRIVATE_KEY) : null;
  const hours = Number(process.env.OSPREY_OUTAGE_HOURS ?? 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > 360) throw new Error('OSPREY_OUTAGE_HOURS must be 1..360');
  mkdirSync(dirname(path), { recursive: true });
  // Logged once when committed; the webhook is retried from the outbox until it accepts.
  const runner = new Runner(path, async (event: RunnerEvent) => {
    if (!webhook) return;
    const response = await fetch(webhook, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(event), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Webhook rejected event');
  }, Date.now(), true, event => console.log(JSON.stringify(event)));
  const outage = new OutageCache(hours);
  let watching: Promise<void> | undefined;
  const watch = () => watching ??= runner.watchdog(Date.now(), timeout, process.env.OSPREY_DEADMAN_FLATTEN === 'true',
    () => marketFrame()).finally(() => { watching = undefined; });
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
      if (app) await runner.cycle(() => marketFrame(outage));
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
