/**
 * Static asset handlers — serve built client assets over IFileSystem.
 *
 * Serves through `@setu-ts/common`'s `sendStaticFile`, the same responder
 * `static-plugin` uses, so validators, 304, ranges, precompressed sidecars and
 * streaming have one implementation.
 *
 * Two handlers share one containment resolver:
 *
 * - {@linkcode createStaticAssetHandler} serves content-hashed build assets
 *   under `assetUrlPrefix` with `immutable` caching.
 * - {@linkcode createPublicFileHandler} (M70n X5-5) serves files from the
 *   client-build ROOT — where Vite copies `public/`, outside any URL prefix —
 *   with `must-revalidate` caching, because those files (`robots.txt`,
 *   `favicon.ico`) are not content-hashed and an `immutable` year would be
 *   unrecoverable from the browser's side.
 *
 * @module
 * @since 0.1.0
 */

import { callbackAnswers, optionChecks } from '@setu-ts/common/checks';
import type {
  HandlerResult,
  IFileSystem,
  ILogger,
  IRequestContext,
  RouteHandler,
  StatResult,
} from '@setu-ts/common';
import {
  createStaticFileRoute,
  isHiddenPath,
  isLexicallyContained,
  isUnreachablePathError,
} from '@setu-ts/common';

const checks = optionChecks('react-router-plugin');

/** Reads an asset route prefix and ensures its trailing slash.
 * @since 0.15.0
 */
export function readAssetUrlPrefix(value: string | undefined): string {
  const prefix = checks.path('assetUrlPrefix', value) ?? '/assets/';
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

/** Reads a public file cache policy and its callback answers.
 * @since 0.15.0
 */
export function readPublicCacheControl(
  policy: string | ((path: string) => string | Promise<string>) | undefined,
  owner: unknown,
): string | ((path: string) => Promise<string>) | undefined {
  if (typeof policy === 'string') return checks.required.text('publicFiles.cacheControl', policy);
  const callback = checks.func('publicFiles.cacheControl', policy);
  if (callback === undefined) return undefined;
  const answers = callbackAnswers('react-router-plugin', 'publicFiles.cacheControl');
  return async (path) => answers.text(await callback.call(owner, path));
}

/**
 * Immutable Cache-Control header value for built assets.
 *
 * @since 0.1.0
 */
const CACHE_CONTROL_IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * Default Cache-Control for client-build ROOT files. These files are NOT
 * content-hashed, so the browser must revalidate instead of trusting a cached
 * copy for a year; the `ETag` makes that revalidation a 304.
 *
 * @since 0.2.0
 */
const CACHE_CONTROL_MUST_REVALIDATE = 'public, max-age=0, must-revalidate';

/** A file the resolver found inside its root. */
interface ResolvedFile {
  readonly path: string;
  readonly stat: StatResult;
}

/**
 * Resolves a relative path to a regular file inside the configured root.
 * Both handlers use the lexical check before looking up a path. When the
 * filesystem provides realPath, the resolver caches the root's canonical path
 * and compares it with the target's canonical path. The sidecar containment
 * check independently checks the selected .br or .gz representation.
 *
 * @param fs - The injected filesystem seam
 * @param baseDir - The directory every served path must stay inside
 * @param containsPath - The sidecar containment check
 * @param dotfiles - Whether a path with a segment starting with a dot is looked up
 * @returns The resolver and the sidecar containment check
 * @since 0.14.1
 */
function createContainedResolver(
  fs: IFileSystem,
  baseDir: string,
  containsPath: (root: string, path: string) => Promise<boolean>,
  dotfiles: boolean,
): {
  resolve: (relativePath: string) => Promise<ResolvedFile | undefined>;
  contains: (path: string) => Promise<boolean>;
} {
  let baseRealPath: string | undefined;

  const resolve = async (relativePath: string): Promise<ResolvedFile | undefined> => {
    if (!isLexicallyContained(relativePath) || (!dotfiles && isHiddenPath(relativePath))) {
      return undefined;
    }

    const fullPath = `${baseDir}/${relativePath}`;

    if (fs.realPath) {
      let realBase: string;
      let realTarget: string;
      try {
        realBase = baseRealPath ??= await fs.realPath(baseDir);
        realTarget = await fs.realPath(fullPath);
      } catch (error) {
        if (!isUnreachablePathError(error)) throw error;
        return undefined;
      }
      if (realTarget !== realBase && !realTarget.startsWith(`${realBase}/`)) {
        return undefined;
      }
    }

    try {
      const stat = await fs.stat(fullPath);
      return stat.isFile ? { path: fullPath, stat } : undefined;
    } catch (error) {
      if (!isUnreachablePathError(error)) throw error;
      return undefined;
    }
  };

  return {
    resolve,
    contains: (path: string): Promise<boolean> => containsPath(baseDir, path),
  };
}

/**
 * Creates a static-asset `RouteHandler` that serves files from a directory
 * using the injected `IFileSystem`.
 *
 * Serves through `sendStaticFile`: `ETag`/`Last-Modified` with 304,
 * a single `Range`, `.br`/`.gz` sidecars and streaming above 1 MiB, under
 * `Cache-Control: public, max-age=31536000, immutable`. Returns `404` when
 * the requested file is missing or is a directory.
 *
 * @param options - Configuration
 * @returns A route handler function
 * @since 0.1.0
 */
export function createStaticAssetHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
  assetUrlPrefix: string;
  /** Serve paths with a segment starting with a dot (default: false). @since 0.15.0 */
  dotfiles?: boolean | undefined;
  /** Reports changes in filesystem availability. @since 0.15.0 */
  logger?: Pick<ILogger, 'warn' | 'info'> | undefined;
}): RouteHandler {
  const { fs, assetsDir, assetUrlPrefix, dotfiles, logger } = checks.required.object(
    'options',
    options,
  );
  return buildAssetHandler({
    fs,
    assetsDir: checks.required.text('assetsDir', assetsDir),
    assetUrlPrefix: readAssetUrlPrefix(assetUrlPrefix),
    dotfiles: checks.boolean('dotfiles', dotfiles),
    logger,
  });
}

/** Creates the asset route using checked configuration.
 * @since 0.15.0
 */
export function buildAssetHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
  assetUrlPrefix: string;
  /** Serve paths with a segment starting with a dot (default: false). @since 0.15.0 */
  dotfiles?: boolean | undefined;
  /** Reports changes in filesystem availability. @since 0.15.0 */
  logger?: Pick<ILogger, 'warn' | 'info'> | undefined;
}): RouteHandler {
  const { assetsDir, assetUrlPrefix, fs, logger } = options;
  return createStaticFileRoute({
    fs,
    logger,
    missing: (ctx) => ctx.response.status(404).send(),
    notFound: (ctx) => ctx.response.status(404).send(),
    malformed: (ctx) => ctx.response.status(400).send(new TextEncoder().encode('Bad Request')),
    create: (filesystem, respond, containsPath) => {
      const { resolve, contains } = createContainedResolver(
        filesystem,
        assetsDir,
        containsPath,
        options.dotfiles === true,
      );
      return async (ctx, decodedPath) => {
        // Strip the URL prefix to get the relative file path.
        const relativePath = decodedPath.startsWith(assetUrlPrefix)
          ? decodedPath.slice(assetUrlPrefix.length)
          : decodedPath;
        if (
          relativePath === '' ||
          relativePath === '/' ||
          decodedPath === assetUrlPrefix.slice(0, -1)
        ) {
          return ctx.response.status(404).send();
        }
        const file = await resolve(relativePath);
        if (file === undefined) return ctx.response.status(404).send();
        return respond(ctx, {
          path: file.path,
          stat: file.stat,
          requestPath: decodedPath,
          cacheControl: CACHE_CONTROL_IMMUTABLE,
          contains,
        });
      };
    },
  });
}

/**
 * Creates a handler that ATTEMPTS to serve a file from a directory, resolving
 * the request path relative to {@linkcode createPublicFileHandler.options.assetsDir}.
 * The plugin passes the CLIENT-BUILD ROOT here (the parent of the assets dir,
 * where Vite copies `public/`) — probing the assets subdir itself missed every
 * public file.
 *
 * Returns the served {@linkcode HandlerResult} on a hit — including the
 * `400` answer for an undecodable request path — and `undefined` on a miss
 * (a missing path or a directory) so the caller can fall through to the next
 * handler (the SSR catch-all).
 *
 * A hit is served through `sendStaticFile`: `ETag`/`Last-Modified`
 * with 304, a single `Range`, `.br`/`.gz` sidecars and streaming above 1 MiB.
 * `Cache-Control` is `cacheControl` when given, else `public, max-age=0,
 * must-revalidate`: root files are not content-hashed, so an `immutable` year
 * would serve stale content the browser refuses to re-check, while the
 * validator keeps each revalidation to a 304.
 *
 * @param options - Configuration
 * @returns An attempt handler resolving to a result, or `undefined` on a miss
 * @since 0.2.0
 */
export function createPublicFileHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
  cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
  /** Serve paths with a segment starting with a dot (default: false). @since 0.15.0 */
  dotfiles?: boolean | undefined;
  /** Reports changes in filesystem availability. @since 0.15.0 */
  logger?: Pick<ILogger, 'warn' | 'info'> | undefined;
}): (ctx: IRequestContext) => Promise<HandlerResult | undefined> {
  const { fs, assetsDir, cacheControl, dotfiles, logger } = checks.required.object(
    'options',
    options,
  );
  return buildPublicFileHandler({
    fs,
    assetsDir: checks.required.text('assetsDir', assetsDir),
    cacheControl: readPublicCacheControl(cacheControl, options),
    dotfiles: checks.boolean('dotfiles', dotfiles),
    logger,
  });
}

/** Creates the public file route using checked configuration.
 * @since 0.15.0
 */
export function buildPublicFileHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
  /** Where the pages live. A file is looked up without it first. @since 0.15.0 */
  basename?: string;
  cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
  /** Serve paths with a segment starting with a dot (default: false). @since 0.15.0 */
  dotfiles?: boolean | undefined;
  /** Reports changes in filesystem availability. @since 0.15.0 */
  logger?: Pick<ILogger, 'warn' | 'info'> | undefined;
}): (ctx: IRequestContext) => Promise<HandlerResult | undefined> {
  const { fs, assetsDir, logger } = options;
  const cacheControl = options.cacheControl ?? CACHE_CONTROL_MUST_REVALIDATE;
  const prefix = (options.basename ?? '').replace(/\/+$/, '');
  return createStaticFileRoute({
    fs,
    logger,
    missing: () => undefined,
    notFound: (ctx) => ctx.response.status(404).send(),
    malformed: (ctx) => ctx.response.status(400).send(new TextEncoder().encode('Bad Request')),
    create: (filesystem, respond, containsPath) => {
      const { resolve, contains } = createContainedResolver(
        filesystem,
        assetsDir,
        containsPath,
        options.dotfiles === true,
      );
      return async (ctx, decodedPath) => {
        // The bare root is not a file; let SSR render whatever it maps to.
        if (decodedPath === '' || decodedPath === '/') return undefined;
        // Strip the single leading slash so the remainder is root-relative.
        // isLexicallyContained rejects absolute paths outright.
        // Under a basename, `/app/robots.txt` is `public/robots.txt`, or
        // `public/app/robots.txt` when the first does not exist.
        const file =
          (prefix !== '' && decodedPath.startsWith(`${prefix}/`)
            ? await resolve(decodedPath.slice(prefix.length + 1))
            : undefined) ?? (await resolve(decodedPath.slice(1)));
        if (file === undefined) return undefined;
        return respond(ctx, {
          path: file.path,
          stat: file.stat,
          requestPath: decodedPath,
          cacheControl,
          contains,
        });
      };
    },
  });
}
