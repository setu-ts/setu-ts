/**
 * HTTP method decorators — declare route handlers on controller methods.
 *
 * Each decorator adds an HTTP verb + path binding to the method's metadata.
 * Multiple HTTP decorators on the same method produce multiple routes
 * sharing the method's other metadata (parameters, middleware, schemas, …).
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { optionChecks } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';

import { methodDecorator } from '../metadata/context-bridge.ts';
import type { SetuMethodDecorator } from '../metadata/context-bridge.ts';

const checks = optionChecks('decorator-plugin');

/**
 * A factory producing a method decorator that registers a route for a given
 * HTTP verb.
 *
 * @since 0.1.0
 */
export type HttpMethodDecorator = (path?: string) => SetuMethodDecorator;

/**
 * Creates an HTTP method decorator for the given verb.
 *
 * @param method - The HTTP method
 * @returns A decorator factory
 */
function createMethodDecorator(method: HttpMethod): HttpMethodDecorator {
  return (path?: string): SetuMethodDecorator => {
    // An empty path is the controller's own path.
    const suffix = path === undefined || path === '' ? '' : checks.required.text('path', path);
    return methodDecorator((store, target, handler) => {
      store.addRouteBinding(target, handler, method, suffix);
    });
  };
}

/**
 * Registers a GET route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Get: HttpMethodDecorator = createMethodDecorator('GET');

/**
 * Registers a POST route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Post: HttpMethodDecorator = createMethodDecorator('POST');

/**
 * Registers a PUT route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Put: HttpMethodDecorator = createMethodDecorator('PUT');

/**
 * Registers a PATCH route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Patch: HttpMethodDecorator = createMethodDecorator('PATCH');

/**
 * Registers a DELETE route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Delete: HttpMethodDecorator = createMethodDecorator('DELETE');

/**
 * Registers a HEAD route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Head: HttpMethodDecorator = createMethodDecorator('HEAD');

/**
 * Registers an OPTIONS route on the decorated method.
 *
 * @param path - Route path (relative to the controller base); defaults to `''`
 * @since 0.1.0
 */
export const Options: HttpMethodDecorator = createMethodDecorator('OPTIONS');

/**
 * Names the route the decorated method registers, for `urlFor` and
 * `signRoute`.
 *
 * The method must have exactly one HTTP binding. Registration refuses named
 * methods with several bindings.
 * Applied twice to one method, the decorator written ABOVE wins, because
 * decorators evaluate bottom-up.
 *
 * @param name - The stable route name (e.g. `'users.show'`)
 * @returns A method decorator
 * @example
 * ```typescript
 * import { Controller, Get, Param, Params, RouteName } from '@setu-ts/decorator-plugin';
 *
 * @Controller('/users')
 * class UserController {
 *   @Get('/:id')
 *   @RouteName('users.show')
 *   @Params(Param('id'))
 *   show(id: string) { return { id }; }
 * }
 * ```
 * @since 0.14.1
 */
export function RouteName(name: string): SetuMethodDecorator {
  checks.required.text('name', name);
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      meta.name = name;
    });
  });
}

/**
 * Sets the largest request body the decorated route accepts, in bytes — a
 * whole number from 1 (a safe integer). It REPLACES the application's limits
 * for that route, up or down: the runtime's `maxBodyBytes` and
 * http-security-plugin's `requestSize.maxBodySize`. A method decorator only; a
 * class cannot carry it.
 *
 * Anyone who can reach the route can send a body of this size before sign-in
 * is checked, and middleware such as a CSRF check may read it. Set it no larger
 * than the route genuinely needs.
 *
 * @param bytes - The body limit in bytes
 * @returns A standard method decorator
 * @throws {TypeError} When `bytes` is not a number
 * @throws {RangeError} When `bytes` is not a safe integer of at least 1
 * @example
 * ```typescript
 * import { Body, Controller, MaxBodyBytes, Params, Post } from '@setu-ts/decorator-plugin';
 *
 * @Controller('/uploads')
 * class UploadController {
 *   @Post('/')
 *   @MaxBodyBytes(10 * 1024 * 1024)
 *   @Params(Body())
 *   create(body: unknown) {
 *     return this.uploads.store(body);
 *   }
 * }
 * ```
 * @since 0.15.0
 */
export function MaxBodyBytes(bytes: number): SetuMethodDecorator {
  // Checked at decoration time, exactly as the router checks the route's value:
  // a safe integer from 1, so a wrong limit never reaches registration.
  const maxBodyBytes = checks.required.number('maxBodyBytes', bytes, {
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    integer: true,
  });
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      meta.maxBodyBytes = maxBodyBytes;
    });
  });
}
