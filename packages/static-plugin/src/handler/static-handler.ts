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
  describeValueKind,
  isHiddenPath,
  isLexicallyContained,
  isUnreachablePathError,
  optionChecks,
  callbackAnswers,
  respondWithError,
} from '@setu-ts/common';

/** A backslash or control character a browser may read as another host or a new header line. */
const UNSAFE_LOCATION_CHARACTER = /\\|\p{Cc}/u;

/** The tokens of a Content-Type value: type and subtype, RFC 9110 §5.6.4. */
const TYPE_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The cache policy of a folder redirect: re-request the folder with its slash. */
const REDIRECT_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/**
 * Builds the target of a folder redirect from the request line: the requested
 * path, still percent-encoded as it arrived, with one trailing slash, and the
 * query string kept exactly. Leading slashes collapse to one and a backslash
 * or control character refuses the redirect, so the value can never name
 * another host.
 *
 * @param requestPath - The raw request path, as the client sent it
 * @param requestUrl - The full request URL, read for the search string
 * @returns The redirect target, or undefined when no safe target can be built
 * @since 0.15.0
 */
export function redirectTargetFor(requestPath: string, requestUrl: string): string | undefined {
  const path = requestPath.replace(/^\/+/, '/');
  if (path === '' || path === '/' || UNSAFE_LOCATION_CHARACTER.test(path)) {
    return undefined;
  }
  const queryStart = requestUrl.indexOf('?');
  return queryStart === -1 ? `${path}/` : `${path}/${requestUrl.slice(queryStart)}`;
}

/**
 * Checks and normalizes the `contentTypes` option: keys become lower-cased
 * extensions without their leading dot, values must be a type/subtype with
 * optional parameters, no control character and none above U+00FF. Only the record's own keys
 * are read, so a `constructor` extension reaches here only when the caller
 * listed it.
 *
 * @param value - The option value
 * @returns The normalized map, or undefined when the option is absent
 * @throws {TypeError} When the value is not a plain record, a key is not
 *   one extension without `/` or an inner dot, or a value is not a Content-Type value
 * @since 0.15.0
 */
export function readContentTypes(
  value: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  const record = checks.record('contentTypes', value);
  if (record === undefined) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  for (const key of Object.getOwnPropertyNames(record)) {
    let extension = key.toLowerCase();
    if (extension.startsWith('.')) {
      extension = extension.slice(1);
    }
    if (extension === '' || /[./]/.test(extension)) {
      throw new TypeError(
        `static-plugin: 'contentTypes' keys must be one file extension each, such as 'md' or '.md'; only the part after a name's last dot is read.`,
      );
    }
    const contentType = record[key];
    if (typeof contentType !== 'string' || !isContentTypeValue(contentType)) {
      throw new TypeError(
        `static-plugin: 'contentTypes' values must be a type/subtype with optional parameters, no control character and none above U+00FF; received ${describeValueKind(contentType)}. Give values like 'text/plain; charset=utf-8'.`,
      );
    }
    normalized[extension] = contentType;
  }
  return normalized;
}

/** Whether a `contentTypes` value is a type/subtype with optional parameters. */
function isContentTypeValue(value: string): boolean {
  // A header carries only characters up to U+00FF.
  if (UNSAFE_LOCATION_CHARACTER.test(value) || /[^\0-\xFF]/.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  const parametersStart = trimmed.indexOf(';');
  const typePart = parametersStart === -1 ? trimmed : trimmed.slice(0, parametersStart).trim();
  const slash = typePart.indexOf('/');
  if (
    slash === -1 ||
    !TYPE_TOKEN.test(typePart.slice(0, slash)) ||
    !TYPE_TOKEN.test(typePart.slice(slash + 1))
  ) {
    return false;
  }
  if (parametersStart !== -1) {
    for (const parameter of trimmed.slice(parametersStart + 1).split(';')) {
      if (parameter.trim() === '') {
        return false;
      }
    }
  }
  return true;
}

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
  /**
   * The caller's own extension map, consulted before the built-in content-type
   * table. Keys are file extensions with or without the leading dot, any case;
   * values are Content-Type values. Checked and normalized when the handler is
   * created — see {@linkcode readContentTypes}.
   * @since 0.15.0
   */
  contentTypes?: Readonly<Record<string, string>> | undefined;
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
    contentTypes: readContentTypes(options.contentTypes),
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
    contentTypes,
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
        // absolute filesystem path, and a per-path policy follows the URL the
        // client caches under whichever encoding is negotiated.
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
                    contentTypes,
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
                // A folder named without its trailing slash redirects to the
                // slashed form, so relative links inside the index resolve
                // against the folder. Every rule above — containment, the
                // dotfile rule, the real-path boundary — has already run, so
                // a folder that may not be served never reveals itself by a
                // redirect, and a folder without an index stays a 404. Only
                // GET and HEAD redirect; another method keeps the index answer.
                if (
                  (ctx.request.method === 'GET' || ctx.request.method === 'HEAD') &&
                  !decodedPath.endsWith('/')
                ) {
                  const target = redirectTargetFor(ctx.request.path, ctx.request.url);
                  if (target !== undefined) {
                    ctx.response.header('Cache-Control', REDIRECT_CACHE_CONTROL);
                    return ctx.response.redirect(target, 301);
                  }
                }
                return respond(ctx, {
                  path: indexPath,
                  stat: indexStat,
                  contains,
                  cacheControl,
                  contentTypes,
                  // A slashed directory request leaves `rootRelative` ending in
                  // '/', so strip it before appending the index — the callback
                  // receives `/docs/index.html`, never `/docs//index.html`.
                  requestPath: callbackPath(`${rootRelative.replace(/\/$/, '')}/${index}`),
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
          contentTypes,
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
