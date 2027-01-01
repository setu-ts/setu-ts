/**
 * Metrics plugin factory.
 *
 * Creates a plugin that registers a MetricsService under
 * `CAPABILITIES.METRICS` (`'metrics'`).
 *
 * @module
 */
import type { IMetricsService, IPlugin, ITelemetryService } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind, parseBaggage } from '@setu-ts/common';
import type {
  NamedMetricConfig,
  OtlpEndpointOptions,
  MetricsPluginOptions,
} from '../interfaces/index.ts';
import { MetricsService } from '../services/metrics-service.ts';
import {
  BUCKET_RANGE,
  checks,
  METRIC_TYPES,
  QUANTILE_RANGE,
  readHelp,
} from '../metrics/option-checks.ts';
import {
  DEFAULT_EXCLUDED_PATHS,
  HttpCollector,
  MIDDLEWARE_PRIORITY,
} from '../collectors/http-collector.ts';
import { createOtlpMetricsExport, resolveServiceName } from '../export/otlp-producer.ts';
import { acceptsOpenMetrics } from '../renderers/accepts-openmetrics.ts';
import { OPENMETRICS_CONTENT_TYPE } from '../renderers/openmetrics-renderer.ts';
import { VERSION } from '../version.ts';

/** The default buckets and quantiles the plugin hands its service and collector. */
const DEFAULT_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];
const DEFAULT_QUANTILES: readonly number[] = [0.5, 0.9, 0.99];

/**
 * Reads the `customMetrics` definitions: each names a metric, its kind, and
 * optionally its help, labels and bucket boundaries.
 *
 * @param value - The option as supplied
 * @returns The checked definitions, or an empty list when none are given
 * @throws {TypeError} When a definition or one of its members is of the wrong kind
 * @throws {RangeError} When a bucket boundary is negative
 * @since 0.15.0
 */
function readCustomMetrics(value: readonly NamedMetricConfig[] | undefined): NamedMetricConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `metrics-plugin: 'customMetrics' must be a list of metric definitions; received ${describeValueKind(value)}. Use one object per metric.`,
    );
  }
  const definitions: NamedMetricConfig[] = [];
  for (const [index, candidate] of Array.from(value).entries()) {
    const at = `customMetrics[${index}]`;
    const definition: Partial<NamedMetricConfig> = checks.required.object(at, candidate);
    const name = checks.required.text(`${at}.name`, definition.name);
    const type = checks.required.oneOf(`${at}.type`, definition.type, METRIC_TYPES);
    // An omitted description is the metric's name, as the registered metric reads it.
    const help = readHelp(`${at}.help`, definition.help) ?? name;
    const labels = checks.textList(`${at}.labels`, definition.labels);
    const buckets = checks.numberList(`${at}.buckets`, definition.buckets, BUCKET_RANGE);
    definitions.push({
      name,
      type,
      help,
      ...(labels === undefined ? {} : { labels }),
      ...(buckets === undefined ? {} : { buckets }),
    });
  }
  return definitions;
}

/**
 * Reads the OTLP export: its endpoint is required, and the headers, interval
 * and service name are optional.
 *
 * @param value - The `export` option as supplied
 * @returns The checked endpoint options, or `undefined` when nothing is exported
 * @throws {TypeError} When the endpoint is missing or a member is of the wrong kind
 * @throws {RangeError} When `intervalMs` is not an integer from 1 to 2147483647
 * @since 0.15.0
 */
function readExport(value: MetricsPluginOptions['export']): OtlpEndpointOptions | undefined {
  const config = checks.object('export', value);
  const otlp = checks.object('export.otlp', config?.otlp);
  if (otlp === undefined) return undefined;
  const endpoint = checks.required.text('export.otlp.endpoint', otlp.endpoint);
  const headers = checks.record('export.otlp.headers', otlp.headers);
  // An empty name is no name, as an unset environment variable is.
  const serviceName =
    otlp.serviceName === '' ? undefined : checks.text('export.otlp.serviceName', otlp.serviceName);
  const intervalMs = otlp.intervalMs;
  if (
    intervalMs !== undefined &&
    (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
  ) {
    throw new RangeError(
      `MetricsPlugin: 'export.otlp.intervalMs' must be an integer from 1 to 2147483647 milliseconds; received ${describeValueKind(intervalMs)}`,
    );
  }
  return {
    endpoint,
    ...(headers === undefined ? {} : { headers }),
    ...(intervalMs === undefined ? {} : { intervalMs }),
    ...(serviceName === undefined ? {} : { serviceName }),
  };
}

/**
 * Creates a metrics plugin.
 *
 * @param options - Plugin configuration
 * @returns A plugin that registers an IMetricsService under `'metrics'`
 * @throws {TypeError | RangeError} When an option is not of its documented kind
 *
 * @example
 * ```typescript
 * app.register(MetricsPlugin());
 *
 * // Or with custom options
 * app.register(MetricsPlugin({
 *   endpoint: '/metrics',
 *   httpMetrics: true,
 *   customMetrics: [...],
 * }));
 * ```
 * @since 0.2.0
 */
export function MetricsPlugin(options?: MetricsPluginOptions): IPlugin {
  const config = checks.object('options', options);
  const endpoint = checks.path('endpoint', config?.endpoint) ?? '/metrics';
  const httpMetrics = checks.boolean('httpMetrics', config?.httpMetrics) ?? true;
  const routeLabel = checks.boolean('routeLabel', config?.routeLabel) ?? true;
  // Checked here, before the list is combined with the plugin's own endpoint.
  const excludePaths = checks.pathPatterns('excludePaths', config?.excludePaths);
  const customMetrics = readCustomMetrics(config?.customMetrics);
  const defaultBuckets =
    checks.numberList('defaultBuckets', config?.defaultBuckets, BUCKET_RANGE) ?? DEFAULT_BUCKETS;
  const defaultQuantiles =
    checks.numberList('defaultQuantiles', config?.defaultQuantiles, QUANTILE_RANGE) ??
    DEFAULT_QUANTILES;
  // Validate OTLP configuration before the exporter starts.
  const otlp = readExport(config?.export);
  const intervalMs = otlp?.intervalMs;
  // Exemplar recording, off by default.
  const exemplars = checks.boolean('exemplars', config?.exemplars) ?? false;

  return {
    name: 'metrics-plugin',
    version: VERSION,
    provides: [CAPABILITIES.METRICS],
    // Telemetry registers first when present, whatever the order in the list:
    // the OTLP export reads its service name.
    optionalDependencies: [CAPABILITIES.TELEMETRY],
    priority: 100,

    async register(ctx) {
      // Create the metrics service
      const service = new MetricsService({
        defaultBuckets,
        defaultQuantiles,
      });

      // The telemetry capability resolves lazily, on the first observation
      // after start: a plugin that registers the service without declaring it
      // is not ordered before this one. Until the capability appears the
      // answer is re-checked on every observation; one before it records none.
      if (exemplars) {
        let telemetry: ITelemetryService | undefined;
        // The CAPABILITY is found once and kept; the active span context is
        // read fresh per observation by the store.
        let resolved = false;
        service.enableExemplars(() => {
          if (!resolved) {
            telemetry = ctx.services.has(CAPABILITIES.TELEMETRY)
              ? ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY)
              : undefined;
            if (telemetry !== undefined) resolved = true;
          }
          return telemetry;
        });
      }

      // Register the service
      ctx.services.register<IMetricsService>(CAPABILITIES.METRICS, service);

      // Register HTTP metrics and middleware if enabled
      if (httpMetrics) {
        // X10-7: our own scrape endpoint is ALWAYS excluded, so /metrics
        // never counts its own scrapes; `excludePaths`, when supplied,
        // REPLACES the default health literals rather than extending them.
        const excludedPaths = [endpoint, ...(excludePaths ?? DEFAULT_EXCLUDED_PATHS)];
        const collector = new HttpCollector(
          service,
          ctx.runtime,
          defaultBuckets,
          excludedPaths,
          routeLabel,
        );
        collector.register();

        ctx.middleware.add(collector.middleware.bind(collector), {
          priority: MIDDLEWARE_PRIORITY.METRICS,
          name: 'metrics-middleware',
        });
      }

      // Register the /metrics route. Negotiation: the OpenMetrics
      // 1.0.0 exposition when `Accept` prefers it, the Prometheus `version=0.0.4`
      // text otherwise. The content type is set after `text()`, which writes
      // `text/plain; charset=utf-8` when none is set.
      // Both answers carry `Vary: Accept`: the body depends on the header.
      ctx.router.get(endpoint, (c) => {
        if (acceptsOpenMetrics(c.request.headers.get('accept'))) {
          const result = c.response.status(200).text(service.renderOpenMetrics());
          c.response.header('Content-Type', OPENMETRICS_CONTENT_TYPE);
          c.response.header('Vary', 'Accept');
          return result;
        }
        const result = c.response.status(200).text(service.render());
        c.response.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        c.response.header('Vary', 'Accept');
        return result;
      });

      // Drain METRIC_REGISTRATION contributions at onInit
      ctx.lifecycle.onInit(() => {
        // Get all metric registration contributions
        const registrations = ctx.services.getAll<{
          name: string;
          config: import('@setu-ts/common').MetricConfig;
        }>(CAPABILITIES.METRIC_REGISTRATION);

        // Materialize each registration
        for (const registration of registrations) {
          service.register(registration.name, registration.config);
        }

        // Materialize custom metrics from options
        for (const metric of customMetrics) {
          service.register(metric.name, metric);
        }
      });

      // The second exit. The producer reads THIS registry; the provider
      // shuts down in onShutdown, running the final export. Point timestamps
      // are epoch wall clock — the registry's start, and a fresh reading on
      // every collection — read through the runtime like any other clock.
      if (otlp !== undefined) {
        const startMs = ctx.runtime.now();
        const exportHandle = await createOtlpMetricsExport(
          service,
          {
            endpoint: otlp.endpoint,
            ...(otlp.headers !== undefined ? { headers: otlp.headers } : {}),
            ...(intervalMs !== undefined ? { intervalMs } : {}),
            serviceName: resolveServiceName(
              otlp.serviceName,
              ctx.services.has(CAPABILITIES.TELEMETRY)
                ? ctx.services.get(CAPABILITIES.TELEMETRY)
                : undefined,
              ctx.runtime.env,
            ),
            instanceId: ctx.runtime.uuid(),
            resourceAttributes: parseBaggage(ctx.runtime.env.OTEL_RESOURCE_ATTRIBUTES),
          },
          startMs,
          () => ctx.runtime.now(),
          { runtime: ctx.runtime, logger: () => ctx.logger },
        );
        ctx.lifecycle.onShutdown(async () => {
          await exportHandle.shutdown();
        });
      }
    },
  };
}
