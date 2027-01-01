/**
 * Plugin-specific interfaces and constants.
 *
 * @module
 * @since 0.2.0
 */

import type {
  IRedactionService,
  RedactionPolicy,
  SpanContext,
  TelemetryContext,
  PathPattern,
} from '@setu-ts/common';

export { TELEMETRY_SPAN_KEY } from '@setu-ts/common';

/**
 * The key used to store the request's allowlisted W3C baggage entries on
 * `ctx.state`. Entries were already filtered through the plugin's
 * allowlist before they were stored; downstream handlers read them from here.
 *
 * @since 0.14.1
 */
export const TELEMETRY_BAGGAGE_STATE_KEY = 'telemetry-plugin:baggage';

/**
 * The `service.name` of an application that names itself nowhere: the
 * OpenTelemetry fallback.
 *
 * @internal
 */
export const UNKNOWN_SERVICE_NAME = 'unknown_service';

/**
 * Which span exporter to use.
 *
 * @since 0.2.0
 */
export type SpanExporterKind = 'otlp' | 'console';

/**
 * Which span processor to use.
 *
 * @since 0.2.0
 */
export type SpanProcessorKind = 'simple' | 'batch';

/**
 * Limits of the `'batch'` span processor. Each is a positive integer.
 *
 * @since 0.15.0
 */
export interface BatchSpanProcessorConfig {
  /** Spans held at most; a span that ends while it is full is dropped (default 2048). */
  readonly maxQueueSize?: number;
  /**
   * Spans in one export, at most `maxQueueSize` (default: the smaller of 512
   * and `maxQueueSize`). `maxQueueSize` may hold at most 29 batches of this
   * size: a flush sends them all at once, and the OTLP exporter drops what is
   * past 30.
   */
  readonly maxExportBatchSize?: number;
  /** How long a span waits for its batch to fill, in ms (default 5000). */
  readonly scheduledDelayMillis?: number;
  /** How long one export may take, in ms (default 30000). */
  readonly exportTimeoutMillis?: number;
}

/**
 * The kind of instrumentation to enable.
 *
 * @since 0.2.0
 */
export type InstrumentationKind =
  'http' | 'fetch' | 'ioredis' | 'redis' | 'amqplib' | 'kafkajs' | 'pg' | 'mysql2' | 'mongodb';

/**
 * Sampling configuration.
 *
 * @since 0.2.0
 */
export interface SamplingConfig {
  /** Uses trace-id ratio sampling for root spans by default. */
  type: 'traceidratio';
  /** Root sampling ratio from 0.0 to 1.0 (default: 1.0). */
  ratio?: number;
  /**
   * Wraps the root sampler in OpenTelemetry's `ParentBasedSampler` so a span
   * inherits the sampled decision of its parent, including a remote parent.
   * The ratio applies to root spans when this option is enabled.
   *
   * `false` restores the bare root sampler, which decides from the ratio (or
   * always-on) regardless of any parent.
   *
   * @default true
   * @since 0.14.0
   */
  parentBased?: boolean;
}

/**
 * The OpenTelemetry provider methods the plugin uses.
 *
 * @since 0.15.0
 */
export interface OtelTracerProvider {
  /** Returns the tracer for this instrumentation scope. */
  getTracer(name: string, version?: string): unknown;
  /** Sends pending spans, when supported. */
  forceFlush?(): Promise<void>;
  /** Sends pending spans and shuts down the provider, when supported. */
  shutdown?(): Promise<void>;
}

/**
 * The host seam returned by {@linkcode loadOtelTracerProvider}.
 *
 * Consumers (the plugin factory, tests) can supply a pre-built host via
 * `tracerProviderFactory` to bypass the lazy OTel import.
 *
 * @since 0.2.0
 */
export interface TracerHost {
  /**
   * Starts a new span.
   *
   * `root: true` starts a parentless span, ignoring both `parentContext` and
   * the active span (OTel's own `SpanOptions.root`).
   */
  startSpan(
    name: string,
    options?: {
      kind?: number;
      attributes?: Record<string, unknown>;
      parentContext?: TelemetryContext;
      links?: readonly TelemetryContext[];
      root?: boolean;
    },
  ): unknown;
  /** Runs work with the supplied span as the active OTel span, when supported. */
  activate?<T>(
    span: unknown,
    fn: () => Promise<T>,
    /**
     * W3C baggage entries to carry on the activated context, so
     * work running inside the span — and any outbound site reading the active
     * telemetry context — sees exactly the entries the inbound allowlist
     * accepted. Absent or empty clears the active baggage for the callback.
     */
    baggage?: Readonly<Record<string, string>>,
  ): Promise<T>;
  /**
   * Reports the identifiers of the span the OTel context currently holds
   * active, or `undefined` when nothing is active.
   *
   * This is the read that lets a signal emitted OUTSIDE a `withSpan` call — a
   * log record, above all — name the trace it belongs to (X34-2). It cannot be
   * answered from `ITelemetryService` alone, which hands its span only to its
   * own callback, so the host is where it lives.
   *
   * Optional, and paired with {@linkcode activate}: a host with no registered
   * context manager never has an active span, so it omits this member rather
   * than answering `undefined` forever. Omitted means "this host cannot see";
   * `undefined` from an implemented member means "nothing is running".
   *
   * @returns The active span's identifiers, or `undefined`
   * @since 0.5.0
   */
  activeSpanContext?(): SpanContext | undefined;
  /**
   * Reports the W3C baggage entries carried by the span the OTel context
   * currently holds active — the entries the middleware accepted against the
   * allowlist and carried into activation. Optional, and paired with
   * {@linkcode TracerHost.activate}: a host with no registered context manager
   * never has an active context to read baggage from, so it omits this member.
   *
   * @returns The active baggage entries, or `{}` when none is carried
   * @since 0.14.0
   */
  activeBaggage?(): Readonly<Record<string, string>>;
  /** Extracts a context from incoming headers (for traceparent propagation). */
  extractContext(headers: Headers): TelemetryContext;
  /** Injects a context into outgoing headers. */
  injectContext(context: TelemetryContext): Record<string, string>;
  /** Shuts down the provider and flushes pending spans. */
  shutdown(): Promise<void>;
  /** Forces flush of pending spans. */
  forceFlush(): Promise<void>;
  /**
   * The underlying OTel TracerProvider; undefined for noop/custom hosts
   * (instrumentations then no-op).
   *
   * @since 0.2.0
   */
  readonly otelProvider?: unknown;
}

/**
 * The W3C baggage configuration. Absent — the default — means no
 * baggage processing at all: the header is not parsed, nothing is kept, and
 * nothing is written outbound.
 *
 * Baggage crosses trust boundaries and may carry personal data (W3C Baggage,
 * security considerations), so the default is closed: only keys the
 * application allows are read inbound, and only those same entries are written
 * outbound.
 *
 * @since 0.14.1
 */
export interface BaggageConfig {
  /**
   * The allowlist. A list accepts exactly those keys; a predicate answers for
   * each inbound key and its answer decides. Applied to inbound entries before
   * anything is kept or recorded, and to outbound propagation.
   */
  readonly keys: readonly string[] | ((key: string) => boolean);
  /**
   * Copies allowed baggage to request-span attributes through the configured
   * redaction service. Without redaction, registration warns and skips copying.
   *
   * @default false
   */
  readonly copyToSpans?: boolean;
}

/**
 * Options for the {@linkcode TelemetryPlugin}.
 *
 * @since 0.2.0
 */
export interface TelemetryPluginOptions {
  /**
   * The `service.name` of the exported spans, which the metrics plugin's OTLP
   * export uses too. Defaults to `OTEL_SERVICE_NAME`, then to `service.name` in
   * `OTEL_RESOURCE_ATTRIBUTES`, then to `unknown_service`.
   */
  serviceName?: string;
  /**
   * The `service.version` of the exported spans. Left out, it is the one
   * `OTEL_RESOURCE_ATTRIBUTES` names, if any.
   */
  serviceVersion?: string;
  /** Which exporter to build. Without an exporter or factory, tracing uses noop mode. */
  exporter?: SpanExporterKind;
  /** Endpoint URL when the plugin builds the OTLP exporter. */
  endpoint?: string;
  /** Optional headers sent with OTLP requests. */
  headers?: Record<string, string>;
  /** Sampling configuration. */
  sampling?: SamplingConfig;
  /**
   * Supplies a ready-made host or, since 0.15.0, an OpenTelemetry provider. The
   * provider owns its resource, sampling, processors and exporter. The plugin shuts it
   * down at stop.
   */
  tracerProviderFactory?: () => Promise<TracerHost | OtelTracerProvider>;
  /** Whether to register the request-span middleware (default: `true`). */
  middleware?: boolean;
  /** Whether real OTel spans become active for nested work (default: `true`). */
  contextPropagation?: boolean;
  /**
   * Registers the provider with the OTel API (default: false).
   * One process has one global provider. A refused registration warns once;
   * shutdown leaves that registration in place.
   * @since 0.12.0
   */
  registerGlobal?: boolean;
  /** Injectable loader for the OTel context manager. */
  contextManagerFactory?: () => Promise<{ enable(): unknown; disable(): unknown }>;
  /**
   * How ended spans are sent: `'batch'` collects them, `'simple'` sends each one
   * at once. Defaults to `'batch'`, and to `'simple'` with the console exporter.
   *
   * @since 0.2.0
   */
  spanProcessor?: SpanProcessorKind;
  /**
   * Limits of the batch processor. Refused with spans sent one by one,
   * and with `tracerProviderFactory`, whose provider brings its own processors.
   *
   * @since 0.15.0
   */
  batch?: BatchSpanProcessorConfig;
  /**
   * Auto-instrumentation configuration.
   *
   * Each key enables one instrumentation on supported runtimes (Node only).
   * Omitting a key leaves that instrumentation off.
   *
   * @since 0.2.0
   */
  instrumentations?: InstrumentationsConfig;
  /** Policy or service for retained query parameters and baggage span attributes. */
  redaction?: RedactionPolicy | IRedactionService;
  /** Whether request spans carry the redacted query as `url.query`; defaults to `'omit'`. */
  queryParameters?: 'omit' | 'redact';
  /**
   * Requests that get no span, by path: an exact path, or a
   * `RegExp` such as `/^\/health\//`. None by default. Give the probes and the metrics page here to
   * keep them out of the traces. What such a request calls, for example a
   * database, can still start a trace of its own.
   *
   * @since 0.15.0
   */
  excludePaths?: readonly PathPattern[];
  /**
   * Opt-in minimized completed-span observations for the local diagnostics
   * connector (M98g). Absent, the plugin still registers an
   * `ITraceDiagnosticsSource`, but it answers `disabled` and observes
   * nothing. Present with the built-in OTel provider, an additional span
   * processor retains bounded, minimized records for approved operations
   * only; the exporter and its processor are untouched.
   *
   * @since 0.8.0
   */
  diagnostics?: TraceDiagnosticsOptions;
  /**
   * W3C baggage propagation. Off by default: absent, the `baggage`
   * header is never read, never recorded, and never written. Present, inbound
   * entries outside `keys` are dropped before anything is kept; the surviving
   * entries are kept on the request (`TELEMETRY_BAGGAGE_STATE_KEY`) and on the
   * active telemetry context, and every outbound trace site writes them beside
   * its `traceparent`. `copyToSpans` requires redaction to add span attributes.
   * Without it, registration warns and baggage continues to propagate without span attributes.
   *
   * @since 0.14.0
   */
  baggage?: BaggageConfig;
}

/**
 * The opt-in trace-observation policy (M98g).
 *
 * Span names and tracing relationships are treated as sensitive: only the
 * exact raw span names listed in {@linkcode operations} are observed, each
 * under its approved display alias, and a span whose name is outside the
 * map is counted and dropped before anything is retained. Span attributes,
 * events, resource labels, tracestate, baggage and exception data are
 * structurally unreachable — the processor reads only the fixed field set
 * the design approves.
 *
 * "Safe" is a SHAPE, not secret detection: `serviceAlias` and every alias in
 * `operations` are strings of `1`–`64` UTF-8 bytes containing no control
 * character, and operation aliases are unique. Approving an exact alias IS
 * authorizing its disclosure.
 *
 * @example
 * ```typescript
 * TelemetryPlugin({
 *   serviceName: 'orders',
 *   exporter: 'otlp',
 *   endpoint: 'http://otel:4318/v1/traces',
 *   diagnostics: {
 *     enabled: true,
 *     serviceAlias: 'orders',
 *     operations: { 'POST /orders': 'create-order', 'process-job': 'process-job' },
 *   },
 * });
 * ```
 * @since 0.8.0
 */
export interface TraceDiagnosticsOptions {
  /**
   * The explicit opt-in, and deliberately the LITERAL `true` rather than a
   * `boolean`: this is an acknowledgement, not a toggle. A JavaScript or
   * configuration-driven caller passing `enabled: false` is refused at
   * construction rather than silently opted in.
   */
  readonly enabled: true;
  /**
   * The approved display alias for this service. Never derived from the OTel
   * resource `service.name`, which the application may have set to anything.
   */
  readonly serviceAlias: string;
  /**
   * Exact raw span name → approved display alias. Only spans whose name
   * appears here are observed; the alias replaces the name before anything
   * is retained. At most 128 operations, each alias unique and of the safe
   * alias shape.
   */
  readonly operations: Readonly<Record<string, string>>;
}

/**
 * Per-instrumentation entry. Presence of the parent key enables; this configures or injects.
 *
 * @since 0.2.0
 */
export interface InstrumentationConfig {
  /**
   * An already-constructed OTel `Instrumentation` instance — the INJECT half of the
   * inject-or-lazy seam. When set, the registry skips the lazy dynamic import and uses
   * this instance directly.
   */
  readonly instrumentation?: unknown;
  /**
   * Opaque config object forwarded VERBATIM to the OTel instrumentation constructor's
   * `config` argument (the LAZY half). Framework-owned and untyped on purpose: OTel
   * instrumentation config surfaces evolve independently and re-typing them here would
   * fabricate field names and drift.
   */
  readonly config?: Readonly<Record<string, unknown>>;
}

/**
 * How one auto-instrumentation is set: `true` switches it on with the
 * library's defaults, an {@linkcode InstrumentationConfig} switches it on
 * with settings or an injected instance, and `false` leaves it off.
 *
 * @since 0.15.0
 */
export type InstrumentationSwitch = true | false | InstrumentationConfig;

/**
 * Configuration for auto-instrumentations. Each member is an
 * {@linkcode InstrumentationSwitch}; an omitted member leaves its
 * instrumentation off.
 *
 * @since 0.2.0
 */
export interface InstrumentationsConfig {
  /** node:http/https via @opentelemetry/instrumentation-http. Node-only; no-op elsewhere. */
  readonly http?: InstrumentationSwitch;
  /** Node undici/fetch via @opentelemetry/instrumentation-undici. Node-only; no-op elsewhere. */
  readonly fetch?: InstrumentationSwitch;
  /** ioredis via @opentelemetry/instrumentation-ioredis. Node-only; no-op elsewhere. */
  readonly ioredis?: InstrumentationSwitch;
  /** node-redis via @opentelemetry/instrumentation-redis. Node-only; no-op elsewhere. @since 0.11.0 */
  readonly redis?: InstrumentationSwitch;
  /** amqplib via @opentelemetry/instrumentation-amqplib. Node-only; no-op elsewhere. */
  readonly amqplib?: InstrumentationSwitch;
  /** kafkajs via @opentelemetry/instrumentation-kafkajs. Node-only; no-op elsewhere. */
  readonly kafkajs?: InstrumentationSwitch;
  /**
   * node-postgres via @opentelemetry/instrumentation-pg. Node-only; no-op
   * elsewhere. The instrumentation records no statement parameter values
   * (`enhancedDatabaseReporting` stays off unless set) and offers no masking:
   * pass values as query parameters.
   *
   * @since 0.14.0
   */
  readonly pg?: InstrumentationSwitch;
  /**
   * mysql2 via @opentelemetry/instrumentation-mysql2. Node-only; no-op
   * elsewhere. Statements are masked by default: quoted strings and numeric
   * literals, including hex, binary and exponent forms, become `?`. Comment
   * contents are masked too. A number is masked even when letters follow it, and
   * an executable comment or hint (`/*!`, `/*M!`, `/*+`), an unclosed quote or
   * the first non-ASCII character masks the rest of the statement. Under the
   * `NO_BACKSLASH_ESCAPES` or `ANSI_QUOTES` SQL mode, supply a
   * `maskStatementHook`. The built-in tracer provider reduces span names
   * to the leading SQL verb or `mysql` and truncates error messages from their
   * first quote when masking is enabled. With `tracerProviderFactory`, the
   * custom provider is responsible for span names and error status messages. Set
   * `maskStatementHook` in `config` to replace the masker, or
   * `maskStatement: false` to record statements unmasked.
   * `enhancedDatabaseReporting` stays off unless set.
   *
   * @since 0.14.0
   */
  readonly mysql2?: InstrumentationSwitch;
  /**
   * mongodb via @opentelemetry/instrumentation-mongodb. Node-only; no-op
   * elsewhere. The instrumentation's own default serializer masks command
   * values, and `enhancedDatabaseReporting` stays off unless an app's `config`
   * sets it.
   *
   * @since 0.14.0
   */
  readonly mongodb?: InstrumentationSwitch;
}
