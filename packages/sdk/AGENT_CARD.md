# @setu-ts/sdk — HTTP and realtime API clients

**Add it:** `setu add sdk` adds the dependency. Create clients in app code; no plugin.

## Fetch JSON with retries

```ts
import { createClient } from "@setu-ts/sdk";

const client = createClient({
  baseUrl: "https://api.example.com",
  retry: { limit: 3, delay: 100, backoff: "exponential" },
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

- Once open, `emit` sends without an ack. `request(event, data, options)` awaits one. It rejects
  with `RealtimeAckError`, `RealtimeAckTimeoutError` or `RealtimeDisconnectedError`. Pending
  requests are never replayed.
- `on` handles pushes. `onBinary` receives ArrayBuffers. Without it, binary frames go to `onError`.
- `request` returns status, headers and parsed data; a Blob when `binaryResponse` is set,
  `undefined` for `204` or an empty body. Non-2xx responses throw `HttpClientError`.
- `timeoutMs` limits each attempt until the answer starts: 30 seconds by default, `0` for none.
- `baseUrl` keeps its path: `https://host/v1` and `users` give `https://host/v1/users`.
- A request with a key from `createApiKeyAuthInterceptor` follows redirects on the same origin only.
- Generated methods refuse a path argument that is empty, `.` or `..`.
- `retry.limit` counts attempts. Exponential uses full jitter by default. Set `jitter: 'none'`,
  `maxDelay` or `maxRetryAfterMs` to adjust it.
- A per-request `idempotencyKey` enables retries on any method and on `409`. Client `idempotency`
  generates one key per request and reuses it across attempts. Generated keyed operations supply one
  unless supplied. Regenerate for per-operation `idempotencyHeader`.
- SSE payloads default to JSON parsing. Reconnects are unlimited unless bounded by `maxAttempts`;
  `client.close()` or the abort signal stops the stream and future reconnects.
- SSE stops for good on `204`, on `4xx` except `408` and `429`, and on an answer that is no event
  stream; the WebSocket client on close code `1008` or `4401`. For a fresh token per connection,
  pass a function as `headers` (SSE) or `url` (WebSocket).
- An SSE event that cannot be parsed goes to `onError` and is skipped.
- Realtime and SSE reset their reconnect budget after five seconds open. `parse` and event callbacks
  may be asynchronous.

## Other options

- `multipart` sends form fields; generated clients select JSON when listed, else multipart.
- `circuitBreaker` takes a count or rate arm (failureRateThreshold and minimumCalls for rate).
  `rateLimit` limits starts.
- `createBearerAuthInterceptor` and `createApiKeyAuthInterceptor` add credentials;
  `createTraceContextInterceptor` propagates traces.
- `createRealtimeClient` covers WebSocket; `generateOpenApiClient` generates typed operation
  methods.
