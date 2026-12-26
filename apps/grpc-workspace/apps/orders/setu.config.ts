import {
  createApplication,
  type IKernelApplication,
  type KernelDiagnosticsOptions,
} from '@setu-ts/kernel';
import type { IPlugin } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { MetricsPlugin } from '@setu-ts/metrics-plugin';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { ResiliencePlugin } from '@setu-ts/resilience-plugin';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';
import type { TelemetryPluginOptions } from '@setu-ts/telemetry-plugin';
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { EventsPlugin } from '@setu-ts/events-plugin';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { registerGeneratedRoutes } from './src/controllers/index.ts';
import { GENERATED_MIDDLEWARE } from './src/middleware/index.ts';
import { GENERATED_PLUGINS } from './src/plugins/index.ts';
import { HEALTH_INDICATORS } from './src/health/index.ts';
import { CUSTOM_METRICS } from './src/metrics/index.ts';
import { COMMAND_HANDLERS, QUERY_HANDLERS } from './src/cqrs/index.ts';
import { EVENT_HANDLERS } from './src/events/index.ts';
import { QUEUE_PROCESSORS } from './src/jobs/index.ts';
import { messageHandlers } from './src/messaging/index.ts';
import { discoveryOptions } from './src/discovery/services.ts';
import {
  messagingOptions,
  queueOptions,
  runtimeOptions,
  transportPlugins,
} from './src/transport/index.ts';
import { stampCaller } from './src/clients/caller.interceptor.ts';

/**
 * The telemetry options this process's environment chooses:
 *
 * - `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` names a collector: OTLP to it, so a
 *   deployed pod ships its spans instead of printing them.
 * - No endpoint outside production (`start:dev`, the workspace dev runner, the
 *   tests): the console exporter, whose every finished span prints to stdout.
 * - No endpoint in production (`npm start` defaults `NODE_ENV` to production,
 *   the images set it): no exporter — noop mode, so the pod logs pure JSON.
 *
 * Both exporter arms carry the same sampling and baggage, so a caller carries
 * its sampling decision and its allowed keys across the call. The production
 * arm without an endpoint is noop mode: no span is sampled and no baggage
 * crosses.
 *
 * @returns The options for this member's `TelemetryPlugin`
 */
export function telemetryOptions(): TelemetryPluginOptions {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (endpoint) {
    return {
      serviceName: 'orders',
      exporter: 'otlp',
      endpoint,
      sampling: { type: 'traceidratio', ratio: 1 },
      baggage: { keys: ['region'] },
    };
  }
  if (process.env.NODE_ENV !== 'production') {
    return {
      serviceName: 'orders',
      exporter: 'console',
      sampling: { type: 'traceidratio', ratio: 1 },
      baggage: { keys: ['region'] },
    };
  }
  return {};
}

/**
 * Builds the application.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — `main.ts` owns that.
 *
 * @param _env - The discovery environment `setu commands` passes positionally on
 * every target; accepted and unused, because a socket project reads configuration
 * from the process environment.
 * @param devtool - The development-only composition — the diagnostics plugin and
 * the kernel diagnostics option — supplied only by a development entry
 * (`main.dev.ts`, written by `--devtool` or `setu devtool enable`); `main.ts`
 * never passes it. The SECOND
 * parameter deliberately: `setu commands` passes its inert discovery env as the
 * FIRST argument on every target, which the unused `_env` above absorbs.
 * @returns The configured, unstarted application
 */
export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ ...runtimeOptions(), maxBodyBytes: 1_048_576 }),
      ConfigPlugin({ envFilePath: '.env', envFileOptional: true }),
      LoggerPlugin({
        requestLogging: true,
        excludePaths: ['/live', '/ready', '/health', '/metrics'],
        transport: 'pino',
      }),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } }),
      HealthPlugin({ indicators: [...HEALTH_INDICATORS] }),
      MetricsPlugin({ customMetrics: [...CUSTOM_METRICS], exemplars: true }),
      OpenApiPlugin({ errorSchema: 'rfc9457' }),
      MessagingPlugin(messagingOptions()),
      QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),
      ResiliencePlugin(),
      // telemetryOptions() chooses the exporter from the environment: OTLP to
      // `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, the console exporter outside
      // production — where every finished span prints to stdout — and none in
      // production without an endpoint. Every exporter arm runs the real
      // OpenTelemetry provider. Baggage is opt-in: only `region` is accepted,
      // kept and propagated. The ratio applies to ROOT spans; a remote parent
      // keeps its own decision, so an unsampled caller produces an unsampled
      // request here.
      TelemetryPlugin(telemetryOptions()),
      CqrsPlugin({ commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS }),
      EventsPlugin({ handlers: EVENT_HANDLERS }),
      ServiceDiscoveryPlugin(discoveryOptions()),
      // Per-client gRPC options live here, not in the CLI-owned transport
      // module, so `setu sync` never drops them.
      ...transportPlugins({ grpc: { clients: { billing: { interceptors: [stampCaller] } } } }),
      messageHandlers(),
      ...GENERATED_PLUGINS,
      ...(devtool?.plugins ?? []),
    ],
    // Kernel diagnostics reach the CONSTRUCTOR only — the collector is built
    // there — so the devtool option threads through this object rather than
    // being registered onto a finished application.
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });

  registerGeneratedRoutes(app.router, app.services);
  for (const generated of GENERATED_MIDDLEWARE) {
    app.middleware.add(generated.middleware, {
      priority: generated.priority,
      name: generated.name,
    });
  }

  app.router.get('/', (ctx) => ctx.response.json({ message: 'Hello, World!' }));

  return app;
}
