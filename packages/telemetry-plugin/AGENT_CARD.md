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

- Sampling ratio applies to roots; children inherit. Public services strip or regenerate inbound
  `traceparent`. Enable baggage with `baggage.keys`; `copyToSpans` requires redaction. Without it,
  the plugin warns and only propagates baggage.
- No exporter means no SDK load; callbacks still run.
- `withSpan` always ends its span and marks thrown errors before rethrowing.
- `serviceName` is required with an exporter; OTLP also needs `endpoint`.
- `serviceVersion` defaults to `'1.0.0'`; `spanProcessor` defaults to `'simple'`.
- Request middleware runs at priority 30, propagates W3C traceparent and names server spans
  `{method} {route template}` (bare method if no route matched; HTTP outside the known set), and
  omits query strings from the recorded URL by default.

## Other options

- `exporter: 'console'` writes spans locally; `middleware: false` disables request spans.
- `instrumentations` runs on Node only. Load `instrumentation.mjs` first for ES modules; generated
  Node apps do this. Options include HTTP, fetch, Redis, brokers and database drivers.
- `parentContext` or `root: true` controls span ancestry; `contextPropagation: false` disables
  activation.
- `diagnostics` retains minimized observations only for explicitly approved operations.
