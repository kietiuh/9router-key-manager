import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { Transform } from 'node:stream';
import type { ApiKeyRecord, KeyUsageSummary, PublicKeyCheckResult } from '../../shared/types.js';
import { aggregateStoredUsageForKeys } from './usageStore.js';
import { multiplierEventsForPolicy, summarizeAggregatedKeyUsage, type Policy } from './usage.js';
import { endOfVietnamDayUtc, endOfVietnamMonthUtc, resolveWindow, startOfVietnamDayUtc } from '../utils/time.js';

type PublicPolicy = Policy & { window_start: string; window_end?: string | null };

type ParsedUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
};

export function publicKeyCheckResult(summary: KeyUsageSummary): PublicKeyCheckResult {
  return {
    name: summary.name,
    status: summary.status,
    statusReason: summary.statusReason,
    isActive: summary.isActive,
    tokenLimit: summary.tokenLimit,
    total: summary.total,
    prompt: summary.prompt,
    completion: summary.completion,
    percentOfLimit: summary.percentOfLimit,
    expiresAt: summary.expiresAt,
    lastUsageAt: summary.lastUsageAt,
    resetPolicy: summary.resetPolicy,
    windowEnd: summary.windowEnd,
    req: summary.req,
  };
}

type RateBucket = { startedAt: number; hits: number };

function isLoopbackAddress(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, '');
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
}

function requestApiKey(request: any): string {
  const authorization = String(request.headers.authorization ?? '');
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  const header = request.headers['x-api-key'];
  return String(bearer ?? (Array.isArray(header) ? header[0] : header) ?? '').trim();
}

function usageFields(value: unknown): ParsedUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const usage = value as Record<string, unknown>;
  const numberOrNull = (item: unknown) => typeof item === 'number' && Number.isFinite(item) ? item : null;
  const promptTokens = numberOrNull(usage.prompt_tokens ?? usage.input_tokens);
  const completionTokens = numberOrNull(usage.completion_tokens ?? usage.output_tokens);
  const reportedTotal = numberOrNull(usage.total_tokens);
  const totalTokens = reportedTotal ?? (promptTokens != null || completionTokens != null
    ? (promptTokens ?? 0) + (completionTokens ?? 0)
    : null);
  return { promptTokens, completionTokens, totalTokens };
}

export function parseUpstreamUsage(value: unknown): ParsedUsage {
  if (!value || typeof value !== 'object') return usageFields(null);
  const root = value as Record<string, unknown>;
  const message = root.message && typeof root.message === 'object' ? root.message as Record<string, unknown> : undefined;
  const response = root.response && typeof root.response === 'object' ? root.response as Record<string, unknown> : undefined;
  return usageFields(root.usage ?? message?.usage ?? response?.usage ?? root);
}

function balancedUsageObjects(sample: string): unknown[] {
  const found: unknown[] = [];
  const usageKey = /"usage"\s*:\s*\{/g;
  for (let match = usageKey.exec(sample); match; match = usageKey.exec(sample)) {
    let precedingSlashes = 0;
    for (let index = match.index - 1; index >= 0 && sample[index] === '\\'; index -= 1) precedingSlashes += 1;
    if (precedingSlashes % 2 === 1) continue;
    const valueStart = sample.indexOf('{', match.index);

    let depth = 0;
    let inString = false;
    let valueEscaped = false;
    for (let cursor = valueStart; cursor < sample.length; cursor += 1) {
      const character = sample[cursor];
      if (inString) {
        if (valueEscaped) valueEscaped = false;
        else if (character === '\\') valueEscaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === '{') depth += 1;
      else if (character === '}' && --depth === 0) {
        try { found.push(JSON.parse(sample.slice(valueStart, cursor + 1))); } catch { /* Skip partial usage objects. */ }
        break;
      }
    }
  }
  return found;
}

function capturedUsage(head: string, tail: string, isSse: boolean): ParsedUsage {
  const current = usageFields(null);
  const samples = head === tail ? [head] : [head, tail];
  const merge = (candidate: ParsedUsage) => {
    if (candidate.promptTokens != null) current.promptTokens = candidate.promptTokens;
    if (candidate.completionTokens != null) current.completionTokens = candidate.completionTokens;
    if (candidate.totalTokens != null) current.totalTokens = candidate.totalTokens;
  };

  for (const sample of samples) {
    if (!sample) continue;
    if (!isSse) {
      try { merge(parseUpstreamUsage(JSON.parse(sample))); } catch { /* Large JSON documents may not fit in either capture window. */ }
    } else {
      for (const event of sample.split(/\r?\n\r?\n/)) {
        const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!payload || payload === '[DONE]') continue;
        try { merge(parseUpstreamUsage(JSON.parse(payload))); } catch { /* Ignore non-JSON or incomplete SSE events. */ }
      }
    }
    for (const usage of balancedUsageObjects(sample)) merge(usageFields(usage));
  }
  if (current.totalTokens == null && (current.promptTokens != null || current.completionTokens != null)) {
    current.totalTokens = (current.promptTokens ?? 0) + (current.completionTokens ?? 0);
  }
  return current;
}

export class UsageResponseTap extends Transform {
  private readonly headBuffer = Buffer.allocUnsafe(256 * 1024);
  private readonly tailBuffer = Buffer.allocUnsafe(64 * 1024);
  private readonly isSse: boolean;
  private readonly onUsage: (usage: ParsedUsage) => void;
  private headLength = 0;
  private tailLength = 0;
  private tailOffset = 0;
  private finalized = false;

  constructor(isSse: boolean, onUsage: (usage: ParsedUsage) => void) {
    super();
    this.isSse = isSse;
    this.onUsage = onUsage;
  }

  finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    const head = this.headBuffer.subarray(0, this.headLength).toString('utf8');
    const tail = this.readTail().toString('utf8');
    try { this.onUsage(capturedUsage(head, tail, this.isSse)); } catch { /* Usage logging must never fail the proxy request. */ }
  }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const headBytes = Math.min(buffer.length, this.headBuffer.length - this.headLength);
    if (headBytes > 0) {
      buffer.copy(this.headBuffer, this.headLength, 0, headBytes);
      this.headLength += headBytes;
    }
    this.writeTail(buffer);
    callback(null, buffer);
  }

  _flush(callback: (error?: Error | null) => void): void {
    this.finalize();
    callback();
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.finalize();
    callback(error);
  }

  private writeTail(buffer: Buffer): void {
    const capacity = this.tailBuffer.length;
    if (buffer.length >= capacity) {
      buffer.copy(this.tailBuffer, 0, buffer.length - capacity);
      this.tailLength = capacity;
      this.tailOffset = 0;
      return;
    }
    const firstLength = Math.min(buffer.length, capacity - this.tailOffset);
    buffer.copy(this.tailBuffer, this.tailOffset, 0, firstLength);
    if (firstLength < buffer.length) buffer.copy(this.tailBuffer, 0, firstLength);
    this.tailOffset = (this.tailOffset + buffer.length) % capacity;
    this.tailLength = Math.min(capacity, this.tailLength + buffer.length);
  }

  private readTail(): Buffer {
    if (this.tailLength < this.tailBuffer.length || this.tailOffset === 0) return this.tailBuffer.subarray(0, this.tailLength);
    return Buffer.concat([this.tailBuffer.subarray(this.tailOffset), this.tailBuffer.subarray(0, this.tailOffset)]);
  }
}

const requestUsageStatements = new WeakMap<Database.Database, Database.Statement>();

export function requestUsageLogInsert(db: Database.Database, row: {
  keyId: string;
  requestedModel: string | null;
  servedModel: string | null;
  endpoint: string;
  statusCode: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  createdAt?: string;
}): void {
  try {
    let statement = requestUsageStatements.get(db);
    if (!statement) {
      statement = db.prepare(`INSERT INTO request_usage_log (
        key_id, requested_model, served_model, endpoint, status_code,
        prompt_tokens, completion_tokens, total_tokens, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      requestUsageStatements.set(db, statement);
    }
    statement.run(row.keyId, row.requestedModel, row.servedModel, row.endpoint, row.statusCode,
      row.promptTokens, row.completionTokens, row.totalTokens, row.createdAt ?? new Date().toISOString());
  } catch {
    // This table is supplementary analytics. A write failure must not affect the proxy response.
  }
}

export function registerPublicUsageApi(app: FastifyInstance, options: {
  db: Database.Database;
  findKey: (key: string) => ApiKeyRecord | undefined;
  getPolicies: () => PublicPolicy[];
  refreshUsage: () => void;
  now?: () => number;
}): void {
  const buckets = new Map<string, RateBucket>();
  const now = options.now ?? Date.now;

  const authenticate = (request: any, reply: any): ApiKeyRecord | undefined => {
    const key = requestApiKey(request);
    const record = key ? options.findKey(key) : undefined;
    if (!record) {
      reply.code(401).send({ error: 'Unauthorized' });
      return undefined;
    }
    const current = now();
    if (buckets.size > 10_000) {
      for (const [identity, bucket] of buckets) if (current - bucket.startedAt >= 60_000) buckets.delete(identity);
    }
    const identities = [`key:${record.id}`];
    const ip = String(request.ip ?? 'unknown');
    if (!isLoopbackAddress(ip)) identities.push(`ip:${ip}`);
    const active = identities.map(identity => {
      const previous = buckets.get(identity);
      return { identity, bucket: previous && current - previous.startedAt < 60_000 ? previous : { startedAt: current, hits: 0 } };
    });
    const limited = active.find(item => item.bucket.hits >= 60);
    if (limited) {
      reply.header('retry-after', String(Math.max(1, Math.ceil((limited.bucket.startedAt + 60_000 - current) / 1000))));
      reply.code(429).send({ error: 'Rate limit exceeded' });
      return undefined;
    }
    for (const item of active) buckets.set(item.identity, { ...item.bucket, hits: item.bucket.hits + 1 });
    return record;
  };

  const policyFor = (keyId: string): PublicPolicy | undefined => options.getPolicies().find(policy => policy.key_id === keyId);
  const summaryFor = (key: ApiKeyRecord, policy: PublicPolicy | undefined): KeyUsageSummary => {
    options.refreshUsage();
    const usage = aggregateStoredUsageForKeys(options.db, [{
      apiKey: key.key,
      sinceIso: policy?.window_start ?? '1970-01-01T00:00:00.000Z',
      untilIso: policy?.window_end,
      events: multiplierEventsForPolicy(policy),
    }]);
    return summarizeAggregatedKeyUsage([key], usage, policy ? [policy] : [], new Date(now()).toISOString())[0];
  };

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/public/v1/')) {
      reply.header('access-control-allow-origin', '*');
      reply.header('access-control-allow-methods', 'GET, OPTIONS');
      reply.header('access-control-allow-headers', 'authorization, x-api-key, content-type');
      reply.removeHeader('access-control-allow-credentials');
      reply.removeHeader('vary');
    }
    return payload;
  });

  app.options('/api/public/v1/*', async (_request, reply) => reply.code(204).send());
  app.get('/api/public/v1/usage', async (request, reply) => {
    const key = authenticate(request, reply);
    if (!key) return reply;
    const policy = policyFor(key.id);
    const summary = summaryFor(key, policy);
    const resetPolicy = policy?.reset_policy ?? 'manual';
    const currentDate = new Date(now());
    const nextResetAt = resetPolicy === 'daily' ? endOfVietnamDayUtc(currentDate)
      : resetPolicy === 'monthly' ? endOfVietnamMonthUtc(currentDate)
      : null;
    return {
      status: summary.status,
      statusReason: summary.statusReason,
      isActive: key.isActive,
      tokenLimit: summary.tokenLimit ?? null,
      usedTokens: summary.total,
      promptTokens: summary.prompt,
      completionTokens: summary.completion,
      percentOfLimit: summary.percentOfLimit ?? null,
      window: { start: summary.windowStart, end: summary.windowEnd ?? null, resetPolicy, nextResetAt },
      expiresAt: summary.expiresAt ?? null,
      totalRequests: summary.req,
      lastUsageAt: summary.lastUsageAt ?? null,
    };
  });

  app.get('/api/public/v1/usage/models', async (request, reply) => {
    const key = authenticate(request, reply);
    if (!key) return reply;
    const policy = policyFor(key.id);
    const query = request.query as { from?: unknown; to?: unknown };
    const validIso = (value: unknown) => {
      if (value === undefined) return true;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false;
      const parsed = new Date(value);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
    };
    if (!validIso(query.from) || !validIso(query.to)) return reply.code(400).send({ error: 'Invalid date range' });
    const nowDate = new Date(now());
    const range = resolveWindow({ window_start: policy?.window_start, window_end: policy?.window_end, reset_policy: policy?.reset_policy }, nowDate);
    const from = typeof query.from === 'string' ? query.from : range.windowStart || startOfVietnamDayUtc(nowDate);
    const to = typeof query.to === 'string' ? query.to : range.windowEnd ?? nowDate.toISOString();
    if (Date.parse(from) > Date.parse(to) || Date.parse(to) - Date.parse(from) > 90 * 24 * 60 * 60 * 1000) {
      return reply.code(400).send({ error: 'Date range must not exceed 90 days' });
    }

    const earliest = options.db.prepare('SELECT MIN(created_at) created_at FROM request_usage_log WHERE key_id = ?')
      .get(key.id) as { created_at?: string | null };
    const events = multiplierEventsForPolicy(policy);
    const boundaries = events.filter(event => event.effective_at > from && event.effective_at < to);
    let segmentStart = from;
    let factor = 1;
    for (const event of events) if (event.effective_at <= from) factor = Math.max(0, event.multiplier); else break;
    const segments: Array<{ from: string; to: string; factor: number }> = [];
    for (const event of boundaries) {
      segments.push({ from: segmentStart, to: event.effective_at, factor });
      segmentStart = event.effective_at;
      factor = Math.max(0, event.multiplier);
    }
    segments.push({ from: segmentStart, to, factor });
    const statement = options.db.prepare(`SELECT requested_model model, COUNT(*) requests,
      SUM(ROUND(COALESCE(prompt_tokens, 0) * ?)) prompt,
      SUM(ROUND(COALESCE(completion_tokens, 0) * ?)) completion,
      SUM(CASE WHEN total_tokens IS NOT NULL THEN ROUND(total_tokens * ?) ELSE ROUND(COALESCE(prompt_tokens, 0) * ?) + ROUND(COALESCE(completion_tokens, 0) * ?) END) total
      FROM request_usage_log
      WHERE key_id = ? AND created_at >= ? AND created_at < ? AND requested_model IS NOT NULL
      GROUP BY requested_model`);
    const models = new Map<string, { requests: number; promptTokens: number; completionTokens: number; totalTokens: number }>();
    for (const segment of segments) {
      const rows = statement.all(segment.factor, segment.factor, segment.factor, segment.factor, segment.factor,
        key.id, segment.from, segment.to) as Array<{ model: string; requests: number; prompt: number; completion: number; total: number }>;
      for (const row of rows) {
        const model = models.get(row.model) ?? { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        model.requests += Number(row.requests);
        model.promptTokens += Number(row.prompt ?? 0);
        model.completionTokens += Number(row.completion ?? 0);
        model.totalTokens += Number(row.total ?? 0);
        models.set(row.model, model);
      }
    }
    return {
      trackedSince: earliest.created_at ?? null,
      models: [...models.entries()]
        .map(([model, values]) => ({ model, ...values }))
        .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)),
    };
  });
}
