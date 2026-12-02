# Public Usage API

Clients can retrieve quota usage with their API key. Endpoints accept either `Authorization: Bearer <key>` or `x-api-key: <key>`. Unknown keys return `401`. Inactive keys may read usage and receive `isActive: false`.

## `GET /api/public/v1/usage`

```http
GET /api/public/v1/usage
Authorization: Bearer sk-your-key
```

```json
{
  "status": "ok",
  "statusReason": "Healthy",
  "isActive": true,
  "tokenLimit": 1000000,
  "usedTokens": 1200,
  "promptTokens": 900,
  "completionTokens": 300,
  "percentOfLimit": 0.12,
  "window": {
    "start": "2026-12-01T17:00:00.000Z",
    "end": "2026-12-02T17:00:00.000Z",
    "resetPolicy": "daily",
    "nextResetAt": "2026-12-02T17:00:00.000Z"
  },
  "expiresAt": null,
  "totalRequests": 20,
  "lastUsageAt": "2026-12-02T08:00:00.000Z"
}
```

Token fields follow the quota window and include the configured usage multiplier. `percentOfLimit` is `null` when no token limit is configured. `nextResetAt` is populated for daily and monthly policies. Manual and custom policies return `null`.

## `GET /api/public/v1/usage/models`

This endpoint groups requests by the model the client originally requested. It does not expose rewritten or fallback models. `from` and `to` accept UTC ISO 8601 timestamps. Omit both to use the current quota window. The range cannot exceed 90 days.

```http
GET /api/public/v1/usage/models?from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z
x-api-key: sk-your-key
```

```json
{
  "trackedSince": "2026-12-01T18:30:00.000Z",
  "models": [
    { "model": "gpt-4.1", "requests": 12, "promptTokens": 900, "completionTokens": 300, "totalTokens": 1200 }
  ]
}
```

Per-model history is available from `trackedSince`. Requests before that time have no requested-model breakdown. Model token totals include the configured usage multiplier.

## Limits and errors

Each API key and client IP is limited to 60 requests per minute. Loopback requests skip the IP bucket. A `429` response includes `Retry-After` in seconds. Invalid dates, reversed ranges, and ranges longer than 90 days return `400`.

Responses contain only client-facing quota and requested-model data. They omit key identifiers, key material, multipliers, actual/raw token values, costs, served models, providers, connection IDs, notes, action-on-limit settings, duplicate counters, and rate-limit or model-whitelist configuration. Public usage routes return `Access-Control-Allow-Origin: *` without credential support. Other routes retain the configured application CORS policy.
