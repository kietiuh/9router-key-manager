import 'dotenv/config';
import { createServerApp } from './app.js';
import { closeServerWithGrace } from './shutdown.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3039);

const app = await createServerApp();
await app.listen({ host, port });

const configuredGraceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 60_000);
const shutdownGraceMs = Number.isFinite(configuredGraceMs) && configuredGraceMs >= 0 ? configuredGraceMs : 60_000;
let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals) {
  if (shutdownPromise) return;
  app.log.info({ signal, graceMs: shutdownGraceMs }, 'graceful shutdown started');
  shutdownPromise = closeServerWithGrace(app, shutdownGraceMs)
    .then(() => { process.exitCode = 0; })
    .catch(error => {
      app.log.error({ error }, 'graceful shutdown failed');
      process.exitCode = 1;
      app.server.closeAllConnections();
    })
    // Exit explicitly so a stray timer cannot keep systemd waiting for TimeoutStopSec.
    .finally(() => process.exit(process.exitCode ?? 0));
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
