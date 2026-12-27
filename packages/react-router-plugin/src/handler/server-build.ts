/**
 * Lazy import seam for the React Router server build and request handler.
 *
 * @module
 * @since 0.1.0
 */

import type {
  PageRouteSource,
  RouterLoadContext,
  SsrRequestHandler,
  SsrRuntime,
} from '../interfaces/index.ts';

/**
 * Constructor shape of React Router's `RouterContextProvider` class.
 *
 * @since 0.2.0
 */
type RouterContextProviderConstructor = new () => RouterLoadContext;

/**
 * Builds the per-request context factory from React Router's
 * `RouterContextProvider` class.
 *
 * React Router 8 checks `initialContext instanceof RouterContextProvider` and
 * answers a 500 `Unexpected Server Error` when it fails, so the class itself —
 * not a structural stand-in — has to reach the handler.
 *
 * Extracted as a pure function so the branch is unit-testable without importing
 * `react-router`.
 *
 * @param rr - The loaded `react-router` module namespace
 * @returns A factory constructing a fresh, empty provider per request
 * @throws {Error} When the module exposes no `RouterContextProvider` export
 * @since 0.2.0
 */
export function createLoadContextFactory(rr: Record<string, unknown>): () => RouterLoadContext {
  const Provider = rr.RouterContextProvider as RouterContextProviderConstructor | undefined;

  if (typeof Provider !== 'function') {
    throw new Error(
      `The loaded 'react-router' module exposes no 'RouterContextProvider' export. ` +
        `React Router 8 is required — 'createRequestHandler' rejects any ` +
        `context that is not an instance of that class.`,
    );
  }

  return () => new Provider();
}

/**
 * Names a rejected `loadRequestHandler` result for the error message.
 *
 * @param value - The value the seam resolved to
 * @returns A short human description
 * @since 0.2.0
 */
function describeSeamResult(value: unknown): string {
  if (typeof value === 'function') {
    return 'a bare request handler function (the pre-0.2.0 shape)';
  }
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    return `an object with keys [${keys.join(', ')}]`;
  }
  return `a ${typeof value}`;
}

/**
 * Validates that an injected `loadRequestHandler` resolved to a usable
 * {@linkcode SsrRuntime}, and narrows it.
 *
 * Without this check a seam returning the pre-0.2.0 bare handler registers
 * cleanly, reports a healthy indicator, and then fails EVERY request with an
 * opaque 500 when the missing `createLoadContext` is invoked per request —
 * the same silent-500 class of defect this contract exists to remove. Failing
 * during `register()` turns that into one actionable startup error.
 *
 * @param value - Whatever the seam resolved to
 * @returns The value narrowed to an `SsrRuntime`
 * @throws {Error} When `handler` or `createLoadContext` is not a function
 * @since 0.2.0
 */
export function assertSsrRuntime(value: unknown): SsrRuntime {
  const candidate = value as Partial<SsrRuntime> | null | undefined;

  if (
    typeof candidate?.handler !== 'function' ||
    typeof candidate?.createLoadContext !== 'function'
  ) {
    throw new Error(
      `'loadRequestHandler' must resolve to { handler, createLoadContext }, but got ` +
        `${describeSeamResult(value)}. React Router 8 requires a real 'RouterContextProvider' ` +
        `instance for every request, so the seam must return a 'createLoadContext' factory ` +
        `alongside the handler — sourced from the same 'react-router' module the handler came ` +
        `from. See docs/react-router-dev.md for a worked development-mode seam.`,
    );
  }

  return candidate as SsrRuntime;
}

/**
 * Pure function that assembles an RR request handler from a pre-loaded build
 * and the `createRequestHandler` factory.
 *
 * Extracted so it can be unit-tested without any I/O or network imports.
 *
 * @param build - The RR `ServerBuild` (default export of the app's server build)
 * @param createRequestHandler - The factory from `react-router`
 * @param mode - `'production'` or `'development'`
 * @returns A callable `SsrRequestHandler`
 * @since 0.1.0
 */
export function assembleHandler(
  build: unknown,
  createRequestHandler: (build: unknown, mode: string) => unknown,
  mode: string,
): SsrRequestHandler {
  return createRequestHandler(build, mode) as SsrRequestHandler;
}

/** A server build this plugin cannot serve, which stops the start, unlike one that cannot load. */
export class UnsupportedServerBuildError extends Error {
  override readonly name: string = 'UnsupportedServerBuildError';
}

/**
 * Returns `build` when it has the parts React Router reads from a server build,
 * so a wrong file stops the start instead of failing every request.
 *
 * @param build - The unwrapped React Router `ServerBuild`
 * @param source - What supplied the build, for the message
 * @throws {UnsupportedServerBuildError} Naming the parts that are missing, or when the build lists
 *   prerendered paths
 * @since 0.15.0
 */
export function assertServerBuild(build: unknown, source: string): object {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const parts = isObject(build) ? build : {};
  const missing = [
    ...(isObject(parts.routes) ? [] : ['routes']),
    ...(isObject(parts.entry) && isObject(parts.entry.module) ? [] : ['entry.module']),
    ...(isObject(parts.assets) ? [] : ['assets']),
  ];
  if (missing.length === 0) {
    refusePrerenderedBuild(parts);
    return parts;
  }
  throw new UnsupportedServerBuildError(
    `${source} is not a React Router server build: it has no ${missing.join(', ')}. ` +
      `Use the server file of the build, such as 'build/server/index.js'.`,
  );
}

/**
 * Refuses a server build made with React Router's `prerender` option, whose
 * pages this plugin renders per request instead.
 *
 * @param build - The unwrapped React Router `ServerBuild`
 * @throws {UnsupportedServerBuildError} When the build lists prerendered paths
 * @since 0.15.0
 */
export function refusePrerenderedBuild(build: unknown): void {
  const { prerender: paths, ssr } = (build ?? {}) as {
    readonly prerender?: unknown;
    readonly ssr?: unknown;
  };
  if (!Array.isArray(paths) || paths.length === 0) return;
  const named = paths.slice(0, 5).map((path) => JSON.stringify(path));
  if (paths.length > named.length) named.push(`and ${paths.length - named.length} more`);
  throw new UnsupportedServerBuildError(
    `The React Router build uses 'prerender' (${named.join(', ')}), which ReactRouterPlugin does ` +
      `not support. Remove 'prerender' ${ssr === false ? "and 'ssr: false' " : ''}from ` +
      `react-router.config.ts and build again: every page ` +
      `is then rendered per request.`,
  );
}

/**
 * Default implementation of `loadRequestHandler`.
 *
 * Lazily imports the app-provided server build (`import(serverBuildPath)`) and
 * the core `react-router` package (`import(react-router)`), unwraps
 * the `ServerBuild` (default export), then returns the request handler, its
 * context-provider factory, and the build and matcher used for page policies.
 *
 * Both the handler and the context-provider factory come from the SAME module
 * object, so the provider instance can never be tested against a different copy
 * of the `RouterContextProvider` class than the one it was constructed from.
 *
 * @param serverBuildPath - Path to the RR Vite server build (app-provided)
 * @param mode - `'production'` or `'development'`
 * @param options - Optional override for the react-router import seam
 * @returns A promise resolving to the handler, context factory, and page route source
 * @throws {Error} When either import fails, or the module lacks `createRequestHandler`,
 *   `matchRoutes`, or `RouterContextProvider`, naming the missing specifier or export, or when
 *   the build was made with React Router's `prerender` option (a build given as a function is
 *   checked when it is called)
 * @since 0.1.0
 */
export async function loadRequestHandler(
  serverBuildPath: string,
  mode: string,
  options?: {
    rrImportHook?: () => Promise<Record<string, unknown>>;
    /**
     * The app's compiled server build, supplied as a module (M113d §3.10).
     * When present the path import is skipped entirely — the form a bundled
     * Cloudflare Worker uses, where no path can be resolved at runtime.
     */
    serverBuild?: unknown;
  },
): Promise<SsrRuntime> {
  let buildMod: unknown;
  if (options?.serverBuild !== undefined) {
    buildMod = options.serverBuild;
  } else {
    try {
      // Vite ESM build: { default: ServerBuild, routes: {}, ... }
      buildMod = await import(
        /* @vite-ignore */
        /* computed-specifier: the application's own compiled server build path */
        serverBuildPath
      );
    } catch (err) {
      throw new Error(
        `Failed to load React Router server build from "${serverBuildPath}". ` +
          `Ensure the path is correct and the file exports a ServerBuild as default. ` +
          `If the app has not been built, run its \`build\` task first. ` +
          `Cause: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  // Unwrap the default export (ESM `default` or CJS spread).
  const build = (buildMod as Record<string, unknown>)?.default ?? buildMod;
  const source =
    options?.serverBuild !== undefined ? `'serverBuild'` : `The module "${serverBuildPath}"`;
  // React Router also takes a function that returns the build; its result is
  // checked when it is called.
  const checked =
    typeof build === 'function'
      ? async () => assertServerBuild(await build(), source)
      : assertServerBuild(build, source);

  let rr: Record<string, unknown>;
  try {
    rr = options?.rrImportHook ? await options.rrImportHook() : await import('react-router');
  } catch (err) {
    throw new Error(
      `Failed to import 'react-router'. Ensure it is available in the ` +
        `runtime/module resolution. Cause: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (typeof rr.createRequestHandler !== 'function') {
    throw new Error(
      `The loaded 'react-router' module exposes no 'createRequestHandler' export. ` +
        `Ensure the resolved package is React Router 8.`,
    );
  }

  const createRequestHandler = rr.createRequestHandler as (build: unknown, mode: string) => unknown;

  if (typeof rr.matchRoutes !== 'function') {
    throw new Error(
      `The loaded 'react-router' module exposes no 'matchRoutes' export. ` +
        `Ensure the resolved package is React Router 8.`,
    );
  }

  return {
    handler: assembleHandler(checked, createRequestHandler, mode),
    createLoadContext: createLoadContextFactory(rr),
    pageRoutes: {
      build: () => (typeof checked === 'function' ? checked() : checked),
      matchRoutes: rr.matchRoutes as PageRouteSource['matchRoutes'],
    },
  };
}
