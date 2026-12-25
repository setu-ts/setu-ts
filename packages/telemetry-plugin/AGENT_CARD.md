# @setu-ts/telemetry-plugin — trace requests and application work

**Add it:** `setu add telemetry` wires the plugin or prints registration. It adds OpenTelemetry JS
3.x peers, skips the OTLP exporter on Workers and adds Node hooks. Provides `CAPABILITIES.TELEMETRY`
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
  Allowlist propagation with `baggage.keys`. Read with `telemetry.activeBaggage?.()`. `copyToSpans`
  needs redaction.
- No exporter: no SDK loads; callbacks run.
- `withSpan` always ends its span and marks thrown errors before rethrowing.
- `serviceName` defaults to `process.env.OTEL_SERVICE_NAME`, else `unknown_service`; OTLP needs
  `endpoint`.
- Server spans are errors from 500 up. A collector outage logs one `warn` and one `info`.
- On Workers pass `RuntimePlugin({ waitUntil })`, or spans die with the response.
- Pass `links` to `withSpan` for fan-in, such as a broker batch.
- Request middleware runs at priority 30, propagates W3C traceparent and names server spans
  `{method} {route template}` (bare method if no route matched; HTTP outside the known set), and
  omits query strings from the recorded URL by default.

## Other options

- `batch` sets the batch processor's queue, batch size and times.
- `exporter: 'console'` writes spans locally; `middleware: false` disables request spans.
- `instrumentations` runs on Node only. Load `instrumentation.mjs` first for ES modules; generated
  Node apps do this. Options include HTTP, fetch, Redis, brokers and database drivers.
- `parentContext` or `root: true` controls span ancestry; `contextPropagation: false` disables
  activation.
