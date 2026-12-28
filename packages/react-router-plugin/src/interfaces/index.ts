/**
 * React Router plugin configuration options and type definitions.
 *
 * @module
 * @since 0.1.0
 */

import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';
export type { IRequestContext } from '@setu-ts/common';

/**
 * React Router request handler — the callable returned by
 * `createRequestHandler(build, mode)`.
 *
 * @since 0.1.0
 */
export type SsrRequestHandler = (request: Request, loadContext: unknown) => Promise<Response>;

/**
 * A React Router context key, used by identity as the argument to
 * {@linkcode RouterLoadContext.get} / {@linkcode RouterLoadContext.set}.
 *
 * Structurally identical to React Router's `RouterContext<T>`, so a key created
 * by this package and a key created by `createContext<T>()` from `react-router`
 * are interchangeable. `defaultValue` is returned by `get()` when no value has
 * been set; a key without one makes `get()` throw for an unset key.
 *
 * @since 0.2.0
 */
export interface RouterContextKey<T> {
  /** Value returned by `get()` when the key has not been set. */
  readonly defaultValue?: T;
}

/**
 * The per-request context object React Router passes to loaders, actions, and
 * middleware as `context`.
 *
 * React Router 8 requires this to be a real `RouterContextProvider` instance —
 * it performs a nominal `instanceof` check in `createRequestHandler` and again
 * in the static handler whenever route middleware is used. A structurally
 * equivalent object is therefore NOT sufficient, which is why the instance is
 * always constructed by {@linkcode SsrRuntime.createLoadContext}, sourced from
 * the same `react-router` module the request handler came from.
 *
 * @since 0.2.0
 */
export interface RouterLoadContext {
  /**
   * Reads a key, falling back to the key's `defaultValue`.
   *
   * @param key - The context key
   * @returns The stored value, or the key's `defaultValue`
   * @throws {Error} When the key is unset and carries no `defaultValue`
   */
  get<T>(key: RouterContextKey<T>): T;
  /**
   * Writes a key, overwriting any previous value.
   *
   * @param key - The context key
   * @param value - The value to store
   */
  set<T>(key: RouterContextKey<T>, value: T): void;
}

/**
 * Everything the plugin needs from a loaded React Router module: the request
 * handler, plus a factory for the `RouterContextProvider` that handler will
 * accept.
 *
 * Both are resolved from ONE `react-router` module object so the provider can
 * never be an instance of a different copy of the class than the one the
 * handler's `instanceof` check tests against.
 *
 * @since 0.2.0
 */
export interface SsrRuntime {
  /** The callable returned by `createRequestHandler(build, mode)`. */
  readonly handler: SsrRequestHandler;
  /** Constructs a fresh, empty per-request context provider. */
  readonly createLoadContext: () => RouterLoadContext;
  /**
   * Build and matcher from the handler's React Router module.
   * @since 0.13.0
   */
  readonly pageRoutes?: PageRouteSource;
}

/**
 * Middleware for a React Router route id, including its descendants.
 * @since 0.13.0
 */
export type PagePolicy = {
  /** Runs in order through the kernel's route middleware chain. */
  readonly middleware: readonly MiddlewareFunction[];
  /** 'action' covers POST, PUT, PATCH and DELETE; 'all' (the default) covers every request. */
  readonly on?: 'action' | 'all';
  /**
   * The action intents this policy guards. When set, the policy runs only on
   * action requests whose body names one of these intents — fail safe on a
   * missing, garbled, or unreadable field, and on a `Content-Type` that lists
   * several media types — and `on` must be `'action'` or
   * unset. An `on: 'all'` policy with an `intent` list, or an empty `intent`
   * list, refuses registration.
   *
   * The intent is read from the body's `intent` field alone, so the action must
   * branch on that same field: an action that branches on a field with another
   * name is not guarded, because a request can carry a harmless `intent` beside
   * any value in the other field.
   * @since 0.14.0
   */
  readonly intent?: string | readonly string[];
};

/**
 * The build and public matcher used by the SSR handler.
 * @since 0.13.0
 */
export type PageRouteSource = {
  /**
   * Returns the current unwrapped server build, including development rebuilds. Called once at a
   * production start, and in development too with `pagePolicies`; then per matched request.
   */
  readonly build: () => unknown | Promise<unknown>;
  /**
   * React Router's public matcher from the handler's module. Method syntax uses
   * a bivariant parameter check to accept React Router's mutable route array.
   */
  matchRoutes(
    routes: readonly unknown[],
    location: string,
    basename?: string,
  ): readonly { readonly route: { readonly id?: string } }[] | null;
};

/**
 * Hook for adding application values to the per-request React Router context.
 *
 * Called AFTER the plugin has set {@linkcode servicesContext} and
 * {@linkcode userContext}, so it augments the defaults rather than replacing
 * them. It receives the provider and mutates it; it does not return one,
 * because only the plugin can construct an instance of the correct class.
 *
 * @since 0.2.0
 */
export type PopulateLoadContext = (
  ctx: IRequestContext,
  context: RouterLoadContext,
) => void | Promise<void>;

/**
 * Policy for files served from the client-build root (`publicFiles`).
 *
 * @since 0.14.1
 */
export interface ReactRouterPublicFilesOptions {
  /**
   * `Cache-Control` for a public file: a fixed value, or a callback given the
   * request path (`/models/ocr-v3.onnx`). A long `max-age` suits files whose
   * names change with their content. Default `public, max-age=0,
   * must-revalidate`.
   */
  readonly cacheControl?: string | ((requestPath: string) => string | Promise<string>);
}

/**
 * The options shared by both arms of {@linkcode ReactRouterPluginOptions}.
 *
 * @since 0.10.0
 */
export interface ReactRouterCommonOptions {
  /**
   * Kernel middleware keyed by React Router route id. Unknown ids, empty
   * middleware arrays, invalid on values, an `on: 'all'` policy carrying an
   * `intent` list, and an empty `intent` list refuse registration. Omitted or
   * empty installs no selector; a custom loader must supply pageRoutes when
   * policies are set.
   * @since 0.13.0
   */
  readonly pagePolicies?: Readonly<Record<string, PagePolicy>>;
  /**
   * Injectable seam for lazy loading the RR runtime. When omitted, the default
   * loads the server build (by path or module) + `await import('react-router')`.
   *
   * Also the supported hook for a development server: return a handler built
   * over a build thunk (`createRequestHandler(() => vite.ssrLoadModule(...))`)
   * to pick up rebuilds without restarting the process.
   *
   * The first argument is the app's `serverBuildPath`, or the placeholder
   * `'<serverBuild>'` when the build was supplied as a module. On the module
   * arm the third argument carries that module as `serverBuild`; on the path
   * arm it is `undefined`.
   *
   * @since 0.2.0 Returns an {@linkcode SsrRuntime} rather than a bare handler,
   * so the context-provider constructor is sourced from the same `react-router`
   * module as the handler.
   */
  readonly loadRequestHandler?: (
    serverBuildPath: string,
    mode: string,
    options?: { readonly serverBuild?: unknown },
  ) => Promise<SsrRuntime>;

  /**
   * Filesystem root of the built client bundle. Omit to disable static-asset
   * serving (no asset route registered).
   * @since 0.1.0
   */
  readonly assetsDir?: string;

  /**
   * URL prefix for the static-asset route. A trailing slash is added when omitted. Default `/assets/`.
   * @since 0.1.0
   */
  readonly assetUrlPrefix?: string;

  /**
   * Also serves files from the client-build ROOT — where Vite copies `public/`
   * (`robots.txt`, `favicon.ico`, …) — in addition to
   * {@linkcode ReactRouterCommonOptions.assetUrlPrefix}. Each file answers
   * with `ETag`/`Last-Modified` and 304, a single `Range`, a `.br`/`.gz`
   * sidecar beside it when the client accepts one, and a stream above 1 MiB.
   * `Cache-Control` defaults to `public, max-age=0, must-revalidate`: root
   * files are not content-hashed, so they are revalidated (a 304) rather than
   * cached immutably. Pass {@linkcode ReactRouterPublicFilesOptions} to set it.
   * A request matching neither the root nor the prefix still falls through to
   * the SSR catch-all.
   *
   * Default `true`. `false` preserves prefix-only serving exactly as before.
   *
   * @since 0.2.0
   */
  readonly publicFiles?: boolean | ReactRouterPublicFilesOptions;

  /**
   * Serve files whose path has a segment starting with a dot, from both
   * {@linkcode ReactRouterCommonOptions.assetUrlPrefix} and the client-build
   * root. Default `false`: such a path answers as if the file were missing. A
   * `.well-known` folder at the top of the served folder does not count.
   *
   * @since 0.15.0
   */
  readonly dotfiles?: boolean;

  /**
   * Mount prefix for the SSR catch-all route. Default `/`.
   * MUST match the app's `react-router.config.ts` `basename` for flat/nested
   * routes to resolve.
   * @since 0.1.0
   */
  readonly basename?: string;

  /**
   * Adds application values to the per-request React Router context, on top of
   * the {@linkcode servicesContext} and {@linkcode userContext} keys the plugin
   * always sets.
   *
   * Replaces the removed `getLoadContext` option: React Router 8 requires a
   * real `RouterContextProvider` instance, which an app-supplied function
   * cannot safely construct, so the callback now mutates the provider the
   * plugin built instead of returning a plain object.
   *
   * @since 0.2.0
   */
  readonly populateLoadContext?: PopulateLoadContext;

  /**
   * Mode passed to `createRequestHandler(build, mode)`.
   * @since 0.1.0
   */
  readonly mode?: 'production' | 'development';
}

/**
 * The path arm: the server build is loaded by `await import(serverBuildPath)`.
 *
 * @since 0.10.0
 */
export interface ReactRouterPathOptions extends ReactRouterCommonOptions {
  /**
   * Path to the React Router Vite server build (default export = `ServerBuild`).
   *
   * Must be **absolute** — an absolute filesystem path or a `file:` URL. The
   * default loader performs `await import(serverBuildPath)`, and a relative
   * specifier there resolves against this plugin's own module rather than
   * against the consuming application, so it can never find the build. From an
   * application module, derive one with
   * `new URL('./build/server/index.js', import.meta.url).href`.
   *
   * Correct for the socket targets. On Cloudflare Workers a bundled module
   * cannot resolve `new URL(…, import.meta.url)` against the application, so
   * the build arrives as a module instead — supply
   * {@linkcode ReactRouterModuleOptions.serverBuild}.
   *
   * In the npm build, a relative specifier is also passed through TypeScript's
   * `rewriteRelativeImportExtensions` helper, which turns a trailing
   * `.ts`/`.tsx`/`.mts`/`.cts` into its `.js` counterpart before the import.
   * An absolute path or `file:` URL is passed through unchanged.
   *
   * @since 0.1.0
   */
  readonly serverBuildPath: string;

  /**
   * The exclusivity marker (M113d §3.10): supplying `serverBuild` alongside
   * `serverBuildPath` is a compile error, because `never` accepts nothing.
   */
  readonly serverBuild?: never;
}

/**
 * The module arm: the compiled server build is supplied as a module namespace,
 * so no path import happens at all. This is the form a bundled Cloudflare
 * Worker uses — the generated entry statically imports
 * `../build/server/index.js` and passes it here (M113d §3.10).
 *
 * @since 0.10.0
 */
export interface ReactRouterModuleOptions extends ReactRouterCommonOptions {
  /**
   * The namespace of the app's compiled server build (default export =
   * `ServerBuild`). Mutually exclusive with
   * {@linkcode ReactRouterPathOptions.serverBuildPath} at the type level:
   * supplying neither or both is a compile error.
   *
   * @since 0.10.0
   */
  readonly serverBuild: unknown;

  /**
   * The exclusivity marker (M113d §3.10): supplying `serverBuildPath`
   * alongside `serverBuild` is a compile error, because `never` accepts
   * nothing.
   */
  readonly serverBuildPath?: never;
}

/**
 * The plugin's options: exactly one of `serverBuildPath` (path arm) and
 * `serverBuild` (module arm).
 *
 * A union `type`, not an `interface`: an application that `extends` it or
 * merges a declaration into it stops compiling (breaking for implementors,
 * shipped in minor 0.10.0). A caller passing `serverBuildPath` is unaffected.
 *
 * @since 0.1.0
 */
export type ReactRouterPluginOptions = ReactRouterPathOptions | ReactRouterModuleOptions;
