/**
 * The replica side of the Durable Object distributed lock.
 *
 * @module
 * @since 0.2.0
 */

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

import type { IDurableObjectNamespace } from '../bindings/facades.ts';
import { CloudflareUnsupportedError } from '../errors.ts';
import { isValidLockTtl, MAX_LOCK_TTL_MS } from './lock-ttl.ts';

/** The synthetic origin the stub is fetched with. Only the path is meaningful. */
const LOCK_ORIGIN = 'https://distributed-lock.internal';

/**
 * Options for {@linkcode DurableObjectLock}.
 *
 * @since 0.2.0
 */
export interface DurableObjectLockOptions {
  /**
   * Runtime services, for minting the lock token.
   *
   * Required rather than defaulted: a token must come from `runtime.uuid()`
   * per AI_GUIDELINES §4.2, and unlike the Durable Object side, this side does
   * have a plugin context to take one from.
   */
  readonly runtime: IRuntimeServices;
  /**
   * Prefix applied to every lock key before deriving the object name.
   *
   * Namespaces this application's locks so a shared Durable Object namespace
   * does not collide with another application's key of the same name.
   *
   * @default ''
   */
  readonly keyPrefix?: string;
  /**
   * The Durable Object binding name, used only in error messages.
   *
   * @default 'the durable object'
   */
  readonly binding?: string;
}

/**
 * A distributed lock backed by one Durable Object per key.
 *
 * Structurally satisfies `scheduler-plugin`'s `IDistributedLock` without
 * importing it — that interface is internal to its own package, and
 * AI_GUIDELINES §2.2/§3.3 forbid a plugin importing another plugin.
 *
 * Correctness comes from the platform rather than from an algorithm: a Durable
 * Object executes one request at a time, so the read-compare-write inside
 * {@linkcode DistributedLockObjectCore} is atomic with no transaction and no
 * Redlock-style quorum.
 *
 * A Durable Object binding exists only inside a Worker, so the lock is taken
 * from Worker code: a route, a queue or cron handler, or another Durable
 * Object. A Node or Deno process cannot hold the binding; a replica set
 * outside Workers uses the scheduler's Redis lock. `SchedulerPlugin` itself
 * refuses to register on Workers, so this lock is not handed to it there.
 *
 * @example
 * ```typescript
 * import { CAPABILITIES, type IRuntimeServices } from '@setu-ts/common';
 * import { DurableObjectLock, type ICloudflareBindings } from '@setu-ts/cloudflare-plugin';
 *
 * app.router.post('/reports/run', {
 *   handler: async (ctx) => {
 *     const bindings = ctx.services.get<ICloudflareBindings>(CAPABILITIES.CLOUDFLARE);
 *     const lock = new DurableObjectLock(bindings.durableObject('LOCKS'), {
 *       runtime: ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME),
 *       keyPrefix: 'reports:',
 *       binding: 'LOCKS',
 *     });
 *     const token = await lock.acquire('nightly', 60_000);
 *     if (token === null) return ctx.response.status(409).text('already running');
 *     try {
 *       // ... the work only one caller may do at a time ...
 *       return ctx.response.status(204).send();
 *     } finally {
 *       await lock.release('nightly', token);
 *     }
 *   },
 * });
 * ```
 * @since 0.2.0
 */
export class DurableObjectLock {
  readonly #namespace: IDurableObjectNamespace;
  readonly #runtime: IRuntimeServices;
  readonly #keyPrefix: string;
  readonly #binding: string;

  /**
   * @param namespace - The Durable Object namespace binding
   * @param options - The runtime services, and optional key namespacing
   */
  constructor(namespace: IDurableObjectNamespace, options: DurableObjectLockOptions) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.required.object('options', options);
    this.#namespace = namespace;
    this.#runtime = config.runtime;
    this.#keyPrefix =
      config.keyPrefix === '' ? '' : (checks.text('keyPrefix', config.keyPrefix) ?? '');
    this.#binding = checks.text('binding', config.binding) ?? 'the durable object';
  }

  /**
   * Attempts to acquire the lock.
   *
   * @param key - The lock key
   * @param ttlMs - How long the claim lasts: a whole number of milliseconds from
   * 1 to 2,147,483,647
   * @returns The token when acquired, or `null` when another holder is live
   * @throws {RangeError} For any other `ttlMs` (`Infinity`, `NaN`, zero, a
   * negative or fractional value), before any I/O; such a value cannot be a
   * lease, and `Infinity`/`NaN` do not survive JSON
   * @throws {CloudflareUnsupportedError} When the Durable Object answers with a
   * non-2xx status — a misconfigured binding or a class that is not the lock
   * object, neither of which may be reported as "someone else holds it"
   */
  async acquire(key: string, ttlMs: number): Promise<string | null> {
    if (!isValidLockTtl(ttlMs)) {
      throw new RangeError(
        `DurableObjectLock: ttlMs must be a whole number of milliseconds from 1 to ` +
          `${MAX_LOCK_TTL_MS}, got ${
            typeof ttlMs === 'number' ? String(ttlMs) : describeValueKind(ttlMs)
          }`,
      );
    }
    const token = this.#runtime.uuid();
    const body = await this.#call<{ token: string | null }>(key, '/acquire', { token, ttlMs });
    return body.token;
  }

  /**
   * Releases a previously acquired lock.
   *
   * A token that does not match the current holder is ignored by the object,
   * so a caller whose claim already expired cannot release its successor's.
   *
   * @param key - The lock key
   * @param token - The token `acquire` returned
   * @throws {CloudflareUnsupportedError} When the Durable Object answers with a
   * non-2xx status
   */
  async release(key: string, token: string): Promise<void> {
    await this.#call<{ released: boolean }>(key, '/release', { token });
  }

  /**
   * Sends one operation to the object that owns `key`.
   *
   * @param key - The lock key, which selects the object
   * @param path - The operation path
   * @param payload - The JSON body
   * @returns The parsed response body
   * @throws {CloudflareUnsupportedError} On a non-2xx response
   */
  async #call<T>(key: string, path: string, payload: unknown): Promise<T> {
    const stub = this.#namespace.get(this.#namespace.idFromName(this.#keyPrefix + key));
    const response = await stub.fetch(`${LOCK_ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      // Deliberately not folded into "not acquired": a 404 means the binding
      // points at a class that is not the lock object, and reporting that as a
      // contended lock would silently disable every scheduled job instead of
      // failing loudly.
      throw new CloudflareUnsupportedError(
        `Durable Object binding '${this.#binding}' answered ${response.status} for the lock ` +
          `operation '${path}'. Check that the binding's class_name is the exported ` +
          `DistributedLockObject.`,
      );
    }
    return (await response.json()) as T;
  }
}
