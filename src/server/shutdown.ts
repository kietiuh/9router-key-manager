import type { FastifyInstance } from 'fastify';

export async function closeServerWithGrace(app: FastifyInstance, graceMs: number): Promise<void> {
  const close = app.close();
  const timer = setTimeout(() => {
    app.server.closeAllConnections();
  }, Math.max(0, graceMs));
  try {
    await close;
  } finally {
    clearTimeout(timer);
  }
}
