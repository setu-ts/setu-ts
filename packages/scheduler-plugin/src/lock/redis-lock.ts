/**
 * Redis distributed lock implementation.
 *
 * Uses `SET key token PX ttl NX` for acquire and a token-checked
 * delete for release, following the inject-or-lazy pattern from
 * `packages/queue-plugin/src/adapters/redis-queue.ts`.
 *
 * @module
 */
import {
  attachConnectionErrorReporter,
  closeOwnedRedisClient,
  closesGivenRedisClient,
  resolveProbeTiming,
  withDeadline,
  watchConnection,
} from '@setu-ts/common';
import type { ConnectionWatch, ProbeTiming } from '@setu-ts/common';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ConnectionErrorReporter } from '@setu-ts/common';
import { sleepUntil } from '../timers/bounded-timer.ts';
import type { IDistributedLock, IRedisLockClient, RedisLockOptions } from '../interfaces/index.ts';

/**
 * The default ioredis `commandTimeout` for a client this lock BUILDS when no
 * `commandTimeoutMs` is configured (M101a V8-24) — the M98l backplane value,
 * above the roughly 10 s ioredis spends retrying a disconnected server.
 * `SchedulerPlugin` passes its own derived bound instead.
 */
export const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 15_000;

/** The largest delay a runtime timer accepts (2^31 - 1 ms). */
export const MAX_LOCK_TIMEOUT_MS = 2_147_483_647;

/**
 * Checks one lock-bound option, refusing what would silently disable it.
 *
 * `NaN` (what `Number(env.X)` yields for an unset variable) would otherwise
 * reach ioredis or the timer and disable the bound, so it is refused with the
 * other out-of-range values. The message is fixed and never echoes the value.
 *
 * @param name - The option path, used in the refusal message
 * @param value - The configured value
 * @returns The value, unchanged
 * @throws {RangeError} If the value is not a number from `0` to `2147483647`
 */
export function checkLockTimeout(name: string, value: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_LOCK_TIMEOUT_MS
  ) {
    throw new RangeError(
      `scheduler-plugin: ${name} must be a number from 0 to ${MAX_LOCK_TIMEOUT_MS} ` +
        '(0 disables the bound)',
    );
  }
  return value;
}

/** The token-checked delete: removes `KEYS[1]` only while it holds `ARGV[1]`. */
const RELEASE_SCRIPT = `
      if redis.call('get', KEYS[1]) == ARGV[1] then
        return redis.call('del', KEYS[1])
      else
        return 0
      end
    `;

/** The constructor options a built client receives. */
export type RedisLockClientOptions = { readonly commandTimeout: number };

/** An ioredis-compatible constructor. */
export type RedisLockClientCtor = new (url: string, options?: RedisLockClientOptions) => unknown;

/**
 * Builds the lock's own ioredis client, carrying the command bound (M101a
 * V8-24). `0` builds it with no options at all — the pre-M101a construction.
 *
 * @param RedisCtor - The ioredis constructor
 * @param url - Redis connection URL
 * @param commandTimeoutMs - ioredis `commandTimeout`; `0` omits it
 * @returns The built client
 */
export function createRedisLockClient(
  RedisCtor: RedisLockClientCtor,
  url: string,
  commandTimeoutMs: number,
): unknown {
  return commandTimeoutMs === 0
    ? new RedisCtor(url)
    : new RedisCtor(url, { commandTimeout: commandTimeoutMs });
}

/**
 * Lazily load ioredis at runtime. Pin to 5.x for stability.
 *
 * @returns The ioredis constructor
 * @throws {Error} If the ioredis package cannot be resolved
 */
async function loadIoredis(): Promise<typeof import('ioredis').Redis> {
  try {
    const mod = await import('ioredis');
    return mod.Redis;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('ioredis', {
      requiredBy: '@setu-ts/scheduler-plugin',
      cause: error,
    });
  }
}

/**
 * Validate that the supplied object has the structural shape required by
 * RedisLock. Checks the exact Redis commands used.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IRedisLockClient {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['set', 'quit', 'eval'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/** What a given client that lacks a method is refused with. */
export const LOCK_CLIENT_REFUSAL: string =
  'Injected Redis client does not match the required structural shape (needs: set, quit, eval)';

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
 * @param onWatch - Receives the watch on an injected client, to detach on disconnect
 * @returns The resolved client instance
 * @throws {Error} If no client injected and ioredis cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IRedisLockClient | undefined,
  reporter: ConnectionErrorReporter | undefined,
  commandTimeoutMs: number,
  onWatch: (watch: ConnectionWatch) => void,
): Promise<IRedisLockClient> {
  if (injectedClient !== undefined) {
    if (!validateClient(injectedClient)) {
      throw new Error(LOCK_CLIENT_REFUSAL);
    }
    // Detached on disconnect: an injected client outlives this plugin.
    onWatch(watchConnection(injectedClient, reporter));
    return injectedClient;
  }
  const RedisCtor = await loadIoredis();
  const client = createRedisLockClient(
    RedisCtor as unknown as RedisLockClientCtor,
    url,
    commandTimeoutMs,
  );
  // Attached synchronously after construction: this client connects eagerly,
  // but a connect failure is emitted asynchronously, so none is missed.
  attachConnectionErrorReporter(
    client as Parameters<typeof attachConnectionErrorReporter>[0],
    reporter,
  );
  return client as unknown as IRedisLockClient;
}

/** What a `connect()` that a `disconnect()` overtook rejects with. */
function disconnectedWhileConnecting(): Error {
  return new Error('RedisLock was disconnected while it was connecting');
}

interface IUncertainClaim {
  token: string;
  expiresAt: number;
  stop: AbortController;
  releasing?: Promise<void>;
}

/**
 * Redis-backed distributed lock.
 *
 * Acquires with `SET key token PX ttl NX` and releases with a
 * token-checked delete (the standard Redis lock pattern).
 */
export class RedisLock implements IDistributedLock {
  #client: IRedisLockClient | null = null;
  /** The reporter on an injected client; detached on disconnect. */
  #watch: ConnectionWatch | undefined;
  #options: RedisLockOptions;
  #connected = false;
  #commandTimeoutMs: number;
  #timing: ProbeTiming;
  #uncertain = new Map<string, IUncertainClaim>();
  #stopping = false;
  /** How often `disconnect()` ran, so a waiting `connect()` sees that one overtook it. */
  #disconnects = 0;

  /**
   * @param options - Connection, client and command-bound options
   * @throws {RangeError} If `commandTimeoutMs` is not a number from `0` to
   *   `2147483647`
   */
  constructor(options: RedisLockOptions) {
    this.#options = options;
    this.#timing = resolveProbeTiming(options.runtime);
    this.#commandTimeoutMs = checkLockTimeout(
      'commandTimeoutMs',
      options.commandTimeoutMs ?? DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
    );
  }

  /**
   * Connect to the Redis backend.
   *
   * @throws {Error} When `disconnect()` was called while it was connecting, or
   *   the given client is factory-made and already closed
   */
  async connect(): Promise<void> {
    if (this.#connected) {
      return;
    }
    // This lock never opens a client itself, so a factory-made client a
    // `disconnect()` ended can never be served again: refuse by name instead
    // of resolving over it.
    const given = this.#options.client;
    if (
      given !== undefined &&
      closesGivenRedisClient(given) &&
      (given as { status?: unknown }).status === 'end'
    ) {
      throw new Error('RedisLock cannot connect: the given client is closed');
    }
    const disconnects = this.#disconnects;
    let own: ConnectionWatch | undefined;
    const client = await resolveClient(
      this.#options.url,
      this.#options.client,
      this.#options.connectionErrorReporter,
      this.#commandTimeoutMs,
      (watch) => {
        // A watch left by an earlier or concurrent attempt is replaced, not
        // stacked: each attempt would otherwise add a listener pair (N-3).
        this.#watch?.detach();
        this.#watch = own = watch;
      },
    );
    // A client built here is connecting already, so it is ended. A given one is left as it is.
    if (this.#disconnects !== disconnects) {
      try {
        if (this.#options.client === undefined) await closeOwnedRedisClient(client, false);
      } finally {
        own?.detach();
        if (own !== undefined && this.#watch === own) this.#watch = undefined;
      }
      throw disconnectedWhileConnecting();
    }
    this.#client = client;
    this.#stopping = false;
    this.#connected = true;
  }

  /**
   * Disconnect from the Redis backend.
   */
  async disconnect(): Promise<void> {
    this.#disconnects++;
    this.#stopping = true;
    for (const claim of this.#uncertain.values()) claim.stop.abort();
    this.#uncertain.clear();
    const watch = this.#watch;
    const client = this.#client;
    this.#watch = undefined;
    this.#client = null;
    this.#connected = false;
    try {
      if (
        client !== null &&
        (this.#options.client === undefined || closesGivenRedisClient(client))
      ) {
        await this.#close(client);
      }
    } finally {
      // Keep the listener during QUIT. The application may still use a given client afterwards.
      watch?.detach();
    }
  }

  async #close(client: IRedisLockClient): Promise<void> {
    try {
      await closeOwnedRedisClient(client, undefined, {
        timeoutMs: Math.min(this.#commandTimeoutMs || 5000, 5000),
        timing: this.#timing,
      });
    } catch {
      this.#options.reportWarning?.('scheduler-plugin: Redis lock client did not close gracefully');
    }
  }

  /**
   * Probe Redis while connected, containing PING failures.
   *
   * A built client's PING is bounded by its `commandTimeout`.
   *
   * @returns `false` before connect or after disconnect, `undefined` for a
   *   client without PING, otherwise whether PING resolves
   * @since 0.10.0
   */
  async isHealthy(): Promise<boolean | undefined> {
    if (this.#client === null) return false;
    if (this.#client.ping === undefined) return undefined;
    try {
      await this.#client.ping();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Attempt to acquire the lock.
   *
   * Uses `SET key token PX ttl NX` — returns the token if acquired,
   * `null` if another instance holds the lock.
   *
   * A SET that fails may have applied. Its token is used to release the key
   * before a later acquire of that key can interpret a null reply as contention.
   *
   * @param key - The lock key
   * @param ttlMs - Time-to-live in milliseconds
   * @returns A unique token if acquired, or `null` if held
   * @throws The command error or an unusable reply
   */
  async acquire(key: string, ttlMs: number): Promise<string | null> {
    const client = this.#client;
    if (client === null) throw new Error('RedisLock is not connected');

    const uncertain = this.#uncertain.get(key);
    if (uncertain !== undefined) await this.#releaseUncertain(client, key, uncertain);
    if (client !== this.#client || this.#stopping) throw new Error('RedisLock is not connected');
    const token = this.#options.runtime.uuid();
    const ttl = Math.ceil(ttlMs);
    const expiresAt = this.#options.runtime.hrtime() + ttl;
    try {
      // Redis requires integer milliseconds for PX.
      const result = await withDeadline(() => client.set(key, token, 'PX', ttl, 'NX'), {
        timeoutMs: this.#options.acquireTimeoutMs ?? 0,
        timing: this.#timing,
        onTimeout: () => new Error('Redis lock acquire timed out'),
      });
      if (result === 'OK') return token;
      if (result === null) return null;
      throw new Error('Redis lock acquire returned an unusable answer');
    } catch (error) {
      if (!this.#stopping && client === this.#client) {
        const claim = { token, expiresAt, stop: new AbortController() };
        this.#uncertain.set(key, claim);
        void this.#recover(client, key, claim);
      }
      throw error;
    }
  }

  async #recover(client: IRedisLockClient, key: string, claim: IUncertainClaim): Promise<void> {
    const runtime = this.#options.runtime;
    let waitMs = 1000;
    while (!claim.stop.signal.aborted) {
      try {
        await this.#releaseUncertain(client, key, claim);
        return;
      } catch {
        await sleepUntil(
          runtime,
          Math.min(runtime.hrtime() + waitMs, claim.expiresAt),
          claim.stop.signal,
          () => runtime.hrtime(),
        );
        waitMs = Math.min(waitMs * 2, 30_000);
      }
    }
  }

  #releaseUncertain(client: IRedisLockClient, key: string, claim: IUncertainClaim): Promise<void> {
    if (claim.releasing !== undefined) return claim.releasing;
    if (claim.expiresAt <= this.#options.runtime.hrtime()) {
      this.#forgetUncertain(key, claim);
      return Promise.resolve();
    }

    const timeoutMs = this.#options.acquireTimeoutMs || this.#commandTimeoutMs || 5000;
    claim.releasing = withDeadline(
      async (deadline) => {
        const signal = AbortSignal.any([claim.stop.signal, deadline]);
        const stopped = Promise.withResolvers<void>();
        const onAbort = (): void => {
          if (deadline.aborted) stopped.reject(deadline.reason);
          else stopped.resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const release = client.eval(RELEASE_SCRIPT, 1, key, claim.token).then((answer) => {
            if (answer !== 0 && answer !== 1 && answer !== '0' && answer !== '1')
              throw new Error('Redis lock release returned an unusable answer');
            this.#forgetUncertain(key, claim);
          });
          await Promise.race([release, stopped.promise]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
      {
        timeoutMs: Math.min(
          timeoutMs,
          Math.max(1, Math.ceil(claim.expiresAt - this.#options.runtime.hrtime())),
        ),
        timing: this.#timing,
        onTimeout: () => new Error('Redis lock release timed out'),
      },
    ).finally(() => {
      delete claim.releasing;
    });
    return claim.releasing;
  }

  #forgetUncertain(key: string, claim: IUncertainClaim): void {
    claim.stop.abort();
    if (this.#uncertain.get(key) === claim) this.#uncertain.delete(key);
  }

  /**
   * Release a previously acquired lock.
   *
   * Only releases if the provided token matches the held token.
   * Uses atomic EVAL to prevent race conditions.
   *
   * @param key - The lock key
   * @param token - The token returned by `acquire`
   */
  async release(key: string, token: string): Promise<void> {
    if (this.#client === null) {
      return;
    }

    // C5 FIX: Use atomic Lua script to prevent race conditions
    await this.#client.eval(RELEASE_SCRIPT, 1, key, token);
    // Returns 1 if lock was released, 0 if token didn't match
  }
}
