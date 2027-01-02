/**
 * Telemetry plugin factory.
 *
 * Creates a plugin that registers an `ITelemetryService` under
 * `CAPABILITIES.TELEMETRY` (`'telemetry'`).
 *
 * @module
 * @since 0.2.0
 */

import type {
  ILogger,
  IPlugin,
  IRedactionService,
  ITelemetryService,
  ITraceDiagnosticsSource,
  MiddlewareFunction,
  TelemetryContext,
  TraceCoverage,
  TraceInstrumentationKind,
  TraceSamplerDescription,
} from '@setu-ts/common';
import {
  callbackAnswers,
  CAPABILITIES,
  createRedactionService,
  OptionalDependencyUnavailableError,
  optionChecks,
  createPathMatcher,
} from '@setu-ts/common';
import type { TracerProvider } from '@opentelemetry/api';
import type { RedactionPolicy } from '@setu-ts/common';
import type {
  InstrumentationConfig,
  InstrumentationsConfig,
  SamplingConfig,
  BaggageConfig,
  TelemetryPluginOptions,
  OtelTracerProvider,
  TracerHost,
} from '../interfaces/index.ts';
import { UNKNOWN_SERVICE_NAME } from '../interfaces/index.ts';
import { NoopTelemetryService, TelemetryService } from '../services/telemetry-service.ts';
import { telemetryMiddleware } from '../middleware/telemetry-middleware.ts';
import { contextToTraceparent, extractContextFromHeaders, parseBaggage } from '@setu-ts/common';
import { faultFields } from '../exporters/reporting-exporter.ts';
import {
  buildInstrumentationRegistry,
  type InstrumentationReporter,
} from '../instrumentation/instrumentation-registry.ts';
import type { BuildTracerHostOptions, ContextActivationReporter } from '../tracing/tracer.ts';
import { loadOtelContext, wrapOtelProvider } from '../tracing/provider-host.ts';
import { resolveBatchConfig } from '../services/span-processor-factory.ts';
import {
  compileTraceDiagnosticsPolicy,
  createInactiveTraceSource,
  SpanObservationCollector,
} from '../diagnostics/span-observation-collector.ts';
import { VERSION } from '../version.ts';

/**
 * Middleware priority for telemetry (inside metrics at 20, outside auth at 300).
 *
 * @internal
 */
const MIDDLEWARE_PRIORITY = {
  TELEMETRY: 30,
} as const;

/**
 * The fixed reporting order for instrumentation coverage (M98g): the trace
 * source reports enabled kinds in this order regardless of the order the
 * registry happened to enable them.
 *
 * @internal
 */
const TRACE_INSTRUMENTATION_ORDER: readonly TraceInstrumentationKind[] = [
  'http',
  'fetch',
  'ioredis',
  'redis',
  'amqplib',
  'kafkajs',
  'pg',
  'mysql2',
  'mongodb',
];

const checks = optionChecks('telemetry-plugin');

/** Every exporter the built-in provider can load. */
const EXPORTER_KINDS = ['otlp', 'console'] as const;

/** Every span processor the built-in provider can run. */
const SPAN_PROCESSOR_KINDS = ['simple', 'batch'] as const;

/** The one sampler the plugin configures. */
const SAMPLING_TYPES = ['traceidratio'] as const;

/** What a span's address keeps of its query. */
const QUERY_PARAMETER_MODES = ['omit', 'redact'] as const;

/**
 * Resolves the sampler description the trace source reports (M98g), matching
 * what the built-in provider constructs from the same configuration. No
 * configuration is the provider's always-on sampler; a configured ratio is
 * the one the option check already bounded to `[0, 1]`.
 *
 * @param sampling - The checked sampling options
 * @returns The sampler description
 * @internal
 */
function resolveTraceSampler(sampling: SamplingConfig | undefined): TraceSamplerDescription {
  if (sampling === undefined) {
    return { kind: 'always-on' };
  }
  return { kind: 'traceidratio', ratio: sampling.ratio ?? 1 };
}

/**
 * Reads the `sampling` option: a given object must name its type, and its
 * ratio and parent rule are optional.
 *
 * @param value - The option as supplied
 * @returns The checked sampling options, or `undefined` when none are given
 * @throws {TypeError} When the type is missing or unknown, or a member is of
 *   the wrong kind
 * @throws {RangeError} When the ratio is outside `0`–`1`
 * @since 0.15.0
 */
function readSampling(value: SamplingConfig | undefined): SamplingConfig | undefined {
  const sampling = checks.object('sampling', value);
  if (sampling === undefined) return undefined;
  const type = checks.required.oneOf('sampling.type', sampling.type, SAMPLING_TYPES);
  const ratio = checks.number('sampling.ratio', sampling.ratio, { min: 0, max: 1 });
  const parentBased = checks.boolean('sampling.parentBased', sampling.parentBased);
  return {
    type,
    ...(ratio === undefined ? {} : { ratio }),
    ...(parentBased === undefined ? {} : { parentBased }),
  };
}

/** An instrumentation switched on: with the library's defaults, or with settings. */
type EnabledInstrumentation = true | InstrumentationConfig;

/**
 * Reads the `instrumentations` option. Only the known names may appear;
 * `false` leaves one off, `true` or an `InstrumentationConfig` switches it on.
 *
 * Internal test seam; not re-exported from the package barrel.
 *
 * @param value - The option as supplied
 * @returns The instrumentations that are on, or `undefined` when none are
 * @throws {TypeError} For a name that is no instrumentation, or a value that
 *   is neither `true`, `false` nor an `InstrumentationConfig`
 * @since 0.15.0
 */
export function readInstrumentations(
  value: InstrumentationsConfig | undefined,
): InstrumentationsConfig | undefined {
  const given = checks.object('instrumentations', value);
  if (given === undefined) return undefined;
  const enabled: Record<string, EnabledInstrumentation> = {};
  for (const kind of TRACE_INSTRUMENTATION_ORDER) {
    const entry: unknown = given[kind];
    if (entry === undefined || entry === false) continue;
    if (entry === true) {
      enabled[kind] = true;
      continue;
    }
    const { instrumentation, config: settings }: InstrumentationConfig = checks.required.object(
      `instrumentations.${kind}`,
      entry,
    );
    const config = checks.record(`instrumentations.${kind}.config`, settings);
    enabled[kind] = {
      ...(instrumentation === undefined ? {} : { instrumentation }),
      ...(config === undefined ? {} : { config }),
    };
  }
  for (const key of Object.keys(given)) {
    if (!(TRACE_INSTRUMENTATION_ORDER as readonly string[]).includes(key)) {
      throw new TypeError(
        `telemetry-plugin: 'instrumentations' takes only the names ${TRACE_INSTRUMENTATION_ORDER.map((kind) => `'${kind}'`).join(', ')}; a name that is none of these was given. Remove it or use a listed name.`,
      );
    }
  }
  return enabled;
}

/**
 * Builds the instrumentation-outcome reporter. `ctx.logger` is read **at call
 * time** rather than captured at plugin construction: a logger registered
 * imperatively after this plugin must still receive the lines (the M52b
 * lesson). `debug` for an enabled instrumentation, `warn` for a failure — a
 * failure remains a no-op, never a throw.
 *
 * The plugin declares `CAPABILITIES.LOGGER` in `optionalDependencies` (below):
 * the kernel resolver creates a registration-ordering edge from that entry, so
 * a plugin-provided logger (e.g. `LoggerPlugin`) registers BEFORE this plugin
 * and the call-time read finds it. The edge is optional, not required: an app
 * without any logger plugin must still boot, with the outcomes recorded on the
 * registry handle and nothing emitted.
 */
function createInstrumentationReporter(ctx: { logger?: ILogger }): InstrumentationReporter {
  return (outcome) => {
    const logger = ctx.logger;
    if (!logger) return;
    if (outcome.enabled) {
      logger.debug(`Auto-instrumentation enabled: ${outcome.kind}`, { kind: outcome.kind });
    } else {
      logger.warn(`Auto-instrumentation unavailable: ${outcome.kind}`, {
        kind: outcome.kind,
        reason: outcome.reason,
      });
    }
  };
}

/**
 * Builds the span-activation outcome reporter. Like the instrumentation
 * reporter above, `ctx.logger` is read **at call time** so a logger registered
 * imperatively after this plugin is still found (the M52b lesson).
 *
 * Activation is an enhancement, never a requirement: a failure is a `warn`
 * naming the reason, not a throw, because a trace with unnested spans is worth
 * more than an application that will not boot.
 *
 * @param ctx - The plugin context whose logger is read at call time
 * @returns A reporter that logs the activation outcome
 */
function createActivationReporter(ctx: { logger?: ILogger }): ContextActivationReporter {
  return (outcome) => {
    const logger = ctx.logger;
    if (!logger) return;
    if (outcome.activated) {
      logger.debug(`Span context activation available (${outcome.adopted} context manager)`, {
        adopted: outcome.adopted,
      });
      return;
    }
    logger.warn(`Span context activation unavailable; spans will not nest: ${outcome.reason}`, {
      reason: outcome.reason,
    });
  };
}

/**
 * Creates a telemetry plugin.
 *
 * Registers an `ITelemetryService` under `CAPABILITIES.TELEMETRY` and,
 * by default, adds request-span middleware at priority 30.
 *
 * Without an `exporter` or a `tracerProviderFactory`, a `NoopTelemetryService` is registered
 * (zero dependencies). When `exporter` is `'otlp'` or `'console'`, the
 * plugin lazy-loads the OTel SDK and registers a real `TelemetryService`.
 *
 * @param options - Plugin configuration
 * @returns A plugin that registers `ITelemetryService` under `'telemetry'`
 *
 * @example
 * ```typescript
 * // Noop mode (zero deps)
 * app.register(TelemetryPlugin({ serviceName: 'my-app' }));
 *
 * // Real OTel mode with console exporter
 * app.register(TelemetryPlugin({
 *   serviceName: 'my-app',
 *   exporter: 'console',
 * }));
 *
 * // Real OTel mode with OTLP exporter
 * app.register(TelemetryPlugin({
 *   serviceName: 'my-app',
 *   exporter: 'otlp',
 *   endpoint: 'http://otel:4318/v1/traces',
 * }));
 * ```
 * @since 0.2.0
 */
export function TelemetryPlugin(options: TelemetryPluginOptions = {}): IPlugin {
  // Every option is read once here. The functions the application gave are
  // called on the object that holds them, so a method using `this` keeps working.
  options = checks.required.object('options', options);
  // An empty name is no name, as an unset environment variable is.
  const serviceName =
    options.serviceName === '' ? undefined : checks.text('serviceName', options.serviceName);
  const serviceVersion = checks.text('serviceVersion', options.serviceVersion);
  const exporter = checks.oneOf('exporter', options.exporter, EXPORTER_KINDS);
  const endpoint = checks.text('endpoint', options.endpoint);
  const headers = checks.record('headers', options.headers);
  const sampling = readSampling(options.sampling);
  const tracerProviderFactory = checks
    .func('tracerProviderFactory', options.tracerProviderFactory)
    ?.bind(options);
  const middlewareEnabled = checks.boolean('middleware', options.middleware) ?? true;
  const contextPropagation =
    checks.boolean('contextPropagation', options.contextPropagation) ?? true;
  const registerGlobal = checks.boolean('registerGlobal', options.registerGlobal) ?? false;
  const contextManagerFactory = checks
    .func('contextManagerFactory', options.contextManagerFactory)
    ?.bind(options);
  const spanProcessor = checks.oneOf('spanProcessor', options.spanProcessor, SPAN_PROCESSOR_KINDS);
  const instrumentations = readInstrumentations(options.instrumentations);
  const queryParameters = checks.oneOf(
    'queryParameters',
    options.queryParameters,
    QUERY_PARAMETER_MODES,
  );
  const isExcluded = createPathMatcher(
    checks.pathPatterns('excludePaths', options.excludePaths) ?? [],
    'excludePaths',
  );
  const redaction = resolveRedaction(options.redaction);
  const givenBatch = checks.object('batch', options.batch);
  const batch = resolveBatchConfig({
    ...(givenBatch === undefined ? {} : { batch: givenBatch }),
    ...(spanProcessor === undefined ? {} : { spanProcessor }),
    ...(tracerProviderFactory === undefined ? {} : { tracerProviderFactory }),
    ...(exporter === undefined ? {} : { exporter }),
  });
  // The logger is read through this accessor at call time, so an answer the
  // plugin cannot use is reported once the application has a logger.
  let logger: () => ILogger | undefined = () => undefined;
  // The baggage allowlist is compiled ONCE at construction, so a broken
  // option refuses before any application exists. The SAME compiled filter
  // goes to the HTTP middleware and to the telemetry service, so inbound and
  // every consumer hop read one gate. Absent is the default and means no
  // baggage processing at all.
  const baggage = compileBaggageConfig(options.baggage, () => logger());
  // M98g — the trace-observation policy is compiled ONCE at construction, so
  // an invalid option refuses before any application exists.
  const tracePolicy =
    options.diagnostics === undefined ? null : compileTraceDiagnosticsPolicy(options.diagnostics);
  // The tracing stack's coverage is fixed by the configuration: a custom
  // provider factory owns its own provider the plugin cannot read; noop mode
  // builds none; otherwise every completed SAMPLED span of the built-in
  // provider reaches the diagnostic processor.
  const traceCoverage: TraceCoverage =
    tracerProviderFactory !== undefined
      ? 'custom-provider'
      : exporter === undefined
        ? 'noop-no-provider'
        : 'completed-sampled-spans';
  // The sampler description answers only where the plugin builds the
  // provider: a custom host owns its own sampler and noop mode builds none,
  // so both report `unknown` rather than a configuration that never applied.
  const traceSampler: TraceSamplerDescription =
    traceCoverage === 'completed-sampled-spans'
      ? resolveTraceSampler(sampling)
      : { kind: 'unknown' };
  // The options every later reader sees, built from the checked values.
  const checked: TelemetryPluginOptions = {
    ...(serviceName === undefined ? {} : { serviceName }),
    ...(serviceVersion === undefined ? {} : { serviceVersion }),
    ...(exporter === undefined ? {} : { exporter }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(headers === undefined ? {} : { headers }),
    ...(sampling === undefined ? {} : { sampling }),
    ...(contextManagerFactory === undefined ? {} : { contextManagerFactory }),
    ...(contextPropagation ? {} : { contextPropagation }),
    ...(registerGlobal ? { registerGlobal } : {}),
    ...(spanProcessor === undefined ? {} : { spanProcessor }),
    ...(batch === undefined ? {} : { batch }),
    ...(instrumentations === undefined ? {} : { instrumentations }),
    ...(queryParameters === undefined ? {} : { queryParameters }),
  };

  return {
    name: 'telemetry-plugin',
    version: VERSION,
    provides: [CAPABILITIES.TELEMETRY, CAPABILITIES.TRACE_DIAGNOSTICS],
    // Optional edge on the logger capability: the kernel resolver orders the
    // provider (e.g. LoggerPlugin) before this plugin so the outcome reporter's
    // call-time read of ctx.logger finds it in the standard configuration.
    // Optional — an app without a logger plugin must still boot.
    optionalDependencies: [CAPABILITIES.LOGGER],
    priority: MIDDLEWARE_PRIORITY.TELEMETRY,

    async register(ctx) {
      let service: ITelemetryService;
      let tracerHost: TracerHost | undefined;
      const openStreams = new Set<() => Promise<void>>();
      let instrumentationHandle: { shutdown(): Promise<void> } | null = null;
      logger = () => ctx.logger;
      // An empty environment value names nothing, as an unset variable does.
      // `OTEL_RESOURCE_ATTRIBUTES` is written like baggage, `key=value,key=value`, but a
      // semicolon belongs to the value.
      const { env } = ctx.runtime;
      const resourceAttributes = parseBaggage(env.OTEL_RESOURCE_ATTRIBUTES?.replaceAll(';', '%3B'));
      const resolvedName =
        (serviceName ?? env.OTEL_SERVICE_NAME) ||
        resourceAttributes['service.name'] ||
        UNKNOWN_SERVICE_NAME;
      // M98g — which Node-only instrumentations actually enabled is learned
      // from the registry outcomes and read through this set at READ time
      // (the M52b capture-too-early lesson), never guessed at construction.
      const enabledInstrumentations = new Set<TraceInstrumentationKind>();
      const traceAvailability = {
        coverage: traceCoverage,
        instrumentation: () =>
          TRACE_INSTRUMENTATION_ORDER.filter((kind) => enabledInstrumentations.has(kind)),
        sampler: traceSampler,
      };
      let traceCollector: SpanObservationCollector | null = null;

      // Real mode: an exporter the plugin loads, or the application's own
      // provider, which brings its own exporter.
      if (exporter !== undefined || tracerProviderFactory !== undefined) {
        if (tracerProviderFactory !== undefined) {
          const provider = await tracerProviderFactory();
          if (
            provider != null &&
            (typeof provider === 'object' || typeof provider === 'function')
          ) {
            const has = (method: string): boolean =>
              typeof (provider as unknown as Record<string, unknown>)[method] === 'function';
            // A provider may have a `startSpan` of its own; only a host also
            // reads the context of a request.
            const isProvider = has('getTracer') && !(has('startSpan') && has('extractContext'));
            if (isProvider) {
              const active = await loadOtelContext(checked, createActivationReporter(ctx));
              tracerHost = wrapOtelProvider(
                provider as OtelTracerProvider,
                resolvedName,
                serviceVersion,
                active,
              );
            } else if (has('startSpan')) {
              tracerHost = provider as TracerHost;
            }
          }
          if (tracerHost === undefined) {
            throw new TypeError(
              "TelemetryPlugin: 'tracerProviderFactory' must return a TracerHost with startSpan or an OpenTelemetry TracerProvider with getTracer.",
            );
          }
        } else {
          // The active collector exists only on the built-in provider with
          // the diagnostics option; the tracer appends its processor after
          // the exporter processor in the same provider constructor.
          if (tracePolicy !== null) {
            traceCollector = new SpanObservationCollector(traceAvailability, ctx.runtime);
          }
          tracerHost = await loadOtelTracerProvider(
            { ...checked, serviceName: resolvedName },
            createActivationReporter(ctx),
            tracePolicy !== null && traceCollector !== null
              ? { policy: tracePolicy, collector: traceCollector }
              : undefined,
            { runtime: ctx.runtime, logger: () => ctx.logger },
            resourceAttributes,
          );
        }
        // The one compiled filter, owned by the service: a host from the
        // application's factory cannot see the plugin's options, and the
        // consumer hops must not depend on which host was built.
        // A host from that factory carries a resource the plugin cannot read, so
        // the service then names itself only when the option does.
        service = new TelemetryService(
          tracerHost,
          baggage?.allowlist,
          tracerProviderFactory === undefined ? resolvedName : serviceName,
        );

        if (registerGlobal && tracerHost.otelProvider) {
          let api: typeof import('@opentelemetry/api');
          try {
            api = await import('@opentelemetry/api');
          } catch (cause) {
            throw new OptionalDependencyUnavailableError('@opentelemetry/api', {
              requiredBy: '@setu-ts/telemetry-plugin',
              cause,
            });
          }
          // The API's own global provider is global already. Registered again, it
          // would hand each call to itself without end.
          if (
            tracerHost.otelProvider !== api.trace.getTracerProvider() &&
            !api.trace.setGlobalTracerProvider(tracerHost.otelProvider as TracerProvider)
          ) {
            ctx.logger?.warn(
              "Global tracer provider registration refused: another provider is already global, so library spans traced through the OTel API do not reach this app's provider. Only this app's own spans use its private provider.",
            );
          }
        }

        // Build instrumentation registry after the host is obtained.
        // Instrumentations need a host that exposes an OpenTelemetry provider.
        // Awaiting ensures all lazy loads complete BEFORE onShutdown is registered,
        // eliminating the shutdown-ordering race for the lazy path.
        if (instrumentations !== undefined && tracerHost.otelProvider) {
          const baseReporter = createInstrumentationReporter(ctx);
          instrumentationHandle = await buildInstrumentationRegistry(
            instrumentations,
            ctx.runtime,
            tracerHost.otelProvider,
            (outcome) => {
              if (outcome.enabled) {
                enabledInstrumentations.add(outcome.kind);
              }
              baseReporter(outcome);
            },
          );
        }

        // Register shutdown hook: disable instrumentations first, then end the
        // spans of open streams, then shut down the provider.
        // Provider shutdown also shuts down the M98g diagnostic processor,
        // which closes the trace collector AFTER the connector session's
        // own onStopping revocation has run.
        ctx.lifecycle.onShutdown(async () => {
          if (instrumentationHandle) {
            await instrumentationHandle.shutdown();
          }
          // An event stream closes only after this hook. Its span ends here, or
          // the provider would be gone.
          await Promise.allSettled([...openStreams].map((end) => end()));
          // The application itself stopped: a collector that is down costs the
          // last traces, not a clean exit.
          try {
            await tracerHost?.shutdown();
          } catch (error) {
            ctx.logger?.warn('The last traces could not be sent before the stop', {
              ...faultFields(error),
            });
          }
        });
      } else {
        // Noop mode — instrumentations are a no-op (no exporter = no provider).
        service = new NoopTelemetryService(resolvedName);
      }

      // Register the service
      ctx.services.register<ITelemetryService>(CAPABILITIES.TELEMETRY, service);

      // M98g — ALWAYS register a trace-diagnostics source under the eager
      // token: the active collector when observation is enabled on the
      // built-in provider; an `unsupported`-answering source when the option
      // is present but the stack cannot supply completed spans (custom host,
      // noop mode); a `disabled`-answering one when the option is absent.
      const traceSource: ITraceDiagnosticsSource =
        traceCollector !== null
          ? traceCollector
          : createInactiveTraceSource(
              tracePolicy !== null ? 'unsupported' : 'disabled',
              traceAvailability,
            );
      ctx.services.register<ITraceDiagnosticsSource>(CAPABILITIES.TRACE_DIAGNOSTICS, traceSource);

      // Register middleware if enabled
      if (middlewareEnabled) {
        if (queryParameters === 'redact' && redaction === undefined) {
          ctx.logger?.warn(
            'Telemetry query-parameter redaction requested without a policy; omitting query strings',
          );
        }
        const copyBaggageToSpans = baggage?.copyToSpans === true;
        if (copyBaggageToSpans && redaction === undefined) {
          ctx.logger?.warn(
            'Telemetry baggage copyToSpans requested without a redaction policy; baggage values will not be added to spans',
          );
        }
        // Pass tracerHost to middleware for context extraction/injection (C1/C2/R2).
        // In noop mode, create a minimal TracerHost that still supports extractContext/injectContext.
        const host = tracerHost ?? createNoopTracerHost();
        const middleware: MiddlewareFunction = telemetryMiddleware(
          service,
          host,
          queryParameters ?? 'omit',
          redaction,
          baggage?.allowlist,
          copyBaggageToSpans && redaction !== undefined,
          openStreams,
        );
        const traced: MiddlewareFunction = (request, next) =>
          isExcluded(request.request.path) ? next() : middleware(request, next);
        ctx.middleware.add(traced, {
          priority: MIDDLEWARE_PRIORITY.TELEMETRY,
          name: 'telemetry-middleware',
        });
      }
    },
  };
}

function resolveRedaction(
  redaction: RedactionPolicy | IRedactionService | undefined,
): IRedactionService | undefined {
  return redaction === undefined
    ? undefined
    : 'redactRecord' in redaction
      ? redaction
      : createRedactionService(redaction);
}

/** The compiled baggage configuration the middleware receives. @internal */
interface CompiledBaggage {
  /** The allowlist predicate; answers for every inbound key. */
  readonly allowlist: (key: string) => boolean;
  /** Whether accepted entries are also copied to the request span. */
  readonly copyToSpans: boolean;
}

/**
 * Compiles the baggage option. `keys` accepts a string list or a
 * predicate; a list compiles to a set-membership check and an empty list
 * allows nothing — the default stays closed. A predicate is asked per key and
 * counts a key only when it answers exactly `true`.
 *
 * @param config - The configured baggage options, or `undefined` (default)
 * @param logger - Reads the application's logger at call time
 * @returns The compiled configuration, or `undefined` when baggage is off
 * @throws {Error} When the option names no allowlist
 * @throws {TypeError} When the allowlist or `copyToSpans` is of the wrong kind
 * @internal
 */
function compileBaggageConfig(
  config: BaggageConfig | undefined,
  logger: () => ILogger | undefined,
): CompiledBaggage | undefined {
  const baggage = checks.object('baggage', config);
  if (baggage === undefined) return undefined;
  const keys = baggage.keys;
  // A JavaScript caller can omit the required `keys`: refused here rather
  // than silently allowing nothing.
  if (typeof keys !== 'function' && !Array.isArray(keys)) {
    throw new Error("TelemetryPlugin: 'baggage.keys' must be a string list or a predicate");
  }
  const answers = callbackAnswers('telemetry-plugin', 'baggage.keys', logger);
  const allowlist: (key: string) => boolean =
    typeof keys === 'function'
      ? (key) => answers.yesNo(Reflect.apply(keys, baggage, [key]), false)
      : memberOf(new Set(checks.textList('baggage.keys', keys) ?? []));
  return {
    allowlist,
    copyToSpans: checks.boolean('baggage.copyToSpans', baggage.copyToSpans) ?? false,
  };
}

/** The set-membership check a baggage allowlist list compiles to. @internal */
function memberOf(allowed: ReadonlySet<string>): (key: string) => boolean {
  return (key) => allowed.has(key);
}

/**
 * Creates a minimal TracerHost for noop mode — supports extractContext/injectContext
 * so the middleware can run even when the service is NoopTelemetryService.
 *
 * Exported for test seam coverage of inner methods (startSpan, shutdown, forceFlush).
 *
 * N3 fix: reuses W3C helpers exported from `tracer.ts` instead of duplicating them.
 */
export function createNoopTracerHost(): TracerHost {
  return {
    startSpan(_name: string) {
      return {
        setAttribute: () => {},
        setStatus: () => {},
        recordException: () => {},
        end: () => {},
      };
    },
    extractContext(headers: Headers) {
      return extractContextFromHeaders(headers);
    },
    injectContext(context: TelemetryContext) {
      const header = contextToTraceparent(context);
      if (header) {
        return { traceparent: header };
      }
      return {};
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
}

async function loadOtelTracerProvider(
  options: TelemetryPluginOptions,
  reportActivation?: ContextActivationReporter,
  diagnostics?: BuildTracerHostOptions['diagnostics'],
  environment?: BuildTracerHostOptions['environment'],
  resourceAttributes?: Readonly<Record<string, string>>,
): Promise<TracerHost> {
  const { loadOtelTracerProvider: loader } = await import('../tracing/tracer.ts');
  return loader(options, reportActivation, diagnostics, environment, resourceAttributes);
}

export { telemetryMiddleware } from '../middleware/telemetry-middleware.ts';
export { NoopTelemetryService } from '../services/telemetry-service.ts';
export type { TracerHost } from '../interfaces/index.ts';
export type { SpanExporterKind, TelemetryPluginOptions } from '../interfaces/index.ts';
export { TELEMETRY_BAGGAGE_STATE_KEY, TELEMETRY_SPAN_KEY } from '../interfaces/index.ts';
