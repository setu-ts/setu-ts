# @setu-ts/sdk — HTTP and realtime API clients

**Add it:** `setu add sdk` adds the dependency. Create clients in app code; no plugin.

## Fetch JSON with retries

```ts
import { createClient } from "@setu-ts/sdk";

const client = createClient({
  baseUrl: "https://api.example.com",
  retry: { limit: 3, delayMs: 100, backoff: "exponential" },
});
const response = await client.request<{ id: string }[]>({ method: "GET", path: "users" });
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

- `emit` sends without an ack. `request(event, data, options)` awaits one and rejects with
  `RealtimeAckError`, `RealtimeAckTimeoutError` or `RealtimeDisconnectedError`; nothing is replayed.
- `on` handles pushes, `onBinary` ArrayBuffers; without it, binary frames go to `onError`.
- HTTP `request` returns status, headers and parsed data: a Blob with `binaryResponse`, `undefined`
  for `204` or an empty body. Non-2xx throws `HttpClientError`.
- `timeoutMs` limits each attempt until the answer starts: 30 seconds by default, `0` for none.
- `baseUrl` keeps its path: `https://host/v1` and `users` give `https://host/v1/users`.
- With `createApiKeyAuthInterceptor`, only redirects on the same origin are followed.
- Generated methods refuse a path argument that is empty, `.` or `..`.
- `retry.limit` counts attempts. Exponential uses full jitter unless `jitter: 'none'`; see
  `maxDelayMs` and `maxRetryAfterMs`.
- A per-request `idempotencyKey` enables retries on any method and on `409`. Client `idempotency`
  makes one key per request; generated keyed operations supply one.
- SSE data is parsed as JSON; an event that cannot be parsed goes to `onError` and is skipped.
- SSE stops on `204`, a `4xx` except `408` and `429`, or an answer that is no event stream;
  WebSocket on close code `1008` or `4401`. Otherwise both reconnect, up to `maxAttempts`, until
  `client.close()`.
- For a fresh token per connection, pass a function: `headers` (SSE), `url` (WebSocket).

## Other options

- `multipart` sends form fields. `circuitBreaker` takes a count or a rate arm. `rateLimit` limits
  starts.
- `createBearerAuthInterceptor`, `createTraceContextInterceptor`, `createRealtimeClient`
  (WebSocket), `generateOpenApiClient`.
