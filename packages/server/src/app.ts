import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { requireApiKey } from './plugins/auth.js';
import { healthRoutes } from './routes/health.js';
import { ratesRoutes } from './routes/rates.js';
import { configRoutes } from './routes/config.js';
import { engineRoutes } from './routes/engine.js';
import { streamRoutes } from './routes/stream.js';
import { Runner } from './runner.js';

declare module 'fastify' {
  interface FastifyInstance {
    runner: Runner;
    requireApiKey: typeof requireApiKey;
  }
}

/**
 * App factory, separate from listen() — lets tests build the app and use
 * `.inject()` without binding a real port.
 */
export async function buildApp(runner?: Runner): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  const instance = runner ?? new Runner(':memory:');
  if (!runner) app.addHook('onClose', async () => instance.db.close());
  app.decorate('runner', instance);
  app.addHook('onRequest', async (req, reply) => {
    // Block cross-origin browser commands, including simple form POSTs to localhost.
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin &&
      URL.parse(req.headers.origin)?.host !== req.headers.host) {
      return reply.code(403).send({ error: 'Foreign origin' });
    }
  });

  await app.register(websocket);
  app.decorate('requireApiKey', requireApiKey);

  await app.register(healthRoutes);
  await app.register(ratesRoutes);
  await app.register(configRoutes);
  await app.register(engineRoutes);
  await app.register(streamRoutes);

  return app;
}
