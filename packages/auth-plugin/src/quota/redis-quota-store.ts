/** Atomic weighted quotas through injected Redis EVAL. @module */
import { closeOwnedRedisClient } from '@setu-ts/common';
import { QuotaStoreUnavailableError } from '../errors.ts';
import type { IQuotaStore } from './quota.ts';
import { quotaStoreKey } from './store-key.ts';

/** Minimal ioredis-style client; node-redis may use fromNodeRedis. @since 0.12.0 */
export interface IQuotaRedisClient {
  /** Runs constant Lua with all caller values in KEYS/ARGV. */
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  /** Closes the connection. */
  quit(): Promise<unknown>;
}

const RESERVE_SCRIPT = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
if amount > 9007199254740991 - used then
  return {0, used}
end
if ARGV[2] ~= '' and amount > tonumber(ARGV[2]) - used then
  return {0, used}
end
local next = redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('PEXPIREAT', KEYS[1], ARGV[3])
return {1, next}
`;

const ADJUST_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local next = redis.call('INCRBY', KEYS[1], ARGV[1])
if next < 0 then
  redis.call('SET', KEYS[1], '0')
elseif next > 9007199254740991 then
  redis.call('SET', KEYS[1], '9007199254740991')
end
redis.call('PEXPIREAT', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], '1', 'PX', 3600000)
return 1
`;

const READ_SCRIPT = "return redis.call('GET', KEYS[1]) or '0'";

/**
 * The cluster hash tag shared by every key of one window: the braces keep the counter and
 * its adjustment markers in one cluster slot, so a script may name both.
 */
function windowTag(namespace: string, key: string, windowId: string): string {
  return `{${quotaStoreKey(namespace, key, windowId)}}`;
}

/**
 * Redis quota counters, with one atomic script per operation.
 * The injected client must bound commands; this store never times out a call itself.
 *
 * A window's counter is `{<key>}:used`, and each applied adjustment leaves
 * `{<key>}:adj:<adjustmentId>` for an hour, so a repeated settlement changes nothing.
 * @since 0.12.0
 */
export class RedisQuotaStore implements IQuotaStore {
  readonly #client: IQuotaRedisClient;
  readonly #namespace: string;

  /** @param options - Injected client and required application namespace */
  constructor(options: { client: IQuotaRedisClient; namespace: string }) {
    const client: unknown = options.client;
    for (const method of ['eval', 'quit']) {
      if (
        client === null ||
        typeof client !== 'object' ||
        typeof (client as Record<string, unknown>)[method] !== 'function'
      ) {
        throw new TypeError(`RedisQuotaStore client requires ${method}`);
      }
    }
    // Redis receives UTF-8, so a lone surrogate would encode like U+FFFD and share a key.
    if (
      typeof options.namespace !== 'string' ||
      options.namespace.length === 0 ||
      !options.namespace.isWellFormed()
    )
      throw new TypeError('RedisQuotaStore namespace must be non-empty and well-formed');
    this.#client = options.client;
    this.#namespace = options.namespace;
  }

  /** Reads the current window without changing it. @since 0.13.0 */
  async read(key: string, windowId: string): Promise<number> {
    try {
      const reply = await this.#client.eval(
        READ_SCRIPT,
        1,
        `${windowTag(this.#namespace, key, windowId)}:used`,
      );
      if (
        (typeof reply !== 'string' && typeof reply !== 'number') ||
        (typeof reply === 'string' && !/^[0-9]+$/.test(reply))
      )
        throw new Error('Unexpected Redis quota read reply');
      const used = Number(reply);
      if (!Number.isSafeInteger(used) || used < 0)
        throw new Error('Unexpected Redis quota read reply');
      return used;
    } catch (cause) {
      throw new QuotaStoreUnavailableError(cause);
    }
  }

  /** @inheritdoc */
  async reserve(
    key: string,
    windowId: string,
    amount: number,
    limit: number | undefined,
    expireAt: number,
  ): Promise<{ admitted: boolean; used: number }> {
    try {
      const reply = await this.#client.eval(
        RESERVE_SCRIPT,
        1,
        `${windowTag(this.#namespace, key, windowId)}:used`,
        amount,
        limit ?? '',
        expireAt,
      );
      if (
        !Array.isArray(reply) ||
        reply.length !== 2 ||
        (reply[0] !== 0 && reply[0] !== 1) ||
        !Number.isSafeInteger(reply[1]) ||
        reply[1] < 0
      )
        throw new Error('Unexpected Redis quota reserve reply');
      return { admitted: reply[0] === 1, used: reply[1] as number };
    } catch (cause) {
      throw new QuotaStoreUnavailableError(cause);
    }
  }

  /** @inheritdoc */
  async adjust(
    key: string,
    windowId: string,
    delta: number,
    expireAt: number,
    adjustmentId: string,
  ): Promise<void> {
    try {
      const tag = windowTag(this.#namespace, key, windowId);
      await this.#client.eval(
        ADJUST_SCRIPT,
        2,
        `${tag}:used`,
        `${tag}:adj:${adjustmentId}`,
        delta,
        expireAt,
      );
    } catch (cause) {
      throw new QuotaStoreUnavailableError(cause);
    }
  }

  /**
   * Closes the injected client. An open client gets QUIT, and is ended with its `disconnect()`, if
   * it has one, when it refuses that or does not answer within 5 seconds. One that is not connected
   * is ended at once.
   *
   * @throws What QUIT rejected with, or an error naming the 5 seconds
   */
  async close(): Promise<void> {
    await closeOwnedRedisClient(this.#client);
  }
}
