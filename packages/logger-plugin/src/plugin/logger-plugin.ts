/**
 * LoggerPlugin — registers a structured {@linkcode ILogger} under
 * `CAPABILITIES.LOGGER` and (optionally) request-logging middleware.
 *
 * @module
 */
import type {
  ILogger,
  IPlugin,
  IPluginContext,
  IRedactionService,
  IRuntimeServices,
  ITelemetryService,
  LogLevel,
  PathPattern,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createRedactionService,
  DEFAULT_SECRET_FIELD_PATTERNS,
  optionChecks,
  PLUGIN_PRIORITY,
} from '@setu-ts/common';
import type { RedactionPolicy } from '@setu-ts/common';

import { LOG_LEVELS } from '../loggers/levels.ts';
import { ConsoleLogger } from '../loggers/console-logger.ts';
import { CustomLogger } from '../loggers/custom-logger.ts';
import { NoopLogger } from '../loggers/noop-logger.ts';
import { PinoLogger } from '../loggers/pino-logger.ts';
import type { PinoFactory } from '../loggers/pino-logger.ts';
import { TraceEnrichedLogger } from '../loggers/trace-enriched-logger.ts';
import { createRequestLoggerMiddleware } from '../middleware/request-logger.ts';
import type { RequestLoggerOptions } from '../middleware/request-logger.ts';
import { VERSION } from '../version.ts';

const checks = optionChecks('logger-plugin');

/**
 * Selects the underlying logger implementation.
 *
 * - `'console'` — runtime-independent `console` output (default)
 * - `'pino'` — Pino-backed, lazy-loaded
 * - `'noop'` — discards all output
 * - `'custom'` — wraps the supplied `ILogger` (since 0.11.0)
 *
 * @since 0.1.0
 */
export type LoggerTransport = 'console' | 'pino' | 'noop' | 'custom';

/**
 * Options for {@linkcode LoggerPlugin}.
 *
 * @since 0.1.0
 */
export interface LoggerPluginOptions {
  /** Minimum level to emit. Defaults to `'info'`. */
  readonly level?: LogLevel;
  /** Underlying logger implementation. Defaults to `'console'`. */
  readonly transport?: LoggerTransport;
  /**
   * Application logger, required with `transport: 'custom'` and refused otherwise.
   * Framework level filtering, metadata redaction and request logging wrap this logger.
   * @since 0.11.0
   */
  readonly logger?: ILogger;
  /** When `true` (and `transport: 'console'`), pretty-print entries. */
  readonly pretty?: boolean;
  /** Dot-paths to redact from metadata (e.g. `['password', 'token']`). */
  readonly redact?: readonly string[];
  /** A policy or service applied to every structured log record. */
  readonly redaction?: RedactionPolicy | IRedactionService;
  /** When `true`, register automatic request/response logging middleware. */
  readonly requestLogging?: boolean;
  /** Requests slower than this (ms) trigger a `warn` entry. Defaults to `5000`. */
  readonly slowRequestThreshold?: number;
  /** Exact strings or regular expressions excluded from request logging. */
  readonly excludePaths?: readonly PathPattern[];
  /**
   * Inject a pre-loaded Pino factory for the pino transport, bypassing
   * the `import('pino')` path. Useful for tests. The factory also decides
   * where lines go.
   *
   * @since 0.1.0
   */
  readonly pinoFactory?: PinoFactory;
}

/** Default log level when none is configured. */
const DEFAULT_LEVEL: LogLevel = 'info';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'logger-plugin';

/** Every transport the plugin can build. */
const TRANSPORTS: readonly LoggerTransport[] = Object.freeze(['console', 'pino', 'noop', 'custom']);

/**
 * The options a logger is built from, after the plugin factory has checked
 * them. The factory's own type; not exported.
 *
 * @since 0.15.0
 */
interface LoggerBuild {
  readonly transport: LoggerTransport;
  readonly level: LogLevel;
  readonly pretty: boolean;
  /** The configured `redact` paths; absent for the console transport's defaults. */
  readonly redact: readonly string[] | undefined;
  readonly pinoFactory: PinoFactory | undefined;
  /** The application's logger; present only for `transport: 'custom'`. */
  readonly inner: ILogger | undefined;
}

/**
 * Creates the LoggerPlugin.
 *
 * The plugin depends on the runtime plugin (`CAPABILITIES.RUNTIME`) and
 * registers its {@linkcode ILogger} under `CAPABILITIES.LOGGER` at
 * `PLUGIN_PRIORITY.HIGH` so logging is available before most other plugins
 * register.
 *
 * @example
 * ```typescript
 * import { LoggerPlugin } from '@setu-ts/logger-plugin';
 *
 * app.register(LoggerPlugin({
 *   level: 'debug',
 *   transport: 'console',
 *   pretty: true,
 *   redact: ['password', 'token'],
 *   requestLogging: true,
 *   slowRequestThreshold: 1000,
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {Error} `LoggerConfigurationError` when logger and transport do not agree
 * @throws {TypeError} When an option is not of its documented kind
 * @since 0.1.0
 */
export function LoggerPlugin(options?: LoggerPluginOptions): IPlugin {
  const config = checks.object('options', options);
  const level = checks.oneOf('level', config?.level, LOG_LEVELS) ?? DEFAULT_LEVEL;
  const transport = checks.oneOf('transport', config?.transport, TRANSPORTS) ?? 'console';
  // A null logger (from a JavaScript caller) counts as absent, as undefined does.
  const inner = config?.logger;
  const hasLogger = inner !== undefined && inner !== null;
  if ((transport === 'custom') !== hasLogger) {
    const error = new Error(
      transport === 'custom'
        ? "transport: 'custom' requires logger: ILogger."
        : "logger is only supported with transport: 'custom'.",
    );
    error.name = 'LoggerConfigurationError';
    throw error;
  }
  const pretty = checks.boolean('pretty', config?.pretty) ?? false;
  const requestLogging = checks.boolean('requestLogging', config?.requestLogging) ?? false;
  const redact = checks.textList('redact', config?.redact);
  const redaction = resolveRedaction(config?.redaction);
  const loggerRedaction = composeLoggerRedaction(
    redaction,
    redact ?? DEFAULT_SECRET_FIELD_PATTERNS,
    redact !== undefined,
  );
  const slowRequestThreshold = checks.number('slowRequestThreshold', config?.slowRequestThreshold, {
    min: 0,
  });
  const excludePaths = checks.pathPatterns('excludePaths', config?.excludePaths);
  const build: LoggerBuild = {
    transport,
    level,
    pretty,
    redact,
    pinoFactory: checks.func('pinoFactory', config?.pinoFactory)?.bind(config),
    inner: transport === 'custom' ? inner : undefined,
  };

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    dependencies: ['runtime'],
    provides: [CAPABILITIES.LOGGER],
    priority: PLUGIN_PRIORITY.HIGH,

    async register(ctx: IPluginContext): Promise<void> {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const logger = await createLogger(build, runtime, loggerRedaction);

      // X34-2: every record names the trace it was emitted in, so an operator
      // holding a trace id can find the log lines and vice versa.
      //
      // The telemetry capability is resolved at CALL time, never here, and that
      // is forced rather than merely careful: `TelemetryPlugin` declares
      // `CAPABILITIES.LOGGER` in its own `optionalDependencies`, so the kernel
      // orders THIS plugin first and telemetry is guaranteed absent right now.
      // Declaring the reverse edge to fix the ordering is not available either
      // — the two together are a cycle `resolvePluginOrder` refuses, which
      // would fail `start()` for every application registering both plugins.
      //
      // Absent telemetry the decorator is transparent: `activeSpanContext`
      // reports nothing and the record is byte-identical to an undecorated one.
      ctx.services.register<ILogger>(
        CAPABILITIES.LOGGER,
        new TraceEnrichedLogger(logger, () =>
          ctx.services.has(CAPABILITIES.TELEMETRY)
            ? ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY)
            : undefined,
        ),
      );

      if (requestLogging) {
        // Built without assigning `undefined` to an optional property (required
        // by `exactOptionalPropertyTypes`).
        const middlewareOptions: RequestLoggerOptions = {
          ...(slowRequestThreshold === undefined ? {} : { slowRequestThreshold }),
          ...(excludePaths === undefined ? {} : { excludePaths }),
        };
        ctx.middleware.add(createRequestLoggerMiddleware(middlewareOptions), {
          name: 'request-logger',
          priority: PLUGIN_PRIORITY.HIGH,
        });
      }
    },
  };
}

/**
 * Instantiates the configured logger implementation.
 *
 * @param build - The checked options: transport, level, redaction and bindings
 * @param runtime - Runtime services (required by ConsoleLogger)
 * @param loggerRedaction - The combined redaction every record passes through
 * @returns A logger instance
 * @throws {Error} If `transport: 'pino'` and Pino cannot be imported
 */
async function createLogger(
  build: LoggerBuild,
  runtime: IRuntimeServices,
  loggerRedaction: IRedactionService,
): Promise<ILogger> {
  switch (build.transport) {
    case 'custom':
      // Construction validates both values before the plugin can register.
      return new CustomLogger(build.inner!, build.level, loggerRedaction);
    case 'noop':
      return new NoopLogger({ level: build.level });
    case 'pino':
      // Pino has no default paths of its own here: the combined service carries
      // the default secret patterns when no `redact` list was given.
      return await PinoLogger.create({
        level: build.level,
        ...(build.redact === undefined ? {} : { redact: build.redact }),
        ...(build.pinoFactory === undefined ? {} : { pinoFactory: build.pinoFactory }),
        redaction: loggerRedaction,
      });
    case 'console':
      return new ConsoleLogger(runtime, {
        level: build.level,
        pretty: build.pretty,
        // The combined service holds every path: once per line is enough.
        redaction: loggerRedaction,
      });
  }
}

/** Compiles a policy option or returns an already-compiled redaction service. */
function resolveRedaction(
  redaction: RedactionPolicy | IRedactionService | undefined,
): IRedactionService | undefined {
  return redaction === undefined
    ? undefined
    : 'redactRecord' in redaction
      ? redaction
      : createRedactionService(redaction);
}

/**
 * Combines an optional policy service with the legacy logger path list.
 * Internal test seam; not re-exported from the package barrel.
 *
 * @param policy - Optional application policy service
 * @param paths - Legacy logger paths, applied after the policy
 * @param caseSensitive - Whether matching preserves the caller-supplied path casing
 * @returns Combined service
 */
export function composeLoggerRedaction(
  policy: IRedactionService | undefined,
  paths: readonly string[],
  caseSensitive: boolean = true,
): IRedactionService {
  const legacy = createRedactionService(
    { fields: Object.fromEntries(paths.map((path) => [path, 'secret'])) },
    { caseSensitive },
  );
  return {
    redactValue(path: string, value: unknown): unknown {
      return legacy.redactValue(
        path,
        policy === undefined ? value : policy.redactValue(path, value),
      );
    },
    redactRecord(record: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
      return legacy.redactRecord(policy?.redactRecord(record) ?? record);
    },
  };
}
