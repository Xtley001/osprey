import type { FastifyInstance } from 'fastify';

export async function configRoutes(app: FastifyInstance) {
  app.get('/v1/config', { preHandler: app.requireApiKey }, async () => ({ config: app.runner.status().config }));
  app.put('/v1/config', { preHandler: app.requireApiKey }, async (req, reply) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
      return reply.code(400).send({ error: 'Expected configuration object' });
    try { return { config: app.runner.configure(req.body) }; }
    catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
}
