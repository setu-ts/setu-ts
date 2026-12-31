/**
 * The Worker side of the Durable Object-backed rate limit store: one Durable
 * Object per key.
 *
 * Built exactly like `DurableObjectSessionStore`: the runtime services arrive
 * at construction, and an unreachable object or a timeout answers with
 * `BackendUnavailableError` (503). The shape is the rate limit store the
 * auth plugin defines — `increment` counting a key's fixed window and `reset`
 * clearing it — without importing that plugin.
 *
 * @module
 * @since 0.15.0
 */

import type { IRuntimeServices } from '@setu-ts/common';
import { BackendUnavailableError, optionChecks } from '@setu-ts/common';

import {
  callDurableObjectStore,
  requireNamespaceBinding,
  resolveDoStoreOptions,
} from './durable-object-store-call.ts';
import type { DurableObjectStoreParts } from './durable-object-store-call.ts';

/** The synthetic origin the stub is fetched with. Only the path is meaningful. */
const OBJECT_ORIGIN = 'https://rate-limit.internal';

/** The store's default key prefix. */
const DEFAULT_KEY_PREFIX = 'rate-limit:';

/** The source label every backend fault of this store carries. */
const SOURCE = 'cloudflare-plugin: durable object rate limit store';

/**
 * Options for {@linkcode DurableObjectRateLimitStore}.
 *
 * @since 0.15.0
 */
export interface DurableObjectRateLimitStoreOptions {
  /** Required. Isolates this application's keys from another sharing the binding. */
  readonly namespace: string;
  /** Default `'rate-limit:'`. */
  readonly keyPrefix?: string;
  /** Name used in error messages. Default `'the durable object'`. */
  readonly binding?: string;
  /** Per-call bound in ms. Default 5,000; `0` disables. */
  readonly timeoutMs?: number;
}

/** The JSON answer `/increment` returns. */
interface IncrementAnswer {
  readonly count: number;
  readonly resetTime: number;
}

/**
 * A Durable Object-backed rate limit store, counting a fixed window per key.
 *
 * The first increment of a window opens it, `resetTime` does not move within
 * it, and a call at or after it opens a new window; the object's alarm removes
 * the record at `resetTime`. Increments through one object serialize inside
 * the object, so parallel callers count in order.
 *
 * @example
 * ```typescript
 * import { env } from 'cloudflare:workers';
 * import { createCloudflareRuntimeServices } from '@setu-ts/runtime';
 * import { DurableObjectRateLimitStore } from '@setu-ts/cloudflare-plugin';
 *
 * const runtime = createCloudflareRuntimeServices();
 * const store = new DurableObjectRateLimitStore(env.RATE_LIMITS, runtime, {
 *   namespace: 'app',
 *   binding: 'RATE_LIMITS',
 * });
 * const { count, resetTime } = await store.increment('ip:1.2.3.4', 60_000);
 * ```
 * @since 0.15.0
 */
export class DurableObjectRateLimitStore {
  readonly #parts: DurableObjectStoreParts;

  /**
   * Creates a store over a Durable Object namespace binding.
   *
   * @param namespaceBinding - The Durable Object namespace binding
   * @param runtime - The runtime services, for the per-call bound
   * @param options - The store options
   * @throws {CloudflareBindingMissingError} When the binding is not a namespace
   * @throws {TypeError | RangeError} When the runtime or an option is invalid
   */
  constructor(
    namespaceBinding: unknown,
    runtime: IRuntimeServices,
    options: DurableObjectRateLimitStoreOptions,
  ) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.required.object('options', options);
    const resolved = resolveDoStoreOptions(config, DEFAULT_KEY_PREFIX);
    checks.required.func('runtime.now', runtime.now);
    const namespace = requireNamespaceBinding(namespaceBinding, resolved.bindingName);
    this.#parts = {
      namespace,
      namespaceName: resolved.namespaceName,
      keyPrefix: resolved.keyPrefix,
      bindingName: resolved.bindingName,
      timeoutMs: resolved.timeoutMs,
      runtime,
      origin: OBJECT_ORIGIN,
      objectClass: 'RateLimitObject',
      source: SOURCE,
    };
  }

  /**
   * Counts one call in the key's window.
   *
   * @param key - The key to count under
   * @param windowMs - The window width in ms
   * @returns The window's count including this call, and its absolute reset
   *   time
   * @throws {RangeError} When `windowMs` is not a whole number of at least 1
   * @throws {BackendUnavailableError} When the object is unreachable or too
   *   slow
   */
  async increment(key: string, windowMs: number): Promise<{ count: number; resetTime: number }> {
    // Refused here rather than left to the object's 400, so a caller fault
    // never reads as a backend outage.
    if (!Number.isInteger(windowMs) || windowMs < 1) {
      throw new RangeError('increment(): windowMs must be a whole number of at least 1');
    }
    const answer = await callDurableObjectStore<IncrementAnswer>(this.#parts, key, '/increment', {
      windowMs,
    });
    if (
      typeof answer.count !== 'number' ||
      typeof answer.resetTime !== 'number' ||
      answer.count < 1
    ) {
      throw misanswer('/increment');
    }
    return { count: answer.count, resetTime: answer.resetTime };
  }

  /**
   * Clears the key's window, so its next increment opens a fresh one.
   *
   * @param key - The key to clear
   * @throws {BackendUnavailableError} When the object is unreachable or too
   *   slow
   */
  async reset(key: string): Promise<void> {
    await callDurableObjectStore(this.#parts, key, '/reset', {});
  }
}

/**
 * Builds the fault a misshapen 200 answer raises: the object answered, but not
 * in a shape this store can read — an outage signal, answered 503 like the
 * store's other failures.
 *
 * @param path - The route that answered
 * @returns The backend fault to throw
 */
function misanswer(path: string): BackendUnavailableError {
  return new BackendUnavailableError(SOURCE, {
    cause: new Error(`durable object rate limit store: unexpected answer from ${path}`),
  });
}
