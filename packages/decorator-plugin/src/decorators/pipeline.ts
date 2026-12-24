/**
 * Pipeline decorators — attach guards, interceptors, middleware, and error
 * filters to controllers and routes.
 *
 * Each accepts bare {@linkcode MiddlewareFunction}s, classes implementing
 * {@linkcode IMiddleware} (instantiated per invocation), or capability tokens
 * (resolved once per application at `onInit`, before the app serves).
 * Class-level decorators apply to every route in the controller; method-level
 * decorators append after the class-level entries. The plugin composes a
 * decorated route's middleware in this order: guards; then `@Roles`/`@Permissions`
 * (when role enforcement is on); then `@RequirePolicy`; then
 * `@ScopedRoles`/`@ScopedPermissions`; then interceptors, `@UseMiddleware`
 * middleware and filters (class-level before method-level within each); then
 * validation (`@Body` schemas and the like, when schema enforcement is on);
 * then idempotency (`@Idempotent`); then the `@UseMiddleware` entries declared
 * with `position: 'after-idempotency'` (class-level before method-level, and
 * on a route without `@Idempotent` at the same point — after validation);
 * then the handler.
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
 * @param middlewares - Guard functions, `IMiddleware` classes, or capability
 * tokens resolved once per application at `onInit`
 * @returns A class or method decorator
 * @throws {TypeError} If an entry is neither a function nor a string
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
 * @param middlewares - Interceptor functions, `IMiddleware` classes, or
 * capability tokens resolved once per application at `onInit`
 * @returns A class or method decorator
 * @throws {TypeError} If an entry is neither a function nor a string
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
 * @param middlewares - Filter functions, `IMiddleware` classes, or capability
 * tokens resolved once per application at `onInit`
 * @returns A class or method decorator
 * @throws {TypeError} If an entry is neither a function nor a string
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

/**
 * The trailing options object of {@linkcode UseMiddleware}. `position` is
 * required and its only accepted value is `'after-idempotency'` — there are
 * no other positions and no numeric order.
 *
 * @since 0.14.1
 */
export interface UseMiddlewareOptions {
  /**
   * Where the entries run: `'after-idempotency'` appends them after the
   * idempotency middleware and before the handler — on a route without
   * `@Idempotent`, at the same point (after the validation band). The default
   * position is the interceptor/middleware/filter band.
   */
  readonly position: 'after-idempotency';
}

/**
 * One argument of {@linkcode UseMiddleware}: a middleware entry, or the
 * optional trailing options object.
 */
type UseMiddlewareArg = MiddlewareLike | UseMiddlewareOptions;

/** Reports whether a value is a middleware entry: a function or a token string. */
function isMiddlewareEntry(value: unknown): value is MiddlewareLike {
  return typeof value === 'function' || typeof value === 'string';
}

/** Reports whether a value is the trailing options object: an object with an own `position` key. */
function isUseMiddlewareOptions(value: unknown): value is UseMiddlewareOptions {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'position');
}

/** Validates one entry and returns it narrowed to {@linkcode MiddlewareLike}. */
function toMiddlewareEntry(arg: UseMiddlewareArg | undefined): MiddlewareLike {
  if (!isMiddlewareEntry(arg)) {
    throw new TypeError(
      'Middleware must be a function, a class implementing IMiddleware, or a capability token.',
    );
  }
  return arg;
}

/**
 * Splits {@linkcode UseMiddleware}'s arguments into the entries and the
 * optional trailing options object. The last argument is the options object
 * when it is a non-null, non-function object carrying an own `position` key;
 * every other last argument is an entry.
 *
 * @param args - The decorator factory's arguments
 * @returns The entries and whether the after-idempotency position was asked for
 * @throws {TypeError} When an entry is neither a function nor a string, or the
 * options object is not exactly `{ position: 'after-idempotency' }`
 */
function splitUseMiddlewareArgs(args: readonly (UseMiddlewareArg | undefined)[]): {
  readonly entries: MiddlewareLike[];
  readonly afterIdempotency: boolean;
} {
  const last = args[args.length - 1];
  if (isUseMiddlewareOptions(last)) {
    const keys = Object.keys(last);
    if (keys.length !== 1 || keys[0] !== 'position') {
      throw new TypeError(
        "@UseMiddleware accepts an options object with exactly one key, 'position', set to " +
          `'after-idempotency'; got ${keys.length === 0 ? '{}' : `{ ${keys.join(', ')} }`}.`,
      );
    }
    if (last.position !== 'after-idempotency') {
      throw new TypeError(
        `@UseMiddleware position must be 'after-idempotency' — the only position; got ` +
          `${JSON.stringify(last.position) ?? String(last.position)}.`,
      );
    }
    return { entries: args.slice(0, -1).map(toMiddlewareEntry), afterIdempotency: true };
  }
  return { entries: args.map(toMiddlewareEntry), afterIdempotency: false };
}

/**
 * Attaches middleware to a controller or route, in the band between
 * interceptors and filters. An optional LAST argument
 * `{ position: 'after-idempotency' }` appends those entries after the
 * idempotency middleware and before the handler instead — on a route without
 * `@Idempotent`, at the same point (after the validation band). Class-level
 * entries come before method-level ones within a band.
 *
 * @param middlewares - Middleware functions, `IMiddleware` classes, capability
 * tokens resolved once per application at `onInit`, and optionally the
 * trailing {@linkcode UseMiddlewareOptions} object
 * @returns A class or method decorator
 * @throws {TypeError} If an entry is neither a function nor a string, or the
 * options object is not `{ position: 'after-idempotency' }`
 * @example
 * ```typescript
 * @Controller('/tools')
 * class ToolController {
 *   @Post('/:name/run')
 *   @UseMiddleware(quotaMiddleware, { position: 'after-idempotency' })
 *   run() {
 *     return { ok: true };
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function UseMiddleware(
  ...middlewares: [...MiddlewareLike[], UseMiddlewareOptions]
): SetuClassOrMethodDecorator;
/**
 * Attaches middleware to a controller or route, in the band between
 * interceptors and filters, with no position option.
 *
 * @param middlewares - Middleware functions, `IMiddleware` classes, or
 * capability tokens resolved once per application at `onInit`
 * @returns A class or method decorator
 * @throws {TypeError} If an entry is neither a function nor a string
 * @since 0.14.1
 */
export function UseMiddleware(...middlewares: MiddlewareLike[]): SetuClassOrMethodDecorator;
export function UseMiddleware(
  ...middlewares: readonly (MiddlewareLike | UseMiddlewareOptions)[]
): SetuClassOrMethodDecorator {
  const { entries, afterIdempotency } = splitUseMiddlewareArgs(middlewares);
  const normalized = entries.map(normalizeMiddleware);
  return classOrMethodDecorator(
    (store, target) => {
      store.mergeController(
        target,
        afterIdempotency ? { middlewareAfterIdempotency: normalized } : { middleware: normalized },
      );
    },
    (store, target, handler) => {
      store.mutateMethod(target, handler, (meta) => {
        if (afterIdempotency) {
          meta.middlewareAfterIdempotency.push(...normalized);
        } else {
          meta.middleware.push(...normalized);
        }
      });
    },
  );
}
