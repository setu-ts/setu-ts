/**
 * The Worker-side plumbing the Durable Object-backed stores share: option
 * validation and the one bounded call to the object that owns a key.
 *
 * Internal: never exported from the package barrel. Each store keeps its own
 * route bodies and answer validation, exactly as
 * `DurableObjectIdempotencyStore` keeps its own.
 *
 * @module
 * @since 0.15.0
 */

import type { IRuntimeServices } from '@setu-ts/common';
import { BackendUnavailableError, resolveProbeTiming, withDeadline } from '@setu-ts/common';

import type { IDurableObjectNamespace } from '../bindings/facades.ts';
import { isDurableObjectNamespace } from '../bindings/facades.ts';
import { CloudflareBindingMissingError } from '../errors.ts';

/**
 * The options every Durable Object-backed store takes: the isolating
 * namespace, an optional key prefix, the binding's name for error messages,
 * and the per-call bound.
 *
 * @since 0.15.0
 */
export interface DurableObjectStoreOptions {
  /** Required. Isolates this application's records from another sharing the binding. */
  readonly namespace: string;
  /** Default prefix each store names itself. */
  readonly keyPrefix?: string;
  /** Name used in error messages. Default `'the durable object'`. */
  readonly binding?: string;
  /** Per-call bound in ms. Default 5,000; `0` disables. */
  readonly timeoutMs?: number;
}

/** The namespace grammar, matching the Redis store's and the idempotency store's. */
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The defaults each option resolves to. */
const DEFAULT_BINDING_NAME = 'the durable object';
const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Validates the options the Durable Object-backed stores share, naming the
 * failing field, and resolves each to its default.
 *
 * @param options - The options as given
 * @param defaultKeyPrefix - The store's own default key prefix
 * @returns The resolved namespace name, key prefix, binding name and timeout
 * @throws {TypeError | RangeError} When an option is invalid
 * @since 0.15.0
 */
export function resolveDoStoreOptions(
  options: DurableObjectStoreOptions,
  defaultKeyPrefix: string,
): {
  readonly namespaceName: string;
  readonly keyPrefix: string;
  readonly bindingName: string;
  readonly timeoutMs: number;
} {
  if (typeof options.namespace !== 'string' || !NAMESPACE_PATTERN.test(options.namespace)) {
    throw new TypeError('namespace must match ^[a-z0-9][a-z0-9._-]{0,63}$');
  }
  if (options.keyPrefix !== undefined) {
    if (
      typeof options.keyPrefix !== 'string' ||
      options.keyPrefix.length < 1 ||
      options.keyPrefix.length > 64
    ) {
      throw new RangeError('keyPrefix must be 1 to 64 characters');
    }
  }
  if (options.binding !== undefined && typeof options.binding !== 'string') {
    throw new TypeError('binding must be a string');
  }
  if (options.timeoutMs !== undefined) {
    if (
      !Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < 0 ||
      options.timeoutMs > 2_147_483_647
    ) {
      throw new RangeError('timeoutMs must be an integer between 0 and 2147483647');
    }
  }
  return {
    namespaceName: options.namespace,
    keyPrefix: options.keyPrefix ?? defaultKeyPrefix,
    bindingName: options.binding ?? DEFAULT_BINDING_NAME,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Narrows a constructor argument to a Durable Object namespace binding,
 * refusing anything else by name — the same refusal the idempotency store
 * raises for a binding the configuration has not declared.
 *
 * @param binding - The constructor argument as given
 * @param bindingName - The `binding` option, for the message
 * @returns The namespace binding
 * @throws {CloudflareBindingMissingError} When the value is not a namespace
 * @since 0.15.0
 */
export function requireNamespaceBinding(
  binding: unknown,
  bindingName: string,
): IDurableObjectNamespace {
  if (!isDurableObjectNamespace(binding)) {
    throw new CloudflareBindingMissingError(
      `Durable Object binding '${bindingName}' is not a Durable Object ` +
        'namespace binding. Add a durable_objects binding to wrangler.toml and redeploy.',
    );
  }
  return binding;
}

/**
 * The parts of one store the shared call needs, resolved once at construction.
 *
 * @since 0.15.0
 */
export interface DurableObjectStoreParts {
  /** The namespace binding, already narrowed by {@linkcode requireNamespaceBinding}. */
  readonly namespace: IDurableObjectNamespace;
  readonly namespaceName: string;
  readonly keyPrefix: string;
  readonly bindingName: string;
  readonly timeoutMs: number;
  /** The runtime services, taken at construction where the interface has no `connect`. */
  readonly runtime: IRuntimeServices;
  /** The synthetic origin the stub is fetched with. Only the path is meaningful. */
  readonly origin: string;
  /** The exported DO class the binding's `class_name` must name, for the advice text. */
  readonly objectClass: string;
  /** The source label every backend fault of this store carries. */
  readonly source: string;
}

/**
 * Sends one operation to the Durable Object that owns `key`, bounded by
 * `timeoutMs`, and hands back the parsed JSON answer.
 *
 * Every failure on the way — a fetch that rejects, the deadline elapsing, a
 * non-ok answer, an answer with no JSON body — is thrown as
 * `BackendUnavailableError` (503) with the original as `cause`, the way the
 * session-plugin's store wrapper answers an unreachable backend.
 *
 * @param parts - The store's resolved construction-time parts
 * @param key - The key whose owning object serves the operation
 * @param path - The object route to post to
 * @param payload - The JSON body to send
 * @returns The object's parsed answer
 * @throws {TypeError} When `payload` cannot be written as JSON
 * @throws {BackendUnavailableError} When the object is unreachable, too slow,
 *   or answers without a JSON body
 * @since 0.15.0
 */
export async function callDurableObjectStore<T>(
  parts: DurableObjectStoreParts,
  key: string,
  path: string,
  payload: unknown,
): Promise<T> {
  // Outside the try: data that is no JSON is the caller's fault, not an outage.
  const body = JSON.stringify(payload);
  let response: Response;
  try {
    const stub = parts.namespace.get(
      parts.namespace.idFromName(`${parts.keyPrefix}${parts.namespaceName}:${key}`),
    );
    response = await withDeadline(
      (signal) =>
        stub.fetch(`${parts.origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal,
        }),
      {
        timeoutMs: parts.timeoutMs,
        onTimeout: () => new Error(`no answer from the object within ${parts.timeoutMs} ms`),
        timing: resolveProbeTiming(parts.runtime),
      },
    );
  } catch (error: unknown) {
    throw new BackendUnavailableError(parts.source, { cause: error });
  }
  if (!response.ok) {
    throw new BackendUnavailableError(parts.source, {
      cause: new Error(
        `Durable Object binding '${parts.bindingName}' answered ${response.status} for ` +
          `'${path}'. Check that the binding's class_name is the exported ` +
          parts.objectClass +
          '.',
      ),
    });
  }
  try {
    return (await response.json()) as T;
  } catch (error: unknown) {
    throw new BackendUnavailableError(parts.source, { cause: error });
  }
}
