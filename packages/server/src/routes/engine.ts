import type { FastifyInstance } from 'fastify';

export async function engineRoutes(app: FastifyInstance) {
  app.get('/v1/engine/status', { preHandler: app.requireApiKey }, async () => app.runner.status());
  for (const action of ['arm', 'enable', 'disable', 'acknowledge'] as const) {
    app.post('/v1/engine/' + action, { preHandler: app.requireApiKey }, async (_req, reply) => {
      try { return app.runner.control(action); }
      catch (err) { return reply.code(409).send({ error: 'control_conflict', message: (err as Error).message }); }
    });
  }
}
