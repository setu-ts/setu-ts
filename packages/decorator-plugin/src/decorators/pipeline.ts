/**
 * Pipeline decorators — attach guards, interceptors, and error filters to
 * controllers and routes.
 *
 * Each accepts bare {@linkcode MiddlewareFunction}s or classes implementing
 * {@linkcode IMiddleware} (instantiated per invocation). Class-level
 * decorators apply to every route in the controller; method-level decorators
 * append after the class-level entries. The plugin composes a decorated
 * route's middleware in this order: guards; then `@Roles`/`@Permissions`
 * (when role enforcement is on); then `@RequirePolicy`; then
 * `@ScopedRoles`/`@ScopedPermissions`; then interceptors, `@UseMiddleware`
 * middleware and filters (class-level before method-level within each); then
 * validation (`@Body` schemas and the like, when schema enforcement is on);
 * then idempotency (`@Idempotent`); then the handler.
 *
 * @module
 */

import '../metadata/symbol-metadata.ts';

import { normalizeMiddleware } from '../internal.ts';
import { classOrMethodDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassOrMethodDecorator } from '../metadata/context-bridge.ts';
import type { MiddlewareLike } from '../internal.ts';

export type { MiddlewareLike } from '../internal.ts';

/**
 * Attaches guards to a controller or route. Guards run before the handler and
 * may short-circuit by responding without calling `next()`.
 *
 * @param middlewares - Guard functions or `IMiddleware` classes
 * @returns A class or method decorator
 * @since 0.1.0
 */
export function UseGuards(...middlewares: MiddlewareLike[]): SetuClassOrMethodDecorator {
  const normalized = middlewares.map(normalizeMiddleware);
  return classOrMethodDecorator(
    (store, target) => {
      store.mergeController(target, { guards: normalized });
    },
    (store, target, handler) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.guards.push(...normalized);
      });
    },
  );
}

/**
 * Attaches interceptors to a controller or route. Interceptors wrap the
 * handler invocation (pre- and post-processing via `next()`).
 *
 * @param middlewares - Interceptor functions or `IMiddleware` classes
 * @returns A class or method decorator
 * @since 0.1.0
 */
export function UseInterceptors(...middlewares: MiddlewareLike[]): SetuClassOrMethodDecorator {
  const normalized = middlewares.map(normalizeMiddleware);
  return classOrMethodDecorator(
    (store, target) => {
      store.mergeController(target, { interceptors: normalized });
    },
    (store, target, handler) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.interceptors.push(...normalized);
      });
    },
  );
}

/**
 * Attaches error filters to a controller or route. Filters run after guards,
 * authorization checks, interceptors and middleware, and before validation,
 * idempotency and the handler.
 *
 * @param middlewares - Filter functions or `IMiddleware` classes
 * @returns A class or method decorator
 * @since 0.1.0
 */
export function UseFilters(...middlewares: MiddlewareLike[]): SetuClassOrMethodDecorator {
  const normalized = middlewares.map(normalizeMiddleware);
  return classOrMethodDecorator(
    (store, target) => {
      store.mergeController(target, { filters: normalized });
    },
    (store, target, handler) => {
      store.mutateMethod(target, handler, (meta) => {
        meta.filters.push(...normalized);
      });
    },
  );
}
