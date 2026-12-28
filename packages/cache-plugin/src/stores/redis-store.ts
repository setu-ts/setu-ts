/**
 * Redis-backed cache store using ioredis (lazy-loaded or injected).
 *
 * Client resolution mirrors the M10 database-plugin pattern: prefer injected
 * `options.client`; otherwise lazy `import('ioredis')`.
 *
 * @module
 */
import {
  attachConnectionErrorReporter,
  closeOwnedRedisClient,
  closesGivenRedisClient,
  isConnectionFault,
  openGivenRedisClient,
  OptionalDependencyUnavailableError,
  watchConnection,
} from '@setu-ts/common';
import type { ConnectionWatch } from '@setu-ts/common';
import type { ConnectionErrorReporter } from '@setu-ts/common';
import { CacheClosedError, CacheStoreUnavailableError } from '../errors.ts';
import type { CacheStore } from './cache-store.ts';
import type { IRedisClient } from '../interfaces/index.ts';
import { checks, requiredText } from '../utils/option-checks.ts';
import { classifyTtl } from '../utils/ttl.ts';

/**
 * Lazily load ioredis at runtime. Pin to 5.x for stability. The import is
 * guarded in the SAME function (AI_GUIDELINES §12.2), so a bundler that
 * resolves dynamic imports at build time — esbuild inside Wrangler — leaves
 * it as a runtime import when the driver is absent.
 *
 * @returns The ioredis constructor
 * @throws {OptionalDependencyUnavailableError} If the ioredis package cannot be resolved
 */
async function loadIoredis(): Promise<typeof import('ioredis').Redis> {
  try {
    const mod = await import('ioredis');
    return mod.Redis;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('ioredis', {
      requiredBy: '@setu-ts/cache-plugin',
      cause: error,
    });
  }
}

/**
 * Default bound on one Redis command, in milliseconds.
 *
 * When Redis stops, the first requests fail within the ~10 s
 * `maxRetriesPerRequest` budget, but later requests wait up to the command
 * timeout (15 s by default) until Redis is back. Set `commandTimeoutMs` lower
 * (for example 1000) to fail faster.
 */
export const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 15_000;

/** The largest delay a runtime timer accepts (2^31 - 1 ms). */
const MAX_REDIS_COMMAND_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve and validate `commandTimeoutMs`.
 *
 * `NaN` (what `Number(env.X)` yields for an unset variable) would otherwise
 * reach ioredis and silently disable the bound, so it is refused with the
 * other out-of-range values. The message is fixed and never echoes the value.
 *
 * @param value - The configured bound, or `undefined` for the default
 * @returns The bound in milliseconds; `0` disables it
 * @throws {RangeError} If the value is not a number from `0` to `2147483647`
 */
export function resolveCommandTimeoutMs(value: number | undefined): number {
  const resolved = value === undefined ? DEFAULT_REDIS_COMMAND_TIMEOUT_MS : value;
  if (
    typeof resolved !== 'number' ||
    !Number.isFinite(resolved) ||
    resolved < 0 ||
    resolved > MAX_REDIS_COMMAND_TIMEOUT_MS
  ) {
    throw new RangeError(
      'cache-plugin: options.commandTimeoutMs must be a number from 0 to ' +
        `${MAX_REDIS_COMMAND_TIMEOUT_MS} (0 disables the bound)`,
    );
  }
  return resolved;
}

/** The constructor options a lazily built client receives. */
export type LazyRedisClientOptions = {
  readonly lazyConnect: true;
  readonly commandTimeout?: number;
};

/**
 * Constructs an ioredis client without opening its socket before connect().
 *
 * @param RedisCtor - The ioredis constructor
 * @param url - Redis connection URL
 * @param commandTimeoutMs - Bound on one command; `0` omits `commandTimeout`
 *   so ioredis applies none
 * @returns The constructed client
 */
export function createLazyRedisClient(
  RedisCtor: new (url: string, options: LazyRedisClientOptions) => unknown,
  url: string,
  commandTimeoutMs: number = DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
): IRedisClient {
  const options: LazyRedisClientOptions =
    commandTimeoutMs === 0
      ? { lazyConnect: true }
      : { lazyConnect: true, commandTimeout: commandTimeoutMs };
  return new RedisCtor(url, options) as IRedisClient;
}

/**
 * Validate that the supplied object has the structural shape required by
 * RedisStore. Checks the exact methods RedisStore calls — no duplicates.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IRedisClient {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  // `ping` included (M90b): the reachability probe invokes it, so a client
  // missing it must be rejected here — at registration — instead of failing
  // every later health poll through `isHealthy`'s catch.
  const required = ['get', 'set', 'del', 'exists', 'scan', 'quit', 'ping'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/**
 * Checks what a Redis store is built from, for the plugin and the store itself.
 *
 * @param options - The options as given
 * @returns The command bound in milliseconds; `0` for none
 * @throws {TypeError} When the options are no object, or `url` is blank or no text
 * @throws {RangeError} When `commandTimeoutMs` is out of its range
 * @throws {Error} When the client lacks a method the store calls
 * @internal
 */
export function checkRedisOptions(
  options:
    | {
        readonly url?: string | undefined;
        readonly client?: IRedisClient | undefined;
        readonly commandTimeoutMs?: number | undefined;
      }
    | undefined,
): number {
  checks.object('options', options);
  const commandTimeoutMs = resolveCommandTimeoutMs(options?.commandTimeoutMs);
  checks.text('options.url', options?.url);
  if (options?.client !== undefined && !validateClient(options.client)) {
    throw new Error(
      'Injected Redis client does not match the required structural shape ' +
        '(needs: get, set, del, exists, scan, quit, ping)',
    );
  }
  return commandTimeoutMs;
}

/**
 * Resolve the Redis client: prefer injected `options.client`, then lazy-load
 * ioredis from npm.
 *
 * @param url - Redis connection URL
 * @param injectedClient - Optionally injected ioredis-compatible client
 * @param reporter - Receives the connection errors of BOTH the built and an
 *   injected client (M131a X88-3): an injected node-redis client's outages must
 *   be as visible as a built ioredis client's. The attach is structural, so a
 *   client without `on` is left alone.
 * @param commandTimeoutMs - Bound applied to the BUILT client only; an
 *   injected client is the caller's and keeps its own configuration
 * @param onWatch - Receives the watch on an injected client, to detach on disconnect
 * @returns The resolved client instance
 * @throws {Error} If no client injected and ioredis cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IRedisClient | undefined,
  reporter: ConnectionErrorReporter | undefined,
  commandTimeoutMs: number,
  onWatch: (watch: ConnectionWatch) => void,
): Promise<IRedisClient> {
  if (injectedClient !== undefined) {
    // Detached on disconnect: an injected client outlives this plugin.
    onWatch(watchConnection(injectedClient, reporter));
    return injectedClient;
  }
  const RedisCtor = await loadIoredis();
  const client = createLazyRedisClient(RedisCtor, url, commandTimeoutMs);
  attachConnectionErrorReporter(client, reporter);
  return client;
}

/** What a `connect()` that a `disconnect()` overtook rejects with. */
function disconnectedWhileConnecting(): Error {
  return new Error('RedisStore was disconnected while it was connecting');
}

/**
 * Redis-backed cache store implementation.
 *
 * Values are JSON-serialized before storage so that arbitrary types can be
 * cached. The `prefix` is applied at construction time and used exclusively
 * by `clear()` to scope the SCAN+DEL to this instance's keys.
 *
 * @since 0.1.0
 */
export class RedisStore implements CacheStore {
  #client: IRedisClient | null = null;
  /** The reporter on an injected client; detached on disconnect. */
  #watch: ConnectionWatch | undefined;
  #url: string;
  #injectedClient: IRedisClient | undefined;
  #prefix: string;
  #reporter: ConnectionErrorReporter | undefined;
  #commandTimeoutMs: number;
  #ready = false;
  /** How often `disconnect()` ran, so a waiting `connect()` sees that one overtook it. */
  #disconnects = 0;

  /**
   * @param prefix - Key prefix for scoping `clear()` to this instance's keys.
   *   With an empty prefix reads and writes work and `clear()` rejects.
   * @param options - Redis connection and client options
   * @param options.url - Redis connection URL (default `redis://localhost:6379`)
   * @param options.client - A client the application created. It is opened when its `status` is
   *   `wait`, and never closed here unless it comes from `fromNodeRedis(() => …)`
   * @param options.connectionErrorReporter - Receives the connection errors
   *   (`'error'` events) of the client this store uses, instead of `ioredis`
   *   printing each one to the console. Since 0.12.0 it is attached to an
   *   injected `client` too, and detached again on `disconnect()`.
   *   `CachePlugin` supplies one backed by its logger.
   * @param options.commandTimeoutMs - Bound on one Redis command of the client
   *   this store BUILDS (default {@link DEFAULT_REDIS_COMMAND_TIMEOUT_MS};
   *   `0` disables it). Never applied to an injected `client`.
   * @throws {RangeError} If `commandTimeoutMs` is not a number from `0` to
   *   `2147483647`
   */
  constructor(
    prefix: string,
    options?: {
      url?: string | undefined;
      client?: IRedisClient | undefined;
      connectionErrorReporter?: ConnectionErrorReporter | undefined;
      commandTimeoutMs?: number | undefined;
    },
  ) {
    this.#commandTimeoutMs = checkRedisOptions(options);
    this.#prefix = requiredText('prefix', prefix);
    this.#url = options?.url ?? 'redis://localhost:6379';
    this.#injectedClient = options?.client;
    this.#reporter = options?.connectionErrorReporter;
  }

  /**
   * @throws {Error} When `disconnect()` was called while it was connecting
   */
  async connect(): Promise<void> {
    let own: ConnectionWatch | undefined;
    const disconnects = this.#disconnects;
    const client = await resolveClient(
      this.#url,
      this.#injectedClient,
      this.#reporter,
      this.#commandTimeoutMs,
      (watch) => {
        // A watch left by an earlier or concurrent attempt is replaced, not
        // stacked: each attempt would otherwise add a listener pair (N-3).
        this.#watch?.detach();
        this.#watch = own = watch;
      },
    );
    // Nothing is opened, and a client that is this store's to close is ended.
    if (this.#disconnects !== disconnects) {
      try {
        if (this.#injectedClient === undefined || closesGivenRedisClient(client)) {
          await closeOwnedRedisClient(client, false);
        }
      } finally {
        own?.detach();
        if (own !== undefined && this.#watch === own) this.#watch = undefined;
      }
      throw disconnectedWhileConnecting();
    }
    this.#client = client;
    try {
      // A given client may be open already. The one built here is lazy, so its status is `wait`.
      await openGivenRedisClient(client);
    } catch (error) {
      // The client built here keeps reconnecting after a failed connect; stop it before its
      // listener comes off. A given client is left as it is: `disconnect()` closes one a factory
      // made, and any other belongs to the application.
      if (this.#injectedClient === undefined) {
        (client as { disconnect?: () => void }).disconnect?.();
        if (this.#client === client) this.#client = null;
      }
      // Only this attempt's watch: a concurrent attempt may have replaced it
      // with its own, which must stay attached (audit R3-2).
      own?.detach();
      if (own !== undefined && this.#watch === own) this.#watch = undefined;
      if (this.#disconnects !== disconnects) throw disconnectedWhileConnecting();
      throw error;
    }
    // That `disconnect()` has already let go of the client and the watch.
    if (this.#disconnects !== disconnects) throw disconnectedWhileConnecting();
    this.#ready = true;
  }

  /**
   * Stops using the client. It is closed only when this store created it, or when the given one
   * comes from a factory (`fromNodeRedis(() => …)`); any other given client stays open for the
   * application, which closes it.
   */
  async disconnect(): Promise<void> {
    this.#disconnects++;
    // Detached only after QUIT, in a finally: an ioredis client with no
    // 'error' listener prints QUIT's EPIPE on an unreachable server to the
    // console (M131a re-audit N-4), and a shared injected client must not report
    // into this stopped component afterwards.
    const watch = this.#watch;
    const client = this.#client;
    const opened = this.#ready;
    this.#watch = undefined;
    this.#client = null;
    this.#ready = false;
    try {
      const given = this.#injectedClient;
      if (client !== null && (given === undefined || closesGivenRedisClient(given))) {
        await closeOwnedRedisClient(client, opened);
      }
    } finally {
      watch?.detach();
    }
  }

  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Probes Redis with a typed `ping()` (M90b). `false` after disconnect —
   * a store with no client cannot answer — and otherwise `true` only when
   * the server answers, a rejection being unreachability.
   *
   * The plugin caches and bounds this probe; this method is the raw
   * per-call question.
   *
   * @returns `true` when Redis answers `ping`
   * @since 0.5.0
   */
  async isHealthy(): Promise<boolean> {
    if (this.#client === null) {
      return false;
    }
    try {
      await this.#client.ping();
      return true;
    } catch {
      return false;
    }
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      if (!this.#client) {
        return null;
      }
      const raw = await this.#client.get(key);
      if (raw === null) {
        return null;
      }
      try {
        return JSON.parse(raw) as T;
      } catch {
        // If deserialization fails, return raw string
        return raw as T;
      }
    } catch (error) {
      throw isConnectionFault(error) ? new CacheStoreUnavailableError(error) : error;
    }
  }

  /**
   * Store `value` as JSON. A TTL of zero or less stores nothing and deletes any
   * existing entry (the memory store's rule); a whole-second TTL is sent as
   * `EX`, a fractional one as `PX` in whole milliseconds rounded up, because
   * Redis refuses a non-integer `EX`.
   *
   * @throws {RangeError} When `ttlSeconds` is not finite or too large
   * @throws {TypeError} When `value` has no JSON form
   * @throws {CacheClosedError} Before `connect()` and after `disconnect()`
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = classifyTtl(ttlSeconds);
    try {
      if (!this.#client) {
        throw new CacheClosedError();
      }
      if (ttl.kind === 'expired') {
        await this.#client.del(key);
        return;
      }
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        throw new TypeError(`cache value has no JSON form (${typeof value})`);
      }
      if (ttl.kind === 'none') {
        await this.#client.set(key, serialized);
      } else if (Number.isInteger(ttl.ms / 1000)) {
        await this.#client.set(key, serialized, 'EX', ttl.ms / 1000);
      } else {
        await this.#client.set(key, serialized, 'PX', Math.ceil(ttl.ms));
      }
    } catch (error) {
      throw isConnectionFault(error) ? new CacheStoreUnavailableError(error) : error;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      if (!this.#client) {
        return false;
      }
      const result = await this.#client.del(key);
      return result > 0;
    } catch (error) {
      throw isConnectionFault(error) ? new CacheStoreUnavailableError(error) : error;
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      if (!this.#client) {
        return false;
      }
      const result = await this.#client.exists(key);
      return result === 1;
    } catch (error) {
      throw isConnectionFault(error) ? new CacheStoreUnavailableError(error) : error;
    }
  }

  /**
   * Removes the keys under this store's prefix, and no others.
   *
   * @throws {Error} When the prefix is empty: every key on the server would match
   * @throws {CacheClosedError} Before `connect()` and after `disconnect()`
   */
  async clear(): Promise<void> {
    if (this.#prefix === '') {
      throw new Error(
        "clear() on a Redis cache needs a key prefix, such as 'cache:'; without one it would delete " +
          'every key on the server. Set options.prefix, or leave it out to use the default.',
      );
    }
    try {
      const client = this.#client;
      if (!client) {
        throw new CacheClosedError();
      }
      // ioredis puts its own `keyPrefix` in front of every key it is given, but neither into a
      // SCAN pattern nor off the keys SCAN returns.
      const clientPrefix = client.options?.keyPrefix ?? '';
      const pattern = `${escapeGlob(`${clientPrefix}${this.#prefix}`)}*`;
      let cursor = '0';
      do {
        const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern);
        // One command per key: a cluster refuses keys of different slots in one command.
        await Promise.all(keys.map((key) => client.del(key.slice(clientPrefix.length))));
        cursor = String(nextCursor);
      } while (cursor !== '0');
    } catch (error) {
      throw isConnectionFault(error) ? new CacheStoreUnavailableError(error) : error;
    }
  }
}

/** Escapes the characters a Redis pattern gives a meaning to. */
function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]]/g, '\\$&');
}
