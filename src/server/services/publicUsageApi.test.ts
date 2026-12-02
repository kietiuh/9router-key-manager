import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiKeyRecord } from '../../shared/types.js';
import { migrate } from '../db/schema.js';
import {
  publicKeyCheckResult,
  registerPublicUsageApi,
  requestUsageLogInsert,
  UsageResponseTap,
} from './publicUsageApi.js';

const servers: Array<{ close: () => Promise<void> }> = [];
const databases: Database.Database[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  for (const db of databases.splice(0)) db.close();
});

function setupPublicApi(args: { now?: () => number; keys?: ApiKeyRecord[] } = {}) {
  const db = new Database(':memory:');
  databases.push(db);
  migrate(db);
  const keys = args.keys ?? [{ id: 'key-a', name: 'Client A', key: 'sk-public-key', isActive: true }];
  const policy = {
    key_id: 'key-a',
    name: 'Client A',
    window_start: '2026-05-01T00:00:00.000Z',
    window_end: '2026-05-03T00:00:00.000Z',
    reset_policy: 'manual' as const,
    token_limit: 1000,
    usage_multiplier: 1,
    usage_multiplier_events: [
      { multiplier: 1.5, effective_at: '2026-05-02T00:00:00.000Z' },
      { multiplier: 2, effective_at: '2026-05-02T12:00:00.000Z' },
    ],
  };
  const server = Fastify({ logger: false, trustProxy: true });
  servers.push(server);
  registerPublicUsageApi(server, {
    db,
    findKey: value => keys.find(key => key.key === value),
    getPolicies: () => [policy],
    refreshUsage: () => {},
    now: args.now ?? (() => Date.parse('2026-05-02T14:00:00.000Z')),
  });
  return { server, db, keys };
}

describe('public usage API', () => {
  it('returns only the approved key-check fields', () => {
    const result = publicKeyCheckResult({
      keyId: 'private-id',
      name: 'Client A',
      keyMasked: 'sk-secret',
      isActive: true,
      status: 'ok',
      statusReason: 'Healthy',
      windowStart: '2026-05-01T00:00:00.000Z',
      windowEnd: '2026-05-03T00:00:00.000Z',
      resetPolicy: 'manual',
      expiresAt: null,
      tokenLimit: 1000,
      imageDailyLimit: null,
      imageDailyUsed: 0,
      actionOnLimit: 'disable',
      allowFinalFallback: false,
      allowedModels: ['private-model'],
      usageMultiplier: 7,
      usageMultiplierEffectiveAt: '2026-05-01T00:00:00.000Z',
      actualPrompt: 99,
      actualCompletion: 88,
      actualTotal: 187,
      actualCacheRead: 0,
      actualCacheCreation: 0,
      actualReasoning: 0,
      dedupedRequests: 3,
      duplicateRequests: 4,
      duplicateTokens: 5,
      req: 3,
      prompt: 60,
      completion: 40,
      total: 100,
      cacheRead: 0,
      cacheCreation: 0,
      reasoning: 0,
      cost: 9,
      percentOfLimit: 10,
      firstUsageAt: '2026-05-01T01:00:00.000Z',
      lastUsageAt: '2026-05-01T02:00:00.000Z',
      models: { 'private-model': 3 },
      modelUsage: [],
    });

    expect(Object.keys(result).sort()).toEqual([
      'name', 'status', 'statusReason', 'isActive', 'tokenLimit', 'total', 'prompt', 'completion',
      'percentOfLimit', 'expiresAt', 'lastUsageAt', 'resetPolicy', 'windowEnd', 'req',
    ].sort());
  });

  it('parses bounded JSON and SSE captures before response scaling', async () => {
    const largeJson = Buffer.from(JSON.stringify({
      padding: 'x'.repeat(300 * 1024),
      usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 },
    }));
    let jsonUsage = { promptTokens: null as number | null, completionTokens: null as number | null, totalTokens: null as number | null };
    const jsonTap = new UsageResponseTap(false, usage => { jsonUsage = usage; });
    await pipeline(Readable.from([largeJson]), jsonTap, new Writable({ write(_chunk, _encoding, callback) { callback(); } }));
    expect(jsonUsage).toEqual({ promptTokens: 123, completionTokens: 45, totalTokens: 168 });
    expect((jsonTap as any).headBuffer.length).toBe(256 * 1024);
    expect((jsonTap as any).tailBuffer.length).toBe(64 * 1024);

    let sseUsage = { promptTokens: null as number | null, completionTokens: null as number | null, totalTokens: null as number | null };
    const sseTap = new UsageResponseTap(true, usage => { sseUsage = usage; });
    const sse = Buffer.from('data: {"message":{"usage":{"input_tokens":7,"output_tokens":5}}}\n\ndata: [DONE]\n\n');
    await pipeline(Readable.from([sse.subarray(0, 15), sse.subarray(15)]), sseTap, new Writable({ write(_chunk, _encoding, callback) { callback(); } }));
    expect(sseUsage).toEqual({ promptTokens: 7, completionTokens: 5, totalTokens: 12 });
  });

  it('serves only requested-model aggregates and applies multiplier segments at read time', async () => {
    const { server, db } = setupPublicApi();
    requestUsageLogInsert(db, {
      keyId: 'key-a', requestedModel: 'customer/model-a', servedModel: 'provider/model-b', endpoint: '/v1/chat/completions',
      statusCode: 200, promptTokens: 3, completionTokens: 2, totalTokens: 5, createdAt: '2026-05-01T12:00:00.000Z',
    });
    requestUsageLogInsert(db, {
      keyId: 'key-a', requestedModel: 'customer/model-a', servedModel: 'fallback/model-c', endpoint: '/v1/chat/completions',
      statusCode: 200, promptTokens: 3, completionTokens: 2, totalTokens: 5, createdAt: '2026-05-02T01:00:00.000Z',
    });
    requestUsageLogInsert(db, {
      keyId: 'key-a', requestedModel: 'customer/model-d', servedModel: 'customer/model-d', endpoint: '/v1/responses',
      statusCode: 200, promptTokens: 10, completionTokens: 1, totalTokens: 11, createdAt: '2026-05-02T13:00:00.000Z',
    });

    const usage = await server.inject({ method: 'GET', url: '/api/public/v1/usage', headers: { authorization: 'Bearer sk-public-key' } });
    expect(usage.statusCode).toBe(200);
    expect(Object.keys(usage.json()).sort()).toEqual([
      'status', 'statusReason', 'isActive', 'tokenLimit', 'usedTokens', 'promptTokens', 'completionTokens',
      'percentOfLimit', 'window', 'expiresAt', 'totalRequests', 'lastUsageAt',
    ].sort());
    expect(usage.headers['access-control-allow-origin']).toBe('*');
    expect(usage.headers['access-control-allow-credentials']).toBeUndefined();

    const models = await server.inject({
      method: 'GET',
      url: '/api/public/v1/usage/models',
      headers: { 'x-api-key': 'sk-public-key' },
    });
    expect(models.statusCode).toBe(200);
    expect(models.json()).toEqual({
      trackedSince: '2026-05-01T12:00:00.000Z',
      models: [
        { model: 'customer/model-a', requests: 2, promptTokens: 8, completionTokens: 5, totalTokens: 13 },
        { model: 'customer/model-d', requests: 1, promptTokens: 20, completionTokens: 2, totalTokens: 22 },
      ],
    });
    expect(JSON.stringify(models.json())).not.toContain('provider/model-b');
    expect(JSON.stringify(models.json())).not.toContain('fallback/model-c');
  });

  it('limits public requests per key and supports wildcard preflight CORS', async () => {
    const { server } = setupPublicApi();
    for (let index = 0; index < 60; index += 1) {
      const response = await server.inject({ method: 'GET', url: '/api/public/v1/usage', headers: { authorization: 'Bearer sk-public-key' } });
      expect(response.statusCode).toBe(200);
    }
    const limited = await server.inject({ method: 'GET', url: '/api/public/v1/usage', headers: { authorization: 'Bearer sk-public-key' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();

    const options = await server.inject({
      method: 'OPTIONS',
      url: '/api/public/v1/usage',
      headers: { origin: 'https://consumer.example', 'access-control-request-method': 'GET' },
    });
    expect(options.statusCode).toBe(204);
    expect(options.headers['access-control-allow-origin']).toBe('*');
    expect(options.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
