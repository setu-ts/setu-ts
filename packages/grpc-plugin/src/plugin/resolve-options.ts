/**
 * The one reader of {@linkcode GrpcPluginOptions}. {@linkcode GrpcPlugin}
 * reads the options when it is called, and {@linkcode GrpcService} reads them
 * again when it is built directly, so the two refuse the same values.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { MiddlewareFunction } from '@setu-ts/common';

import type { GrpcPluginOptions } from '../interfaces/index.ts';
import { targetBase, validateClientOptions, validateInterceptors } from '../client/grpc-client.ts';

const checks = optionChecks('grpc-plugin');

/** What the `interceptors` check establishes each element to be. */
type AnyInterceptor = (...args: never[]) => unknown;

/**
 * Checks the middleware a service is registered with.
 *
 * @param where - The service, for the message
 * @param middleware - The list as given
 * @returns The checked list, or `undefined` when none was given
 * @throws {TypeError} When it is not a list of functions
 * @since 0.15.0
 */
export function readServiceMiddleware(
  where: string,
  middleware: readonly MiddlewareFunction[] | undefined,
): readonly MiddlewareFunction[] | undefined {
  return checks.functionList<MiddlewareFunction>(`${where}.middleware`, middleware);
}

/**
 * Checks every option and returns a copy that carries only the members that
 * were given, each with the value its check returned.
 *
 * `basePath` is text. `reflection` and `serve` are
 * booleans. `interceptors` and `clientInterceptors` are lists of functions.
 * `services` is a list. `clients` is a plain record, each of whose entries
 * {@linkcode validateClientOptions} checks. `readMaxBytes` is an integer from
 * 1 to 4294967295. `connectModule` is an injected module and is passed
 * through.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError} When an option is not of its documented type, a client
 *   entry is out of range, or `serve` is `false` while `services` is not empty
 */
export function resolveOptions(options: GrpcPluginOptions): GrpcPluginOptions {
  options = checks.required.object('options', options);
  // Any text is legal: `normalizeBasePath` reads `''` as the root and adds a
  // missing leading slash.
  const basePath = options.basePath;
  if (basePath !== undefined && typeof basePath !== 'string') {
    throw new TypeError(
      `grpc-plugin: 'basePath' must be text; received ${describeValueKind(basePath)}. Supply a path such as '/grpc'.`,
    );
  }
  const reflection = checks.boolean('reflection', options.reflection);
  const health = checks.boolean('health', options.health);
  // Declared `unknown[]` at the public surface; the check establishes the
  // element type.
  const interceptors = checks.functionList<AnyInterceptor>(
    'interceptors',
    options.interceptors as readonly AnyInterceptor[] | undefined,
  );
  const services = options.services;
  if (services !== undefined && (services === null || !Array.isArray(services))) {
    throw new TypeError("grpc-plugin: 'services' must be a list.");
  }
  for (const [index, entry] of (services ?? []).entries()) {
    checks.required.object(`services[${index}]`, entry);
    readServiceMiddleware(`services[${index}]`, entry.middleware);
  }
  const clients = checks.record('clients', options.clients);

  // Connect's own range. Checked here so a misconfiguration fails at startup
  // rather than on the first request (Connect validates lazily).
  const readMaxBytes = options.readMaxBytes;
  if (
    readMaxBytes !== undefined &&
    (!Number.isInteger(readMaxBytes) || readMaxBytes < 1 || readMaxBytes > 0xffffffff)
  ) {
    throw new TypeError(
      `GrpcPlugin: readMaxBytes must be an integer from 1 to 4294967295, received ${String(readMaxBytes)}`,
    );
  }
  const { connectModule, serve } = options;
  if (serve !== undefined && typeof serve !== 'boolean') {
    throw new TypeError(`GrpcPlugin: serve must be a boolean, received ${String(serve)}`);
  }
  if (serve === false && (services?.length ?? 0) > 0) {
    throw new TypeError('GrpcPlugin: serve: false serves nothing, so services must be empty');
  }
  for (const [target, clientOptions] of Object.entries(clients ?? {})) {
    // The key is a target like any other: refused (unechoed) where a call's
    // would be, and named by its origin only, never its path.
    const base = targetBase(target);
    const label = base === undefined ? target : new URL(base).origin;
    validateClientOptions(clientOptions, `GrpcPlugin: clients[${JSON.stringify(label)}]`);
  }
  // Checked here so a misconfiguration fails at startup rather than on the
  // first call; every element is named by its index.
  const clientInterceptors = options.clientInterceptors;
  if (clientInterceptors !== undefined) {
    validateInterceptors(clientInterceptors, 'GrpcPlugin: clientInterceptors');
  }

  return {
    ...(basePath === undefined ? {} : { basePath }),
    ...(reflection === undefined ? {} : { reflection }),
    ...(health === undefined ? {} : { health }),
    ...(services === undefined ? {} : { services }),
    ...(connectModule === undefined ? {} : { connectModule }),
    ...(interceptors === undefined ? {} : { interceptors }),
    ...(clientInterceptors === undefined ? {} : { clientInterceptors }),
    ...(readMaxBytes === undefined ? {} : { readMaxBytes }),
    ...(serve === undefined ? {} : { serve }),
    ...(clients === undefined ? {} : { clients }),
  };
}
