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

import type {
  HandlerResult,
  IFileSystem,
  IRequestContext,
  RouteHandler,
  SendStaticFileOptions,
  StatResult,
} from '@setu-ts/common';
import { assertRealPathContained, isLexicallyContained, sendStaticFile } from '@setu-ts/common';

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
 * Builds a resolver that maps `relativePath` to a regular file inside
 * `baseDir`, answering `undefined` for every refused or missing path.
 *
 * Both handlers route their lookups through this ONE guard so a second root
 * can never grow a second, weaker traversal check:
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
 * 3. A path that is missing or not a regular file is a miss; one that cannot
 *    be read is a miss too, at the read (`serveOrMiss`).
 *
 * A negotiated `.br`/`.gz` sidecar is checked separately by `contains`, which
 * {@linkcode sendStaticFile} runs on the sidecar it selects.
 *
 * @param fs - The injected filesystem seam
 * @param baseDir - The directory every served path must stay inside
 * @returns The resolver and the sidecar containment check
 * @since 0.14.1
 */
function createContainedResolver(
  fs: IFileSystem,
  baseDir: string,
): {
  resolve: (relativePath: string) => Promise<ResolvedFile | undefined>;
  contains: (path: string) => Promise<boolean>;
} {
  let baseRealPath: string | undefined;

  const resolve = async (relativePath: string): Promise<ResolvedFile | undefined> => {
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

    try {
      const stat = await fs.stat(fullPath);
      return stat.isFile ? { path: fullPath, stat } : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    resolve,
    contains: (path: string): Promise<boolean> => assertRealPathContained(fs, baseDir, path),
  };
}

/**
 * Creates a static-asset `RouteHandler` that serves files from a directory
 * using the injected `IFileSystem`.
 *
 * Serves through {@linkcode sendStaticFile}: `ETag`/`Last-Modified` with 304,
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
}): RouteHandler {
  const { assetsDir, assetUrlPrefix } = options;
  const fs = tagReadFailures(options.fs);
  const { resolve, contains } = createContainedResolver(fs, assetsDir);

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

    const file = await resolve(relativePath);
    if (file === undefined) {
      return ctx.response.status(404).send();
    }

    const served = await serveOrMiss(ctx, {
      fs,
      path: file.path,
      stat: file.stat,
      requestPath: decodedPath,
      cacheControl: CACHE_CONTROL_IMMUTABLE,
      contains,
    });
    return served ?? ctx.response.status(404).send();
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
 * `400` answer for an undecodable request path — and `undefined` on a miss
 * (a missing path or a directory) so the caller can fall through to the next
 * handler (the SSR catch-all).
 *
 * A hit is served through {@linkcode sendStaticFile}: `ETag`/`Last-Modified`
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
  cacheControl?: string | ((requestPath: string) => string) | undefined;
}): (ctx: IRequestContext) => Promise<HandlerResult | undefined> {
  const fs = tagReadFailures(options.fs);
  const cacheControl = options.cacheControl ?? CACHE_CONTROL_MUST_REVALIDATE;
  const { resolve, contains } = createContainedResolver(fs, options.assetsDir);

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
    const file = await resolve(decodedPath.slice(1));
    if (file === undefined) {
      return undefined;
    }

    return serveOrMiss(ctx, {
      fs,
      path: file.path,
      stat: file.stat,
      requestPath: decodedPath,
      cacheControl,
      contains,
    });
  };
}

/**
 * A read of a resolved file that failed; {@linkcode serveOrMiss} turns it into a miss.
 * @internal Exported for its unit test; not part of the package barrel.
 */
export class FileReadFailure extends Error {
  override readonly name = 'FileReadFailure';
}

/**
 * Wraps the filesystem so a failed `readFile` or `readStream` is a
 * {@linkcode FileReadFailure}, telling it apart from any other error raised
 * while serving (a throwing `cacheControl` callback, a containment check).
 *
 * @param fs - The filesystem
 * @returns The same filesystem with tagged read failures
 * @internal Exported for its unit test; not part of the package barrel.
 */
export function tagReadFailures(fs: IFileSystem): IFileSystem {
  const tag = (error: unknown): never => {
    throw new FileReadFailure('the file could not be read', { cause: error });
  };
  // A plain forwarding object rather than a Proxy: a Proxy over a frozen
  // filesystem may not return anything but the original members.
  const { realPath, readStream } = fs;
  return {
    readFile: async (path) => {
      try {
        return await fs.readFile(path);
      } catch (error) {
        return tag(error);
      }
    },
    // Forwarded lazily: a filesystem need not have members the handlers
    // never call (test doubles often carry only `stat` and `readFile`).
    writeFile: (path, data) => fs.writeFile(path, data),
    stat: (path) => fs.stat(path),
    readdir: (path) => fs.readdir(path),
    mkdir: (path, options) => fs.mkdir(path, options),
    rm: (path, options) => fs.rm(path, options),
    ...(realPath === undefined ? {} : { realPath: (path: string) => realPath.call(fs, path) }),
    ...(readStream === undefined
      ? {}
      : {
          readStream: async (
            path: string,
            options?: { readonly start?: number; readonly end?: number },
          ) => {
            try {
              // On Node and Bun the stream comes back before the file is open,
              // so a failed open first shows at the first read (Deno rejects
              // the call itself): pull that read here, so an unreadable file
              // fails before any header is sent.
              return await primed(await readStream.call(fs, path, options));
            } catch (error) {
              return tag(error);
            }
          },
        }),
  };
}

/**
 * Reads a stream's first chunk now and returns a stream that replays it, then
 * the rest. A read error (a file that cannot be opened) therefore rejects
 * here; cancelling the returned stream cancels the source.
 *
 * @param source - The file stream
 * @returns The same bytes, with the first read already done
 * @internal Exported for its unit test; not part of the package barrel.
 */
export async function primed(
  source: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  const reader = source.getReader();
  let first: ReadableStreamReadResult<Uint8Array> | undefined = await reader.read();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = first ?? (await reader.read());
      first = undefined;
      if (result.done) controller.close();
      else controller.enqueue(result.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Serves a resolved file, or answers `undefined` when reading it fails.
 *
 * The resolver only stats the file; the read happens inside
 * {@linkcode sendStaticFile}, before any response header is set. A file the
 * process may stat but not read, or one removed between the stat and the read
 * (a build folder replaced during a deploy), is a miss, as it was when the
 * resolver read the file itself, never a 500; a stream's first chunk is read
 * before anything is sent, so this holds above `maxBufferBytes` too. Any other
 * error propagates.
 *
 * @param ctx - The request context
 * @param options - The `sendStaticFile` options, over a {@linkcode tagReadFailures} filesystem
 * @returns The served result, or `undefined` on a read failure
 */
async function serveOrMiss(
  ctx: IRequestContext,
  options: SendStaticFileOptions,
): Promise<HandlerResult | undefined> {
  try {
    return await sendStaticFile(ctx, options);
  } catch (error) {
    if (error instanceof FileReadFailure) return undefined;
    throw error;
  }
}
