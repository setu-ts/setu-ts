# @setu-ts/telemetry-plugin — trace requests and application work

**Add it:** `setu add telemetry` wires or prints registration, adds OTel JS 3.x peers and Node
hooks, and skips the OTLP exporter on Workers. Provides `CAPABILITIES.TELEMETRY`
(`ITelemetryService`).

## Export sampled request traces

```ts
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';

export const telemetry = TelemetryPlugin({
  serviceName: 'orders-api',
  exporter: 'otlp',
  endpoint: 'http://localhost:4318/v1/traces',
  spanProcessor: 'batch',
  sampling: { type: 'traceidratio', ratio: 0.1 },
});
```

## Add a span inside a module route

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, ITelemetryService } from '@setu-ts/common';

export function registerOrderRoutes(router: IRouterApi): void {
  router.post('/orders', {
    handler: async (ctx) => {
      const telemetry = ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY);
      return await telemetry.withSpan('create-order', async (span) => {
        span.setAttribute('order.id', 'o-1');
        span.setStatus('ok');
        return ctx.response.status(201).json({ id: 'o-1' });
      });
    },
  });
}
```

## Behaviour the types do not show

- Sampling honors the parent by default. `sampling.parentBased: false` uses the bare sampler.
  Allowlist `baggage.keys`, read with `telemetry.activeBaggage?.()`. `copyToSpans` needs redaction.
- Without exporter or factory, callbacks run without the SDK.
- `withSpan` always ends its span and marks thrown errors.
- `serviceName` defaults to `process.env.OTEL_SERVICE_NAME`, else `unknown_service`; OTLP needs
  `endpoint`.
- Server spans are errors from 500 up. An OTLP outage logs one `warn`.
- On Workers pass `RuntimePlugin({ waitUntil })`, or spans die with the response.
- Pass `links` to `withSpan` for fan-in (broker batches).
- At priority 30 the middleware propagates W3C traceparent and names server spans
  `{method} {route template}` (bare method if no route matched; HTTP outside the known set), and
  omits the query by default.

## Other options

- Batch by default. For immediate test reads use `spanProcessor: 'simple'`. `batch` sets limits.
  `excludePaths` skips probes. `tracerProviderFactory` accepts an OTel provider or `TracerHost`.
- `exporter: 'console'` writes spans locally; `middleware: false` disables request spans.
- `instrumentations` runs on Node only. Load `instrumentation.mjs` first for ES modules; generated
  Node apps do this. Covers HTTP, fetch, Redis, brokers and databases.
- `parentContext` or `root: true` sets ancestry; `contextPropagation: false` disables activation.
