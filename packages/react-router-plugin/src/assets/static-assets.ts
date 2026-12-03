/**
 * Static asset handlers — serve built client assets over IFileSystem.
 *
 * Delegates to shared `@setu-ts/common` utilities for content-type resolution,
 * path containment and conditional requests, so both packages read one
 * implementation.
 *
 * Two handlers share one containment reader:
 *
 * - {@linkcode createStaticAssetHandler} serves content-hashed build assets
 *   under `assetUrlPrefix` with `immutable` caching.
 * - {@linkcode createPublicFileHandler} (M70n X5-5) serves files from the
 *   client-build ROOT — where Vite copies `public/`, outside any URL prefix —
 *   with `must-revalidate` caching, because those files (`robots.txt`,
 *   `favicon.ico`) are not content-hashed and an `immutable` year would be
 *   unrecoverable from the browser's side.
 *
 * Both handlers `stat` the file after containment and again after the read,
 * and answer conditional requests (M143l §3.10): when the two stats agree, match
 * the bytes read and carry an `mtime`, they set the strong `"size-mtimeMs"`
 * `ETag` and `Last-Modified`, and answer `304` with `Cache-Control`, `ETag`,
 * `Last-Modified` and no body when the request's validators match — through
 * the shared `computeETag`, `shouldReturn304` and `formatHttpDate`. Otherwise
 * (no trusted stat: a failed stat, a file changed during the read, no `mtime`)
 * the file is sent with no validators and never a `304`. The validators come
 * from `size` and `mtime`, not the content, so they assume a content change
 * moves `mtime`: a same-size rewrite that restores the old `mtime` keeps the
 * old `ETag`.
 *
 * @module
 * @since 0.1.0
 */

import type {
  HandlerResult,
  IFileSystem,
  IRequestContext,
  RouteHandler,
  StatResult,
} from '@setu-ts/common';
import {
  computeETag,
  contentTypeFor,
  formatHttpDate,
  isLexicallyContained,
  shouldReturn304,
} from '@setu-ts/common';

/**
 * Immutable Cache-Control header value for built assets.
 *
 * @since 0.1.0
 */
const CACHE_CONTROL_IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * Cache-Control header value for client-build ROOT files. These files are NOT
 * content-hashed, so the browser must revalidate instead of trusting a cached
 * copy for a year.
 *
 * @since 0.2.0
 */
const CACHE_CONTROL_MUST_REVALIDATE = 'public, max-age=0, must-revalidate';

/**
 * Builds a reader that resolves, reads and stats `relativePath` inside
 * `baseDir`, returning `undefined` for every refused or missing read.
 *
 * Both handlers route their reads through this ONE guard so a second root can
 * never grow a second, weaker traversal check:
 *
 * 1. Lexical: reject `..` segments in the caller-decoded relative path to
 *    block traversal from the attacker-controlled vector (the URL). Combined
 *    with prepending `baseDir`, this keeps every resolved path lexically
 *    inside the root.
 * 2. Symlink-safe containment: when the runtime can canonicalize paths
 *    (`fs.realPath`, present on the real Node/Deno/Bun adapters), resolve both
 *    the root and the target and confirm the target stays inside the root.
 *    This defeats a symlink INSIDE `baseDir` that points outside it. The root's
 *    real path is resolved once (lazily, since `realPath` is async) instead of
 *    on every request. When `realPath` is absent (edge runtimes, minimal
 *    fakes), containment degrades to the lexical guard above.
 * 3. Read failures (missing file, permission) also return `undefined`.
 *
 * The `stat` runs AFTER the containment guard, on the same resolved path, so a
 * traversal or symlinked-outside path is never stat'ed or served. The file is
 * stat'ed again after the read: the stat is returned only when both stats agree
 * on size and `mtime`, the size matches the bytes read, and an `mtime` is
 * present. Otherwise (a stat that fails, a minimal fake fs without `stat`, a
 * file rewritten between the calls, no `mtime`) the bytes are returned with no
 * stat, and the response carries no validators at all — a validator that might
 * describe a different version of the file could turn a stale copy into a
 * `304`.
 *
 * @param fs - The injected filesystem seam
 * @param baseDir - The directory every read must stay inside
 * @returns A reader mapping a relative path to its bytes and stat, or `undefined`
 * @since 0.2.0
 */
function createContainedReader(
  fs: IFileSystem,
  baseDir: string,
): (
  relativePath: string,
) => Promise<{ bytes: Uint8Array; stat: StatResult | undefined } | undefined> {
  let baseRealPath: string | undefined;

  return async (relativePath: string) => {
    if (!isLexicallyContained(relativePath)) {
      return undefined;
    }

    const fullPath = `${baseDir}/${relativePath}`;

    if (fs.realPath) {
      let realBase: string;
      let realTarget: string;
      try {
        realBase = baseRealPath ??= await fs.realPath(baseDir);
        realTarget = await fs.realPath(fullPath);
      } catch {
        // Unresolvable (missing file / broken symlink) → treat as not found.
        return undefined;
      }
      if (realTarget !== realBase && !realTarget.startsWith(`${realBase}/`)) {
        return undefined;
      }
    }

    // Stat, read, stat again (M143l §3.10, maintainer decision on #622): the
    // validators come from the stat, so they are only trusted when the file
    // did not change across the read. A stat that fails does NOT skip the
    // read — the file may still be served, just without validators.
    const statOf = async (): Promise<StatResult | undefined> => {
      try {
        return await fs.stat(fullPath);
      } catch {
        return undefined;
      }
    };
    const before = await statOf();

    let bytes: Uint8Array;
    try {
      bytes = await fs.readFile(fullPath);
    } catch {
      return undefined;
    }
    const after = before === undefined ? undefined : await statOf();
    const stable =
      before !== undefined &&
      after !== undefined &&
      before.mtime !== undefined &&
      after.mtime !== undefined &&
      before.mtime.getTime() === after.mtime.getTime() &&
      before.size === after.size &&
      before.size === bytes.length;
    return { bytes, stat: stable ? before : undefined };
  };
}

/**
 * Sends a served file with its validators (M143l §3.10).
 *
 * With a trusted stat (one that held across the read, with an `mtime`), sets
 * the strong `"size-mtimeMs"` `ETag` and `Last-Modified`, then answers `304`
 * with `Cache-Control`, `ETag`, `Last-Modified` and no body when the request's
 * validators match — `If-None-Match` before `If-Modified-Since`, weak
 * comparison — otherwise the `200` with the body. With no trusted stat it sends
 * the `200` with no validators and never a `304`.
 *
 * @param ctx - The request context
 * @param cacheControl - The `Cache-Control` value for this handler's class
 * @param file - The contained read: the file's bytes and its trusted stat, if any
 * @param contentType - The `Content-Type` for the `200` answer
 * @returns The sent response
 * @since 0.14.0
 */
function sendWithValidators(
  ctx: IRequestContext,
  cacheControl: string,
  file: { bytes: Uint8Array; stat: StatResult | undefined },
  contentType: string,
): HandlerResult {
  // No trusted stat: no ETag, no Last-Modified, and no 304 — the body is sent.
  if (file.stat === undefined) {
    return ctx.response
      .header('Content-Type', contentType)
      .header('Cache-Control', cacheControl)
      .send(file.bytes);
  }
  const etag = computeETag(file.stat);
  const ifNoneMatch = ctx.request.headers.get('If-None-Match') ?? undefined;
  const ifModifiedSince = ctx.request.headers.get('If-Modified-Since') ?? undefined;

  const response = ctx.response.header('ETag', etag);
  if (file.stat.mtime !== undefined) {
    response.header('Last-Modified', formatHttpDate(file.stat.mtime));
  }

  if (shouldReturn304({ stat: file.stat, ifNoneMatch, ifModifiedSince })) {
    return response.status(304).header('Cache-Control', cacheControl).send();
  }

  return response
    .header('Content-Type', contentType)
    .header('Cache-Control', cacheControl)
    .send(file.bytes);
}

/**
 * Creates a static-asset `RouteHandler` that serves files from a directory
 * using the injected `IFileSystem`.
 *
 * Returns `404` when `fs` is absent or the requested file is missing.
 *
 * @param options - Configuration
 * @returns A route handler function
 * @since 0.1.0
 */
export function createStaticAssetHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
  assetUrlPrefix: string;
}): RouteHandler {
  const { fs, assetsDir, assetUrlPrefix } = options;
  const read = createContainedReader(fs, assetsDir);

  return async (ctx) => {
    // Decode the URL path to get the file system path.
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(ctx.request.path);
    } catch {
      return ctx.response.status(400).send(new TextEncoder().encode('Bad Request'));
    }

    // Strip the URL prefix to get the relative file path.
    const relativePath = decodedPath.startsWith(assetUrlPrefix)
      ? decodedPath.slice(assetUrlPrefix.length)
      : decodedPath;

    if (relativePath === '' || relativePath === '/') {
      return ctx.response.status(404).send();
    }

    const file = await read(relativePath);
    if (file === undefined) {
      return ctx.response.status(404).send();
    }

    return sendWithValidators(
      ctx,
      CACHE_CONTROL_IMMUTABLE,
      file,
      contentTypeFor(`${assetsDir}/${relativePath}`),
    );
  };
}

/**
 * Creates a handler that ATTEMPTS to serve a file from a directory, resolving
 * the request path relative to {@linkcode createPublicFileHandler.options.assetsDir}.
 * The plugin passes the CLIENT-BUILD ROOT here (the parent of the assets dir,
 * where Vite copies `public/`) — probing the assets subdir itself missed every
 * public file.
 *
 * Returns the served {@linkcode HandlerResult} on a hit — including the
 * `400` answer for an undecodable request path — and `undefined` on a miss so
 * the caller can fall through to the next handler (the SSR catch-all).
 *
 * Successful responses carry `Cache-Control: public, max-age=0,
 * must-revalidate`: root files are not content-hashed, so an `immutable` year
 * would serve stale content the browser refuses to re-check.
 *
 * @param options - Configuration
 * @returns An attempt handler resolving to a result, or `undefined` on a miss
 * @since 0.2.0
 */
export function createPublicFileHandler(options: {
  fs: IFileSystem;
  assetsDir: string;
}): (ctx: IRequestContext) => Promise<HandlerResult | undefined> {
  const read = createContainedReader(options.fs, options.assetsDir);

  return async (ctx): Promise<HandlerResult | undefined> => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(ctx.request.path);
    } catch {
      return ctx.response.status(400).send(new TextEncoder().encode('Bad Request'));
    }

    // The bare root is not a file; let SSR render whatever it maps to.
    if (decodedPath === '' || decodedPath === '/') {
      return undefined;
    }

    // Strip the single leading slash so the remainder is root-relative;
    // `isLexicallyContained` rejects absolute paths outright.
    const file = await read(decodedPath.slice(1));
    if (file === undefined) {
      return undefined;
    }

    return sendWithValidators(
      ctx,
      CACHE_CONTROL_MUST_REVALIDATE,
      file,
      contentTypeFor(decodedPath),
    );
  };
}
