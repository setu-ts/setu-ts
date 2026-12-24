/**
 * Internal helpers shared across the decorator modules and the plugin.
 *
 * Not exported from the package barrel — these are implementation details.
 *
 * @module
 */
import type {
  CapabilityToken,
  Constructor,
  HandlerResult,
  IMiddleware,
  MiddlewareFunction,
} from '@setu-ts/common';

import { CLASS_POSITION_KEY } from './metadata/context-bridge.ts';

/**
 * A middleware value accepted by pipeline decorators: a bare
 * {@linkcode MiddlewareFunction}, a class implementing {@linkcode IMiddleware},
 * or a capability token resolved once per application at `onInit`.
 *
 * A capability token is a plain string at run time — the brands `createCapabilityToken`
 * and `serviceToken` carry exist only in the type system — so a string entry is
 * unambiguously a token and a function entry is middleware.
 *
 * @since 0.1.0
 */
export type MiddlewareLike = MiddlewareFunction | (new () => IMiddleware) | CapabilityToken;

/**
 * What the metadata store holds for one pipeline slot after
 * {@linkcode normalizeMiddleware}: a {@linkcode MiddlewareFunction} (a bare
 * middleware, or a class wrapped so a fresh instance is constructed per
 * invocation) or a capability token string the plugin resolves at `onInit`.
 *
 * Internal: not exported from the package barrel.
 *
 * @since 0.14.1
 */
export type MiddlewareEntry = MiddlewareFunction | CapabilityToken;

/**
 * Normalizes a {@linkcode MiddlewareLike} into its stored
 * {@linkcode MiddlewareEntry} form. A class implementing `IMiddleware` is
 * wrapped so a fresh instance is constructed per invocation and its `handle`
 * method is called; a capability token passes through unchanged for the
 * plugin to resolve once per application at `onInit`.
 *
 * @param mw - The middleware function, class or capability token
 * @returns A middleware function, or the token when `mw` is one
 * @throws {TypeError} If `mw` is neither a function nor a string
 * @since 0.1.0
 */
export function normalizeMiddleware(mw: MiddlewareLike): MiddlewareEntry {
  if (typeof mw === 'string') {
    return mw;
  }
  if (typeof mw !== 'function') {
    throw new TypeError(
      'Middleware must be a function, a class implementing IMiddleware, or a capability token.',
    );
  }
  const proto = (mw as { prototype?: unknown }).prototype;
  if (
    proto !== null &&
    typeof proto === 'object' &&
    typeof (proto as { handle?: unknown }).handle === 'function'
  ) {
    const Ctor = mw as new () => IMiddleware;
    return (ctx, next): void | HandlerResult | Promise<void | HandlerResult> => {
      const instance = new Ctor();
      return instance.handle(ctx, next);
    };
  }
  return mw as MiddlewareFunction;
}

/**
 * Joins path segments into a single normalized path with exactly one leading
 * slash and no duplicate or trailing slashes. Empty segments are dropped.
 *
 * @param parts - Path segments (version, base path, route path, …)
 * @returns The normalized joined path
 * @since 0.1.0
 */
export function joinPaths(...parts: readonly string[]): string {
  const segments: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === '') {
      continue;
    }
    for (const seg of trimmed.split('/')) {
      if (seg !== '') {
        segments.push(seg);
      }
    }
  }
  return '/' + segments.join('/');
}

/**
 * Type guard for the opaque {@linkcode HandlerResult} brand returned by
 * `IResponse` terminal methods. A controller method that builds its own
 * response returns such a value.
 *
 * @param value - The value to test
 * @returns `true` if the value is a `HandlerResult`
 * @since 0.1.0
 */
export function isHandlerResult(value: unknown): value is HandlerResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __handlerResult?: unknown }).__handlerResult === true
  );
}

/**
 * Returns a class's name, or `'anonymous'` when unavailable (e.g. a class
 * created without a binding). Used to derive a default service token.
 *
 * @param target - The class constructor
 * @returns The class name, or `'anonymous'`
 * @since 0.1.0
 */
export function className(target: Constructor): string {
  return (target as unknown as { name?: string }).name ?? 'anonymous';
}

/**
 * Labels a decorated member for a message: `Class.method`, or
 * `Class (class position)` for the class-position record, whose reserved key
 * ({@linkcode CLASS_POSITION_KEY}) carries a NUL byte that must never reach a
 * message.
 *
 * @param target - The class the member is declared on
 * @param name - The member name, as the metadata store keys it
 * @returns The label
 */
export function memberLabel(target: Constructor, name: string): string {
  return name === CLASS_POSITION_KEY
    ? `${className(target)} (class position)`
    : `${className(target)}.${name}`;
}
