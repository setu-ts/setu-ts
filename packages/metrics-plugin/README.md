# @setu-ts/metrics-plugin

Prometheus metrics. Registers an `IMetricsService` under `CAPABILITIES.METRICS` (`'metrics'`) and
serves the scrape endpoint at `/metrics`.

The Prometheus 0.0.4 and OpenMetrics text renderers are implemented in this package. OTLP push
export loads optional peers when configured.

Label values are escaped per text format 0.0.4 (backslash, double quote, line feed). Any other
control character (carriage return, NUL, the rest of C0 and DEL) has no escape in that format and is
encoded in label values and HELP text as U+FFFD followed by its two hex digits (a lone UTF-16
surrogate as U+FFFD, `u` and four hex digits; a literal U+FFFD as two of them), so an
application-supplied value cannot split an exposition line and two distinct values never render as
the same sample line.

## Installation

```typescript
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
import { CAPABILITIES, type IMetricsService } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), MetricsPlugin({ endpoint: '/metrics', httpMetrics: true })],
});
await app.start({ port: 3000 });

const metrics = app.services.get<IMetricsService>(CAPABILITIES.METRICS);
const signups = metrics.counter('app_signups_total', { help: 'Completed signups' });
signups.inc(1);
```

## Options

| Option             | Type                  | Default                                                     | Description                                                                                  |
| ------------------ | --------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `endpoint`         | `string`              | `'/metrics'`                                                | Scrape endpoint path.                                                                        |
| `httpMetrics`      | `boolean`             | `true`                                                      | Measure HTTP requests: number, duration, errors, and how many are running.                   |
| `routeLabel`       | `boolean`             | `true`                                                      | Put the route's pattern, such as `/users/:id`, on the HTTP metrics.                          |
| `excludePaths`     | `PathPattern[]`       | `['/health', '/live', '/ready']`                            | Requests that are not measured. Replaces the default; the scrape endpoint is never measured. |
| `customMetrics`    | `NamedMetricConfig[]` | `[]`                                                        | Metrics pre-registered declaratively.                                                        |
| `defaultBuckets`   | `number[]`            | `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` | Histogram bucket boundaries.                                                                 |
| `defaultQuantiles` | `number[]`            | `[0.5, 0.9, 0.99]`                                          | Summary quantiles.                                                                           |
| `exemplars`        | `boolean`             | `false`                                                     | Link samples to traces in OpenMetrics scrapes; [more](#otlp-export-and-openmetrics-scrapes). |
| `export`           | `{ otlp }`            | —                                                           | Send the metrics over OTLP/HTTP; [more](#otlp-export-and-openmetrics-scrapes).               |

## Instruments

`counter`, `gauge`, `histogram`, and `summary`, all over a shared base. A recorded value is a finite
number; a counter value is at least `0`. A histogram accepts negative values, so its `_sum` can go
down between scrapes. Bucket boundaries are finite numbers of at least `0`, or `Infinity`. Quantiles
are from `0` to `1`. `maxSamples` is a whole number of at least `1`. `help` is any text.

A metric name has letters, digits, `_` and `:`; a label name has letters, digits and `_`. Another
name throws where the metric is created, because one such name makes Prometheus refuse the whole
page. Name every label in `labels` when you create the metric. Asking again for a name you have
returns the first metric; its labels, buckets and help do not change.

## HTTP collectors

The metrics middleware runs at **priority 20 — outermost**, so it observes all ingress and the final
response status. The record path is wrapped in `try/finally`, so a request that throws still
decrements the active-requests gauge rather than leaking it.

HTTP series have the labels `method`, `status` and `route`. `route` is the pattern, never the
address, so ids do not make new series. A gRPC call has the path of its procedure. A request that
reached no route, or that a global middleware answered, has `unmatched`. A streamed answer is
measured when its body ends. `status` is the status the client gets: `499` when it left before the
answer (a handler that failed with another 5xx keeps that), `101` for an accepted WebSocket upgrade
and `500` when nothing answered. The case-sensitive known methods are `GET`, `HEAD`, `POST`, `PUT`,
`DELETE`, `CONNECT`, `OPTIONS`, `TRACE`, and `PATCH`; every other method uses `_OTHER`, including on
thrown-error paths. This bounds method-label cardinality.

## OTLP export and OpenMetrics scrapes

Configure `export: { otlp: { endpoint, headers, intervalMs, serviceName } }` to push the registry
over OTLP/HTTP. Only `endpoint` is required. The default interval is 60 seconds. `serviceName`
defaults to the name `@setu-ts/telemetry-plugin` uses, without that plugin to `OTEL_SERVICE_NAME`,
else to `service.name` in `OTEL_RESOURCE_ATTRIBUTES`, else to `unknown_service`. A supplied
`intervalMs` outside the integer range 1–2147483647 ms raises `RangeError` at construction. Install
`@opentelemetry/sdk-metrics@^3.1.2`, `@opentelemetry/resources@^3.1.2` and
`@opentelemetry/exporter-metrics-otlp-http@^0.302.0`. The plugin flushes a final export during
shutdown.

A failed export is logged as one `warn`, with the collector's origin and the error's class and code,
and one `info` once an export succeeds and none has failed for 60 seconds. The totals are
cumulative, so the next successful export carries them. With the collector down, stopping waits up
to 20 seconds; `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds) shortens each of the two attempts.

The optional peers also accept 1.30 and 2.x, so the plugin installs beside libraries that bring
them, such as `@google-cloud/bigtable` 6. Exporting with 1.x loaded is refused at start with an
error naming the package. When npm refuses to add or upgrade this plugin in a project that already
has such a library, run `npm install @opentelemetry/api@~1.10.0` first.

Each running copy of the app sends its own `service.instance.id`, a new one at each start. Set your
own in `OTEL_RESOURCE_ATTRIBUTES`, such as `service.instance.id=orders-1`.

OTLP omits non-finite points and summaries; use a histogram for a value you export.

A metric also reserves the names of the lines it writes: `_total` for a counter, `_bucket`, `_count`
and `_sum` for a histogram, `_count` and `_sum` for a summary. Rename a metric when a name collides.

Request `application/openmetrics-text;version=1.0.0` to use OpenMetrics. Prometheus 0.0.4 text wins
a quality tie. With `exemplars: true` and active sampled telemetry, counter samples and histogram
buckets can include the latest observed trace and span id as an exemplar, the built-in HTTP metrics
included. Exemplars are exposed only in OpenMetrics scrapes.

## Exports

| Export                 | Kind      |
| ---------------------- | --------- |
| `MetricsPlugin`        | function  |
| `Counter`              | class     |
| `Gauge`                | class     |
| `Histogram`            | class     |
| `MetricsService`       | class     |
| `Summary`              | class     |
| `ICounter`             | interface |
| `IGauge`               | interface |
| `IHistogram`           | interface |
| `IMetric`              | interface |
| `IMetricsService`      | interface |
| `ISummary`             | interface |
| `MetricConfig`         | interface |
| `MetricOptions`        | interface |
| `MetricsPluginOptions` | interface |
| `NamedMetricConfig`    | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#metrics-setu-tsmetrics-plugin).
