# @setu-ts/sdk — HTTP and realtime API clients

**Add it:** `setu add sdk` adds the dependency. Create clients in app code; no plugin.

## Fetch JSON with retries

```ts
import { createClient } from "@setu-ts/sdk";

const client = createClient({
  baseUrl: "https://api.example.com",
  retry: { limit: 3, delay: 100, backoff: "exponential" },
});
const response = await client.request<{ id: string }[]>({ method: "GET", path: "/users" });
console.log(response.data);
```

## Subscribe to server-sent updates

```ts
import { createSseClient } from "@setu-ts/sdk";
import type { ISseClient } from "@setu-ts/sdk";

export function watchUpdates(signal: AbortSignal): ISseClient {
  return createSseClient({
    url: "https://api.example.com/events",
    signal,
    onEvent: (event) => { console.log(event.data); },
  });
}
```

## Behaviour the types do not show

- Wait for `'open'` before realtime `emit` or `request`; use `on` for pushes. Disconnect rejects
  pending requests without replay. HTTP retry honors `jitter` and `maxDelay`.
- `deprecated: true` marks the generated operation `@deprecated`.
- `request` returns status, headers and parsed data; a Blob when `binaryResponse` is set,
  `undefined` for `204` or an empty body. Non-2xx responses throw `HttpClientError`.
- `retry.limit` counts total attempts; `delay` is ms. Request interceptors run once.
- A per-request `idempotencyKey` enables retries on any method and on `409`; client `idempotency`
  generates one key per request and reuses it across attempts; generated keyed operations supply one
  unless you pass `request.idempotencyKey`.
- The bearer interceptor leaves an existing authorization header alone.
- SSE payloads default to JSON parsing. Reconnects are unlimited unless bounded by `maxAttempts`;
  `client.close()` or the abort signal stops the stream and future reconnects.
- SSE reconnect delay defaults to 1000 ms, capped at 30000 ms.

## Other options

- `multipart` sends form fields; generated clients select JSON when listed, else multipart.
- `fetch` and `timing` inject transport and time; `circuitBreaker` and `rateLimit` add resilience.
- `createBearerAuthInterceptor` and `createApiKeyAuthInterceptor` add credentials;
  `createTraceContextInterceptor` propagates traces.
- `createRealtimeClient` covers WebSocket; `generateOpenApiClient` generates typed operation
  methods.
- SSE `parse`, `onError`, `onStateChange` and `reconnect` customize parsing and lifecycle.
