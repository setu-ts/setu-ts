# @setu-ts/runtime — platform services and HTTP adapters

**Add it:** scaffolds register `RuntimePlugin()` in `setu.config.ts`; there is no `setu add` entry.
It provides `CAPABILITIES.RUNTIME` (`IRuntimeServices`), `CAPABILITIES.HTTP_ADAPTER`
(`IHttpAdapter`) and `CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER` (`ILocalDiagnosticsListenerFactory`).

## Read platform services in a route

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, IRuntimeServices } from '@setu-ts/common';

export function registerInfoRoutes(router: IRouterApi): void {
  router.get('/info', {
    handler: (ctx) => {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      return ctx.response.json({
        platform: runtime.platform(),
        requestId: runtime.uuid(),
        elapsedMs: runtime.hrtime() - ctx.startTime,
      });
    },
  });
}
```

## Bound request-body reads

Replace the runtime entry in the config's plugins array:

```ts
import { RuntimePlugin } from '@setu-ts/runtime';

export const runtimePlugin = RuntimePlugin({ maxBodyBytes: 10 * 1024 * 1024 });
```

## Behaviour the types do not show

- `maxBodyBytes` counts bytes read, not `ctx.request.raw.body`; omitted is unbounded, zero refuses
  bodies; a negative, fractional or unsafe-integer limit throws at construction.
- `ctx.request.bodyStream({ maxBytes })` streams an upload under its own bound (else `maxBodyBytes`)
  once, unless a buffered reader read it first. A route's own `maxBodyBytes` replaces the runtime's.
- A body over the limit rejects with `RequestBodyTooLargeError` (413), its cap Infinity for an
  unknown native bound, with generic detail; native read failures become `RequestBodyReadError`
  (400) with fixed detail and the native cause retained.
- `RuntimePlugin({ http2: true })` adds h2c. Give key and cert for TLS/ALPN. HTTP/1.1 shares the
  port. Bun uses the Node adapter for HTTP/2. Workers ignore the option.
- `runtime.hrtime()` and `ctx.startTime` are monotonic milliseconds; `runtime.now()` is epoch time.
- Fetch a user-supplied URL only through `runtime.createGuardedFetch`.
- Workers: string `env` entries fill `runtime.env`. Pass `RuntimePlugin({ waitUntil })` for cleanup.
  Workers omit `fs`, `workers`, `dns`, `createDnsResolver`, `createGuardedFetch`, `onSignal`,
  `onFatalError`.

## Other options

- `platform` selects node, deno, bun or cloudflare-workers; `RuntimePlugin` detects it when omitted.
- Optional runtime services include `createAsyncContext`, `createDnsResolver`, `onFatalError` and
  `unrefTimer`.
- Use `defineWorkerTask` and `transferable` from @setu-ts/runtime/worker for worker-pool tasks.
