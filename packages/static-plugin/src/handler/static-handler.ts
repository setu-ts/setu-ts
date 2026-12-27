/**
 * Static file handler implementation.
 *
 * @module
 */

import type {
  HandlerResult,
  IFileSystem,
  IRequestContext,
  ILogger,
  RouteHandler,
  StatResult,
} from '@setu-ts/common';
import type { StaticPluginOptions } from '../interfaces/index.ts';
import {
  acceptsMediaType,
  appendVary,
  createStaticFileRoute,
  isHiddenPath,
  isLexicallyContained,
  isUnreachablePathError,
  optionChecks,
  callbackAnswers,
  respondWithError,
} from '@setu-ts/common';

/**
 * Options for creating a static handler.
 *
 * @since 0.1.0
 */
export type StaticHandlerOptions = {
  /** The filesystem to use */
  fs: IFileSystem;
  /** The root directory to serve from */
  root: string;
  /** The URL prefix to strip (default: '/') */
  urlPrefix: string;
  /** The index file to serve for directories (default: 'index.html') */
  index: string;
  /** The fallback file to serve for missing paths */
  fallback?: string | undefined;
  /**
   * Cache-Control configuration. A callback receives the FULL leading-slash
   * request path INCLUDING `urlPrefix` — see `CacheControlOptions`.
   */
  cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
  /** Whether to generate ETags (default: true) */
  etag?: boolean | undefined;
  /** Whether to handle Range requests (default: true) */
  ranges?: boolean | undefined;
  /** Whether to negotiate precompressed sidecars (default: true) */
  compressed?: boolean | undefined;
  /** Whether to serve paths with a segment starting with a dot (default: false) */
  dotfiles?: boolean | undefined;
  /** Maximum file size to read fully into memory (default: 1MB) */
  maxBufferBytes?: number | undefined;
};

/**
 * Normalizes a URL prefix to the canonical form: starts with '/', no trailing '/'.
 *
 * @param prefix - The raw prefix from user options
 * @returns The normalized prefix
 * @since 0.1.0
 */
export function normalizePrefix(prefix: string): string {
  const stripped = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  return stripped === '' ? '/' : `/${stripped}`;
}

/** Tells the caller that the response is written, as `ctx.response`'s own methods do. */
const RESPONDED: HandlerResult = { __handlerResult: true };

/**
 * Refuses a request in the application's configured error format.
 *
 * @param ctx - The request context
 * @param status - The response status
 * @param title - The status' name
 * @returns The handler result, so that a caller of `serve()` can return it
 * @internal
 */
export function refuse(ctx: IRequestContext, status: 400 | 404, title: string): HandlerResult {
  respondWithError(ctx, { status, title });
  return RESPONDED;
}

const checks = optionChecks('static-plugin');

/** Reads static serving options before a file route is built.
 * @since 0.15.0
 */
export function readStaticOptions(
  options: StaticPluginOptions | StaticHandlerOptions,
): Omit<StaticHandlerOptions, 'fs'> {
  options = checks.required.object('options', options);
  // An empty prefix serves from the root, like '/'.
  const urlPrefix =
    options.urlPrefix === '' ? undefined : checks.text('urlPrefix', options.urlPrefix);
  const policy = options.cacheControl;
  const callback = typeof policy === 'string' ? undefined : checks.func('cacheControl', policy);
  const cacheControl =
    typeof policy === 'string' ? checks.required.text('cacheControl', policy) : undefined;
  const answers = callbackAnswers('static-plugin', 'cacheControl');
  return {
    root: checks.required.text('root', options.root),
    urlPrefix:
      urlPrefix === undefined ? '/' : checks.required.path('urlPrefix', normalizePrefix(urlPrefix)),
    index: options.index === '' ? '' : (checks.text('index', options.index) ?? 'index.html'),
    fallback: checks.text('fallback', options.fallback),
    cacheControl:
      callback === undefined
        ? cacheControl
        : async (path) => answers.text(await callback.call(options, path)),
    etag: checks.boolean('etag', options.etag) ?? true,
    ranges: checks.boolean('ranges', options.ranges) ?? true,
    compressed: checks.boolean('compressed', options.compressed) ?? true,
    dotfiles: checks.boolean('dotfiles', options.dotfiles) ?? false,
    maxBufferBytes:
      checks.number('maxBufferBytes', options.maxBufferBytes, { min: 0 }) ?? 1_048_576,
  };
}

/**
 * Creates a static file RouteHandler.
 *
 * @param options - Handler options
 * @returns A RouteHandler function
 * @throws {RangeError} When `maxBufferBytes` is not a finite, non-negative number
 * @since 0.1.0
 */
export function createStaticHandler(options: StaticHandlerOptions): RouteHandler {
  const checked = readStaticOptions(options);
  return buildStaticHandler(options.fs, checked);
}

/** Builds a route from checked options and the selected filesystem.
 * @since 0.15.0
 */
export function buildStaticHandler(
  filesystem: IFileSystem,
  options: Omit<StaticHandlerOptions, 'fs'>,
  logger?: Pick<ILogger, 'warn' | 'info'>,
): RouteHandler {
  const {
    root,
    urlPrefix: normalizedPrefix,
    index,
    fallback,
    cacheControl,
    etag,
    ranges,
    compressed,
    dotfiles,
    maxBufferBytes,
  } = options;
  const prefixWithSlash = normalizedPrefix === '/' ? '/' : `${normalizedPrefix}/`;
  const callbackPath = (path: string): string =>
    normalizedPrefix === '/' ? path : `${normalizedPrefix}${path}`;
  return createStaticFileRoute({
    fs: filesystem,
    logger,
    missing: (ctx) => refuse(ctx, 404, 'Not Found'),
    notFound: (ctx) => refuse(ctx, 404, 'Not Found'),
    malformed: (ctx) => refuse(ctx, 400, 'Bad Request'),
    create: (fs, respond, containsPath) => {
      const contains = (path: string): Promise<boolean> => containsPath(root, path);
      return async (ctx, decodedPath) => {
        // Strip the URL prefix — must match exactly, not prefix-adjacent
        // For non-root prefixes, the path must start with prefix/ (with trailing slash)
        // to avoid matching /assetstest.txt when prefix is /assets
        const relativePath =
          decodedPath === normalizedPrefix
            ? '/'
            : decodedPath.startsWith(prefixWithSlash)
              ? decodedPath.slice(prefixWithSlash.length)
              : decodedPath;

        // Normalize the path
        const normalizedPath = relativePath === '' ? '/' : relativePath;

        // Reject path traversal
        if (!isLexicallyContained(normalizedPath)) {
          return refuse(ctx, 404, 'Not Found');
        }

        // Resolve the filesystem path
        const fullPath = normalizedPath === '/' ? root : `${root}/${normalizedPath}`;

        // Symlink-safe containment check. A path that cannot be resolved is missing,
        // or cannot be checked; neither is served, whatever `stat` says of it.
        // A hidden path is missing too, and is never looked up.
        let resolved = dotfiles === true || !isHiddenPath(normalizedPath);
        if (resolved && fs.realPath) {
          let realBase: string;
          try {
            realBase = await fs.realPath(root);
          } catch (error) {
            if (!isUnreachablePathError(error)) throw error;
            return refuse(ctx, 404, 'Not Found');
          }
          let realTarget = realBase;
          try {
            realTarget = await fs.realPath(fullPath);
          } catch (error) {
            if (!isUnreachablePathError(error)) throw error;
            resolved = false;
          }
          // Outside the `try`: the refusal runs the application's error formatter,
          // and one that throws must not let the request go on to the file.
          if (realTarget !== realBase && !realTarget.startsWith(`${realBase}/`)) {
            return refuse(ctx, 404, 'Not Found');
          }
        }

        // Prefix-stripped, root-relative form of the resolved path, normalized to
        // a LEADING SLASH — the INTERNAL shape used for filesystem resolution.
        // `callbackPath` above prepends the URL prefix before this reaches
        // `resolveCacheControl`, so a user-supplied callback sees the full request
        // path (`/assets/app.js`) rather than the server's directory layout or an
        // absolute filesystem path, and a hashed asset keeps its `immutable`
        // policy whichever encoding is negotiated.
        const rootRelative = normalizedPath === '/' ? '/' : `/${normalizedPath}`;

        // Stat the file
        let stat: StatResult | undefined;
        try {
          if (resolved) stat = await fs.stat(fullPath);
        } catch (error) {
          if (!isUnreachablePathError(error)) throw error;
        }
        if (stat === undefined) {
          // File doesn't exist - check fallback
          if (fallback && (ctx.request.method === 'GET' || ctx.request.method === 'HEAD')) {
            appendVary(ctx.response, 'Accept');
            const accept = ctx.request.headers.get('Accept');
            if (acceptsMediaType(accept, 'text/html', { explicit: true })) {
              const fallbackPath = `${root}/${fallback}`;
              try {
                const fallbackStat = await fs.stat(fallbackPath);
                // The fallback is a second path the request never named: a
                // symlinked fallback whose real path leaves `root` is not served.
                if (fallbackStat.isFile && (await contains(fallbackPath))) {
                  return respond(ctx, {
                    path: fallbackPath,
                    stat: fallbackStat,
                    contains,
                    cacheControl,
                    requestPath: callbackPath(`/${fallback}`),
                    etag,
                    ranges,
                    maxBufferBytes,
                    compressed,
                  });
                }
              } catch (error) {
                if (!isUnreachablePathError(error)) throw error;
              }
            }
          }
          return refuse(ctx, 404, 'Not Found');
        }

        // Directory handling
        if (stat.isDirectory) {
          if (index) {
            const indexPath = `${fullPath}/${index}`;
            try {
              const indexStat = await fs.stat(indexPath);
              // As for the fallback: a symlinked index leaving `root` is not served.
              if (indexStat.isFile && (await contains(indexPath))) {
                return respond(ctx, {
                  path: indexPath,
                  stat: indexStat,
                  contains,
                  cacheControl,
                  requestPath: callbackPath(
                    rootRelative === '/' ? `/${index}` : `${rootRelative}/${index}`,
                  ),
                  etag,
                  ranges,
                  maxBufferBytes,
                  compressed,
                });
              }
            } catch (error) {
              if (!isUnreachablePathError(error)) throw error;
            }
          }
          return refuse(ctx, 404, 'Not Found');
        }

        // Serve the file
        return respond(ctx, {
          path: fullPath,
          stat: stat,
          contains,
          cacheControl,
          requestPath: callbackPath(rootRelative),
          etag,
          ranges,
          maxBufferBytes,
          compressed,
        });
      };
    },
  });
}
