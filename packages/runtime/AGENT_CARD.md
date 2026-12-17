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
- A body over the limit rejects with `RequestBodyTooLargeError` (413), its cap Infinity for an
  unknown native bound, with generic detail; native read failures become `RequestBodyReadError`
  (400) with fixed detail and the native cause retained.
- The kernel honors 4xx hints at warn without errorHandler; 5xx and unhinted failures keep its
  opaque 500/error fallback; metrics count hinted 4xx without a 5xx increment.
- `IHttpAdapter.listen` and an injected `NodeServeHost.serve` resolve once bound and reject on
  failure; the default Node host waits for listening/error.
- `runtime.hrtime()` and `ctx.startTime` are monotonic milliseconds; `runtime.now()` is epoch time.
- Fetch a user-supplied URL only through `runtime.createGuardedFetch`.
- Workers: only string `env` entries fill `runtime.env`; `waitUntil` keeps cleanups alive. Workers
  omit `fs`, `workers`, `dns`, `createDnsResolver`, `createGuardedFetch`, `onSignal`,
  `onFatalError`.

## Other options

- `platform` selects node, deno, bun or cloudflare-workers; `RuntimePlugin` detects it when omitted.
- `createRuntimeServices()` builds standalone services before an application exists.
- `adapters` and `httpAdapters` inject factories for tests.
