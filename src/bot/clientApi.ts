import type { KeyUsageSummary, PublicKeyCheckResult } from '../shared/types.js';

export type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class PublicApiError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'PublicApiError';
    this.statusCode = statusCode;
  }
}

export class KeyManagerPublicApi {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;

  constructor(args: { baseUrl: string; fetchFn?: FetchFn; timeoutMs?: number }) {
    this.baseUrl = args.baseUrl.replace(/\/$/, '');
    this.fetchFn = args.fetchFn ?? fetch;
    this.timeoutMs = args.timeoutMs ?? 15_000;
  }

  async checkKey(apiKey: string): Promise<KeyUsageSummary> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/public/key-check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: apiKey }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({})) as { error?: unknown } & Partial<PublicKeyCheckResult>;
      if (!response.ok) throw new PublicApiError(typeof body.error === 'string' ? body.error : `GoCinema API returned ${response.status}`, response.status);
      const keyMasked = apiKey.length <= 12 ? `${apiKey.slice(0, 3)}…` : `${apiKey.slice(0, 7)}…${apiKey.slice(-6)}`;
      return {
        keyId: '',
        name: body.name ?? '',
        keyMasked,
        isActive: body.isActive ?? true,
        status: body.status ?? 'ok',
        statusReason: body.statusReason ?? '',
        windowStart: '',
        windowEnd: body.windowEnd ?? null,
        resetPolicy: body.resetPolicy ?? 'manual',
        expiresAt: body.expiresAt ?? null,
        tokenLimit: body.tokenLimit ?? null,
        imageDailyLimit: null,
        imageDailyUsed: 0,
        actionOnLimit: 'alert',
        allowFinalFallback: true,
        allowedModels: [],
        usageMultiplier: 1,
        usageMultiplierEffectiveAt: null,
        actualPrompt: 0,
        actualCompletion: 0,
        actualTotal: 0,
        actualCacheRead: 0,
        actualCacheCreation: 0,
        actualReasoning: 0,
        dedupedRequests: body.req ?? 0,
        duplicateRequests: 0,
        duplicateTokens: 0,
        req: body.req ?? 0,
        prompt: body.prompt ?? 0,
        completion: body.completion ?? 0,
        total: body.total ?? 0,
        cacheRead: 0,
        cacheCreation: 0,
        reasoning: 0,
        cost: 0,
        percentOfLimit: body.percentOfLimit ?? null,
        firstUsageAt: null,
        lastUsageAt: body.lastUsageAt ?? null,
        models: {},
        modelUsage: [],
      };
    } catch (error) {
      if (error instanceof PublicApiError) throw error;
      throw new PublicApiError('Không kết nối được GoCinema API', 0);
    } finally {
      clearTimeout(timeout);
    }
  }
}
