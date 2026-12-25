/**
 * Static file handler implementation.
 *
 * @module
 */

import type {
  HandlerResult,
  IFileSystem,
  IRequestContext,
  RouteHandler,
  StatResult,
} from '@setu-ts/common';
import {
  acceptsMediaType,
  appendVary,
  assertRealPathContained,
  isLexicallyContained,
  respondWithError,
  sendStaticFile,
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
  cacheControl?: string | ((requestPath: string) => string) | undefined;
  /** Whether to generate ETags (default: true) */
  etag?: boolean | undefined;
  /** Whether to handle Range requests (default: true) */
  ranges?: boolean | undefined;
  /** Whether to negotiate precompressed sidecars (default: true) */
  compressed?: boolean | undefined;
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

/**
 * Creates a static file RouteHandler.
 *
 * @param options - Handler options
 * @returns A RouteHandler function
 * @throws {RangeError} When `maxBufferBytes` is not a finite, non-negative number
 * @since 0.1.0
 */
export function createStaticHandler(options: StaticHandlerOptions): RouteHandler {
  const {
    fs,
    root,
    urlPrefix,
    index,
    fallback,
    cacheControl,
    etag = true,
    ranges = true,
    compressed = true,
    maxBufferBytes = 1_048_576,
  } = options;
  if (!Number.isFinite(maxBufferBytes) || maxBufferBytes < 0) {
    // NaN or Infinity would make every file buffer whole instead of streaming.
    throw new RangeError('StaticPlugin maxBufferBytes must be a finite, non-negative number');
  }

  // Normalize prefix once at handler creation time
  const normalizedPrefix = normalizePrefix(urlPrefix);

  // A negotiated `.br`/`.gz` sidecar is a second path this handler never
  // resolved; it must stay inside `root` like the file it stands in for.
  const contains = (path: string): Promise<boolean> => assertRealPathContained(fs, root, path);

  return async (ctx) => {
    // Decode the URL path
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(ctx.request.path);
    } catch {
      return refuse(ctx, 400, 'Bad Request');
    }

    // Strip the URL prefix — must match exactly, not prefix-adjacent
    // For non-root prefixes, the path must start with prefix/ (with trailing slash)
    // to avoid matching /assetstest.txt when prefix is /assets
    const prefixWithSlash = normalizedPrefix === '/' ? '/' : `${normalizedPrefix}/`;
    const relativePath =
      decodedPath === normalizedPrefix
        ? '/'
        : decodedPath.startsWith(prefixWithSlash)
          ? decodedPath.slice(prefixWithSlash.length)
          : decodedPath;

    // Normalize the path
    const normalizedPath = relativePath === '' ? '/' : relativePath;

    // The path handed to a user-supplied `cacheControl` callback: the FULL
    // leading-slash request path INCLUDING the URL prefix — the documented
    // contract (M95c C3: a cache policy is about the URL the client caches
    // under, so `/assets/app.js`, never the prefix-stripped `/app.js`), a
    // behaviour measured deliberate, not an oversight. Internal resolution
    // below keeps using the stripped form.
    const callbackPath = (rootRelative: string): string =>
      normalizedPrefix === '/' ? rootRelative : `${normalizedPrefix}${rootRelative}`;

    // Reject path traversal
    if (!isLexicallyContained(normalizedPath)) {
      return refuse(ctx, 404, 'Not Found');
    }

    // Resolve the filesystem path
    const fullPath = normalizedPath === '/' ? root : `${root}/${normalizedPath}`;

    // Symlink-safe containment check. A path that cannot be resolved is missing,
    // or cannot be checked; neither is served, whatever `stat` says of it.
    let resolved = true;
    if (fs.realPath) {
      let realBase: string;
      try {
        realBase = await fs.realPath(root);
      } catch {
        return refuse(ctx, 404, 'Not Found');
      }
      let realTarget = realBase;
      try {
        realTarget = await fs.realPath(fullPath);
      } catch {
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
    } catch {
      // Missing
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
              return sendStaticFile(ctx, {
                fs,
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
          } catch {
            // Fallback doesn't exist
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
            return sendStaticFile(ctx, {
              fs,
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
        } catch {
          // Index doesn't exist
        }
      }
      return refuse(ctx, 404, 'Not Found');
    }

    // Serve the file
    return sendStaticFile(ctx, {
      fs,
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
}
