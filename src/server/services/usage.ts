import type { ApiKeyRecord, KeyUsageSummary, UsageRecord } from '../../shared/types.js';
import { maskSecret } from '../utils/mask.js';
import type { AggregatedUsage } from './usageStore.js';

export type Policy = {
  key_id: string;
  name?: string | null;
  window_start: string;
  window_end?: string | null;
  reset_policy?: 'manual' | 'daily' | 'monthly' | 'custom' | null;
  token_limit?: number | null;
  image_daily_limit?: number | null;
  image_daily_used?: number | null;
  expires_at?: string | null;
  action_on_limit?: 'alert' | 'disable' | 'none' | null;
  allow_final_fallback?: number | boolean | null;
  usage_multiplier?: number | null;
  usage_multiplier_effective_at?: string | null;
  usage_multiplier_events?: Array<{ multiplier: number; effective_at: string }> | null;
  allowed_models_json?: string | null;
};

export function multiplierEventsForPolicy(policy: Pick<Policy, 'usage_multiplier_events' | 'usage_multiplier' | 'usage_multiplier_effective_at'> | undefined) {
  const multiplier = Math.max(0, policy?.usage_multiplier ?? 1);
  const effectiveAt = policy?.usage_multiplier_effective_at ?? null;
  return (policy?.usage_multiplier_events?.length
    ? policy.usage_multiplier_events
    : (effectiveAt ? [{ multiplier, effective_at: effectiveAt }] : []))
    .filter(event => event.effective_at)
    .sort((a, b) => a.effective_at.localeCompare(b.effective_at));
}

function dedupeSignature(r: UsageRecord): string {
  const t = r.tokens ?? {};
  return [r.apiKey ?? '', (r as any).provider ?? '', (r as any).connectionId ?? '', r.timestamp, r.model ?? '', t.prompt_tokens ?? 0, t.completion_tokens ?? 0, tokenTotal(r)].join('|');
}

function richness(r: UsageRecord): number {
  const t = r.tokens ?? {};
  return Number(t.cache_read_input_tokens != null) + Number(t.cache_creation_input_tokens != null) + Number(t.reasoning_tokens != null) + Number((r as any).endpoint != null);
}

function betterUsageRecord(a: UsageRecord, b: UsageRecord): UsageRecord {
  const ar = richness(a), br = richness(b);
  if (br !== ar) return br > ar ? b : a;
  return (b.cost ?? Number.POSITIVE_INFINITY) < (a.cost ?? Number.POSITIVE_INFINITY) ? b : a;
}


export function multiplierAt(timestamp: string, events: Array<{ multiplier: number; effective_at: string }>): number {
  let factor = 1;
  for (const event of events) {
    if (event.effective_at <= timestamp) factor = Math.max(0, event.multiplier);
    else break;
  }
  return factor;
}

function tokenTotal(r: UsageRecord): number {
  const t = r.tokens ?? {};
  return t.total_tokens ?? ((t.prompt_tokens ?? 0) + (t.completion_tokens ?? 0));
}

function parseAllowedModels(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of parsed) {
    const value = String(item ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function summarizeKeyUsage(keys: ApiKeyRecord[], usage: UsageRecord[], policies: Policy[], nowIso = new Date().toISOString()): KeyUsageSummary[] {
  const policyById = new Map(policies.map(p => [p.key_id, p]));
  const usageByApiKey = new Map<string, UsageRecord[]>();
  for (const r of usage) {
    if (!r.apiKey) continue;
    const rows = usageByApiKey.get(r.apiKey) ?? [];
    rows.push(r);
    usageByApiKey.set(r.apiKey, rows);
  }
  return keys.map(key => {
    const p = policyById.get(key.id);
    const windowStart = p?.window_start ?? '1970-01-01T00:00:00.000Z';
    const windowEnd = p?.window_end ?? null;
    const models = new Map<string, number>();
    const modelUsage = new Map<string, { req: number; prompt: number; completion: number; lastUsageAt: string | null }>();
    const multiplier = Math.max(0, p?.usage_multiplier ?? 1);
    const multiplierEffectiveAt = p?.usage_multiplier_effective_at ?? null;
    const multiplierEvents = multiplierEventsForPolicy(p);
    const deduped = new Map<string, UsageRecord>();
    let duplicateRequests = 0, duplicateTokens = 0;
    for (const r of usageByApiKey.get(key.key) ?? []) {
      if (r.timestamp < windowStart) continue;
      if (windowEnd && r.timestamp >= windowEnd) continue;
      const sig = dedupeSignature(r);
      const existing = deduped.get(sig);
      if (existing) {
        duplicateRequests++;
        duplicateTokens += tokenTotal(r);
        deduped.set(sig, betterUsageRecord(existing, r));
      } else {
        deduped.set(sig, r);
      }
    }
    let req = 0, prompt = 0, completion = 0, total = 0, actualPrompt = 0, actualCompletion = 0, actualTotal = 0, cost = 0;
    let cacheRead = 0, cacheCreation = 0, reasoning = 0;
    let actualCacheRead = 0, actualCacheCreation = 0, actualReasoning = 0;
    let firstUsageAt: string | null = null, lastUsageAt: string | null = null;
    for (const r of deduped.values()) {
      const factor = multiplierAt(r.timestamp, multiplierEvents);
      const rawPrompt = r.tokens?.prompt_tokens ?? 0;
      const rawCompletion = r.tokens?.completion_tokens ?? 0;
      const rawTotal = tokenTotal(r);
      const rawCacheRead = r.tokens?.cache_read_input_tokens ?? 0;
      const rawCacheCreation = r.tokens?.cache_creation_input_tokens ?? 0;
      const rawReasoning = r.tokens?.reasoning_tokens ?? 0;
      const adjPrompt = Math.round(rawPrompt * factor);
      const adjCompletion = Math.round(rawCompletion * factor);
      const adjTotal = r.tokens?.total_tokens != null ? Math.round(rawTotal * factor) : adjPrompt + adjCompletion;
      const adjCacheRead = Math.round(rawCacheRead * factor);
      const adjCacheCreation = Math.round(rawCacheCreation * factor);
      const adjReasoning = Math.round(rawReasoning * factor);
      req++;
      actualPrompt += rawPrompt; actualCompletion += rawCompletion; actualTotal += rawTotal;
      actualCacheRead += rawCacheRead; actualCacheCreation += rawCacheCreation; actualReasoning += rawReasoning;
      prompt += adjPrompt;
      completion += adjCompletion;
      total += adjTotal;
      cacheRead += adjCacheRead;
      cacheCreation += adjCacheCreation;
      reasoning += adjReasoning;
      cost += (r.cost ?? 0) * factor;
      if (!firstUsageAt || r.timestamp < firstUsageAt) firstUsageAt = r.timestamp;
      if (!lastUsageAt || r.timestamp > lastUsageAt) lastUsageAt = r.timestamp;
      const model = r.model ?? '?';
      const existing = modelUsage.get(model) ?? { req: 0, prompt: 0, completion: 0, lastUsageAt: null };
      existing.req++;
      existing.prompt += adjPrompt;
      existing.completion += adjCompletion;
      if (!existing.lastUsageAt || r.timestamp > existing.lastUsageAt) existing.lastUsageAt = r.timestamp;
      modelUsage.set(model, existing);
      models.set(model, existing.req);
    }
    const limit = p?.token_limit ?? null;
    const percent = limit ? total / limit * 100 : null;
    const expired = !!p?.expires_at && p.expires_at <= nowIso;
    const status = !key.isActive ? 'inactive'
      : expired ? 'expired'
      : percent != null && percent >= 100 ? 'danger'
      : percent != null && percent >= 80 ? 'warning'
      : !limit ? 'unlimited'
      : 'ok';
    const statusReason = !key.isActive ? 'Key is inactive'
      : expired ? 'Key is expired'
      : percent != null && percent >= 100 ? 'Token limit reached'
      : percent != null && percent >= 80 ? 'Token usage above 80%'
      : !limit ? 'No token limit configured'
      : 'Healthy';
    return {
      keyId: key.id,
      name: p?.name ?? key.name,
      keyMasked: maskSecret(key.key),
      isActive: key.isActive,
      status,
      statusReason,
      windowStart,
      windowEnd,
      resetPolicy: p?.reset_policy ?? 'manual',
      expiresAt: p?.expires_at ?? null,
      tokenLimit: limit,
      imageDailyLimit: p?.image_daily_limit ?? null,
      imageDailyUsed: Number(p?.image_daily_used ?? 0),
      actionOnLimit: p?.action_on_limit ?? 'alert',
      allowFinalFallback: p?.allow_final_fallback == null ? true : Number(p.allow_final_fallback) !== 0,
      allowedModels: parseAllowedModels(p?.allowed_models_json),
      usageMultiplier: multiplier,
      usageMultiplierEffectiveAt: multiplierEffectiveAt,
      actualPrompt, actualCompletion, actualTotal,
      actualCacheRead, actualCacheCreation, actualReasoning,
      dedupedRequests: req, duplicateRequests, duplicateTokens,
      req, prompt, completion, total,
      cacheRead, cacheCreation, reasoning, cost,
      percentOfLimit: percent,
      firstUsageAt, lastUsageAt,
      models: Object.fromEntries([...models.entries()].sort((a,b)=>b[1]-a[1])),
      modelUsage: [...modelUsage.entries()].map(([model, stats]) => ({ model, ...stats })).sort((a,b)=>b.req-a.req),
    };
  });
}

export function summarizeAggregatedKeyUsage(keys: ApiKeyRecord[], usage: AggregatedUsage[], policies: Policy[], nowIso = new Date().toISOString()): KeyUsageSummary[] {
  const policyById = new Map(policies.map(policy => [policy.key_id, policy]));
  const usageByKey = new Map<string, AggregatedUsage[]>();
  for (const row of usage) {
    const rows = usageByKey.get(row.key) ?? [];
    rows.push(row);
    usageByKey.set(row.key, rows);
  }

  return keys.map(key => {
    const policy = policyById.get(key.id);
    const models = new Map<string, {
      req: number; prompt: number; completion: number; total: number;
      cacheRead: number; cacheCreation: number; reasoning: number;
      actualPrompt: number; actualCompletion: number; actualTotal: number;
      actualCacheRead: number; actualCacheCreation: number; actualReasoning: number;
      cost: number; firstUsageAt: string | null; lastUsageAt: string | null;
      firstUsageId: number | null; duplicateRequests: number; duplicateTokens: number;
    }>();

    for (const row of usageByKey.get(key.key) ?? []) {
      const model = models.get(row.model) ?? {
        req: 0, prompt: 0, completion: 0, total: 0, cacheRead: 0, cacheCreation: 0, reasoning: 0,
        actualPrompt: 0, actualCompletion: 0, actualTotal: 0, actualCacheRead: 0, actualCacheCreation: 0, actualReasoning: 0,
        cost: 0, firstUsageAt: null, lastUsageAt: null, firstUsageId: null, duplicateRequests: 0, duplicateTokens: 0,
      };
      model.req += row.requests;
      model.prompt += row.prompt;
      model.completion += row.completion;
      model.total += row.total;
      model.cacheRead += row.cacheRead;
      model.cacheCreation += row.cacheCreation;
      model.reasoning += row.reasoning;
      model.actualPrompt += row.actualPrompt;
      model.actualCompletion += row.actualCompletion;
      model.actualTotal += row.actualTotal;
      model.actualCacheRead += row.actualCacheRead;
      model.actualCacheCreation += row.actualCacheCreation;
      model.actualReasoning += row.actualReasoning;
      model.cost += row.cost;
      model.duplicateRequests += row.duplicateRequests;
      model.duplicateTokens += row.duplicateTokens;
      if (row.firstUsageAt && (!model.firstUsageAt || row.firstUsageAt < model.firstUsageAt || (row.firstUsageAt === model.firstUsageAt && row.firstUsageId != null && (model.firstUsageId == null || row.firstUsageId < model.firstUsageId)))) {
        model.firstUsageAt = row.firstUsageAt;
        model.firstUsageId = row.firstUsageId;
      }
      if (row.lastUsageAt && (!model.lastUsageAt || row.lastUsageAt > model.lastUsageAt)) model.lastUsageAt = row.lastUsageAt;
      models.set(row.model, model);
    }

    const modelEntries = [...models.entries()].sort((a, b) => b[1].req - a[1].req
      || (a[1].firstUsageAt ?? '').localeCompare(b[1].firstUsageAt ?? '')
      || (a[1].firstUsageId ?? 0) - (b[1].firstUsageId ?? 0));
    const sum = (field: 'req' | 'prompt' | 'completion' | 'total' | 'cacheRead' | 'cacheCreation' | 'reasoning' | 'actualPrompt' | 'actualCompletion' | 'actualTotal' | 'actualCacheRead' | 'actualCacheCreation' | 'actualReasoning' | 'duplicateRequests' | 'duplicateTokens') =>
      modelEntries.reduce((total, [, model]) => total + model[field], 0);
    const firstUsageAt = modelEntries.reduce<string | null>((first, [, model]) => model.firstUsageAt && (!first || model.firstUsageAt < first) ? model.firstUsageAt : first, null);
    const lastUsageAt = modelEntries.reduce<string | null>((last, [, model]) => model.lastUsageAt && (!last || model.lastUsageAt > last) ? model.lastUsageAt : last, null);
    const cost = modelEntries.reduce((total, [, model]) => total + model.cost, 0);
    const req = sum('req');
    const total = sum('total');
    const limit = policy?.token_limit ?? null;
    const percent = limit ? total / limit * 100 : null;
    const expired = !!policy?.expires_at && policy.expires_at <= nowIso;
    const status = !key.isActive ? 'inactive'
      : expired ? 'expired'
      : percent != null && percent >= 100 ? 'danger'
      : percent != null && percent >= 80 ? 'warning'
      : !limit ? 'unlimited'
      : 'ok';
    const statusReason = !key.isActive ? 'Key is inactive'
      : expired ? 'Key is expired'
      : percent != null && percent >= 100 ? 'Token limit reached'
      : percent != null && percent >= 80 ? 'Token usage above 80%'
      : !limit ? 'No token limit configured'
      : 'Healthy';

    return {
      keyId: key.id,
      name: policy?.name ?? key.name,
      keyMasked: maskSecret(key.key),
      isActive: key.isActive,
      status,
      statusReason,
      windowStart: policy?.window_start ?? '1970-01-01T00:00:00.000Z',
      windowEnd: policy?.window_end ?? null,
      resetPolicy: policy?.reset_policy ?? 'manual',
      expiresAt: policy?.expires_at ?? null,
      tokenLimit: limit,
      imageDailyLimit: policy?.image_daily_limit ?? null,
      imageDailyUsed: Number(policy?.image_daily_used ?? 0),
      actionOnLimit: policy?.action_on_limit ?? 'alert',
      allowFinalFallback: policy?.allow_final_fallback == null ? true : Number(policy.allow_final_fallback) !== 0,
      allowedModels: parseAllowedModels(policy?.allowed_models_json),
      usageMultiplier: Math.max(0, policy?.usage_multiplier ?? 1),
      usageMultiplierEffectiveAt: policy?.usage_multiplier_effective_at ?? null,
      actualPrompt: sum('actualPrompt'), actualCompletion: sum('actualCompletion'), actualTotal: sum('actualTotal'),
      actualCacheRead: sum('actualCacheRead'), actualCacheCreation: sum('actualCacheCreation'), actualReasoning: sum('actualReasoning'),
      dedupedRequests: req, duplicateRequests: sum('duplicateRequests'), duplicateTokens: sum('duplicateTokens'),
      req, prompt: sum('prompt'), completion: sum('completion'), total,
      cacheRead: sum('cacheRead'), cacheCreation: sum('cacheCreation'), reasoning: sum('reasoning'), cost,
      percentOfLimit: percent,
      firstUsageAt,
      lastUsageAt,
      models: Object.fromEntries(modelEntries.map(([model, stats]) => [model, stats.req])),
      modelUsage: modelEntries.map(([model, stats]) => ({ model, req: stats.req, prompt: stats.prompt, completion: stats.completion, lastUsageAt: stats.lastUsageAt })),
    };
  });
}

export function defaultWindowStart(nowIso = new Date().toISOString()): string {
  return nowIso;
}
