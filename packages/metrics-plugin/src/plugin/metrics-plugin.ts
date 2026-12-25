/**
 * Metrics plugin factory.
 *
 * Creates a plugin that registers a MetricsService under
 * `CAPABILITIES.METRICS` (`'metrics'`).
 *
 * @module
 */
import type { IMetricsService, IPlugin, ITelemetryService } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { MetricsPluginOptions } from '../interfaces/index.ts';
import { MetricsService } from '../services/metrics-service.ts';
import {
  DEFAULT_EXCLUDED_PATHS,
  HttpCollector,
  MIDDLEWARE_PRIORITY,
} from '../collectors/http-collector.ts';
import { createOtlpMetricsExport, resolveServiceName } from '../export/otlp-producer.ts';
import { acceptsOpenMetrics } from '../renderers/accepts-openmetrics.ts';
import { OPENMETRICS_CONTENT_TYPE } from '../renderers/openmetrics-renderer.ts';
import { VERSION } from '../version.ts';

/**
 * Creates a metrics plugin.
 *
 * @param options - Plugin configuration
 * @returns A plugin that registers an IMetricsService under `'metrics'`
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
  const endpoint = options?.endpoint ?? '/metrics';
  const defaultMetrics = options?.defaultMetrics ?? true;
  const httpMetrics = options?.httpMetrics ?? true;
  const customMetrics = options?.customMetrics ?? [];
  const defaultBuckets = options?.defaultBuckets ?? [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
  ];
  const defaultQuantiles = options?.defaultQuantiles ?? [0.5, 0.9, 0.99];
  // Validate OTLP configuration before the exporter starts.
  const otlp = options?.export?.otlp;
  if (otlp !== undefined && otlp.endpoint.length === 0) {
    throw new Error("MetricsPlugin: 'export.otlp.endpoint' must be a non-empty URL");
  }
  const intervalMs = otlp?.intervalMs;
  if (
    intervalMs !== undefined &&
    (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
  ) {
    throw new RangeError(
      "MetricsPlugin: 'export.otlp.intervalMs' must be an integer from 1 to 2147483647 milliseconds",
    );
  }
  // Exemplar recording, off by default.
  const exemplars = options?.exemplars === true;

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
      if (defaultMetrics) {
        if (httpMetrics) {
          // X10-7: our own scrape endpoint is ALWAYS excluded, so /metrics
          // never counts its own scrapes; `excludePaths`, when supplied,
          // REPLACES the default health literals rather than extending them.
          const excludedPaths = [endpoint, ...(options?.excludePaths ?? DEFAULT_EXCLUDED_PATHS)];
          const collector = new HttpCollector(service, ctx.runtime, defaultBuckets, excludedPaths);
          collector.register();

          ctx.middleware.add(collector.middleware.bind(collector), {
            priority: MIDDLEWARE_PRIORITY.METRICS,
            name: 'metrics-middleware',
          });
        }
      }

      // Register the /metrics route. Negotiation: the OpenMetrics
      // 1.0.0 exposition when `Accept` prefers it, the Prometheus `version=0.0.4`
      // text otherwise — unchanged. The kernel's `text()` sets
      // `content-type: text/plain; charset=utf-8` and clobbers any pre-set
      // value, so the content type is applied AFTER `text()` or it is stripped.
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
