/**
 * React Router context keys the plugin populates on every SSR request.
 *
 * A key is a plain object used purely by identity — structurally identical to
 * React Router's `RouterContext<T>` (`{ defaultValue?: T }`), so these keys are
 * accepted by a real `RouterContextProvider` without this module importing
 * `react-router` at all. App code reads them with `context.get(servicesContext)`
 * inside a loader, action, or middleware.
 *
 * @module
 * @since 0.2.0
 */

import type { IPrincipal, IServiceRegistry } from '@setu-ts/common';
import type { RouterContextKey } from '../interfaces/index.ts';

/**
 * Key holding the kernel {@linkcode IServiceRegistry} for the current request.
 *
 * Always set by the plugin, so `context.get(servicesContext)` never returns the
 * `null` default on a request served through the SSR catch-all. The `| null` in
 * the type exists only because the key needs a default at all — React Router's
 * `get()` throws for an unset key that has none.
 *
 * Superseded by `getService` for a module's request-bound service
 * (since 0.12.0): the registry holds such a service as its `requestService`
 * wrapper, so `services.get(TOKEN)` returns the wrapper, not the service. Only
 * `getService` (or `resolveRequestService` in kernel code) builds the
 * request's instance. Reading a plain registered service, as below, still works.
 *
 * @example
 * ```typescript
 * import { servicesContext } from '@setu-ts/react-router-plugin';
 * import { CAPABILITIES, type ILogger } from '@setu-ts/common';
 *
 * export async function loader({ context }: Route.LoaderArgs) {
 *   const services = context.get(servicesContext);
 *   services?.get<ILogger>(CAPABILITIES.LOGGER).info('ssr loader');
 *   return { ok: true };
 * }
 * ```
 * @since 0.2.0
 */
export const servicesContext: RouterContextKey<IServiceRegistry | null> = {
  defaultValue: null,
};

/**
 * Key holding the authenticated principal, or `null` on an anonymous request.
 *
 * The `null` default means `context.get(userContext)` resolves to `null` rather
 * than throwing when no principal is attached — React Router's `get()` throws
 * `No value found for context` for an unset key that has no default.
 *
 * @since 0.2.0
 */
export const userContext: RouterContextKey<IPrincipal | null> = {
  defaultValue: null,
};

/**
 * Key holding the request's Content-Security-Policy nonce, or `null` when no
 * nonce is configured. Set by the plugin on every SSR request when
 * `http-security-plugin` publishes one; reading the key calls `cspNonceOf(ctx)`.
 *
 * Pass it to `renderToReadableStream({ nonce })` and `<ServerRouter nonce>` in
 * `entry.server.tsx`; React Router then gives it to `<Scripts>`, `<Links>` and
 * `<ScrollRestoration>`. Reading the key marks the response
 * `Cache-Control: private, no-store`, so a page carrying the nonce is never
 * shared; the generated server entry reads it for every rendered page. A
 * resource route or `.data` request that never reads it keeps its own
 * `Cache-Control`.
 * A first read after React Router has returned its response gets `null` unless the nonce was already read for that request: its
 * headers are fixed by then, so it could no longer be marked.
 *
 * @example
 * ```typescript
 * import { cspNonceContext } from '@setu-ts/react-router-plugin';
 *
 * export default async function handleRequest(request, status, headers, routerContext, loadContext) {
 *   const nonce = loadContext.get(cspNonceContext) ?? undefined;
 *   const nonceProps = nonce === undefined ? {} : { nonce };
 *   const stream = await renderToReadableStream(
 *     <ServerRouter context={routerContext} url={request.url} {...nonceProps} />,
 *     nonceProps,
 *   );
 *   // …
 * }
 * ```
 * @since 0.14.0
 */
export const cspNonceContext: RouterContextKey<string | null> = {
  defaultValue: null,
};

/**
 * Context keys created by name, memoised so the same name always yields the
 * same object.
 *
 * A key is matched by identity, which breaks the moment two copies of the
 * declaring module exist — and in a React Router application that is the normal
 * case, not an edge case: the server build is produced by Vite, which INLINES
 * application modules, while the application's own configuration file is loaded
 * from source by the runtime. Both then hold a `{ defaultValue }` object that
 * looks identical and matches nothing.
 */
const namedKeys = new Map<string, RouterContextKey<unknown>>();

/**
 * Returns the context key for a name, creating it on first use.
 *
 * Use this instead of writing `{ defaultValue: … }` by hand whenever a key is
 * SET in one module and READ in another that a bundler may duplicate — which,
 * in a framework-mode application, is every key an application declares for
 * itself. Both sides resolve the name through this module, so they receive the
 * identical object however many times their own modules are copied.
 *
 * That only holds while this package is a single module instance. In a
 * scaffolded project it is: the server build treats `@setu-ts/*` as
 * external, so the bundle imports this module at runtime rather than inlining
 * a second copy of it.
 *
 * @example An application-declared key, set in `setu.config.ts` and read in a loader
 * ```typescript
 * import { contextKeyFor } from '@setu-ts/react-router-plugin';
 * import type { ISession } from '@setu-ts/common';
 *
 * export const sessionContext = contextKeyFor<ISession | null>('session', null);
 * ```
 * @typeParam T - The value the key carries
 * @param name - A stable, application-wide unique name for the key
 * @param defaultValue - Returned by `context.get()` before anything sets the
 * key. Required, because React Router throws for an unset key that has none.
 * @returns The key for that name — the same object on every call
 * @since 0.2.0
 */
export function contextKeyFor<T>(name: string, defaultValue: T): RouterContextKey<T> {
  const existing = namedKeys.get(name);
  if (existing !== undefined) {
    // First call wins: a later different default would silently change what
    // every earlier holder of this key reads before it is set.
    return existing as RouterContextKey<T>;
  }

  const key: RouterContextKey<T> = { defaultValue };
  namedKeys.set(name, key as RouterContextKey<unknown>);
  return key;
}
