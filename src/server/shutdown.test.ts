import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { closeServerWithGrace } from './shutdown.js';

describe('closeServerWithGrace', () => {
  it('stops accepting work and waits for an in-flight request before closing', async () => {
    const app = Fastify({ logger: false });
    let releaseRequest!: () => void;
    let requestStarted!: () => void;
    const started = new Promise<void>(resolve => { requestStarted = resolve; });
    const requestGate = new Promise<void>(resolve => { releaseRequest = resolve; });
    let appClosed = false;
    app.get('/slow', async () => {
      requestStarted();
      await requestGate;
      return { ok: true };
    });
    app.addHook('onClose', async () => { appClosed = true; });

    const request = app.inject({ method: 'GET', url: '/slow' });
    await started;
    const closing = closeServerWithGrace(app, 1000);
    await Promise.resolve();
    expect(appClosed).toBe(false);
    releaseRequest();

    const [response] = await Promise.all([request, closing]);
    expect(response.json()).toEqual({ ok: true });
    expect(appClosed).toBe(true);
  });
});
