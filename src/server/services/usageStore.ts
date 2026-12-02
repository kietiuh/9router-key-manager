import Database from 'better-sqlite3';
import type { UsageRecord } from '../../shared/types.js';

function tokenTotal(r: UsageRecord): number {
  const t = r.tokens ?? {};
  return t.total_tokens ?? ((t.prompt_tokens ?? 0) + (t.completion_tokens ?? 0));
}

export function usageSignature(r: UsageRecord): string {
  const t = r.tokens ?? {};
  return [
    r.apiKey ?? '',
    (r as any).provider ?? '',
    (r as any).connectionId ?? '',
    r.timestamp,
    r.model ?? '',
    t.prompt_tokens ?? 0,
    t.completion_tokens ?? 0,
    tokenTotal(r)
  ].join('|');
}

export function ingestUsageHistory(db: Database.Database, rows: UsageRecord[]): number {
  const stmt = db.prepare(`INSERT OR IGNORE INTO usage_events (
    signature, api_key, model, provider, connection_id, timestamp, cost,
    prompt_tokens, completion_tokens, total_tokens,
    cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens, raw_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const tx = db.transaction((items: UsageRecord[]) => {
    let inserted = 0;
    for (const r of items) {
      if (!r.timestamp) continue;
      const t = r.tokens ?? {};
      const res = stmt.run(
        usageSignature(r), r.apiKey ?? null, r.model ?? null, (r as any).provider ?? null, (r as any).connectionId ?? null, r.timestamp, r.cost ?? null,
        t.prompt_tokens ?? null, t.completion_tokens ?? null, tokenTotal(r),
        t.cache_read_input_tokens ?? null, t.cache_creation_input_tokens ?? null, t.reasoning_tokens ?? null, JSON.stringify(r)
      );
      inserted += Number(res.changes || 0);
    }
    return inserted;
  });
  return tx(rows);
}

export function recordSyntheticUsage(db: Database.Database, r: UsageRecord & { signature?: string }): string {
  const t = r.tokens ?? {};
  const signature = r.signature ?? usageSignature(r);
  db.prepare(`INSERT OR IGNORE INTO usage_events (
    signature, api_key, model, provider, connection_id, timestamp, cost,
    prompt_tokens, completion_tokens, total_tokens,
    cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens, raw_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    signature, r.apiKey ?? null, r.model ?? null, (r as any).provider ?? null, (r as any).connectionId ?? null, r.timestamp, r.cost ?? null,
    t.prompt_tokens ?? null, t.completion_tokens ?? null, tokenTotal(r),
    t.cache_read_input_tokens ?? null, t.cache_creation_input_tokens ?? null, t.reasoning_tokens ?? null, JSON.stringify(r)
  );
  return signature;
}

type StoredUsageRow = {
  api_key: string | null;
  model: string | null;
  provider: string | null;
  connection_id: string | null;
  timestamp: string;
  cost: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_tokens: number | null;
};

export type StoredUsageKeyFilter = {
  apiKey: string;
  sinceIso?: string | null;
  untilIso?: string | null;
};

export type AggregatedUsage = {
  key: string;
  model: string;
  requests: number;
  duplicateRequests: number;
  duplicateTokens: number;
  prompt: number;
  completion: number;
  total: number;
  cacheRead: number;
  cacheCreation: number;
  reasoning: number;
  actualPrompt: number;
  actualCompletion: number;
  actualTotal: number;
  actualCacheRead: number;
  actualCacheCreation: number;
  actualReasoning: number;
  cost: number;
  firstUsageAt: string | null;
  lastUsageAt: string | null;
  firstUsageId: number | null;
};

export function aggregateStoredUsageForKeys(
  db: Database.Database,
  filters: Array<StoredUsageKeyFilter & { events?: Array<{ multiplier: number; effective_at: string }> }>,
): AggregatedUsage[] {
  const rows: AggregatedUsage[] = [];
  const query = db.prepare(`WITH ranked AS (
    SELECT api_key, model, timestamp, provider, connection_id, cost,
      prompt_tokens, completion_tokens, total_tokens,
      cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens,
      id,
      FIRST_VALUE(id) OVER (
        PARTITION BY api_key, COALESCE(model, '?')
        ORDER BY timestamp ASC, id ASC
      ) model_first_usage_id,
      ROW_NUMBER() OVER (
        PARTITION BY api_key, COALESCE(provider, ''), COALESCE(connection_id, ''), timestamp,
          COALESCE(model, ''), COALESCE(prompt_tokens, 0), COALESCE(completion_tokens, 0),
          COALESCE(total_tokens, COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0))
        ORDER BY
          (cache_read_input_tokens IS NOT NULL) + (cache_creation_input_tokens IS NOT NULL) + (reasoning_tokens IS NOT NULL) DESC,
          (cost IS NULL) ASC, cost ASC, id ASC
      ) duplicate_rank
    FROM usage_events
    WHERE api_key = ? AND (? IS NULL OR timestamp >= ?) AND (? IS NULL OR timestamp < ?)
  )
  SELECT COALESCE(model, '?') model,
    COUNT(*) requests,
    0 duplicateRequests, 0 duplicateTokens,
    SUM(ROUND(COALESCE(prompt_tokens, 0) * ?)) prompt,
    SUM(ROUND(COALESCE(completion_tokens, 0) * ?)) completion,
    SUM(CASE WHEN total_tokens IS NOT NULL THEN ROUND(total_tokens * ?) ELSE ROUND(COALESCE(prompt_tokens, 0) * ?) + ROUND(COALESCE(completion_tokens, 0) * ?) END) total,
    SUM(ROUND(COALESCE(cache_read_input_tokens, 0) * ?)) cacheRead,
    SUM(ROUND(COALESCE(cache_creation_input_tokens, 0) * ?)) cacheCreation,
    SUM(ROUND(COALESCE(reasoning_tokens, 0) * ?)) reasoning,
    SUM(COALESCE(prompt_tokens, 0)) actualPrompt,
    SUM(COALESCE(completion_tokens, 0)) actualCompletion,
    SUM(COALESCE(total_tokens, COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0))) actualTotal,
    SUM(COALESCE(cache_read_input_tokens, 0)) actualCacheRead,
    SUM(COALESCE(cache_creation_input_tokens, 0)) actualCacheCreation,
    SUM(COALESCE(reasoning_tokens, 0)) actualReasoning,
    SUM(COALESCE(cost, 0) * ?) cost,
    MIN(timestamp) firstUsageAt, MAX(timestamp) lastUsageAt, MIN(model_first_usage_id) firstUsageId
  FROM ranked WHERE duplicate_rank = 1 GROUP BY COALESCE(model, '?')
  UNION ALL
  SELECT COALESCE(model, '?') model, 0 requests,
    SUM(CASE WHEN duplicate_rank > 1 THEN 1 ELSE 0 END) duplicateRequests,
    SUM(CASE WHEN duplicate_rank > 1 THEN COALESCE(total_tokens, COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) ELSE 0 END) duplicateTokens,
    0 prompt, 0 completion, 0 total, 0 cacheRead, 0 cacheCreation, 0 reasoning,
    0 actualPrompt, 0 actualCompletion, 0 actualTotal, 0 actualCacheRead, 0 actualCacheCreation, 0 actualReasoning,
    0 cost, NULL firstUsageAt, NULL lastUsageAt, NULL firstUsageId
  FROM ranked WHERE duplicate_rank > 1 GROUP BY COALESCE(model, '?')`);

  for (const filter of filters) {
    if (!filter.apiKey) continue;
    const events = [...(filter.events ?? [])].filter(event => event.effective_at).sort((a, b) => a.effective_at.localeCompare(b.effective_at));
    let factor = 1;
    for (const event of events) if (!filter.sinceIso || event.effective_at <= filter.sinceIso) factor = Math.max(0, event.multiplier); else break;
    const boundaries = events.filter(event => (!filter.sinceIso || event.effective_at > filter.sinceIso) && (!filter.untilIso || event.effective_at < filter.untilIso));
    const segments: Array<{ start: string | null; end: string | null; factor: number }> = [];
    let start: string | null = filter.sinceIso ?? null;
    for (const event of boundaries) {
      segments.push({ start, end: event.effective_at, factor });
      start = event.effective_at;
      factor = Math.max(0, event.multiplier);
    }
    segments.push({ start, end: filter.untilIso ?? null, factor });

    for (const segment of segments) {
      const part = query.all(filter.apiKey, segment.start, segment.start, segment.end, segment.end,
        segment.factor, segment.factor, segment.factor, segment.factor, segment.factor,
        segment.factor, segment.factor, segment.factor, segment.factor) as Array<Record<string, unknown>>;
      for (const row of part) rows.push({
        key: filter.apiKey,
        model: String(row.model ?? '?'),
        requests: Number(row.requests ?? 0),
        duplicateRequests: Number(row.duplicateRequests ?? 0),
        duplicateTokens: Number(row.duplicateTokens ?? 0),
        prompt: Number(row.prompt ?? 0), completion: Number(row.completion ?? 0), total: Number(row.total ?? 0),
        cacheRead: Number(row.cacheRead ?? 0), cacheCreation: Number(row.cacheCreation ?? 0), reasoning: Number(row.reasoning ?? 0),
        actualPrompt: Number(row.actualPrompt ?? 0), actualCompletion: Number(row.actualCompletion ?? 0), actualTotal: Number(row.actualTotal ?? 0),
        actualCacheRead: Number(row.actualCacheRead ?? 0), actualCacheCreation: Number(row.actualCacheCreation ?? 0), actualReasoning: Number(row.actualReasoning ?? 0),
        cost: Number(row.cost ?? 0), firstUsageAt: row.firstUsageAt == null ? null : String(row.firstUsageAt),
        lastUsageAt: row.lastUsageAt == null ? null : String(row.lastUsageAt),
        firstUsageId: row.firstUsageId == null ? null : Number(row.firstUsageId),
      });
    }
  }
  return rows;
}

const storedUsageSelect = `SELECT api_key, model, provider, connection_id, timestamp, cost, prompt_tokens, completion_tokens, total_tokens, cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens FROM usage_events`;

function rowToUsageRecord(row: StoredUsageRow): UsageRecord {
  const tokens: NonNullable<UsageRecord['tokens']> = {};
  if (row.prompt_tokens != null) tokens.prompt_tokens = Number(row.prompt_tokens);
  if (row.completion_tokens != null) tokens.completion_tokens = Number(row.completion_tokens);
  if (row.total_tokens != null) tokens.total_tokens = Number(row.total_tokens);
  if (row.cache_read_input_tokens != null) tokens.cache_read_input_tokens = Number(row.cache_read_input_tokens);
  if (row.cache_creation_input_tokens != null) tokens.cache_creation_input_tokens = Number(row.cache_creation_input_tokens);
  if (row.reasoning_tokens != null) tokens.reasoning_tokens = Number(row.reasoning_tokens);
  return {
    apiKey: row.api_key ?? undefined,
    model: row.model ?? undefined,
    timestamp: row.timestamp,
    cost: row.cost ?? undefined,
    provider: row.provider ?? undefined,
    connectionId: row.connection_id ?? undefined,
    tokens,
  } as UsageRecord;
}

export function readStoredUsage(db: Database.Database, sinceIso?: string): UsageRecord[] {
  const rows = (sinceIso
    ? db.prepare(`${storedUsageSelect} WHERE timestamp >= ? ORDER BY timestamp ASC, id ASC`).all(sinceIso)
    : db.prepare(`${storedUsageSelect} ORDER BY timestamp ASC, id ASC`).all()) as StoredUsageRow[];
  return rows.map(rowToUsageRecord);
}

export function readStoredUsageForKeys(db: Database.Database, filters: StoredUsageKeyFilter[]): UsageRecord[] {
  const byKey = new Map<string, string | null | undefined>();
  for (const filter of filters) {
    if (!filter.apiKey) continue;
    const existing = byKey.get(filter.apiKey);
    if (!byKey.has(filter.apiKey) || !filter.sinceIso || (existing && filter.sinceIso < existing)) {
      byKey.set(filter.apiKey, filter.sinceIso);
    }
  }
  const allForKey = db.prepare(`${storedUsageSelect} WHERE api_key = ? ORDER BY timestamp ASC, id ASC`);
  const sinceForKey = db.prepare(`${storedUsageSelect} WHERE api_key = ? AND timestamp >= ? ORDER BY timestamp ASC, id ASC`);
  const rows: StoredUsageRow[] = [];
  for (const [apiKey, sinceIso] of byKey) {
    rows.push(...(sinceIso ? sinceForKey.all(apiKey, sinceIso) : allForKey.all(apiKey)) as StoredUsageRow[]);
  }
  return rows.map(rowToUsageRecord);
}

export function latestStoredUsageTimestamp(db: Database.Database): string | null {
  const row = db.prepare('SELECT MAX(timestamp) timestamp FROM usage_events').get() as { timestamp?: string | null };
  return row?.timestamp ?? null;
}
