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
} from '@setu-ts/common';

/**
 * The key used to store the active span on `ctx.state`.
 *
 * Downstream handlers and middleware can read the active span via
 * `ctx.state.get(TELEMETRY_SPAN_KEY)` and cast to {@linkcode ISpan}.
 *
 * @since 0.2.0
 */
export const TELEMETRY_SPAN_KEY = 'telemetry-plugin:span';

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
 * The kind of instrumentation to enable.
 *
 * @since 0.2.0
 */
export type InstrumentationKind = 'http' | 'fetch' | 'ioredis' | 'redis' | 'amqplib' | 'kafkajs';

/**
 * Sampling configuration.
 *
 * @since 0.2.0
 */
export interface SamplingConfig {
  /** Currently only `'traceidratio'` is supported. */
  type: 'traceidratio';
  /** Sampling ratio between 0.0 and 1.0 (default: 1.0). */
  ratio?: number;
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
  activate?<T>(span: unknown, fn: () => Promise<T>): Promise<T>;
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
 * Options for the {@linkcode TelemetryPlugin}.
 *
 * @since 0.2.0
 */
export interface TelemetryPluginOptions {
  /** Service name reported to the exporter (required when exporter is configured). */
  serviceName?: string;
  /** Service version (default: `'1.0.0'`). */
  serviceVersion?: string;
  /** Which exporter to use. Absent = noop mode. */
  exporter?: SpanExporterKind;
  /** OTLP endpoint URL (required when `exporter: 'otlp'`). */
  endpoint?: string;
  /** Optional headers sent with OTLP requests. */
  headers?: Record<string, string>;
  /** Sampling configuration. */
  sampling?: SamplingConfig;
  /** Injectable factory that returns a pre-built TracerHost (test seam). */
  tracerProviderFactory?: () => Promise<TracerHost>;
  /** Whether to register the request-span middleware (default: `true`). */
  middleware?: boolean;
  /** Whether real OTel spans become active for nested work (default: `true`). */
  contextPropagation?: boolean;
  /**
   * Registers the built provider with the OTel API (default: false).
   * One process has one global provider. A refused registration warns once;
   * shutdown leaves that registration in place.
   * @since 0.12.0
   */
  registerGlobal?: boolean;
  /** Injectable loader for the OTel context manager. */
  contextManagerFactory?: () => Promise<{ enable(): unknown; disable(): unknown }>;
  /**
   * Span processor to use (`'simple'` by default, `'batch'` as an option).
   *
   * @since 0.2.0
   */
  spanProcessor?: SpanProcessorKind;
  /**
   * Auto-instrumentation configuration.
   *
   * Each key enables one instrumentation on supported runtimes (Node only).
   * Omitting a key leaves that instrumentation off.
   *
   * @since 0.2.0
   */
  instrumentations?: InstrumentationsConfig;
  /** Optional policy or service used to redact retained query parameter values. */
  redaction?: RedactionPolicy | IRedactionService;
  /** Query-string handling for `http.url`; defaults to `'omit'`. */
  queryParameters?: 'omit' | 'redact';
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
 * Configuration for auto-instrumentations.
 *
 * @since 0.2.0
 */
export interface InstrumentationsConfig {
  /** node:http/https via @opentelemetry/instrumentation-http. Node-only; no-op elsewhere. */
  readonly http?: true | InstrumentationConfig;
  /** Node undici/fetch via @opentelemetry/instrumentation-undici. Node-only; no-op elsewhere. */
  readonly fetch?: true | InstrumentationConfig;
  /** ioredis via @opentelemetry/instrumentation-ioredis. Node-only; no-op elsewhere. */
  readonly ioredis?: true | InstrumentationConfig;
  /** node-redis via @opentelemetry/instrumentation-redis. Node-only; no-op elsewhere. @since 0.11.0 */
  readonly redis?: true | InstrumentationConfig;
  /** amqplib via @opentelemetry/instrumentation-amqplib. Node-only; no-op elsewhere. */
  readonly amqplib?: true | InstrumentationConfig;
  /** kafkajs via @opentelemetry/instrumentation-kafkajs. Node-only; no-op elsewhere. */
  readonly kafkajs?: true | InstrumentationConfig;
}
