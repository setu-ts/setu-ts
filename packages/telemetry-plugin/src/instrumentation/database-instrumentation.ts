/**
 * Database instrumentation loaders: Redis (ioredis, node-redis) and the
 * database drivers pg, mysql2 and mongodb.
 *
 * Loads the optional OTel instrumentations via guarded dynamic imports and
 * applies the masking defaults (mysql2's `maskStatement` on; mongodb's own
 * default serializer already masks; pg passes values as parameters). Honors
 * the inject-or-lazy seam.
 *
 * The default `importFn` keeps its package specifier as a **literal** at the
 * `import()` call — the only form static analysis (a bundler, the type
 * checker, the repository's import audit) can see (X7-3).
 *
 * @module
 * @since 0.2.0
 */

import { OptionalDependencyUnavailableError } from '@setu-ts/common';

/** The package specifier the ioredis loader resolves. */
const IOREDIS_SPECIFIER = '@opentelemetry/instrumentation-ioredis';
/** The package specifier the node-redis loader resolves. */
const REDIS_SPECIFIER = '@opentelemetry/instrumentation-redis';
/** The package specifier the node-postgres loader resolves. */
const PG_SPECIFIER = '@opentelemetry/instrumentation-pg';
/** The package specifier the mysql2 loader resolves. */
const MYSQL2_SPECIFIER = '@opentelemetry/instrumentation-mysql2';
/** The package specifier the mongodb loader resolves. */
const MONGODB_SPECIFIER = '@opentelemetry/instrumentation-mongodb';

/**
 * Constructs an ioredis instrumentation instance from a loaded module.
 *
 * @internal
 */
export function createIORedisInstrumentation(
  mod: Record<string, unknown>,
  configArg: unknown,
): unknown {
  const IORedisInstrumentation = mod.IORedisInstrumentation as unknown;
  return new (IORedisInstrumentation as new (config?: Record<string, unknown>) => unknown)(
    configArg as Record<string, unknown> | undefined,
  );
}

/**
 * Lazy-loads and constructs an ioredis instrumentation.
 *
 * @param configArg - Opaque config forwarded to the constructor (or `undefined` for defaults).
 * @param importFn - Zero-argument import seam; defaults to a real literal `import()`.
 * @returns A promise resolving to the constructed instrumentation.
 * @since 0.2.0
 */
export async function loadIORedisInstrumentation(
  configArg: unknown | undefined,
  importFn: () => Promise<Record<string, unknown>> = async () => {
    try {
      return await import('@opentelemetry/instrumentation-ioredis');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@opentelemetry/instrumentation-ioredis', {
        requiredBy: '@setu-ts/telemetry-plugin',
        cause: error,
      });
    }
  },
): Promise<{ instance: unknown; specifier: string }> {
  const mod = await importFn();
  const instance = createIORedisInstrumentation(mod, configArg);
  return { instance, specifier: IOREDIS_SPECIFIER };
}

/** Constructs a node-redis instrumentation from a loaded module. @internal */
export function createRedisInstrumentation(
  mod: Record<string, unknown>,
  configArg: unknown,
): unknown {
  const RedisInstrumentation = mod.RedisInstrumentation as new (
    config?: Record<string, unknown>,
  ) => unknown;
  return new RedisInstrumentation(configArg as Record<string, unknown> | undefined);
}

/**
 * Lazy-loads and constructs a node-redis instrumentation.
 * @param configArg - Opaque configuration forwarded to the constructor
 * @param importFn - Import seam; defaults to the guarded literal package import
 * @returns The instrumentation instance and its package specifier
 * @since 0.11.0
 */
export async function loadRedisInstrumentation(
  configArg: unknown | undefined,
  importFn: () => Promise<Record<string, unknown>> = async () => {
    try {
      return await import('@opentelemetry/instrumentation-redis');
    } catch (error) {
      throw new OptionalDependencyUnavailableError('@opentelemetry/instrumentation-redis', {
        requiredBy: '@setu-ts/telemetry-plugin',
        cause: error,
      });
    }
  },
): Promise<{ instance: unknown; specifier: string }> {
  const mod = await importFn();
  return { instance: createRedisInstrumentation(mod, configArg), specifier: REDIS_SPECIFIER };
}

/**
 * Constructs a node-postgres instrumentation from a loaded module.
 *
 * @internal
 */
export function createPgInstrumentation(mod: Record<string, unknown>, configArg: unknown): unknown {
  const PgInstrumentation = mod.PgInstrumentation as new (
    config?: Record<string, unknown>,
  ) => unknown;
  return new PgInstrumentation(configArg as Record<string, unknown> | undefined);
}

/**
 * Lazy-loads and constructs a node-postgres instrumentation.
 *
 * No configuration is defaulted: the pg instrumentation records no statement
 * parameter values (`enhancedDatabaseReporting` stays off unless an app sets
 * it) and offers no masking, so there is nothing to turn on.
 *
 * @param configArg - Opaque config forwarded verbatim to the constructor (or
 *   `undefined` for defaults)
 * @param importFn - Import seam; defaults to the guarded literal package import
 * @returns The instrumentation instance and its package specifier
 * @since 0.14.1
 */
export async function loadPgInstrumentation(
  configArg: unknown | undefined,
  importFn: () => Promise<Record<string, unknown>> = async () => {
    try {
      return await import('@opentelemetry/instrumentation-pg');
    } catch (error) {
      throw new OptionalDependencyUnavailableError(PG_SPECIFIER, {
        requiredBy: '@setu-ts/telemetry-plugin',
        cause: error,
      });
    }
  },
): Promise<{ instance: unknown; specifier: string }> {
  const mod = await importFn();
  return { instance: createPgInstrumentation(mod, configArg), specifier: PG_SPECIFIER };
}

/**
 * Constructs a mysql2 instrumentation from a loaded module.
 *
 * @internal
 */
export function createMysql2Instrumentation(
  mod: Record<string, unknown>,
  configArg: unknown,
): unknown {
  const MySQL2Instrumentation = mod.MySQL2Instrumentation as new (
    config?: Record<string, unknown>,
  ) => unknown;
  return new MySQL2Instrumentation(configArg as Record<string, unknown> | undefined);
}

/**
 * Masks SQL comments and string and numeric literals before mysql2 records query text.
 * Closed backtick-quoted identifiers and digits after a letter in a bare identifier (`t1`) are
 * preserved. A number is masked even when letters follow it, and the letters are kept, so a
 * digit-first identifier such as `2024_orders` records as `?_orders`. An executable comment or
 * hint (`/*!`, `/*M!`, `/*+`), an unclosed quote or backtick, or the first non-ASCII character
 * masks the rest of the statement: the connection's character set decides how the server reads
 * such a character, and the masker cannot see it.
 *
 * @param query - The statement to record
 * @returns The statement with each literal, comment body or unreadable tail replaced by `?`
 */
function maskMysql2Statement(query: string): string {
  const cut = query.search(/\P{ASCII}/u);
  return cut < 0 ? maskAsciiStatement(query) : `${maskAsciiStatement(query.slice(0, cut))}?`;
}

/** Masks a statement known to hold only ASCII characters. */
function maskAsciiStatement(query: string): string {
  // A number is masked whatever follows it, and letters after it are left as the next token
  // (`1e5OR` records `?OR`), which masks part of a digit-first identifier too.
  const number = /[+-]?(?:0x[0-9a-f]+|0b[01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)/iuy;
  const identifierEnd = /[\p{ID_Continue}$]$/u;
  const pieces: string[] = [];
  for (let index = 0; index < query.length;) {
    const start = index;
    const char = query[index]!;
    if (query.startsWith('/*', index)) {
      // The server reads executable comments and hints as SQL, where a quoted `*/`
      // does not end them, so everything from there on is masked.
      const executable = /^\/\*(?:!|M!|\+)/.test(query.slice(index, index + 4));
      const end = executable ? -1 : query.indexOf('*/', index + 2);
      index = end < 0 ? query.length : end + 2;
      pieces.push('/* ? */');
    } else if (
      char === '#' ||
      (query.startsWith('--', index) && startsLineComment(query[index + 2]))
    ) {
      // The server ends a line comment only at a line feed, never at a lone carriage return.
      while (index < query.length && query[index] !== '\n') index++;
      pieces.push(char === '#' ? '# ?' : '-- ?');
    } else if (char === "'" || char === '"' || char === '`') {
      index++;
      let closed = false;
      while (index < query.length) {
        const next = query[index++]!;
        if (char !== '`' && next === '\\') {
          index++;
        } else if (next === char) {
          if (query[index] !== char) {
            closed = true;
            break;
          }
          index++;
        }
      }
      // An unclosed quote or identifier masks the rest of the statement.
      pieces.push(char === '`' && closed ? query.slice(start, index) : '?');
    } else {
      number.lastIndex = index;
      // Inspect at most the preceding Unicode code point.
      const previous = query.slice(Math.max(0, index - 2), index);
      const literal = identifierEnd.test(previous) ? null : number.exec(query);
      if (literal === null) {
        pieces.push(char);
        index++;
      } else {
        pieces.push('?');
        index = number.lastIndex;
      }
    }
  }
  return pieces.join('');
}

/** Matches end of input or ASCII whitespace and controls after the dash pair. */
function startsLineComment(next: string | undefined): boolean {
  if (next === undefined) return true;
  const code = next.charCodeAt(0);
  return code <= 0x20 || code === 0x7f;
}

/** Resolves the configured SQL statement masker. */
export function mysql2StatementMasker(
  config: Readonly<Record<string, unknown>> | undefined,
): ((text: string) => string) | undefined {
  if (config?.['maskStatement'] === false) return undefined;
  const hook = config?.['maskStatementHook'];
  return typeof hook === 'function' ? (hook as (text: string) => string) : maskMysql2Statement;
}

/**
 * Lazy-loads and constructs a mysql2 instrumentation.
 *
 * The default hook masks comments, quoted strings and numeric literals. A custom hook
 * takes precedence, and only `maskStatement: false` disables masking.
 *
 * @param configArg - Opaque config forwarded on top of the masking default
 * @param importFn - Import seam; defaults to the guarded literal package import
 * @returns The instrumentation instance and its package specifier
 * @since 0.14.1
 */
export async function loadMysql2Instrumentation(
  configArg: unknown | undefined,
  importFn: () => Promise<Record<string, unknown>> = async () => {
    try {
      return await import('@opentelemetry/instrumentation-mysql2');
    } catch (error) {
      throw new OptionalDependencyUnavailableError(MYSQL2_SPECIFIER, {
        requiredBy: '@setu-ts/telemetry-plugin',
        cause: error,
      });
    }
  },
): Promise<{ instance: unknown; specifier: string }> {
  const mod = await importFn();
  const config = { ...(configArg as Record<string, unknown> | undefined) };
  const mask = mysql2StatementMasker(config);
  config['maskStatement'] = mask !== undefined;
  if (mask !== undefined) config['maskStatementHook'] = mask;
  return {
    instance: createMysql2Instrumentation(mod, config),
    specifier: MYSQL2_SPECIFIER,
  };
}

/**
 * Constructs a mongodb instrumentation from a loaded module.
 *
 * @internal
 */
export function createMongoDbInstrumentation(
  mod: Record<string, unknown>,
  configArg: unknown,
): unknown {
  const MongoDBInstrumentation = mod.MongoDBInstrumentation as new (
    config?: Record<string, unknown>,
  ) => unknown;
  return new MongoDBInstrumentation(configArg as Record<string, unknown> | undefined);
}

/**
 * Lazy-loads and constructs a mongodb instrumentation.
 *
 * The instrumentation's OWN default serializer masks command
 * values — there is no option to name, and `enhancedDatabaseReporting` (which
 * would record them) stays off unless an app's `config` sets it. The config
 * passes through verbatim.
 *
 * @param configArg - Opaque config forwarded verbatim to the constructor (or
 *   `undefined` for defaults)
 * @param importFn - Import seam; defaults to the guarded literal package import
 * @returns The instrumentation instance and its package specifier
 * @since 0.14.1
 */
export async function loadMongoDbInstrumentation(
  configArg: unknown | undefined,
  importFn: () => Promise<Record<string, unknown>> = async () => {
    try {
      return await import('@opentelemetry/instrumentation-mongodb');
    } catch (error) {
      throw new OptionalDependencyUnavailableError(MONGODB_SPECIFIER, {
        requiredBy: '@setu-ts/telemetry-plugin',
        cause: error,
      });
    }
  },
): Promise<{ instance: unknown; specifier: string }> {
  const mod = await importFn();
  return {
    instance: createMongoDbInstrumentation(mod, configArg),
    specifier: MONGODB_SPECIFIER,
  };
}
