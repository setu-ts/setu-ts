/**
 * The Worker side of the Durable Object-backed session store: one Durable
 * Object per session id.
 *
 * Built exactly like `DurableObjectIdempotencyStore`, with two differences the
 * session interface forces: `ISessionStore` has no `connect`, so the runtime
 * services arrive at construction, and there is no `isHealthy` — reachability
 * shows in the calls themselves, each of which answers an unreachable object
 * or a timeout with `BackendUnavailableError` (503).
 *
 * @module
 * @since 0.15.0
 */

import type { ISessionStore, IRuntimeServices, SessionData } from '@setu-ts/common';
import { BackendUnavailableError, optionChecks } from '@setu-ts/common';

import {
  callDurableObjectStore,
  requireNamespaceBinding,
  resolveDoStoreOptions,
} from './durable-object-store-call.ts';
import type { DurableObjectStoreParts } from './durable-object-store-call.ts';

/** The synthetic origin the stub is fetched with. Only the path is meaningful. */
const OBJECT_ORIGIN = 'https://session.internal';

/** The store's default key prefix. */
const DEFAULT_KEY_PREFIX = 'session:';

/** The source label every backend fault of this store carries. */
const SOURCE = 'cloudflare-plugin: durable object session store';

/**
 * Options for {@linkcode DurableObjectSessionStore}.
 *
 * @since 0.15.0
 */
export interface DurableObjectSessionStoreOptions {
  /** Required. Isolates this application's sessions from another sharing the binding. */
  readonly namespace: string;
  /** Default `'session:'`. */
  readonly keyPrefix?: string;
  /** Name used in error messages. Default `'the durable object'`. */
  readonly binding?: string;
  /** Per-call bound in ms. Default 5,000; `0` disables. */
  readonly timeoutMs?: number;
}

/** The JSON answer `/read` returns. */
interface ReadAnswer {
  readonly value: SessionData | null;
}

/** The JSON answer `/destroy` returns. */
interface DestroyAnswer {
  readonly existed: boolean;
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
    cause: new Error(`durable object session store: unexpected answer from ${path}`),
  });
}

/**
 * A Durable Object-backed session store.
 *
 * @example
 * ```typescript
 * import { env } from 'cloudflare:workers';
 * import { createCloudflareRuntimeServices } from '@setu-ts/runtime';
 * import { DurableObjectSessionStore } from '@setu-ts/cloudflare-plugin';
 *
 * const runtime = createCloudflareRuntimeServices();
 *
 * app.register(SessionPlugin({
 *   secret: String(env.SESSION_SECRET),
 *   mode: 'sign',
 *   store: new DurableObjectSessionStore(env.SESSIONS, runtime, {
 *     namespace: 'app',
 *     binding: 'SESSIONS',
 *   }),
 * }));
 * ```
 * @since 0.15.0
 */
export class DurableObjectSessionStore implements ISessionStore {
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
    options: DurableObjectSessionStoreOptions,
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
      objectClass: 'SessionObject',
      source: SOURCE,
    };
  }

  /** Reads a session payload; `null` when absent or expired. */
  async read(id: string): Promise<SessionData | null> {
    const answer = await callDurableObjectStore<ReadAnswer>(this.#parts, id, '/read', {});
    // A misshapen answer is the object failing, not the caller: it reads as
    // the backend fault `callDurableObjectStore` raises for its other
    // failures.
    if (
      answer.value !== null &&
      (typeof answer.value !== 'object' || Array.isArray(answer.value))
    ) {
      throw misanswer('/read');
    }
    return answer.value;
  }

  /**
   * Writes a session payload, replacing any existing one. A `ttlMs` of 0, for a
   * session that ran out during its request, is kept for 1 ms.
   */
  async write(id: string, data: SessionData, ttlMs: number): Promise<void> {
    if (!Number.isInteger(ttlMs) || ttlMs < 0) {
      throw new RangeError('write(): ttlMs must be a whole number of milliseconds from 0');
    }
    await callDurableObjectStore(this.#parts, id, '/write', {
      value: data,
      ttlMs: Math.max(ttlMs, 1),
    });
  }

  /** Removes a session, saying whether a live one was there. */
  async destroy(id: string): Promise<boolean> {
    const answer = await callDurableObjectStore<DestroyAnswer>(this.#parts, id, '/destroy', {});
    if (typeof answer.existed !== 'boolean') throw misanswer('/destroy');
    return answer.existed;
  }
}
