/**
 * Refresh-token families in Redis, one key per family.
 *
 * @module
 */

import type { IRuntimeServices } from '@setu-ts/common';
import { RefreshTokenStoreUnavailableError } from '../errors.ts';
import { quotaStoreKey } from '../quota/store-key.ts';
import { familyOfTokenId } from '../services/refresh-family.ts';
import type {
  IRefreshTokenRotation,
  RefreshTokenRecord,
  RefreshTokenStore,
} from './refresh-token-store.ts';
import { requireMethods } from '../utils/options.ts';

/**
 * The Redis client {@linkcode RedisRefreshTokenStore} uses: an ioredis client,
 * or a node-redis one wrapped with `fromNodeRedis` from `@setu-ts/common`.
 *
 * @since 0.15.0
 */
export interface IRefreshTokenRedisClient {
  /** Runs constant Lua with all caller values in KEYS/ARGV. */
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * Options for {@linkcode RedisRefreshTokenStore}.
 *
 * @since 0.15.0
 */
export interface RedisRefreshTokenStoreOptions {
  /**
   * The connected client. It must bound its own commands: the store never times
   * a call out itself. The application also closes it.
   */
  readonly client: IRefreshTokenRedisClient;
  /** A non-empty prefix separating this application's keys from others in the same Redis. */
  readonly namespace: string;
  /** Supplies the clock expiry is compared with. */
  readonly runtime: IRuntimeServices;
}

// The family hash. `cur`/`prev` hold ids and `curRec`/`prevRec` records as JSON, which Lua only
// moves: decoding with cjson would turn an empty array into an object. `curExp` and `curAcc` are
// the current record's refresh and access-token expiries.
const FIELDS = "'cur', 'curRec', 'curExp', 'curAcc', 'prev', 'prevRec', 'revoked'";

const READ_SCRIPT = `
return redis.call('HMGET', KEYS[1], ${FIELDS})
`;

const SAVE_SCRIPT = `
local cur = redis.call('HGET', KEYS[1], 'cur')
if cur and cur ~= ARGV[1] then
  return 0
end
redis.call('HSET', KEYS[1], 'cur', ARGV[1], 'curRec', ARGV[2], 'curExp', ARGV[3], 'curAcc', ARGV[4])
if ARGV[5] == '1' then
  redis.call('HSET', KEYS[1], 'revoked', '1')
end
redis.call('PEXPIRE', KEYS[1], math.ceil(math.max(tonumber(ARGV[3]), tonumber(ARGV[4])) - tonumber(ARGV[6])))
return 1
`;

const REVOKE_SCRIPT = `
if redis.call('HGET', KEYS[1], 'cur') == ARGV[1] then
  redis.call('HSET', KEYS[1], 'revoked', '1')
end
return 1
`;

// Replies {0} for no live token, {1, record} when it was rotated, {2, current} when refused.
const ROTATE_SCRIPT = `
local f = redis.call('HMGET', KEYS[1], ${FIELDS})
if not f[1] then
  return {0}
end
if f[1] ~= ARGV[1] then
  if f[5] == ARGV[1] and f[1] == ARGV[3] and f[7] ~= '1' then
    return {1, f[6]}
  end
  return {2, f[2]}
end
local now = tonumber(ARGV[2])
if tonumber(f[3]) <= now then
  return {0}
end
if f[7] == '1' then
  return {2, f[2]}
end
redis.call('HSET', KEYS[1],
  'cur', ARGV[3], 'curRec', ARGV[4], 'curExp', ARGV[5], 'curAcc', ARGV[6],
  'prev', f[1], 'prevRec', f[2])
redis.call('PEXPIRE', KEYS[1],
  math.ceil(math.max(tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(f[4])) - now))
return {1, f[2]}
`;

const REVOKE_FAMILY_SCRIPT = `
local f = redis.call('HMGET', KEYS[1], ${FIELDS})
if not f[1] or (f[1] == ARGV[1] and tonumber(f[3]) <= tonumber(ARGV[2])) then
  return {}
end
redis.call('HSET', KEYS[1], 'revoked', '1')
if f[6] then
  return {f[2], f[6]}
end
return {f[2]}
`;

/**
 * Refresh tokens in Redis, for a deployment with more than one instance.
 *
 * Each sign-in is one hash holding its current and previous record, so its size
 * and the cost of every operation stay the same however often it is refreshed,
 * and each operation is one atomic script on that one key (which also makes it
 * safe on Redis Cluster). A consumed token older than the previous one is
 * recognised by its id, whose first part names the family; ids therefore must
 * come from `RefreshTokenService`.
 *
 * A failed command throws {@linkcode RefreshTokenStoreUnavailableError}. The
 * principal must survive JSON: `save()` and `rotate()` refuse one that does not
 * with a `TypeError`, before anything is consumed. Records are stored
 * unencrypted, so whoever can read the Redis can read the principals.
 *
 * A failover to a replica may lose the last writes. A lost revocation reopens
 * the family until a consumed token is presented again; after a lost rotation
 * the client's newest token counts as reuse, and the family ends.
 *
 * @example
 * ```typescript
 * const store = new RedisRefreshTokenStore({ client, namespace: 'shop', runtime });
 * const tokens = new RefreshTokenService({ jwt, store, runtime, resolvePrincipal });
 * ```
 * @since 0.15.0
 */
export class RedisRefreshTokenStore implements RefreshTokenStore {
  readonly #client: IRefreshTokenRedisClient;
  readonly #namespace: string;
  readonly #runtime: IRuntimeServices;

  /**
   * @param options - Client, key namespace and runtime services
   * @throws {TypeError} When the client has no `eval`, the namespace is empty
   *   or not well-formed, or `runtime` is not an object with a `now` method
   */
  constructor(options: RedisRefreshTokenStoreOptions) {
    const client: unknown = options.client;
    if (
      client === null ||
      typeof client !== 'object' ||
      typeof (client as Record<string, unknown>)['eval'] !== 'function'
    ) {
      throw new TypeError('RedisRefreshTokenStore client requires eval');
    }
    // Redis receives UTF-8, so a lone surrogate would encode like U+FFFD and share a key.
    if (
      typeof options.namespace !== 'string' ||
      options.namespace.length === 0 ||
      !options.namespace.isWellFormed()
    ) {
      throw new TypeError('RedisRefreshTokenStore namespace must be non-empty and well-formed');
    }
    this.#client = options.client;
    this.#namespace = options.namespace;
    this.#runtime = requireMethods('RedisRefreshTokenStore', 'runtime', options.runtime, ['now']);
  }

  /**
   * Stores a family's first record, or replaces that record. Saving never
   * un-revokes a family.
   *
   * @throws {TypeError} When the record cannot be stored as JSON, or its id
   *   does not belong to its family
   * @throws {Error} When the family already has a different token
   * @throws {RefreshTokenStoreUnavailableError} When Redis fails or answers
   *   with something other than 0 or 1
   */
  async save(record: RefreshTokenRecord): Promise<void> {
    const saved = await this.#run(
      SAVE_SCRIPT,
      record.jti,
      record.jti,
      ...recordArguments(record),
      record.revoked ? '1' : '0',
      this.#runtime.now(),
    );
    if (saved !== 0 && saved !== 1) {
      throw new RefreshTokenStoreUnavailableError(new TypeError('Unexpected reply from Redis'));
    }
    if (saved === 0) {
      throw new Error(
        'RedisRefreshTokenStore: this family already has another token; use rotate() to replace it',
      );
    }
  }

  /** @inheritdoc */
  async get(jti: string): Promise<RefreshTokenRecord | null> {
    const reply = await this.#run(READ_SCRIPT, jti);
    return this.#parse(() => {
      const [current, currentRecord, , , previous, previousRecord, revoked] = fields(reply);
      if (current === null) return null;
      if (jti !== current && jti !== previous) {
        // A consumed token whose own record is gone: the caller needs only "this was used".
        return { ...parseRecord(currentRecord), jti, revoked: true };
      }
      const record = parseRecord(jti === current ? currentRecord : previousRecord);
      if (this.#runtime.now() >= record.expiresAt) return null;
      return { ...record, revoked: jti !== current || revoked === '1' };
    });
  }

  /** @inheritdoc */
  async revoke(jti: string): Promise<void> {
    await this.#run(REVOKE_SCRIPT, jti, jti);
  }

  /**
   * @inheritdoc
   * @throws {TypeError} When the successor cannot be stored as JSON, or belongs
   *   to another family
   */
  async rotate(jti: string, successor: RefreshTokenRecord): Promise<IRefreshTokenRotation> {
    if (familyOfTokenId(jti) !== familyOfTokenId(successor.jti) || jti === successor.jti) {
      throw new TypeError(
        'RedisRefreshTokenStore: a successor needs a new id in the same family as the token it replaces',
      );
    }
    const reply = await this.#run(
      ROTATE_SCRIPT,
      jti,
      jti,
      this.#runtime.now(),
      successor.jti,
      ...recordArguments(successor),
    );
    return this.#parse(() => {
      const [outcome, json] = Array.isArray(reply) ? (reply as unknown[]) : [];
      if (outcome === 0) return { record: null, rotated: false };
      if (outcome !== 1 && outcome !== 2) throw new Error('Unexpected Redis rotation reply');
      return { record: { ...parseRecord(json), jti, revoked: true }, rotated: outcome === 1 };
    });
  }

  /** @inheritdoc */
  async revokeFamily(jti: string): Promise<readonly RefreshTokenRecord[]> {
    const reply = await this.#run(REVOKE_FAMILY_SCRIPT, jti, jti, this.#runtime.now());
    return this.#parse(() => {
      if (!Array.isArray(reply)) throw new Error('Unexpected Redis family reply');
      return reply.map((json) => ({ ...parseRecord(json), revoked: true }));
    });
  }

  /** Runs one script on the family key of `jti`. */
  async #run(script: string, jti: string, ...args: (string | number)[]): Promise<unknown> {
    const key = quotaStoreKey(this.#namespace, familyOfTokenId(jti));
    try {
      return await this.#client.eval(script, 1, key, ...args);
    } catch (cause) {
      throw new RefreshTokenStoreUnavailableError(cause);
    }
  }

  /** A reply this store did not write is a storage fault, never a missing token. */
  #parse<T>(read: () => T): T {
    try {
      return read();
    } catch (cause) {
      throw new RefreshTokenStoreUnavailableError(cause);
    }
  }
}

/** The seven hash fields of a reply, each a string or `null`. */
function fields(reply: unknown): readonly (string | null)[] {
  if (
    !Array.isArray(reply) ||
    reply.length !== 7 ||
    !reply.every((field) => field === null || typeof field === 'string')
  ) {
    throw new Error('Unexpected Redis family reply');
  }
  return reply as (string | null)[];
}

/** Reads a stored record, refusing anything that is not one. */
function parseRecord(json: unknown): RefreshTokenRecord {
  const record: unknown = typeof json === 'string' ? JSON.parse(json) : undefined;
  if (
    typeof record !== 'object' ||
    record === null ||
    typeof (record as RefreshTokenRecord).jti !== 'string' ||
    !Number.isFinite((record as RefreshTokenRecord).expiresAt)
  ) {
    throw new Error('Unexpected Redis refresh-token record');
  }
  return record as RefreshTokenRecord;
}

/** The record's JSON, refresh expiry and access-token expiry, after every check on it. */
function recordArguments(record: RefreshTokenRecord): [string, number, number] {
  const family = familyOfTokenId(record.jti);
  if (record.familyId !== undefined && record.familyId !== family) {
    throw new TypeError(
      'RedisRefreshTokenStore: the token id must start with its family id and a dot',
    );
  }
  const accessExpiry = record.accessTokenExpiresAt ?? record.expiresAt;
  if (!Number.isFinite(record.expiresAt) || !Number.isFinite(accessExpiry)) {
    throw new TypeError('RedisRefreshTokenStore: a record needs finite expiry times');
  }
  let json: string;
  try {
    json = JSON.stringify(record);
  } catch (cause) {
    throw new TypeError('RedisRefreshTokenStore: the principal cannot be written as JSON', {
      cause,
    });
  }
  const lost = lostInJson(record.principal, parseRecord(json).principal, 'principal', true);
  if (lost !== undefined) {
    throw new TypeError(
      `RedisRefreshTokenStore: ${lost} does not survive JSON; use plain JSON values in the principal`,
    );
  }
  return [json, record.expiresAt, accessExpiry];
}

/** The principal members a class instance may expose through getters, which JSON drops. */
const PRINCIPAL_MEMBERS = ['id', 'roles', 'permissions', 'scopes', 'actor', 'claims'] as const;

/**
 * The path of the first value that reads back differently, or `undefined`. An
 * `undefined` member is fine: it reads back absent. Only the principal itself
 * may be a class instance, and then a getter for one of
 * {@linkcode PRINCIPAL_MEMBERS} must have been written too.
 */
function lostInJson(
  value: unknown,
  stored: unknown,
  path: string,
  isPrincipal = false,
): string | undefined {
  if (typeof value !== 'object' || value === null) return value === stored ? undefined : path;
  if (typeof stored !== 'object' || stored === null) return path;
  if (Array.isArray(value)) {
    if (!Array.isArray(stored) || stored.length !== value.length) return path;
    for (let i = 0; i < value.length; i++) {
      const lost = lostInJson(value[i], stored[i], `${path}[${i}]`);
      if (lost !== undefined) return lost;
    }
    return undefined;
  }
  if (!isPrincipal && !isPlainObject(value)) return path;
  // A class's `toJSON()` can write what the value never had, so both sides are read.
  const keys = new Set([
    ...Object.keys(value),
    ...Object.keys(stored),
    ...(isPrincipal ? PRINCIPAL_MEMBERS : []),
  ]);
  for (const key of keys) {
    const member = (value as Record<string, unknown>)[key];
    const written = (stored as Record<string, unknown>)[key];
    if (member === undefined && written === undefined) continue;
    const lost = lostInJson(member, written, `${path}.${key}`);
    if (lost !== undefined) return lost;
  }
  return undefined;
}

/** An object literal of any realm, or one without a prototype. */
function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}
