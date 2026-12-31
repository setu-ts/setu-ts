/**
 * Pino-backed structured logger. Pino is an optional dependency — it is
 * loaded via a real `import('pino')` when the async factory
 * {@linkcode PinoLogger.create} is used, or can be injected through the
 * `pinoFactory` option for tests and pre-loaded clients.
 *
 * Applications that use the `console` or `noop` transports never load Pino.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type { ILogger, IRedactionService, LogLevel, LogMetadata } from '@setu-ts/common';

import { LOG_LEVELS } from './levels.ts';
import { normalizeMetadata, UNSERIALIZABLE_METADATA } from './normalize-metadata.ts';
import { keepReservedFields, withRenamedPaths } from './reserved-fields.ts';

const checks = optionChecks('logger-plugin');

/**
 * Minimal structural shape of a Pino logger that this wrapper depends on.
 * Declared locally so we do not import Pino's types at module load time.
 *
 * @since 0.1.0
 */
interface PinoLoggerLike {
  readonly level: string;
  // Pino's real signature is (obj, msg) — the structured object FIRST, the
  // message second. Calling it as (msg, obj) silently drops the object (verified
  // against real pino, M70f §8), so the wrapper passes metadata first.
  fatal(obj: unknown, msg: string): void;
  error(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
  info(obj: unknown, msg: string): void;
  debug(obj: unknown, msg: string): void;
  trace(obj: unknown, msg: string): void;
  child(bindings: LogMetadata): PinoLoggerLike;
}

/** Where Pino hands each finished line, its newline included. */
interface PinoLineWriter {
  write(line: string): void;
}

/** Pino's own factory, which also takes a destination. */
type PinoModuleFactory = (
  options: Parameters<PinoFactory>[0],
  destination: PinoLineWriter,
) => PinoLoggerLike;

/**
 * Writes Pino's lines through the console.
 *
 * On Node and Deno, Pino's default destination retries lines that nothing reads
 * any more without end while the process exits, so a stopping application never
 * ended.
 *
 * `console.log` is taken once, so an application that later sends it to this
 * logger does not call itself.
 */
function consoleDestination(): PinoLineWriter {
  // eslint-disable-next-line no-console -- the logger's own output.
  const print = console.log;
  return {
    write(line) {
      print(line.endsWith('\n') ? line.slice(0, -1) : line);
    },
  };
}

/**
 * Factory signature for creating a Pino logger instance. Matches the shape
 * of the `pino` default export and allows tests to inject a stub.
 *
 * @since 0.1.0
 */
export type PinoFactory = (options: {
  level: LogLevel;
  redact?: readonly string[];
  base?: Record<string, unknown>;
}) => PinoLoggerLike;

/**
 * Normalizes the shape of the dynamically-imported `pino` module to a callable
 * {@linkcode PinoFactory}. Handles an ESM default export (`mod.default`), a
 * directly-callable module (CJS interop), and a namespace object without a default.
 * Exported for unit testing; intentionally NOT re-exported from `index.ts`, so it is
 * not public API (AI_GUIDELINES §10.1).
 *
 * @param mod - The imported module namespace or callable
 * @returns The Pino factory function
 * @since 0.1.0
 */
export function normalizePinoFactory(mod: unknown): PinoFactory {
  if (typeof mod === 'function') {
    return mod as PinoFactory;
  }
  const ns = mod as { default?: PinoFactory };
  return ns.default ?? (mod as PinoFactory);
}

/**
 * Options for constructing a {@linkcode PinoLogger}.
 *
 * @since 0.1.0
 */
export interface PinoLoggerOptions {
  /** Minimum level to emit. Defaults to `'info'`. */
  readonly level?: LogLevel;
  /** Dot-paths to redact from metadata, delegated to Pino's built-in redaction. */
  readonly redact?: readonly string[];
  /** Optional service applied after metadata normalization and before Pino. */
  readonly redaction?: IRedactionService;
  /** Bindings merged into every entry produced by this logger. */
  readonly bindings?: LogMetadata;
  /**
   * Inject a pre-loaded Pino factory, bypassing the `import('pino')`
   * path. Useful for tests and environments where the module is already
   * available in-memory. The factory also decides where lines go: plain
   * `pino` writes to its own destination, not through `console.log`.
   *
   * @since 0.1.0
   */
  readonly pinoFactory?: PinoFactory;
}

/**
 * Structured logger backed by [Pino](https://github.com/pinojs/pino).
 *
 * Because the `pino` import is async, use {@linkcode PinoLogger.create}
 * (async factory) rather than `new`. An injected `pinoFactory` option
 * allows synchronous construction for tests.
 *
 * @example Async construction (real Pino)
 * ```typescript
 * const logger = await PinoLogger.create({ level: 'debug', redact: ['password'] });
 * logger.info('server started', { port: 3000 });
 * ```
 *
 * @example Injected factory (tests)
 * ```typescript
 * const logger = await PinoLogger.create({
 *   level: 'info',
 *   pinoFactory: (opts) => fakePino,
 * });
 * ```
 * @since 0.1.0
 */
export class PinoLogger implements ILogger {
  readonly level: LogLevel;
  readonly #pino: PinoLoggerLike;
  readonly #redaction: IRedactionService | undefined;

  /**
   * @internal Use {@linkcode PinoLogger.create} instead. Exists so
   * {@linkcode PinoLogger.child} can return `ILogger` instances.
   *
   * @param level - Minimum log level
   * @param pino - Pre-constructed Pino instance
   */
  constructor(level: LogLevel, pino: PinoLoggerLike, redaction?: IRedactionService) {
    this.level = level;
    this.#pino = pino;
    this.#redaction = redaction;
  }

  /**
   * Asynchronously creates a {@linkcode PinoLogger}.
   *
   * When `pinoFactory` is provided in options, the factory is called
   * synchronously and no import is performed. Otherwise, Pino is loaded
   * via `await import('pino')`.
   *
   * @param options - Configuration
   * @returns A new PinoLogger instance
   * @throws {TypeError} When an option is not of its documented kind
   * @throws {Error} If Pino cannot be loaded from `pino` and no
   *   `pinoFactory` was injected.
   */
  static async create(options: PinoLoggerOptions = {}): Promise<PinoLogger> {
    const config = checks.required.object('options', options);
    const level = checks.oneOf('level', config.level, LOG_LEVELS) ?? 'info';
    const redact = checks.textList('redact', config.redact);
    const bindings = checks.record('bindings', config.bindings);
    const factory =
      checks.func('pinoFactory', config.pinoFactory)?.bind(config) ??
      (await PinoLogger.#loadPino());
    const pino = PinoLogger.#buildPino(level, factory, redact, bindings, config.redaction);
    return new PinoLogger(level, pino, config.redaction);
  }

  /** @inheritdoc */
  fatal(message: string, metadata?: LogMetadata): void {
    this.#pino.fatal(normalize(metadata, this.#redaction), message);
  }

  /** @inheritdoc */
  error(message: string, metadata?: LogMetadata): void {
    this.#pino.error(normalize(metadata, this.#redaction), message);
  }

  /** @inheritdoc */
  warn(message: string, metadata?: LogMetadata): void {
    this.#pino.warn(normalize(metadata, this.#redaction), message);
  }

  /** @inheritdoc */
  info(message: string, metadata?: LogMetadata): void {
    this.#pino.info(normalize(metadata, this.#redaction), message);
  }

  /** @inheritdoc */
  debug(message: string, metadata?: LogMetadata): void {
    this.#pino.debug(normalize(metadata, this.#redaction), message);
  }

  /** @inheritdoc */
  trace(message: string, metadata?: LogMetadata): void {
    this.#pino.trace(normalize(metadata, this.#redaction), message);
  }

  /**
   * Returns a child logger backed by Pino's native `child()`.
   *
   * @param bindings - Metadata merged into every child entry
   * @returns A new child logger
   */
  child(bindings: LogMetadata): ILogger {
    // Normalize before hand-off so an Error-valued binding survives Pino's
    // serialization instead of collapsing to {} (X2-5, M70f re-review finding 1).
    const childPino = this.#pino.child(normalizeBindings(bindings, this.#redaction));
    return new PinoLoggerAdapter(this.level, childPino, this.#redaction);
  }

  /**
   * Builds a Pino logger instance from the given factory and options.
   *
   * @param level - Minimum log level
   * @param factory - The Pino factory function
   * @param redact - Redaction paths, delegated to Pino's own redaction
   * @param bindings - Base bindings merged into every entry
   * @param redaction - Service applied before Pino
   * @returns A Pino logger instance
   */
  static #buildPino(
    level: LogLevel,
    factory: PinoFactory,
    redact: readonly string[] | undefined,
    bindings: LogMetadata | undefined,
    redaction: IRedactionService | undefined,
  ): PinoLoggerLike {
    const pinoOptions: {
      level: LogLevel;
      redact?: readonly string[];
      base?: Record<string, unknown>;
    } = { level };
    if (redact !== undefined) {
      pinoOptions.redact = withRenamedPaths(redact);
    }
    if (bindings !== undefined) {
      // Normalize the base bindings too, so an Error supplied as a base binding
      // is preserved in every emitted record rather than flattened to {} (X2-5,
      // M70f re-review finding 1).
      pinoOptions.base = normalizeBindings(bindings, redaction);
    }
    return factory(pinoOptions);
  }

  /**
   * Loads the real Pino module lazily via `import('pino')`. Wraps import
   * failures in a clear error message.
   *
   * @returns The Pino factory function
   * @throws {Error} If Pino cannot be imported
   */
  static async #loadPino(): Promise<PinoFactory> {
    try {
      // pino is an OPTIONAL heavy dep, lazily loaded (AI_GUIDELINES §12.2)
      const mod = await import('pino');
      const pino = normalizePinoFactory(mod) as PinoModuleFactory;
      return (options) => pino(options, consoleDestination());
    } catch {
      throw new Error(
        'PinoLogger requires Pino. Install it (npm i pino · bun add pino · deno add npm:pino) ' +
          'or use the console transport.',
      );
    }
  }
}

/**
 * Internal adapter that wraps an already-created Pino logger (e.g. the
 * result of `child()`) so it conforms to {@linkcode ILogger} without
 * re-importing Pino.
 *
 * @since 0.1.0
 */
class PinoLoggerAdapter implements ILogger {
  readonly level: LogLevel;
  readonly #pino: PinoLoggerLike;
  readonly #redaction: IRedactionService | undefined;

  constructor(level: LogLevel, pino: PinoLoggerLike, redaction?: IRedactionService) {
    this.level = level;
    this.#pino = pino;
    this.#redaction = redaction;
  }

  fatal(message: string, metadata?: LogMetadata): void {
    this.#pino.fatal(normalize(metadata, this.#redaction), message);
  }
  error(message: string, metadata?: LogMetadata): void {
    this.#pino.error(normalize(metadata, this.#redaction), message);
  }
  warn(message: string, metadata?: LogMetadata): void {
    this.#pino.warn(normalize(metadata, this.#redaction), message);
  }
  info(message: string, metadata?: LogMetadata): void {
    this.#pino.info(normalize(metadata, this.#redaction), message);
  }
  debug(message: string, metadata?: LogMetadata): void {
    this.#pino.debug(normalize(metadata, this.#redaction), message);
  }
  trace(message: string, metadata?: LogMetadata): void {
    this.#pino.trace(normalize(metadata, this.#redaction), message);
  }
  child(bindings: LogMetadata): ILogger {
    // Normalize before hand-off so an Error-valued binding survives Pino's
    // serialization instead of collapsing to {} (X2-5, M70f re-review finding 1).
    return new PinoLoggerAdapter(
      this.level,
      this.#pino.child(normalizeBindings(bindings, this.#redaction)),
      this.#redaction,
    );
  }
}

/**
 * Normalizes log metadata for hand-off to Pino: a raw `Error` is replaced by
 * its serializable form (X2-5) and the result is passed as Pino's first
 * (object) argument. `undefined` metadata stays `undefined`, so a message-only
 * log emits no empty object.
 *
 * @param metadata - The caller's metadata
 * @returns The normalized object, or `undefined`
 */
function normalize(
  metadata: LogMetadata | undefined,
  redaction: IRedactionService | undefined,
): unknown {
  if (metadata === undefined) return undefined;
  // Reading the caller's metadata can run its code (a getter, a Proxy). A
  // throw there must not escape the log call, matching the console transport.
  try {
    const normalized = normalizeMetadata(metadata);
    return keepReservedFields(redaction?.redactRecord(normalized) ?? normalized);
  } catch {
    return { metadata: UNSERIALIZABLE_METADATA };
  }
}

/** Normalizes and redacts bindings before Pino retains them outside log calls. */
function normalizeBindings(
  bindings: LogMetadata,
  redaction: IRedactionService | undefined,
): Readonly<Record<string, unknown>> {
  // Bindings that throw while being read are dropped, so `child()` never throws.
  try {
    const normalized = normalizeMetadata(bindings);
    return keepReservedFields(redaction?.redactRecord(normalized) ?? normalized);
  } catch {
    return {};
  }
}
