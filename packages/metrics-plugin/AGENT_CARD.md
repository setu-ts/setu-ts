# @setu-ts/metrics-plugin — application metrics and scraping

**Add it:** `setu add metrics` adds the dependency and inserts `MetricsPlugin()` in recognized
scaffolds (already registered in REST projects). It provides `CAPABILITIES.METRICS`
(`IMetricsService`).

## Count a completed operation

```ts
import { CAPABILITIES } from "@setu-ts/common";
import type { IMetricsService, IRouterApi } from "@setu-ts/common";

export function registerExportRoutes(router: IRouterApi): void {
  router.get("/export", {
    handler: (ctx) => {
      const metrics = ctx.services.get<IMetricsService>(CAPABILITIES.METRICS);
      metrics.counter("exports_total", { help: "Exports served" }).inc();
      return ctx.response.json({ rows: [] });
    },
  });
}
```

## Declare metrics before the first operation

Configure the existing registration in `setu.config.ts`:

```ts
import { MetricsPlugin } from "@setu-ts/metrics-plugin";

app.register(MetricsPlugin({
  customMetrics: [{ name: "exports_total", type: "counter", help: "Exports served" }],
}));
```

## Behaviour the types do not show

- Push via `export.otlp` (endpoint, headers, intervalMs, serviceName). Install OpenTelemetry peers
  `@opentelemetry/sdk-metrics`, `@opentelemetry/exporter-metrics-otlp-http` and
  `@opentelemetry/resources`. `exemplars: true` links sampled spans in OpenMetrics.
- `endpoint` defaults to /metrics. Prometheus text wins Accept ties. Malformed quality ranges are
  ignored.
- `httpMetrics` defaults to `true`. Its series have `method`, `status` and `route` (the pattern);
  `routeLabel: false` drops `route`. The scrape endpoint is never measured.
- `excludePaths` replaces the default health/live/ready exclusions rather than extending them.
- `counter`, `gauge`, `histogram` and `summary` return the existing instrument for a repeated name;
  requesting another type under that name throws. `get` returns `undefined` when absent.
- Counters default to incrementing by one and reject negative increments. Recorded values are finite
  numbers. Record value first, optional labels second; when labels are declared, supplied names must
  match that set. Without declared labels, none is accepted.
- Names use letters, digits and `_` (metrics also `:`); others throw.
- `customMetrics` registers before recording. Give OpenMetrics families and counter _total samples
  distinct names.

## Other options

- `endpoint` changes the scrape path; `excludePaths` accepts exact strings or regular expressions.
- `defaultBuckets` and `defaultQuantiles` set histogram and summary defaults.
