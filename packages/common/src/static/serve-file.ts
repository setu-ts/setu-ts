/**
 * The one static-file responder both `static-plugin` and `react-router-plugin`
 * serve through: precompressed sidecar selection, validators and 304,
 * single-range requests and 416 on `GET`, and streaming above a buffer bound.
 *
 * It answers for a file the caller has already resolved and stat'ed; path
 * resolution, containment of the original file, index and fallback handling
 * stay with each caller.
 *
 * @module
 */

import { callbackAnswers, describeValueKind, optionChecks } from '../checks.ts';
import type { HandlerResult, IRequestContext } from '../http.ts';
import type { IFileSystem, StatResult } from '../runtime.ts';
import { resolveCacheControl } from './cache-control.ts';
import {
  computeETag,
  formatHttpDate,
  ifMatchFails,
  ifUnmodifiedSinceFails,
  shouldReturn304,
} from './conditional.ts';
import { resolveContentType } from './content-types.ts';
import { contentEncodingFor, findPrecompressedSidecar } from './precompressed.ts';
import {
  formatContentRange,
  isRangeUnsatisfiable,
  parseRange,
  shouldHonourRange,
} from './range.ts';

const checks = optionChecks('common');

/**
 * Options for {@linkcode sendStaticFile}.
 *
 * @since 0.14.0
 */
export interface SendStaticFileOptions {
  /** The filesystem the file is read through. */
  readonly fs: IFileSystem;
  /** The file's full filesystem path, already resolved and contained by the caller. */
  readonly path: string;
  /** The file's stat result, already taken by the caller. */
  readonly stat: StatResult;
  /**
   * The request path the `cacheControl` callback receives: the URL the client
   * caches under, never a sidecar's path, so a per-path policy follows the URL
   * whichever encoding is negotiated.
   */
  readonly requestPath: string;
  /**
   * `Cache-Control`: a fixed value, a per-path callback, or (absent) the
   * default — `public, max-age=0, must-revalidate` for every file, so the
   * browser revalidates instead of trusting a cached copy. A `412` or `416`
   * is always `no-store`.
   */
  readonly cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
  /**
   * The caller's own extension map, consulted before the built-in content-type
   * table. Keys are file extensions with or without the leading dot, any case
   * (`md` and `.MD` both match a `.md` path); values are Content-Type values.
   * Only the record's own keys are read, so a `constructor` extension finds
   * nothing unless it was listed.
   * @since 0.15.0
   */
  readonly contentTypes?: Readonly<Record<string, string>> | undefined;
  /**
   * Send `ETag` and answer `If-None-Match`/`If-Modified-Since` with 304 (default `true`). Only a
   * stat with an `mtime` yields validators: without one no `ETag` is sent, and only
   * `If-None-Match: *` (the file exists) is answered 304.
   */
  readonly etag?: boolean | undefined;
  /** Answer a single `Range` on `GET` with 206 or 416 (default `true`); `HEAD` ignores it. */
  readonly ranges?: boolean | undefined;
  /** Negotiate `.br`/`.gz` sidecars beside the file (default `true`). */
  readonly compressed?: boolean | undefined;
  /** Files larger than this stream through `fs.readStream` when present (default 1 MiB). */
  readonly maxBufferBytes?: number | undefined;
  /**
   * Containment check for a negotiated sidecar. A sidecar is a second path the
   * caller never resolved, so a symlinked `app.js.br` could point outside the
   * served root; a sidecar this answers `false` for is ignored and the original
   * is served. Absent, every sidecar is accepted.
   */
  readonly contains?: ((path: string) => Promise<boolean>) | undefined;
}

/**
 * Sends one static file with every HTTP caching and transfer feature: a
 * precompressed sidecar chosen from `Accept-Encoding` (validators are computed
 * on the SELECTED representation, RFC 9110), `ETag`/`Last-Modified` with 304,
 * a single `Range` on `GET` with 206 or 416, `Vary: Accept-Encoding`, and a stream
 * instead of a buffer above `maxBufferBytes`. A `HEAD` opens no stream.
 *
 * @param ctx - The request context to answer
 * @param options - The resolved file and the serving policy
 * @returns The handler result
 * @throws {RangeError} When `maxBufferBytes` is not a finite, non-negative number (the promise
 *   rejects)
 * @example
 * ```typescript
 * const stat = await fs.stat(path);
 * return sendStaticFile(ctx, { fs, path, stat, requestPath: ctx.request.path });
 * ```
 * @since 0.14.0
 */
export function sendStaticFile(
  ctx: IRequestContext,
  options: SendStaticFileOptions,
): Promise<HandlerResult> {
  return sendFile(ctx, options, false);
}

/** Sends the selected file with the caller's filesystem policy.
 * @since 0.15.0
 */
export function sendFile(
  ctx: IRequestContext,
  options: SendStaticFileOptions,
  route: boolean,
): Promise<HandlerResult> {
  const { fs, path, stat, contains, ...rest } = options;
  const policy = rest.cacheControl;
  let cacheControl = policy;
  if (!route && typeof policy === 'function') {
    const answers = callbackAnswers('common', 'cacheControl');
    cacheControl = async (requestPath) => {
      const answer = answers.sync(await policy.call(options, requestPath));
      return typeof answer === 'string' ? answer : answers.text(answer);
    };
  }
  if (
    !route &&
    rest.maxBufferBytes !== undefined &&
    (!Number.isFinite(rest.maxBufferBytes) || rest.maxBufferBytes < 0)
  ) {
    // NaN or Infinity would make every file buffer whole instead of streaming.
    return Promise.reject(
      new RangeError(
        `sendStaticFile maxBufferBytes must be a finite, non-negative number; received ${describeValueKind(rest.maxBufferBytes)}`,
      ),
    );
  }
  return serveFile(ctx, fs, path, stat, { ...rest, cacheControl, contains }, route);
}

async function cacheControlFor(
  requestPath: string,
  policy: SendStaticFileOptions['cacheControl'],
): Promise<string> {
  return typeof policy === 'function'
    ? await policy(requestPath)
    : resolveCacheControl(requestPath, { cacheControl: policy });
}

/**
 * Serves a file with all HTTP features (ETag, Range, compression).
 *
 * @param ctx - The request context
 * @param fs - The filesystem
 * @param fullPath - The full filesystem path
 * @param stat - The file stat result
 * @param options - Serving options
 * @returns The response
 * @since 0.14.0
 */
async function serveFile(
  ctx: IRequestContext,
  fs: IFileSystem,
  fullPath: string,
  stat: StatResult,
  options: {
    cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
    /**
     * The request path of the ORIGINAL resource — drives Cache-Control. Never
     * the `.br`/`.gz` sidecar's path, so a per-path policy follows the URL
     * the client caches under whichever encoding is negotiated.
     */
    requestPath: string;
    /** The caller's extension map, consulted before the built-in table. @since 0.15.0 */
    contentTypes?: Readonly<Record<string, string>> | undefined;
    etag?: boolean | undefined;
    ranges?: boolean | undefined;
    compressed?: boolean | undefined;
    maxBufferBytes?: number | undefined;
    contains?: ((path: string) => Promise<boolean>) | undefined;
  },
  route: boolean,
): Promise<HandlerResult> {
  const { cacheControl, requestPath, contentTypes, maxBufferBytes = 1_048_576, contains } = options;

  const etag = (route ? options.etag : checks.boolean('etag', options.etag)) ?? true;
  const ranges = (route ? options.ranges : checks.boolean('ranges', options.ranges)) ?? true;
  const compressed =
    (route ? options.compressed : checks.boolean('compressed', options.compressed)) ?? true;

  let selected = {
    path: fullPath,
    stat,
    contentEncoding: undefined as string | undefined,
  };

  // Select the representation before evaluating conditionals. RFC 9110 requires
  // validators to be compared with the selected representation, not its source.
  if (compressed) {
    const acceptEncoding = ctx.request.headers.get('Accept-Encoding') ?? undefined;
    const sidecar = await findPrecompressedSidecar(
      {
        fs,
        originalPath: fullPath,
        originalStat: stat,
        acceptEncoding,
      },
      route,
    );

    // A sidecar is a path the caller never resolved: a symlinked `app.js.br`
    // pointing outside the served root must not be served in place of the file.
    if (sidecar && (contains === undefined || (await contains(sidecar.path)) === true)) {
      // `findPrecompressedSidecar` already stat'ed it; re-statting would cost a
      // second filesystem round trip per compressed request.
      selected = {
        path: sidecar.path,
        stat: sidecar.stat,
        contentEncoding: contentEncodingFor(sidecar.format),
      };
    }
  }

  // RFC 9110 §13.2.2 evaluates the preconditions in order: If-Match, then
  // If-Unmodified-Since, then If-None-Match / If-Modified-Since, then Range —
  // so a failing If-Match answers 412 before any 304 or 206 can be reached.
  const ifMatch = ctx.request.headers.get('If-Match') ?? undefined;
  const ifUnmodifiedSince =
    ifMatch === undefined
      ? (ctx.request.headers.get('If-Unmodified-Since') ?? undefined)
      : undefined;
  const fileTag = computeETag(selected.stat);
  if (
    (ifMatch !== undefined && ifMatchFails(ifMatch, fileTag)) ||
    (ifUnmodifiedSince !== undefined &&
      ifUnmodifiedSinceFails(ifUnmodifiedSince, selected.stat.mtime))
  ) {
    const response = ctx.response
      .status(412)
      // The answer to this request, not the file: no cache may keep it.
      .header('Cache-Control', 'no-store')
      .appendHeader('Vary', 'Accept-Encoding');
    // The validators the file has now, under the same rule as every other
    // answer: none with `etag: false`, none without an mtime.
    if (etag && selected.stat.mtime !== undefined) {
      response.header('ETag', fileTag);
      response.header('Last-Modified', formatHttpDate(selected.stat.mtime));
    }
    return response.send();
  }

  // `If-None-Match: *` asks only whether the file exists (RFC 9110 §13.1.2),
  // so it is answered 304 with or without validators.
  if (
    etag &&
    selected.stat.mtime === undefined &&
    ctx.request.headers.get('If-None-Match')?.trim() === '*'
  ) {
    const response = ctx.response
      .status(304)
      .header('Cache-Control', await cacheControlFor(requestPath, cacheControl))
      .appendHeader('Vary', 'Accept-Encoding');
    if (selected.contentEncoding) {
      response.header('Content-Encoding', selected.contentEncoding);
    }
    return response.send();
  }

  // Validators come from the stat's mtime: a size alone cannot tell two
  // same-size versions apart, so without an mtime no validator is sent and,
  // apart from the wildcard above, no request is answered 304.
  if (etag && selected.stat.mtime !== undefined) {
    const ifNoneMatch = ctx.request.headers.get('If-None-Match') ?? undefined;
    const ifModifiedSince = ctx.request.headers.get('If-Modified-Since') ?? undefined;

    if (shouldReturn304({ etag: true, stat: selected.stat, ifNoneMatch, ifModifiedSince })) {
      const response = ctx.response
        .status(304)
        .header('Cache-Control', await cacheControlFor(requestPath, cacheControl))
        .appendHeader('Vary', 'Accept-Encoding');
      const etagValue = computeETag(selected.stat);
      response.header('ETag', etagValue);
      response.header('Last-Modified', formatHttpDate(selected.stat.mtime));
      if (selected.contentEncoding) {
        response.header('Content-Encoding', selected.contentEncoding);
      }
      return response.send();
    }
  }

  return serveCompressedFile(
    ctx,
    fs,
    selected.path,
    selected.stat,
    selected.contentEncoding,
    {
      cacheControl,
      // The ORIGINAL path, so a per-path policy follows the URL the client
      // caches under whichever encoding is negotiated.
      requestPath,
      contentTypes,
      etag,
      ranges,
      maxBufferBytes,
      // A sidecar serves under the ORIGINAL file's type, resolved through the
      // caller's map before the built-in table.
      contentType: selected.contentEncoding
        ? resolveContentType(fullPath, contentTypes)
        : undefined,
    },
    route,
  );
}

/**
 * Serves a file (possibly compressed) with Range support.
 *
 * @param ctx - The request context
 * @param fs - The filesystem
 * @param fullPath - The full filesystem path
 * @param stat - The file stat result
 * @param contentEncoding - The Content-Encoding header value
 * @param options - Serving options
 * @returns The response
 * @since 0.14.0
 */
async function serveCompressedFile(
  ctx: IRequestContext,
  fs: IFileSystem,
  fullPath: string,
  stat: StatResult,
  contentEncoding: string | undefined,
  options: {
    cacheControl?: string | ((requestPath: string) => string | Promise<string>) | undefined;
    /**
     * The request path of the ORIGINAL resource — drives Cache-Control. Never
     * the `.br`/`.gz` sidecar's path, so a per-path policy follows the URL
     * the client caches under whichever encoding is negotiated.
     */
    requestPath: string;
    /** The caller's extension map, consulted before the built-in table. @since 0.15.0 */
    contentTypes?: Readonly<Record<string, string>> | undefined;
    etag?: boolean | undefined;
    ranges?: boolean | undefined;
    maxBufferBytes?: number | undefined;
    contentType?: string | undefined;
  },
  route: boolean,
): Promise<HandlerResult> {
  const {
    cacheControl,
    requestPath,
    contentTypes,
    etag = true,
    ranges = true,
    maxBufferBytes = 1_048_576,
    contentType,
  } = options;

  const fileContentType = contentType ?? resolveContentType(fullPath, contentTypes);
  const cacheControlValue = await cacheControlFor(requestPath, cacheControl);
  const etagValue = etag && stat.mtime !== undefined ? computeETag(stat) : undefined;

  // Range applies to GET only (RFC 9110 §14.2): a HEAD with a Range gets the
  // full file's headers, from the branch below, which opens no body for it.
  if (ranges && ctx.request.method === 'GET') {
    const rangeHeader = ctx.request.headers.get('Range') ?? undefined;
    const ifRange = ctx.request.headers.get('If-Range') ?? undefined;

    if (
      rangeHeader &&
      shouldHonourRange({
        size: stat.size,
        rangeHeader,
        ifRange,
        etag: etagValue,
      })
    ) {
      const parsedRange = parseRange(rangeHeader, stat.size);
      if (parsedRange) {
        const rangeLength = parsedRange.end - parsedRange.start + 1;
        // Read the range (this branch serves GET only).
        let body: Uint8Array | ReadableStream<Uint8Array>;
        if (fs.readStream && stat.size > maxBufferBytes) {
          body = await fs.readStream(fullPath, {
            start: parsedRange.start,
            end: parsedRange.end,
          });
        } else {
          const fileBytes = await fs.readFile(fullPath);
          body = fileBytes.slice(parsedRange.start, parsedRange.end + 1);
        }

        const response = ctx.response
          .status(206)
          .header('Content-Type', fileContentType)
          .header('Content-Range', formatContentRange(parsedRange, stat.size))
          .header('Content-Length', rangeLength.toString())
          .header('Accept-Ranges', 'bytes')
          .header('Cache-Control', cacheControlValue)
          .appendHeader('Vary', 'Accept-Encoding');

        if (etagValue) {
          response.header('ETag', etagValue);
        }
        if (stat.mtime) {
          response.header('Last-Modified', formatHttpDate(stat.mtime));
        }
        if (contentEncoding) {
          response.header('Content-Encoding', contentEncoding);
        }

        if (body instanceof ReadableStream) {
          return response.stream(body);
        }
        return response.send(body);
      }

      // Range header present but unparseable (e.g. multi-range with comma)
      // or unsatisfiable (e.g. start >= size): serve full file per RFC 9110.
      if (parsedRange === null) {
        if (isRangeUnsatisfiable(rangeHeader!, stat.size)) {
          const response = ctx.response
            .status(416)
            .header('Content-Range', `bytes */${stat.size}`)
            // The answer to this request, not the file: no cache may keep it.
            .header('Cache-Control', 'no-store')
            .appendHeader('Vary', 'Accept-Encoding');
          if (etagValue) {
            response.header('ETag', etagValue);
          }
          if (stat.mtime) {
            response.header('Last-Modified', formatHttpDate(stat.mtime));
          }
          return response.send();
        }
        // Continue to full-file response below.
      }
    }
  }

  // A file route checks readability on HEAD and closes the stream before responding.
  const isHead = ctx.request.method === 'HEAD';
  let body: Uint8Array | ReadableStream<Uint8Array> | undefined;
  if (!isHead || route) {
    if (fs.readStream && stat.size > maxBufferBytes) {
      body = await fs.readStream(fullPath);
    } else {
      body = await fs.readFile(fullPath);
    }
  }

  if (isHead && body instanceof ReadableStream) await body.cancel();

  const response = ctx.response
    .status(200)
    .header('Content-Type', fileContentType)
    .header('Content-Length', stat.size.toString())
    .header('Cache-Control', cacheControlValue)
    .appendHeader('Vary', 'Accept-Encoding');
  // The header promises what is switched on: off means no `Accept-Ranges`.
  if (ranges) {
    response.header('Accept-Ranges', 'bytes');
  }

  if (etagValue) {
    response.header('ETag', etagValue);
  }
  if (stat.mtime) {
    response.header('Last-Modified', formatHttpDate(stat.mtime));
  }
  if (contentEncoding) {
    response.header('Content-Encoding', contentEncoding);
  }

  if (isHead || body === undefined) {
    return response.send();
  }

  if (body instanceof ReadableStream) {
    return response.stream(body);
  }
  return response.send(body);
}
