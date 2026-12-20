/**
 * Async-context factory — {@linkcode IAsyncContext} backed by Node's
 * `AsyncLocalStorage`, which Deno, Bun and Cloudflare Workers (`nodejs_compat`)
 * also implement. Kept out of {@linkcode cross-runtime} because it is a
 * Node-namespaced built-in, like the worker and DNS hosts.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IAsyncContext } from '@setu-ts/common';

/**
 * Creates an {@linkcode IAsyncContext} over a new `AsyncLocalStorage` store.
 * Each call returns an independent context: values installed on one are never
 * visible on another.
 *
 * @returns A context whose `run` installs a value for the callback's
 *   asynchronous extent and whose `get` reads it back
 * @since 0.14.0
 */
export function createAsyncContext<T>(): IAsyncContext<T> {
  const storage = new AsyncLocalStorage<T>();
  return {
    run: <R>(value: T, fn: () => R): R => storage.run(value, fn),
    get: (): T | undefined => storage.getStore(),
  };
}
